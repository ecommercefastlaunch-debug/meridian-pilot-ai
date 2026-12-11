import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { setAgentProvider } from "@/agents/llm";
import { ask, confirmAction, type ChatContext } from "@/autopilot/chat";
import { saveEconomics } from "@/autopilot/economics";
import { getSettings, saveSettings, startAutopilot } from "@/autopilot/settings";
import { advanceTests, refreshCandidates, startTests, DiscoveryError } from "@/autopilot/discovery";
import { nextRunAt, runRoutine, listRoutines } from "@/autopilot/routines";
import { tick } from "@/jobs/scheduler";
import { anchorPanel, clampButton, moveBy, toFraction, DEFAULT_POS, BUTTON, type Viewport } from "@/ui/assistant/placement";

/**
 * The floating assistant's commands, on the simulated Meta adapter (APP_ENV=demo): no money moves.
 * Covers RD's five examples: a read-only question, a one-time test, a recurring instruction, "stop
 * looking for new tests" and "what did you do today", plus account binding and double submissions.
 */
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const PHP = (n: number) => BigInt(n * 100);
let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };
let n = 0;
const ACCT = "act_demo_ph";
const say = (text: string, context: ChatContext = { account: ACCT }, user: { id: string; role: "owner" | "operator" | "approver" | "viewer" } = owner, clientId = `fa-${++n}-xxxxxxxx`) =>
  ask(brand, user, { threadId: null, clientId, text, context });
const count = async (sql: string) => (await db().unsafe<{ n: number }[]>(sql))[0].n;

let assetA: string; // an eligible creative with a library asset (the one "open" on the Creatives page)

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_assistant", "Creatives to test", null, [IDENTITY]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  for (const k of ["a", "b", "c", "d"]) {
    const clip = await makeDemoVideo(2 + "abcd".indexOf(k), k === "b" || k === "d" ? "B" : "A");
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `fa_file_${k}_0001`, parentId: "fld_assistant", name: `assistant-${k}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
  }
  await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_assistant"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
  await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${ids.users.owner}`));
  await db()`insert into portfolio_limits (tenant_id, currency, daily_limit_minor) values (${ids.tenantId}, 'PHP', ${PHP(50_000)}) on conflict (tenant_id, currency) do update set daily_limit_minor = excluded.daily_limit_minor`;
  await sys((tx) => saveSettings(tx, brand, { accountIds: [ACCT], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"], creativeSources: ["drive"], dailyBudgetMinor: PHP(5000), reserveMinor: PHP(500), testAllocationMinor: PHP(600), testDailyMinor: PHP(300), testMaxSpendMinor: PHP(1200), testMaxDays: 5 }, "test"));
  await sys((tx) => startAutopilot(tx, brand, owner));
  await sys((tx) => refreshCandidates(tx, brand));
  // the Creatives page opens library assets; make sure each Drive video has one (the library sync does this in the app)
  const vids = await db()<{ video_id: string; name: string }[]>`select c.video_id, v.original_filename as name from discovery_candidates c join videos v on v.id = c.video_id where c.brand_id = ${brand} and c.asset_id is null`;
  for (const v of vids) {
    await db()`insert into library_assets (brand_id, kind, source, name, video_id) values (${brand}, 'video', 'drive', ${v.name}, ${v.video_id})`;
  }
  await sys((tx) => refreshCandidates(tx, brand));
  const [c] = await db()<{ asset_id: string }[]>`select asset_id from discovery_candidates where brand_id = ${brand} and status = 'eligible' and asset_id is not null order by rank desc limit 1`;
  assetA = c.asset_id;
});
afterEach(() => setAgentProvider(null));

describe("installing the assistant", () => {
  it("creates no recurring job and enqueues no routine run", async () => {
    expect(await count(`select count(*)::int as n from assistant_routines`)).toBe(0);
    await tick();
    expect(await count(`select count(*)::int as n from jobs where kind = 'routine_run'`)).toBe(0);
    expect((await sys((tx) => getSettings(tx, brand))).discoveryStopped).toBe(false);
  });
});

describe("a question", () => {
  it("'Which creatives should I test next?' answers with ranked candidates and their evidence, and changes nothing", async () => {
    const tests = await count(`select count(*)::int as n from discovery_tests`);
    const t = await say("Which creatives should I test next?");
    expect(t.actions).toHaveLength(0);
    expect(t.reply).toMatch(/question/);
    expect(t.cards?.kind).toBe("candidates");
    const items = t.cards!.kind === "candidates" ? t.cards!.items : [];
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].evidence.join(" ")).toMatch(/Approved file and copy/);
    expect(items[0].href).toMatch(/\/creatives/);
    expect(await count(`select count(*)::int as n from discovery_tests`)).toBe(tests);
  });
});

describe("a one-time order", () => {
  it("asks which creative when none is open on the page", async () => {
    const t = await say("Test this creative at ₱300/day");
    expect(t.actions).toHaveLength(0);
    expect(t.question).toMatch(/Which creative/);
  });

  it("refuses an amount above the saved per-test cap, and spends nothing", async () => {
    const t = await say("Test this creative at ₱500/day", { account: ACCT, assetId: assetA });
    expect(t.actions[0].status).toBe("refused");
    expect(t.actions[0].statusReason).toMatch(/above your saved per-test cap of PHP 300/);
    expect(await count(`select count(*)::int as n from discovery_tests`)).toBe(0);
  });

  it("'Test this creative at ₱300/day' runs one campaign, one ad set, one ad through the test workflow and shows the real state", async () => {
    const t = await say("Test this creative at ₱300/day", { account: ACCT, assetId: assetA });
    const a = t.actions[0];
    expect(a.kind).toBe("test_creative");
    expect(a.account).toBe(ACCT);
    expect(a.status).toBe("queued");
    const [test] = await db()<{ id: string; daily_budget_minor: bigint; state: string; batch_id: string | null }[]>`select id, daily_budget_minor, state, batch_id from discovery_tests where id = ${a.receipt.test as string}`;
    expect(BigInt(test.daily_budget_minor)).toBe(PHP(300));
    expect(test.batch_id).not.toBeNull();
    // one batch with one row: one campaign, one ad set, one ad
    expect(await count(`select count(*)::int as n from schedule_items where batch_id = '${test.batch_id}'`)).toBe(1);
    expect(a.live?.state).toMatch(/running|queued|done/);
    expect(a.live?.href).toMatch(/\/b\//);
  });

  it("the same message sent twice (double click) makes one test", async () => {
    const before = await count(`select count(*)::int as n from discovery_tests`);
    const x = await say("Test this creative at ₱300/day", { account: ACCT, assetId: assetA }, owner, "double-send-0001");
    const y = await say("Test this creative at ₱300/day", { account: ACCT, assetId: assetA }, owner, "double-send-0001");
    expect(y.duplicate).toBe(true);
    expect(y.actions.map((q) => q.id)).toEqual(x.actions.map((q) => q.id));
    // the creative is already being tested, so the first send was refused with that reason and nothing was added
    expect(await count(`select count(*)::int as n from discovery_tests`)).toBe(before);
    expect(x.actions[0].statusReason).toMatch(/already being tested/);
  });

  it("a creative on an ad account Autopilot does not manage is refused", async () => {
    const t = await say("Test this creative at ₱300/day", { account: "act_demo_other", assetId: assetA });
    expect(t.actions[0].status).toBe("refused");
    expect(t.actions[0].statusReason).toMatch(/does not manage ad account act_demo_other/);
  });
});

describe("a recurring instruction", () => {
  let actionId: string;
  it("'Every morning at 9 Manila time…' waits for the owner's Confirm and shows amount, account, frequency and stop condition", async () => {
    const t = await say("Every morning at 9 Manila time, find a new creative to test within my testing budget.");
    expect(t.reply).toMatch(/ongoing instruction/);
    const a = t.actions[0];
    expect(a.kind).toBe("schedule_find_test");
    expect(a.status).toBe("needs_confirmation");
    const terms = a.receipt.terms as Record<string, string>;
    expect(terms.amount).toMatch(/PHP 300.*a day per test/);
    expect(terms.account).toBe(ACCT);
    expect(terms.frequency).toMatch(/Every day at 09:00 \(Asia\/Manila\)/);
    expect(terms.stop).toMatch(/Until you say stop/);
    expect(await count(`select count(*)::int as n from assistant_routines`)).toBe(0);
    actionId = a.id;
  });

  it("an operator cannot confirm it; the owner's Confirm creates it on the account it was asked for, even after the page changed account", async () => {
    expect((await confirmAction(brand, { id: ids.users.operator, role: "operator" }, actionId)).status).toBe("refused");
    // the refusal is final for that action: ask again, then switch the page to another account before confirming
    const t = await say("Every morning at 9 Manila time, find a new creative to test within my testing budget.");
    await say("How are we doing?", { account: "act_demo_other" });
    const ok = await confirmAction(brand, owner, t.actions[0].id);
    expect(ok.status).toBe("done");
    const [r] = await sys((tx) => listRoutines(tx, brand));
    expect(r.ad_account_meta_id).toBe(ACCT);
    expect(r.local_time).toBe("09:00");
    expect(r.timezone).toBe("Asia/Manila");
    // 09:00 in Manila is 01:00 UTC
    expect(r.next_run_at!.toISOString()).toMatch(/T01:00:00/);
    // Confirm twice: still one routine
    await confirmAction(brand, owner, t.actions[0].id);
    expect(await count(`select count(*)::int as n from assistant_routines where status = 'active'`)).toBe(1);
  });

  it("a due run starts or queues one test inside the testing budget; the scheduler enqueues it once", async () => {
    const [r] = await sys((tx) => listRoutines(tx, brand));
    await db()`update assistant_routines set next_run_at = now() - interval '1 minute' where id = ${r.id}`;
    await tick();
    await tick();
    expect(await count(`select count(*)::int as n from jobs where kind = 'routine_run'`)).toBe(1);
    const before = await count(`select count(*)::int as n from discovery_tests where state <> 'cancelled'`);
    const res = await runRoutine(r.id);
    expect(res.ran).toBe(true);
    const [after] = await sys((tx) => listRoutines(tx, brand));
    expect((after.last_result?.started ?? 0) + (after.last_result?.queued ?? 0)).toBe(1);
    expect(await count(`select count(*)::int as n from discovery_tests where state <> 'cancelled'`)).toBe(before + 1);
    // the testing budget (PHP 600) never funds more than two PHP 300 tests at once
    const [c] = await db()<{ committed: bigint }[]>`select coalesce(sum(daily_budget_minor), 0)::bigint as committed from discovery_tests where brand_id = ${brand} and state in ('launching', 'testing', 'ready_to_scale')`;
    expect(BigInt(c.committed)).toBeLessThanOrEqual(PHP(600));
    expect(after.next_run_at! > new Date()).toBe(true);
    // not due again: a second run does nothing
    expect((await runRoutine(r.id)).ran).toBe(false);
  });

  it("is listed and stoppable through chat", async () => {
    const list = await say("What's running on a schedule? Any recurring jobs?");
    expect(list.cards?.kind).toBe("routines");
    expect(list.cards!.kind === "routines" && list.cards!.items[0].summary).toMatch(/Every day at 09:00/);
  });

  it("nextRunAt is the next 09:00 Manila", () => {
    expect(nextRunAt("09:00", "Asia/Manila", new Date("2026-12-11T00:30:00Z")).toISOString()).toBe("2026-12-11T01:00:00.000Z");
    expect(nextRunAt("09:00", "Asia/Manila", new Date("2026-12-11T01:00:00Z")).toISOString()).toBe("2026-12-12T01:00:00.000Z");
  });
});

describe("stop looking for new tests", () => {
  it("stops new launches, queued tests and the routine, and keeps running tests delivering", async () => {
    // fill the queue: ask for more tests than the budget funds
    await sys((tx) => startTests(tx, brand, { count: 2, key: "fa-fill", actor: "test" })).catch((e) => { if (!(e instanceof DiscoveryError)) throw e; });
    const running = await db()<{ id: string; state: string }[]>`select id, state from discovery_tests where brand_id = ${brand} and state in ('launching', 'testing')`;
    expect(running.length).toBeGreaterThan(0);
    const t = await say("Stop looking for new tests. Keep my current ads running.");
    expect(t.actions[0].kind).toBe("stop_discovery");
    expect(t.actions[0].status).toBe("done");
    const s = await sys((tx) => getSettings(tx, brand));
    expect(s.discoveryStopped).toBe(true);
    expect(await count(`select count(*)::int as n from discovery_tests where brand_id = '${brand}' and state = 'queued'`)).toBe(0);
    expect(await count(`select count(*)::int as n from assistant_routines where status = 'active'`)).toBe(0);
    // running tests are untouched: same state, no pause proposed for them
    await sys((tx) => advanceTests(tx, brand));
    const still = await db()<{ state: string }[]>`select state from discovery_tests where id = any(${running.map((r) => r.id)}::uuid[])`;
    expect(still.every((x) => ["launching", "testing"].includes(x.state))).toBe(true);
    expect(await count(`select count(*)::int as n from proposals where brand_id = '${brand}' and action = 'pause' and rule_ref = 'autopilot.tests_suppressed'`)).toBe(0);
    // nothing new can start, from chat or from the loop
    await expect(sys((tx) => startTests(tx, brand, { count: 1, key: "fa-after-stop", actor: "test" }))).rejects.toThrow(/New tests are stopped/);
  });

  it("turning it back on waits for a Confirm", async () => {
    const t = await say("Start looking for new tests again");
    expect(t.actions[0].status).toBe("needs_confirmation");
    expect((await sys((tx) => getSettings(tx, brand))).discoveryStopped).toBe(true);
    await confirmAction(brand, owner, t.actions[0].id);
    expect((await sys((tx) => getSettings(tx, brand))).discoveryStopped).toBe(false);
  });
});

describe("what did you do today", () => {
  it("lists only verified actions for the selected account, each with a link to its record", async () => {
    const t = await say("What did you do today?");
    expect(t.actions).toHaveLength(0);
    expect(t.cards?.kind).toBe("activity");
    const items = t.cards!.kind === "activity" ? t.cards!.items : [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.href.startsWith(`/b/${brand}/`))).toBe(true);
    expect(items.map((i) => i.text).join(" ")).toMatch(/test this creative|routine|stop looking/i);
    // another account selected: nothing from this account's tests
    const other = await say("What did you do today?", { account: "act_demo_other" });
    const otherItems = other.cards!.kind === "activity" ? other.cards!.items : [];
    expect(otherItems.some((i) => /test this creative/i.test(i.text))).toBe(false);
  });
});

describe("no live spend", () => {
  it("every brand in this run is a demo brand on the simulated adapter", async () => {
    expect(await count(`select count(*)::int as n from brands where id = '${brand}' and is_demo`)).toBe(1);
  });
});

describe("placement of the floating button and chat", () => {
  const desk: Viewport = { w: 1280, h: 800, vvTop: 0, vvH: 800, bottomInset: 0 };
  const phone: Viewport = { w: 390, h: 844, vvTop: 0, vvH: 844, bottomInset: 76 };
  it("starts at the right edge, inside the viewport", () => {
    const b = clampButton(DEFAULT_POS, desk);
    expect(b.x).toBe(1280 - BUTTON - 8);
    expect(b.y).toBeGreaterThan(400);
    expect(b.y + BUTTON).toBeLessThanOrEqual(800 - 8);
  });
  it("is clamped inside the viewport after a drag past the edge and after rotation", () => {
    const p = toFraction({ x: 5000, y: -300 }, desk);
    expect(clampButton(p, desk)).toEqual({ x: 1280 - BUTTON - 8, y: 8 });
    const rotated: Viewport = { w: 844, h: 390, vvTop: 0, vvH: 390, bottomInset: 0 };
    const r = clampButton(DEFAULT_POS, rotated);
    expect(r.x + BUTTON).toBeLessThanOrEqual(844);
    expect(r.y + BUTTON).toBeLessThanOrEqual(390);
  });
  it("stays above the phone's bottom bar and above the keyboard", () => {
    const b = clampButton({ fx: 1, fy: 1 }, phone);
    expect(b.y + BUTTON).toBeLessThanOrEqual(844 - 76);
    const keyboard: Viewport = { ...phone, vvH: 480 };
    const k = clampButton({ fx: 1, fy: 1 }, keyboard);
    expect(k.y + BUTTON).toBeLessThanOrEqual(480);
  });
  it("opens toward the free space: up and left from the bottom-right, down and right from the top-left", () => {
    const br = clampButton({ fx: 1, fy: 1 }, desk);
    const p1 = anchorPanel(br, desk);
    expect(p1.x + p1.w).toBeLessThanOrEqual(br.x + BUTTON);
    expect(p1.y + p1.h).toBeLessThanOrEqual(br.y);
    const tl = clampButton({ fx: 0, fy: 0 }, desk);
    const p2 = anchorPanel(tl, desk);
    expect(p2.x).toBe(tl.x);
    expect(p2.y).toBeGreaterThanOrEqual(tl.y + BUTTON);
  });
  it("on a phone the chat is a compact overlay that shrinks with the keyboard", () => {
    const p = anchorPanel(clampButton(DEFAULT_POS, phone), phone);
    expect(p.x).toBe(8);
    expect(p.w).toBe(390 - 16);
    const k = anchorPanel(clampButton(DEFAULT_POS, phone), { ...phone, vvH: 480 });
    expect(k.y + k.h).toBeLessThanOrEqual(480);
  });
  it("Alt+arrow moves it and it never leaves the screen", () => {
    let p = DEFAULT_POS;
    for (let i = 0; i < 200; i++) p = moveBy(p, 16, 16, desk);
    const b = clampButton(p, desk);
    expect(b.x + BUTTON).toBeLessThanOrEqual(1280);
    expect(b.y + BUTTON).toBeLessThanOrEqual(800);
  });
});
