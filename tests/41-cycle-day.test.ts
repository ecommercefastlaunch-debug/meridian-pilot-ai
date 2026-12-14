import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, DemoAdapter, sys } from "./helpers";
import { at, baseAuthorization, countingFactory, cycleBrand, cycleSeed, demoAdset, measurableStep, setNow } from "./cycle-helpers";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";
import { makeDemoVideo, type DemoIds } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { startLibrarySync, syncLocalAssets } from "@/library/sync";
import { ORGANIC_KINDS } from "./organic-helpers";
import { refreshCandidates } from "@/autopilot/discovery";
import { exchange, issueCode, principalFor, registerClient, type McpPrincipal, type Scope } from "@/mcp/oauth";
import { handleRpc } from "@/mcp/server";
import { currentPlans, reviewAction, type PlanActionRow } from "@/cycle/plans";
import { ask, confirmAction } from "@/autopilot/chat";
import { setClaudeCliExec } from "@/agents/runtime/claude-cli";
import { resetEnvCache } from "@/lib/env";
import { addDaysLocal, localDate } from "@/domain/slots";
import { saveSettings } from "@/autopilot/settings";
import { saveCycleAuthorization } from "@/cycle/authorization";
import { encryptSecret } from "@/lib/crypto";

/**
 * A whole Manila day of the daily cycle, driven the way Duet drives it: one MCP tools/call per routine slot through
 * handleRpc, with a real OAuth token (cycle:operate, owner) and the simulated clock moved from slot to slot. RD's
 * review happens in the app (reviewAction) or the floating chat (confirmAction), as in production.
 *
 * Simulated Meta only (APP_ENV=demo, DemoAdapter): no money moves. The cycle tools build their own adapters, so
 * "@/meta" is wrapped here to count every Meta read and write the day makes (countingFactory around the real adapter).
 */

const meta = vi.hoisted(() => ({ factory: null as AdapterFactory | null }));
vi.mock("@/meta", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/meta")>();
  return {
    ...real,
    adapterForConnection: (id: string, priority: Parameters<typeof real.adapterForConnection>[1] = "read", db?: Parameters<typeof real.adapterForConnection>[2]) =>
      meta.factory ? meta.factory(id, priority) : real.adapterForConnection(id, priority, db),
  };
});

const { adapterForConnection: realAdapter } = await vi.importActual<typeof import("@/meta")>("@/meta");

// the 1st of December 2026, a Tuesday
const D = "2026-12-01";
const day = (n: number) => addDaysLocal(D, n);
const PREV = day(-1);
const NEXT = day(1);
const PHP = (n: number) => BigInt(Math.round(n * 100));
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

// managed ABO ad sets in act_demo_ph, one campaign each, on the demo adapter
const TEST = "demo_day_test"; // a test past its approved 5 days with no purchase: pause
const LOSER = "demo_day_lose"; // a losing scaling ad set: pause, which funds the increase below
const READY = "demo_day_ready"; // a test ready to scale: budget increase funded by pausing LOSER
const OBJECTS = [
  { adset: TEST, campaign: "demo_day_c_test", name: "Day test 1", budget: PHP(300) },
  { adset: LOSER, campaign: "demo_day_c_lose", name: "Day old winner", budget: PHP(3700) },
  { adset: READY, campaign: "demo_day_c_ready", name: "Day ready test", budget: PHP(300) },
];
const PAUSE_TEST = `pause:${TEST}`;
const PAUSE_LOSER = `pause:${LOSER}`;
const RAISE_READY = `budget_increase:${READY}`;

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let duet: McpPrincipal; // Duet's connector token: schedule:read + cycle:operate, as the owner
let rdReadOnly: McpPrincipal; // RD looking at cycle_status from another connector

// ------------------------------------------------------------------------------------------ the connector

type CallResult = { result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> }; error?: { message: string } };
let rpcId = 0;
/** Every connector response, as Duet would receive it (scanned for secrets by the multi-day case). */
const responses: string[] = [];
const rpc = async (p: McpPrincipal, name: string, args: Record<string, unknown> = {}) => {
  const r = (await handleRpc({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, p)) as CallResult;
  responses.push(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  return r;
};
const text = (r: CallResult) => r.result?.content[0]?.text ?? r.error?.message ?? "";

/** One Duet routine call at a Manila time. Fails the test on an error unless `refused` is expected. */
async function routine(hhmm: string, name: string, args: Record<string, unknown> = {}, date = D): Promise<Record<string, unknown>> {
  await setNow(at(date, hhmm));
  const r = await rpc(duet, name, args);
  expect(r.result?.isError, `${name} at ${hhmm}: ${text(r)}`).toBeFalsy();
  return r.result!.structuredContent!;
}
async function refused(hhmm: string, name: string, args: Record<string, unknown> = {}, date = D): Promise<string> {
  await setNow(at(date, hhmm));
  const r = await rpc(duet, name, args);
  expect(r.result?.isError, `${name} at ${hhmm} should be refused`).toBe(true);
  return text(r);
}

/** The bearer tokens issued to the connectors (they must never come back in a response). */
const bearers: string[] = [];
/** A real token through the OAuth path, so roles are the user's live memberships on the consented brands. */
async function connect(userId: string, scopes: Scope[]): Promise<McpPrincipal> {
  const c = await registerClient({ client_name: "Duet", redirect_uris: [REDIRECT] });
  const verifier = randomBytes(32).toString("base64url");
  const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId, tenantId: ids.tenantId, brandIds: [brand], scopes, codeChallenge: createHash("sha256").update(verifier).digest("base64url"), redirectUri: REDIRECT, resource: null }));
  const t = await exchange(new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: REDIRECT }));
  bearers.push(t.access_token, t.refresh_token);
  return (await principalFor(`Bearer ${t.access_token}`))!;
}

// ------------------------------------------------------------------------------------------ Meta counting

let meter: ReturnType<typeof countingFactory>;
/** Every adapter the app builds from here on is counted (reads and writes). */
function countMeta(wrap?: (a: MetaAdapter) => MetaAdapter) {
  meter = countingFactory({ inner: (id, p) => realAdapter(id, p) });
  meta.factory = wrap ? async (id, p) => wrap(await meter.factory(id, p)) : meter.factory;
  return meter;
}

const LAUNCH_OPS = ["uploadVideo", "uploadImage", "createCampaign", "createAdSet", "createCreative", "createAd"];

/**
 * The Meta writes each executed action caused. A pause or budget change is one write on its own object (a promotion's
 * budget change also sets the ad set's end date); a test launch
 * is one campaign, one ad set and one ad (1:1:1) created once, plus the creative and media they need and the status
 * set on each new object, each once.
 */
function writesPerAction(writes: string[], executed: PlanActionRow[]) {
  const out = new Map<string, string[]>();
  for (const a of executed) {
    if (a.kind === "launch_test") {
      const r = (a.receipt ?? {}) as { campaign?: string; adset?: string; ad?: string };
      const made = [r.campaign, r.adset, r.ad].filter((x): x is string => !!x);
      out.set(a.id, writes.filter((w) => LAUNCH_OPS.includes(w.split(":")[0]) || made.some((id) => w === `setStatus:${id}`)));
    } else out.set(a.id, writes.filter((w) => w.endsWith(`:${a.metaId}`)));
  }
  return out;
}

function expectOneWriteEach(writes: string[], executed: PlanActionRow[]) {
  const per = writesPerAction(writes, executed);
  for (const a of executed) {
    const w = per.get(a.id)!;
    if (a.kind === "pause") expect(w, `${a.kind} ${a.metaId}`).toEqual([`setStatus:${a.metaId}`]);
    // a promotion also moves the ad set's end date to the authorization's last day, once, after the budget
    else if (a.kind === "budget_increase" || a.kind === "budget_decrease") {
      expect(w, `${a.kind} ${a.metaId}`).toEqual([`setDailyBudget:${a.metaId}`, ...(typeof a.proposed?.endTime === "string" ? [`setAdSetSchedule:${a.metaId}`] : [])]);
    }
    else {
      for (const op of ["createCampaign", "createAdSet", "createAd"]) expect(w.filter((x) => x.startsWith(`${op}:`)), `${op} for the test`).toHaveLength(1);
      const r = a.receipt as { campaign: string; adset: string; ad: string };
      for (const id of [r.campaign, r.adset, r.ad]) expect(w.filter((x) => x === `setStatus:${id}`), `status of ${id}`).toHaveLength(1);
      expect(new Set(w).size, "no launch step twice").toBe(w.length);
    }
  }
  // nothing else was written: every write belongs to one executed action
  const owned = [...per.values()].flat();
  expect([...writes].sort()).toEqual([...owned].sort());
}

// ------------------------------------------------------------------------------------------ demo world

/** Puts the demo Meta objects back as the plan expects them and re-syncs the mirror (as tests/34 does). */
async function resetMeta() {
  await DemoAdapter.clearFaults(db());
  for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
  await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
}

const plans = (date = D) => sys((tx) => currentPlans(tx, brand, date));
const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const review = (a: PlanActionRow, choice: "approve" | "disapprove", hhmm = "20:30") => sys((tx) => reviewAction(tx, brand, owner, a.id, choice, "app", at(D, hhmm)));

/** The launch_test move the rules offer today (the top-ranked prepared creative), read from Duet's evidence. */
const launchMoveOf = (ev: Record<string, unknown>) => {
  const m = (ev.allowedMoves as Array<{ moveId: string; kind: string }>).find((x) => x.kind === "launch_test");
  expect(m, "a launch_test move is offered").toBeTruthy();
  return m!.moveId;
};

/** Noon evidence and plan through the connector. Returns the evidence. */
async function noonPlan(moveIds: (ev: Record<string, unknown>) => string[], hhmm = "12:05") {
  const ev = await routine(hhmm, "get_decision_evidence", { account: acct });
  const sub = await routine(hhmm, "submit_plan", { account: acct, summary: "Pause what lost money, scale the winner, test one creative.", actions: moveIds(ev).map((m) => ({ move_id: m })) });
  expect(sub.rejected).toEqual([]);
  return ev;
}

beforeAll(async () => {
  let o;
  ({ brand, acct, ids, owner: o } = await cycleBrand());
  owner = o;
  await measurableStep(brand, owner); // a 50% step: the PHP 300 ready test's promotion can be measured (final wave I2)

  // two Drive creatives, imported and prepared (the copy passes the claims check), so a test can really launch
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_daycycle", "Day creatives", null, [IDENTITY]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  for (const n of ["a", "b"]) {
    const clip = await makeDemoVideo(2 + "ab".indexOf(n), n === "a" ? "A" : "B");
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `day_file_${n}_0001`, parentId: "fld_daycycle", name: `day-${n}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
  }
  await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_daycycle"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
  await sys((tx) => syncLocalAssets(tx, brand));
  await sys((tx) => refreshCandidates(tx, brand));
  // lead (a): every creative the rules can offer has a prepared media file behind it (no library asset without one)
  const unprepared = await db()<{ n: number }[]>`select count(*)::int as n from discovery_candidates c left join videos v on v.id = c.video_id
    where c.brand_id = ${brand} and c.source = 'drive' and c.status = 'eligible' and (v.id is null or v.media_kind is null or v.status <> 'ready')`;
  expect(unprepared[0].n).toBe(0);

  await setNow(at(D, "00:00"));
  await resetMeta();
  // the insights were fetched just after midnight, once the days before D had matured (a row fetched earlier is not covered)
  const seed = cycleSeed(brand, acct, ids, at(D, "00:05"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_day_c_test", state: "testing", daily: PHP(300), startedAt: at(day(-6), "10:00"), key: "day:test" });
  for (const n of [-5, -4, -3, -2, -1]) await seed.insight(TEST, day(n), PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_day_c_lose", state: "scaling", daily: PHP(3700), startedAt: at(day(-22), "10:00"), key: "day:lose" });
  for (const n of [-5, -4, -3]) await seed.insight(LOSER, day(n), PHP(1000), 0);
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at(day(-14), "22:00"), status: "passed", baseline: { from: day(-18), to: day(-16), spend: PHP(9000), purchases: 30 } });
  // started a week ago with the six days before D reported, so three full matured days are the promotion's baseline
  await seed.discoveryTest({ adset: READY, campaign: "demo_day_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at(day(-7), "10:00"), key: "day:ready" });
  for (const n of [-6, -5, -4, -3, -2, -1]) await seed.insight(READY, day(n), PHP(200), 2);
  // the owner turned the cycle on the evening before; every slot of the day counts from then
  await db()`update cycle_settings set enabled_at = ${at(PREV, "23:30")} where brand_id = ${brand}`;

  duet = await connect(ids.users.owner, ["schedule:read", "cycle:operate"]);
  rdReadOnly = await connect(ids.users.owner, ["schedule:read"]);
}, 240_000);

beforeEach(async () => {
  meta.factory = null;
  await db()`truncate plan_review_events`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from meta_calls`; // each case starts with Meta's hourly call budget unused
  await db()`delete from jobs where status <> 'running'`;
  await db()`delete from autopilot_decisions where brand_id = ${brand} and key like 'cycle:%'`;
  await db()`update automation_controls set automation_stopped = false, reason = null where brand_id = ${brand}`;
  // an earlier case's cycle writes: their cooldowns and reservations must not leak into the next case
  await db()`delete from budget_reservations where proposal_id in (select id from proposals where brand_id = ${brand} and (proposed_by = 'agent:cycle' or rule_ref = 'manual'))`;
  await db()`delete from increase_records where proposal_id in (select id from proposals where brand_id = ${brand} and (proposed_by = 'agent:cycle' or rule_ref = 'manual'))`;
  await db()`delete from proposals where brand_id = ${brand} and (proposed_by = 'agent:cycle' or rule_ref = 'manual') and action <> 'schedule_delivery'`;
  await db()`update proposals set status = 'cancelled' where brand_id = ${brand} and proposed_by = 'agent:cycle' and status <> 'executed'`;
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and created_by = 'agent:cycle' and state not in ('cancelled')`;
  // the seeded tests go back to their seeded states: an earlier case's cutoff or refresh may have moved them on (reconcileTests)
  await db()`update discovery_tests set state = case idempotency_key when 'day:test' then 'testing' when 'day:lose' then 'scaling' else 'ready_to_scale' end,
    state_reason = null, paused_at = null, decided_at = null where brand_id = ${brand} and created_by = 'test' and idempotency_key in ('day:test', 'day:lose', 'day:ready')`;
  // an earlier case's launched test is taken down, so its budget does not count against the next case
  const launched = (await db()<{ id: string | null }[]>`
    select unnest(array[i.campaign_meta_id, i.adset_meta_id, i.ad_meta_id]) as id from schedule_items i join schedule_batches b on b.id = i.batch_id
    where b.brand_id = ${brand} and b.requested_by = 'agent:cycle'`).map((r) => r.id).filter((x): x is string => !!x);
  await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = any(${launched})`;
  await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = any(${launched})`;
  await db()`update schedule_items set status = 'cancelled' where batch_id in (select id from schedule_batches where brand_id = ${brand} and requested_by = 'agent:cycle')`;
  await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and status = 'testing' and video_id is not null`;
  await resetMeta();
});

afterEach(() => {
  meta.factory = null;
});

// ------------------------------------------------------------------------------------------ the day

describe("a Manila day", () => {
  it("Duet's routines run the day from midnight to 11:30 PM; only the 10 PM cutoff writes, once per action", async () => {
    const m = countMeta();
    const writesSoFar = () => m.writes.length;

    // 00:00 refresh: reads Meta, writes nothing, belongs to today's midnight slot
    const r0 = await routine("00:00", "refresh_data");
    expect(r0).toMatchObject({ slot: at(D, "00:00").toISOString(), partial: false, flagged: [] });
    expect((r0.accounts as Array<{ id: string; status: string }>).find((a) => a.id === acct)?.status).toBe("done");
    expect(m.reads.length).toBeGreaterThan(0);
    expect(writesSoFar()).toBe(0);

    // 06:00 refresh
    expect(await routine("06:00", "refresh_data")).toMatchObject({ slot: at(D, "06:00").toISOString(), partial: false });
    expect(writesSoFar()).toBe(0);

    // 08:00 morning summary (yesterday's figures; nothing ran last night)
    const summary = await routine("08:00", "publish_morning_summary");
    expect(summary.date).toBe(D);
    expect(writesSoFar()).toBe(0);

    // 12:00 refresh, then the noon decision: evidence, then a plan picked only from allowed_moves
    expect(await routine("12:00", "refresh_data")).toMatchObject({ slot: at(D, "12:00").toISOString(), partial: false });
    let launch = "";
    const ev = await noonPlan((e) => {
      const ids = (e.allowedMoves as Array<{ moveId: string }>).map((x) => x.moveId);
      for (const want of [PAUSE_TEST, PAUSE_LOSER, RAISE_READY]) expect(ids).toContain(want);
      launch = launchMoveOf(e);
      return [PAUSE_TEST, PAUSE_LOSER, RAISE_READY, launch];
    });
    expect(ev.account).toMatchObject({ id: acct, currency: "PHP" });
    let [plan] = await plans();
    expect(plan).toMatchObject({ status: "draft", version: 1, adAccountMetaId: acct });
    expect(plan.actions.map((a) => a.moveId).sort()).toEqual([PAUSE_TEST, PAUSE_LOSER, RAISE_READY, launch].sort());
    // the increase is paid for by the pause of the losing ad set
    expect(byMove(plan.actions, RAISE_READY).fundedBy).toEqual([byMove(plan.actions, PAUSE_LOSER).id]);
    expect(writesSoFar()).toBe(0);

    // a 3 PM cutoff call is refused with the reason; nothing runs
    expect(await refused("15:00", "run_cutoff")).toBe("The cutoff opens at 10:00 PM Manila time.");

    // 18:00 refresh: re-checks tonight's plan (nothing changed on Meta) and writes nothing
    expect(await routine("18:00", "refresh_data")).toMatchObject({ slot: at(D, "18:00").toISOString(), partial: false, flagged: [] });
    expect(writesSoFar()).toBe(0);

    // 20:00 publish: review opens until 10 PM, RD gets an in-app alert
    const pub = await routine("20:00", "publish_evening_review");
    // review lasts two full hours from the moment it was published (this call landed a moment after 8 PM), so it closes
    // just after 10 PM; the 10 PM cutoff call waits that moment out rather than skipping the plan
    expect(pub.published).toEqual([expect.objectContaining({ plan_id: plan.id, account: acct, version: 1 })]);
    const closes = new Date(String((pub.published as Array<{ review_closes_at: string }>)[0].review_closes_at));
    expect(closes >= at(D, "22:00") && closes < at(D, "22:01")).toBe(true);
    const [alert] = await db()<{ body: string }[]>`select body from alerts where brand_id = ${brand} and kind = 'cycle_plan' and dedupe_key = ${`cycle_plan:${D}`}`;
    expect(alert.body).toBe("Tonight's plan is ready: 4 actions, runs at 10:00 PM unless you disapprove.");

    // 20:30 RD reviews in the app: approves the funding pause, disapproves pausing the test, says nothing about the rest
    [plan] = await plans();
    await review(byMove(plan.actions, PAUSE_LOSER), "approve");
    await review(byMove(plan.actions, PAUSE_TEST), "disapprove");
    expect(writesSoFar()).toBe(0);

    // 21:59 too early; 22:00 the cutoff runs what RD did not disapprove, inside the standing authorization
    expect(await refused("21:59", "run_cutoff")).toBe("The cutoff opens at 10:00 PM Manila time.");
    const cut = await routine("22:00", "run_cutoff");
    expect(cut).toMatchObject({ slot: at(D, "22:00").toISOString() });
    [plan] = await plans();
    expect(plan.status).toBe("done");
    expect(byMove(plan.actions, PAUSE_LOSER)).toMatchObject({ execStatus: "executed", reviewStatus: "approved" });
    expect(byMove(plan.actions, RAISE_READY)).toMatchObject({ execStatus: "executed", reviewStatus: "pending" });
    expect(byMove(plan.actions, launch)).toMatchObject({ execStatus: "executed", reviewStatus: "pending" });
    expect(byMove(plan.actions, PAUSE_TEST)).toMatchObject({ execStatus: "skipped", skipReason: "You disapproved this" });
    const ran = plan.actions.filter((a) => a.execStatus === "executed");
    expect(ran).toHaveLength(3);
    // order: the pause that funds the increase, then the increase, then the new test
    expect(m.writes.slice(0, 2)).toEqual([`setStatus:${LOSER}`, `setDailyBudget:${READY}`]);
    expectOneWriteEach(m.writes, ran);
    const writesAtCutoff = writesSoFar();
    // the new test is a 1:1:1 launch in the plan's account with the plan's key
    const receipt = byMove(plan.actions, launch).receipt as { test_id: string; campaign: string; adset: string; ad: string };
    expect(receipt.campaign && receipt.adset && receipt.ad).toBeTruthy();
    const [t] = await db()<{ ad_account_meta_id: string; idempotency_key: string }[]>`select ad_account_meta_id, idempotency_key from discovery_tests where id = ${receipt.test_id}`;
    expect(t).toEqual({ ad_account_meta_id: acct, idempotency_key: byMove(plan.actions, launch).idempotencyKey });
    expect(byMove(plan.actions, launch).idempotencyKey).toBe(`plan:${byMove(plan.actions, launch).id}:v1`);

    // a late retry of the cutoff returns the stored result and writes nothing
    expect(await routine("22:40", "run_cutoff")).toEqual(cut);
    expect(writesSoFar()).toBe(writesAtCutoff);

    // 23:00 learning: nothing is due yet (the conversion lag has not passed); no research key, so none queued
    const learn = await routine("23:00", "run_daily_learning");
    expect(learn).toMatchObject({ revisited: 0, researchQueued: 0 });
    expect(writesSoFar()).toBe(writesAtCutoff);

    // 23:30 where the day stands: every routine ran once for its slot, called by Duet; nothing was missed
    await setNow(at(D, "23:30"));
    const status = await rpc(rdReadOnly, "cycle_status");
    const s = status.result!.structuredContent as { live: boolean; missed_slots: unknown[]; runs: Array<{ routine: string; slot: string; caller: string; status: string }>; plans: Array<{ status: string }> };
    expect(s.live).toBe(true);
    expect(s.missed_slots).toEqual([]);
    expect(s.runs.map((r) => [r.routine, new Date(r.slot).toISOString(), r.caller, r.status])).toEqual([
      ["refresh", at(D, "00:00").toISOString(), "duet", "done"],
      ["refresh", at(D, "06:00").toISOString(), "duet", "done"],
      ["morning_summary", at(D, "08:00").toISOString(), "duet", "done"],
      ["plan", at(D, "12:00").toISOString(), "duet", "done"],
      ["refresh", at(D, "12:00").toISOString(), "duet", "done"],
      ["refresh", at(D, "18:00").toISOString(), "duet", "done"],
      ["publish", at(D, "20:00").toISOString(), "duet", "done"],
      ["cutoff", at(D, "22:00").toISOString(), "duet", "done"],
      ["learning", at(D, "23:00").toISOString(), "duet", "done"],
    ]);
    expect(s.plans).toEqual([expect.objectContaining({ status: "done" })]);
    // one Meta write per executed action, for the whole day
    expectOneWriteEach(m.writes, ran);
    // a decision per executed action, to be looked at again after the conversion lag
    const [dec] = await db()<{ n: number }[]>`select count(*)::int as n from autopilot_decisions where brand_id = ${brand} and key like 'cycle:%'`;
    expect(dec.n).toBe(3);
  });

  it("no response: pending actions run at 10 PM", async () => {
    const m = countMeta();
    await noonPlan(() => [PAUSE_TEST, PAUSE_LOSER]);
    await routine("20:00", "publish_evening_review");
    // RD never opens the plan
    await routine("22:00", "run_cutoff");
    const [plan] = await plans();
    expect(plan.actions.map((a) => [a.moveId, a.reviewStatus, a.execStatus]).sort()).toEqual([
      [PAUSE_LOSER, "pending", "executed"], [PAUSE_TEST, "pending", "executed"],
    ]);
    expect([...m.writes].sort()).toEqual([`setStatus:${LOSER}`, `setStatus:${TEST}`]);
    expectOneWriteEach(m.writes, plan.actions);
    const [ev] = await db()<{ n: number }[]>`select count(*)::int as n from plan_review_events where plan_id = ${plan.id}`;
    expect(ev.n).toBe(0);
  });

  it("Duet unavailable: no call all day, so the missed slots are shown and nothing runs", async () => {
    const m = countMeta();
    // RD looks just before midnight: the slots whose windows closed are missed; nothing was invented for them
    await setNow(at(D, "23:59"));
    const late = (await rpc(rdReadOnly, "cycle_status")).result!.structuredContent as { missed_slots: Array<{ routine: string; slot: string }>; runs: unknown[]; plans: unknown[]; live: boolean };
    expect(late.live).toBe(true);
    expect(late.missed_slots.map((x) => [x.routine, x.slot])).toEqual([
      ["refresh", at(D, "00:00").toISOString()], ["refresh", at(D, "06:00").toISOString()], ["morning_summary", at(D, "08:00").toISOString()],
      ["refresh", at(D, "12:00").toISOString()], ["plan", at(D, "12:00").toISOString()],
    ]);
    expect(late.runs).toEqual([]);
    expect(late.plans).toEqual([]);
    // after midnight the evening slots are missed too
    await setNow(at(NEXT, "00:30"));
    const next = (await rpc(rdReadOnly, "cycle_status")).result!.structuredContent as { missed_slots: Array<{ routine: string; slot: string }> };
    expect(next.missed_slots.map((x) => x.routine)).toEqual(["refresh", "morning_summary", "refresh", "plan", "refresh", "publish", "cutoff"]);
    // nothing ran, nothing was planned, Meta was not even read
    expect(await db()`select 1 from cycle_runs where brand_id = ${brand}`).toHaveLength(0);
    expect(await db()`select 1 from daily_plans where brand_id = ${brand}`).toHaveLength(0);
    expect(m.reads).toEqual([]);
    expect(m.writes).toEqual([]);
  });

  it("the midnight boundary: a 23:50 cutoff runs on today's account day, a 00:10 refresh on tomorrow's; the late launch is skipped, not moved", async () => {
    const m = countMeta();
    let launch = "";
    await noonPlan((e) => [PAUSE_TEST, PAUSE_LOSER, RAISE_READY, (launch = launchMoveOf(e))]);
    // published late (9:50 PM), so review lasts until 11:50 PM; the 10 PM call does nothing for it
    await routine("21:50", "publish_evening_review");
    const early = await routine("22:00", "run_cutoff");
    expect((early.plans as Array<{ result: string }>)[0].result).toBe("Review still open until 11:50 PM");
    expect(m.writes).toEqual([]);
    // Duet's retry at 23:50 resumes the same 10 PM slot of today's cycle date
    await routine("23:50", "run_cutoff");
    const [plan] = await plans();
    expect(plan.status).toBe("done");
    expect(plan.actions.map((a) => a.execStatus)).toEqual(["executed", "executed", "executed", "skipped"]);
    expectOneWriteEach(m.writes, plan.actions.filter((a) => a.execStatus === "executed"));
    // the increase the 23:50 cutoff ran: reserved on the account day the cutoff ran in, executed at the cycle's clock
    const increase = byMove(plan.actions, RAISE_READY);
    const [reservation] = await db()<{ account_date: string }[]>`select account_date::text from budget_reservations where proposal_id = ${increase.proposalId}`;
    expect(reservation.account_date).toBe(D);
    const [proposal] = await db()<{ executed_at: Date }[]>`select executed_at from proposals where id = ${increase.proposalId}`;
    expect(Math.abs(proposal.executed_at.getTime() - at(D, "23:50").getTime())).toBeLessThan(5 * 60_000);
    const [cutRun] = await db()<{ slot: Date; status: string }[]>`select slot, status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(cutRun).toEqual({ slot: at(D, "22:00"), status: "done" });
    // the test's reviewed start (10:30 PM) passed before it could be sent: it is skipped, never moved past midnight
    expect(byMove(plan.actions, launch)).toMatchObject({ execStatus: "skipped", skipReason: "Its start time passed before it could be sent" });
    expect(m.writes.some((w) => w.startsWith("createCampaign:"))).toBe(false);

    // 00:10: the refresh belongs to tomorrow's midnight slot and syncs tomorrow's account day; the learning call still
    // belongs to last night's 11 PM slot
    const writes = m.writes.length;
    // the refresh stamps fetched_at on the application clock; rows the setup synced on the real clock are not this refresh's
    const before = at(NEXT, "00:10");
    const ref = await routine("00:10", "refresh_data", {}, NEXT);
    expect(ref).toMatchObject({ slot: at(NEXT, "00:00").toISOString(), partial: false });
    const [day] = await db()<{ max: string }[]>`select max(date)::text as max from insights_daily where brand_id = ${brand} and ad_account_meta_id = ${acct}
      and fetched_at >= ${before} and fetched_at < ${at(NEXT, "01:00")}`;
    expect(day.max).toBe(NEXT);
    await routine("00:10", "run_daily_learning", {}, NEXT);
    const [learnRun] = await db()<{ slot: Date }[]>`select slot from cycle_runs where brand_id = ${brand} and routine = 'learning'`;
    expect(learnRun.slot).toEqual(at(D, "23:00"));
    // yesterday's plan stays done; tomorrow has none yet; the cutoff window of the 1st is closed
    expect((await plans())[0].status).toBe("done");
    expect(await plans(NEXT)).toEqual([]);
    expect(await refused("00:15", "run_cutoff", {}, NEXT)).toBe("The cutoff opens at 10:00 PM Manila time.");
    expect(m.writes.length).toBe(writes);
  });

  it("duplicate scheduler retries: every routine called twice, the writes are unchanged", async () => {
    const m = countMeta();
    const twice = async (hhmm: string, name: string, args: Record<string, unknown> = {}) => {
      const first = await routine(hhmm, name, args);
      const again = await rpc(duet, name, args);
      return { first, again };
    };
    for (const hhmm of ["00:00", "06:00"]) {
      const { first, again } = await twice(hhmm, "refresh_data");
      expect(again.result!.structuredContent).toEqual(first);
    }
    await twice("08:00", "publish_morning_summary");
    const r12 = await twice("12:00", "refresh_data");
    expect(r12.again.result!.structuredContent).toEqual(r12.first);
    let launch = "";
    const ev = await twice("12:05", "get_decision_evidence", { account: acct });
    launch = launchMoveOf(ev.first);
    const args = { account: acct, summary: "Pause what lost money, scale the winner, test one creative.", actions: [PAUSE_TEST, PAUSE_LOSER, RAISE_READY, launch].map((x) => ({ move_id: x })) };
    const sub = await twice("12:10", "submit_plan", args);
    expect(sub.again.result?.isError).toBe(true);
    expect(text(sub.again)).toMatch(/already/i);
    expect(await db()`select 1 from daily_plans where brand_id = ${brand}`).toHaveLength(1);
    await twice("18:00", "refresh_data");
    const pub = await twice("20:00", "publish_evening_review");
    expect(pub.again.result!.structuredContent).toMatchObject({ published: [], note: "Nothing new to publish." });
    expect(m.writes).toEqual([]);

    // the first two 10 PM calls arrive at the same moment, on a plan nothing has been sent for yet (two overlapping
    // deliveries of one routine): a genuine race, in which exactly one call sends each action, once
    await setNow(at(D, "22:00"));
    const [x, y] = await Promise.all([rpc(duet, "run_cutoff"), rpc(duet, "run_cutoff")]);
    expect(x.result?.isError).toBeFalsy();
    expect(y.result?.isError).toBeFalsy();
    const after = [...m.writes];
    const [raced] = await plans();
    expectOneWriteEach(after, raced.actions.filter((a) => a.execStatus === "executed"));
    // then twice in a row: the stored result, and nothing more is sent; the data is fresh now, so nothing is synced again
    const listed = m.reads.filter((r) => r.startsWith("listObjects:")).length;
    const cut = await twice("22:01", "run_cutoff");
    expect(cut.again.result!.structuredContent).toEqual(cut.first);
    expect(m.writes).toEqual(after);
    expect(m.reads.filter((r) => r.startsWith("listObjects:")).length).toBe(listed);
    const learn = await twice("23:00", "run_daily_learning");
    expect(learn.again.result!.structuredContent).toEqual(learn.first);

    const [plan] = await plans();
    const ran = plan.actions.filter((a) => a.execStatus === "executed");
    expect(ran.map((a) => a.moveId).sort()).toEqual([PAUSE_TEST, PAUSE_LOSER, RAISE_READY, launch].sort());
    expectOneWriteEach(m.writes, ran);
    // one run per (routine, slot), however often Duet called
    const runs = await db()<{ routine: string; n: number }[]>`select routine, count(*)::int as n from cycle_runs where brand_id = ${brand} group by routine order by routine`;
    expect(runs).toEqual([
      { routine: "cutoff", n: 1 }, { routine: "learning", n: 1 }, { routine: "morning_summary", n: 1 }, { routine: "plan", n: 1 }, { routine: "publish", n: 1 }, { routine: "refresh", n: 4 },
    ]);
  });

  it("a chat budget command during the cutoff waits for the cycle lock, invalidates nothing already sent, and sees the new budget", async () => {
    await noonPlan(() => [PAUSE_LOSER, RAISE_READY]);
    await routine("20:00", "publish_evening_review");
    const [published] = await plans();
    const raised = BigInt(String((byMove(published.actions, RAISE_READY).proposed as { dailyBudgetMinor: string }).dailyBudgetMinor));
    expect(raised).toBeGreaterThan(PHP(300));

    // RD asks the floating chat (answered by the Claude CLI on the Mac) to set the ready ad set to PHP 500 a day
    process.env.CHAT_PROVIDER = "mac_cli";
    resetEnvCache();
    await db()`delete from worker_heartbeats`;
    await db()`insert into worker_heartbeats (worker_id, environment, host, pid, started_at, last_seen_at) values ('mac-day', 'demo', 'mac', 1, now(), now())`;
    setClaudeCliExec(async () => ({ code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false,
      result: JSON.stringify({ reply: "Setting it to PHP 500 a day needs your Confirm.", question: null, actions: [{ type: "set_budget", level: "adset", metaId: READY, dailyBudget: "500" }] }) }) }));
    let chatActionId: string;
    try {
      await setNow(at(D, "21:58"));
      const t = await ask(brand, owner, { threadId: null, clientId: "day-chat-0001-xxxx", text: "Set the ready test to PHP 500 a day", context: { account: acct } });
      await drain(undefined, 5, ["chat_turn"]);
      const [ca] = await db()<{ id: string; status: string }[]>`select id, status from chat_actions where message_id = ${t.messageId} and kind = 'set_budget'`;
      expect(ca.status).toBe("needs_confirmation");
      chatActionId = ca.id;
    } finally {
      setClaudeCliExec(null);
      delete process.env.CHAT_PROVIDER;
      resetEnvCache();
    }

    // A third connection holds the plan row once the increase is on Meta, so the cutoff stops inside its closing
    // step while it holds the cycle lock. RD's Confirm arrives right then, on its own connection and transaction.
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let holder: Promise<unknown> | null = null;
    const m = countMeta((adapter) => new Proxy(adapter, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop !== "setDailyBudget" || typeof v !== "function") return v;
        return async (...a: unknown[]) => {
          const out = await v.apply(target, a);
          if (a[1] === READY && !holder) {
            let locked!: () => void;
            const isLocked = new Promise<void>((r) => (locked = r));
            holder = db().begin(async (tx) => {
              await tx`select id from daily_plans where id = ${published.id} for no key update`;
              locked();
              await hold;
            });
            await isLocked;
          }
          return out;
        };
      },
    }));

    await setNow(at(D, "22:00"));
    const cutoff = rpc(duet, "run_cutoff");
    const waiting = async (sql: string) => (await db().unsafe<{ n: number }[]>(sql))[0].n > 0;
    await until("the cutoff to wait inside its closing step, holding the cycle lock", () => waiting(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event <> 'advisory' and query ilike '%update daily_plans set status = ''done''%'`));
    const [held] = await db()<{ n: number }[]>`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid()`;
    expect(held.n).toBeGreaterThan(0);
    const confirm = confirmAction(brand, owner, chatActionId!);
    await until("RD's Confirm to wait for the cycle lock", () => waiting(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`));
    release();
    const [cut, done] = await Promise.all([cutoff, confirm]);
    await holder;
    expect(cut.result?.isError).toBeFalsy();

    // the cutoff's actions ran and stay as they were: the manual change invalidated nothing already sent
    const [plan] = await plans();
    expect(plan.actions.map((a) => [a.moveId, a.reviewStatus, a.execStatus]).sort()).toEqual([[RAISE_READY, "pending", "executed"], [PAUSE_LOSER, "pending", "executed"]].sort());
    expect(plan.status).toBe("done");
    // the chat's own proposal was made against the budget the cutoff had just set
    expect(done.status).toBe("queued");
    const proposalId = (done.receipt as { proposal: string }).proposal;
    const [p] = await db()<{ params: { new_daily_budget_minor: string }; spend_at_risk_minor: bigint }[]>`select params, spend_at_risk_minor from proposals where id = ${proposalId}`;
    expect(p.params.new_daily_budget_minor).toBe(PHP(500).toString());
    expect(BigInt(p.spend_at_risk_minor)).toBe(PHP(500) - raised);
    // it then runs through the same executor: its inputs still match, so it writes once, from the new budget
    await drain(undefined, 5, ["execute_proposal"]);
    const [after] = await db()<{ status: string }[]>`select status from proposals where id = ${proposalId}`;
    expect(after.status).toBe("executed");
    const [o] = await db()<{ daily_budget_minor: bigint }[]>`select daily_budget_minor from meta_objects where meta_id = ${READY}`;
    expect(BigInt(o.daily_budget_minor)).toBe(PHP(500));
    expect(m.writes).toEqual([`setStatus:${LOSER}`, `setDailyBudget:${READY}`, `setAdSetSchedule:${READY}`, `setDailyBudget:${READY}`]);
  });

  it("the 6 PM refresh flags tonight's draft plan when an ad set changed in Ads Manager; the 10 PM run skips it", async () => {
    await noonPlan(() => [PAUSE_LOSER, RAISE_READY]);
    // RD raises READY by hand in Ads Manager in the afternoon
    await setNow(at(D, "15:00"));
    await new DemoAdapter().setDailyBudget("adset", READY, PHP(350));
    const m = countMeta();
    const r = await routine("18:00", "refresh_data");
    let [plan] = await plans();
    expect(plan.status).toBe("draft");
    expect(r.flagged).toEqual([{ actionId: byMove(plan.actions, RAISE_READY).id, reason: "Changed on Meta since the plan was made" }]);
    expect(m.writes).toEqual([]);
    await routine("20:00", "publish_evening_review");
    [plan] = await plans();
    expect(byMove(plan.actions, RAISE_READY)).toMatchObject({ reviewStatus: "invalidated", invalidReason: "Changed on Meta since the plan was made" });
    expect(byMove(plan.actions, PAUSE_LOSER).reviewStatus).toBe("pending");
    await routine("22:01", "run_cutoff");
    // only the untouched pause ran; RD's own budget stays
    expect(m.writes).toEqual([`setStatus:${LOSER}`]);
    const [o] = await db()<{ daily_budget_minor: bigint }[]>`select daily_budget_minor from meta_objects where meta_id = ${READY}`;
    expect(BigInt(o.daily_budget_minor)).toBe(PHP(350));
  });

  it("the 6 PM refresh can't launch a test, even with tonight's plan holding one", async () => {
    const m = countMeta();
    let launch = "";
    await noonPlan((e) => [(launch = launchMoveOf(e))]);
    const tests = async () => (await db()<{ n: number }[]>`select count(*)::int as n from discovery_tests where brand_id = ${brand} and created_by = 'agent:cycle' and state <> 'cancelled'`)[0].n;
    const batches = async () => (await db()<{ n: number }[]>`select count(*)::int as n from schedule_batches where brand_id = ${brand}`)[0].n;
    const before = await tests();
    const batchesBefore = await batches();
    const r = await routine("18:00", "refresh_data");
    expect(r).toMatchObject({ slot: at(D, "18:00").toISOString(), partial: false });
    // the housekeeping it queued runs too (as the Mac would) and still launches nothing
    await drain(undefined, 10);
    expect(await refused("18:05", "run_cutoff")).toBe("The cutoff opens at 10:00 PM Manila time.");
    expect(m.reads.length).toBeGreaterThan(0);
    expect(m.writes).toEqual([]);
    expect(await tests()).toBe(before);
    const [plan] = await plans();
    expect(byMove(plan.actions, launch)).toMatchObject({ execStatus: "not_dispatched", reviewStatus: "pending" });
    expect(await batches()).toBe(batchesBefore);
  });
});

describe("several Manila days", () => {
  // never seeds a discovery test: the launched test exists only because Duet's routines made it
  it("an eligible creative is launched and followed with no seeded test row", async () => {
    countMeta();
    // the finished test was already switched off on Meta (this is the file's last case, so nothing after it relies on it being on; a case added below starts from resetMeta, which turns it back on), so the account has room for a new test
    await DemoAdapter.humanEdit(db(), TEST, { status: "PAUSED" });
    // day 1: the refreshes, a noon plan with only the new test, the evening review and the 10 PM cutoff
    for (const hhmm of ["00:00", "06:00", "12:00"]) await routine(hhmm, "refresh_data");
    let launch = "";
    await noonPlan((e) => [(launch = launchMoveOf(e))]);
    await routine("18:00", "refresh_data");
    await routine("20:00", "publish_evening_review");
    await routine("22:00", "run_cutoff");
    const [plan] = await plans();
    expect(plan.actions.map((a) => a.moveId)).toEqual([launch]);
    const a = byMove(plan.actions, launch);
    expect(a).toMatchObject({ execStatus: "executed", skipReason: null });
    const receipt = a.receipt as { test_id: string; adset: string };
    expect(receipt.adset).toBeTruthy();

    // day 2: the night and morning refreshes follow the test up
    await routine("00:00", "refresh_data", {}, NEXT);
    await routine("06:00", "refresh_data", {}, NEXT);
    const [t] = await db()<{ state: string; adset_meta_id: string | null; started_at: Date | null }[]>`
      select state, adset_meta_id, started_at from discovery_tests where created_by = 'agent:cycle' and id = ${receipt.test_id}`;
    expect({ state: t.state, linked: t.adset_meta_id !== null, started: t.started_at !== null }).toEqual({ state: "testing", linked: true, started: true });
  });

  // Part 2 final I1: a five-day PHP 300 test with a PHP 1,200 maximum. The pause point is checked at the noon plan and the pause
  // runs at 10 PM, so the test can pass its pause point by more than a day's spend; this bounds by how much, in the
  // simulated Meta (docs/daily-cycle.md gives the range observed). The owner's
  // "Purchases needed to scale" is raised for the run (and put back), so the creative is never judged ready or a loser: the
  // only pause is the one for its maximum.
  it("a five-day PHP 300 test with a PHP 1,200 maximum is paused at the first 10 PM run after the noon that sees PHP 1,200 spent", async () => {
    countMeta();
    const [{ min_purchases: minBefore }] = await db()<{ min_purchases: number }[]>`select min_purchases from autopilot_settings where brand_id = ${brand}`;
    await setNow(at(PREV, "23:40"));
    await sys((tx) => saveSettings(tx, brand, { minPurchases: 50 }, `user:${owner.id}`));
    for (const id of [TEST, LOSER, READY]) await DemoAdapter.humanEdit(db(), id, { status: "PAUSED" });
    try {
      let adset = "";
      let testId = "";
      let pausedOn = "";
      let spentAtNoon = 0n;
      let noonBefore = 0n; // the spend the noon plan saw the day before the pause was offered
      let offeredOn = "";
      for (let n = 0; !pausedOn; n++) {
        expect(n, "paused within its five days and one more").toBeLessThan(7);
        const date = day(n);
        for (const hhmm of ["00:00", "06:00", "12:00"]) { await db()`delete from meta_calls`; await routine(hhmm, "refresh_data", {}, date); }
        const ev = await routine("12:05", "get_decision_evidence", { account: acct }, date);
        const moves = ev.allowedMoves as Array<{ moveId: string; kind: string; metaId: string | null }>;
        const pick = n === 0 ? [launchMoveOf(ev)] : moves.filter((x) => x.kind === "pause" && x.metaId === adset).map((x) => x.moveId);
        if (n > 0) {
          const line = (ev.tests as Array<{ adsetMetaId: string | null; spendMinor: string }>).find((x) => x.adsetMetaId === adset);
          const seen = BigInt(line?.spendMinor ?? 0);
          if (pick.length && !offeredOn) { offeredOn = date; spentAtNoon = seen; } else if (!offeredOn) noonBefore = seen;
        }
        await routine("12:10", "submit_plan", { account: acct, summary: "Follow the test.", actions: pick.map((x) => ({ move_id: x })) }, date);
        await db()`delete from meta_calls`;
        await routine("18:00", "refresh_data", {}, date);
        await routine("20:00", "publish_evening_review", {}, date);
        await routine("22:00", "run_cutoff", {}, date);
        const [plan] = await plans(date);
        const done = plan ? plan.actions.filter((a) => a.execStatus === "executed") : [];
        if (n === 0) {
          const r = done[0].receipt as { test_id: string; adset: string; ad: string };
          ({ test_id: testId, adset } = r);
          // it sells within the cost per purchase limit, so neither a win nor a loss ends it early
          await DemoAdapter.setAdProfile(db(), r.ad, { cpmMinor: 10_000, ctrBp: 200, lpvRateBp: 10_000, purchaseRateBp: 650, purchaseValueMinor: 60_000 });
        } else if (done.some((a) => a.kind === "pause" && a.metaId === adset)) pausedOn = date;
      }
      // the whole spend, read once the days have been fetched after the pause
      await db()`delete from meta_calls`;
      await routine("00:00", "refresh_data", {}, addDaysLocal(pausedOn, 1));
      await db()`delete from meta_calls`;
      await routine("06:00", "refresh_data", {}, addDaysLocal(pausedOn, 1));
      const [{ spent }] = await db()<{ spent: bigint }[]>`select coalesce(sum(spend_minor), 0)::bigint as spent from insights_daily where level = 'adset' and object_meta_id = ${adset}`;
      const [tt] = await db()<{ state: string; max_spend_minor: bigint; daily_budget_minor: bigint; started_at: Date }[]>`select state, max_spend_minor, daily_budget_minor, started_at from discovery_tests where id = ${testId}`;
      expect([tt.max_spend_minor, tt.daily_budget_minor]).toEqual([PHP(1200), PHP(300)]);
      // Only bounds that hold in every run: the simulated delivery depends on the ad ids a run produces, so the exact
      // figures change with run order (this case alone vs the whole file) and are never pinned. The docs give the
      // range observed (about PHP 1,240 to 1,340 at that noon, about PHP 1,530 to 1,620 in all).
      // the pause was offered at the first noon that saw the pause point reached (the noon before saw less), and ran that night
      expect(offeredOn).toBe(pausedOn);
      expect(noonBefore).toBeLessThan(PHP(1200));
      // at that noon: at least the pause point, below the planned spend plus one day's amount
      expect(spentAtNoon).toBeGreaterThanOrEqual(PHP(1200));
      expect(spentAtNoon).toBeLessThan(BigInt(tt.daily_budget_minor) * 5n + BigInt(tt.daily_budget_minor));
      // after the 10 PM pause: above the pause point, never more than the pause point plus two days at the daily amount
      expect(BigInt(spent)).toBeGreaterThanOrEqual(spentAtNoon);
      expect(BigInt(spent)).toBeGreaterThan(PHP(1200));
      expect(BigInt(spent)).toBeLessThanOrEqual(PHP(1200) + 2n * BigInt(tt.daily_budget_minor));
    } finally {
      await sys((tx) => saveSettings(tx, brand, { minPurchases: minBefore }, `user:${owner.id}`));
    }
  });

  // Many simulated days, every routine of every day called twice through the connector, nobody reviewing. Never seeds a
  // discovery test, a test state or an increase record: everything below exists because Duet's routines made it. It changes
  // the owner's limits (step, lag, per-change cap) and keeps them, so it stays the file's last case. The reversal branch is
  // not driven here: tests/47 "a reversal that runs restores the last verified amount…" pins it.
  it("a published Facebook post wins its test slot, then goes from launch to delivery, judgment, promotion, a measured hold and a final stop, with no seeded test row and no operator input", async () => {
    // the owner's published Page post is the creative: Posts switched on in the owner's settings, the Page read by the library
    // refresh through its own jobs (simulated Meta). Through the connector (as Duet calls it): every routine of every day
    // (refresh, summary, noon evidence and plan, publish, cutoff, learning). Through the library's own jobs and functions, not
    // the connector: the Page read (startLibrarySync and its queued jobs) and the candidate refresh.
    await setNow(at(PREV, "23:30"));
    await DemoAdapter.seedOrganicFixture(db());
    await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts"] }, `user:${owner.id}`));
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    await drain(undefined, 200, ORGANIC_KINDS);
    await sys((tx) => refreshCandidates(tx, brand));
    const POST = "demo_page_rd_pub_3"; // the fixture's newest published video (posted a day ago)
    const postKey = `post:${POST}:${ids.offers.masterclass}`;
    // F21: the post competes with the other published posts on its own standing: no organic numbers yet, so it goes by the
    // exploration route at the base rank of a reused post. The candidates on the ranked route (the file's prepared Drive
    // creatives at 90, and a dark post, which has no organic numbers to explore with) take the ranked slot by design and belong
    // to other cases: only they are set aside for this one (fixture data). The other published posts on the exploration route
    // stay in, and the post wins the exploration slot against them because the route takes the newest published post first
    // (exploreOrder): the fixture publishes it a day ago, the others 8 and 12 days ago
    const [cand] = await db()<{ status: string; rank: number; organic: { standing?: { route?: string } } | null }[]>`
      select status, rank::float as rank, organic from discovery_candidates where brand_id = ${brand} and key = ${postKey}`;
    expect(cand).toMatchObject({ status: "eligible", rank: 55 });
    expect(cand.organic?.standing?.route).toBe("explore");
    expect((await db()<{ n: number }[]>`select count(*)::int as n from discovery_candidates where brand_id = ${brand} and source = 'post' and status = 'eligible' and key <> ${postKey}`)[0].n).toBeGreaterThan(0);
    await db()`update discovery_candidates set status = 'excluded', blocked_reason = 'Set aside for this case' where brand_id = ${brand} and status = 'eligible'
      and coalesce(organic->'standing'->>'route', 'ranked') <> 'explore'`;
    const m = countMeta();
    responses.length = 0;
    const before = new Set((await db()<{ id: string }[]>`select id from discovery_tests where brand_id = ${brand}`).map((r) => r.id));

    // the owner's limits for this run, saved through their own settings path: a 50% step, the brand's per-change cap to match,
    // a 72-hour lag, 3 purchases, no reverse; and PHP 600 per test. A review needs PHP 400 of extra spend over its 3 days: a 50%
    // step on PHP 600 adds PHP 900 a budget (about PHP 837 delivered, never under PHP 418 with the simulator's day-to-day
    // noise), where one on PHP 300 adds PHP 450 (about PHP 418, and below PHP 400 on unlucky days)
    await setNow(at(PREV, "23:40"));
    await sys((tx) => saveSettings(tx, brand, { conversionLagHours: 72, minPurchases: 3, allowReverse: false }, `user:${owner.id}`));
    await measurableStep(brand, owner, 50);
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), testDailyMinor: PHP(600) }, owner));
    const [auth] = await db()<{ expires_at: Date }[]>`select expires_at from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    // the file's seeded ad sets were switched off in Ads Manager: this run neither uses nor needs them
    for (const id of [TEST, LOSER, READY]) await DemoAdapter.humanEdit(db(), id, { status: "PAUSED" });
    // a Meta token stored on the account's connection, as a real connection has one (the simulated adapter never sends it):
    // neither it nor its stored ciphertext may ever come back in a connector response
    const metaToken = `EAAfake${randomBytes(24).toString("hex")}`;
    const sealed = encryptSecret(metaToken);
    await db()`update meta_connections set token_ciphertext = ${sealed.ciphertext}, token_key_version = ${sealed.keyVersion}
      where id = (select connection_id from meta_assets where kind = 'ad_account' and meta_id = ${acct})`;
    bearers.push(metaToken, sealed.ciphertext);

    const ran: PlanActionRow[] = [];
    /** The writes each night's cutoff made (each night checked against that night's executed actions). */
    const cutoffWrites: string[] = [];
    const offeredIncreases: Array<{ date: string; moveId: string }> = [];
    const plannedIncreases: Array<{ date: string; moveId: string }> = [];
    let adset = "";
    let ad = "";
    let testId = "";
    const ours = <M extends { kind: string; metaId?: string | null }>(moves: M[], kind: string) => moves.filter((x) => x.kind === kind && x.metaId === adset);

    /** One Duet call and its duplicate; only the 10 PM cutoff may write to Meta. */
    async function twice(date: string, hhmm: string, name: string, args: Record<string, unknown> = {}) {
      // Meta's hourly call budget (src/meta/guard.ts) counts calls on the wall clock, which barely moves here: each slot on the
      // hour comes at least an hour after the last one's calls, so it starts with the budget unused, as it would in Manila
      if (hhmm.endsWith(":00")) await db()`delete from meta_calls`;
      const w = m.writes.length;
      const first = await routine(hhmm, name, args, date);
      const again = await rpc(duet, name, args);
      if (name === "submit_plan") expect(text(again)).toMatch(/already/i);
      else expect(again.result?.isError, `${name} again at ${date} ${hhmm}: ${text(again)}`).toBeFalsy();
      if (name !== "run_cutoff") expect(m.writes.length, `${name} at ${date} ${hhmm} wrote to Meta`).toBe(w);
      return first;
    }
    const test = async () => (await db()<{ state: string; adset_meta_id: string | null; ad_meta_id: string | null; started_at: Date | null; created_by: string }[]>`
      select state, adset_meta_id, ad_meta_id, started_at, created_by from discovery_tests where id = ${testId}`)[0];
    const records = () => db()<{ id: string; kind: string; status: string; previous_budget_minor: bigint; new_budget_minor: bigint; baseline_purchases: number; review_due_at: Date; assessment: Record<string, unknown> | null }[]>`
      select id, kind, status, previous_budget_minor, new_budget_minor, baseline_purchases, review_due_at, assessment from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${adset}`;

    /**
     * One Manila day: every routine at its slot, twice. `pick` chooses Duet's moves from the noon evidence; `afterMidnight` runs
     * right after the 00:00 refresh (the moment a stage is checked). Returns the evidence, the summary and the day's executed actions.
     */
    async function runDay(date: string, pick: (ev: Record<string, unknown>) => string[], afterMidnight?: (date: string) => Promise<void>) {
      await twice(date, "00:00", "refresh_data");
      await afterMidnight?.(date);
      await twice(date, "06:00", "refresh_data");
      const summary = await twice(date, "08:00", "publish_morning_summary");
      await twice(date, "12:00", "refresh_data");
      await twice(date, "12:01", "cycle_status");
      const ev = await twice(date, "12:05", "get_decision_evidence", { account: acct });
      const moves = ev.allowedMoves as Array<{ moveId: string; kind: string; metaId: string | null; metrics: Record<string, unknown>; proposed: Record<string, unknown> }>;
      for (const x of ours(moves, "budget_increase")) offeredIncreases.push({ date, moveId: x.moveId });
      const chosen = pick(ev);
      await twice(date, "12:10", "submit_plan", { account: acct, summary: "Follow the test.", actions: chosen.map((x) => ({ move_id: x })) });
      await twice(date, "18:00", "refresh_data");
      await twice(date, "20:00", "publish_evening_review");
      const w = m.writes.length;
      await twice(date, "22:00", "run_cutoff");
      const [plan] = await plans(date);
      const done = plan ? plan.actions.filter((a) => a.execStatus === "executed") : [];
      for (const a of plan?.actions ?? []) if (a.kind === "budget_increase") plannedIncreases.push({ date, moveId: a.moveId! });
      // the day's writes are exactly the executed actions' writes
      expectOneWriteEach(m.writes.slice(w), done);
      cutoffWrites.push(...m.writes.slice(w));
      ran.push(...done);
      await twice(date, "23:00", "run_daily_learning");
      return { ev, moves, summary, done };
    }

    // ---------------------------------------------------------------- day 1: the launch
    let n = 0;
    const d1 = await runDay(day(n), (ev) => {
      const offeredLaunches = (ev.allowedMoves as Array<{ moveId: string; kind: string }>).filter((x) => x.kind === "launch_test").map((x) => x.moveId);
      expect(offeredLaunches).toEqual([`launch_test:${postKey}`]);
      return offeredLaunches;
    });
    expect(d1.done.map((a) => a.kind)).toEqual(["launch_test"]);
    expect(d1.done[0].candidateKey).toBe(postKey);
    const receipt = d1.done[0].receipt as { test_id: string; campaign: string; adset: string; ad: string };
    testId = receipt.test_id;
    adset = receipt.adset;
    ad = receipt.ad;
    let t = await test();
    expect(t).toMatchObject({ state: "scheduled", adset_meta_id: adset, ad_meta_id: ad, created_by: "agent:cycle" });
    // the ad is that post, by its id, and nothing else: no upload
    const [src] = await db()<{ source: string; source_ref: string; candidate_key: string }[]>`select t.source, t.source_ref, c.key as candidate_key from discovery_tests t
      join discovery_candidates c on c.id = t.candidate_id where t.id = ${testId}`;
    expect(src).toEqual({ source: "post", source_ref: POST, candidate_key: postKey });
    const [item] = await db()<{ source_post_id: string | null; video_id: string | null }[]>`select i.source_post_id, i.video_id from schedule_items i join discovery_tests t on t.schedule_item_id = i.id where t.id = ${testId}`;
    expect(item).toEqual({ source_post_id: POST, video_id: null });
    expect(m.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    // the creative sells: 6 purchases a day at PHP 600
    await DemoAdapter.setAdProfile(db(), ad, { cpmMinor: 10_000, ctrBp: 200, lpvRateBp: 10_000, purchaseRateBp: 650, purchaseValueMinor: 60_000 });

    // ---------------------------------------------------------------- day 2: delivery
    n++;
    await runDay(day(n), () => []);
    t = await test();
    const [o] = await db()<{ start_time: Date }[]>`select start_time from meta_objects where meta_id = ${adset}`;
    expect(t.state).toBe("testing");
    expect(t.started_at).toEqual(o.start_time);

    // ---------------------------------------------------------------- day 3 on: judged, then promoted
    let promoted: PlanActionRow | null = null;
    let readyOn = "";
    let offered: { moveId: string; metrics: Record<string, unknown>; proposed: Record<string, unknown> } | undefined;
    while (!promoted) {
      n++;
      expect(n, "the promotion is offered within two weeks").toBeLessThan(14);
      const r = await runDay(day(n), (ev) => {
        offered = ours(ev.allowedMoves as Array<{ moveId: string; kind: string; metaId: string | null; metrics: Record<string, unknown>; proposed: Record<string, unknown> }>, "budget_increase")[0];
        return offered ? [offered.moveId] : [];
      }, async (date) => {
        const tt = await test();
        const hours = (at(date, "00:00").getTime() - tt.started_at!.getTime()) / 3_600_000;
        // judged ready only once the 72-hour lag has passed since delivery started; testing until then
        if (!readyOn && tt.state === "ready_to_scale") readyOn = date;
        expect(tt.state, `${date}, ${hours} h after the start`).toBe(readyOn ? "ready_to_scale" : "testing");
        if (readyOn === date) expect(hours).toBeGreaterThanOrEqual(72);
        else if (!readyOn) expect(hours).toBeLessThan(72);
      });
      promoted = r.done.find((a) => a.kind === "budget_increase") ?? null;
      // the first noon with three full matured days offers it; it runs that night
      expect(!!offered, `${day(n)}: an increase is offered exactly when it runs`).toBe(!!promoted);
    }
    expect(readyOn).toBeTruthy();
    expect(offered!.metrics).toMatchObject({ rule: "promote", baseline: { days: 3 } });
    // about 6 a day (the simulator's day-to-day noise moves the exact count)
    const baselinePurchases = (offered!.metrics.baseline as { purchases: number }).purchases;
    expect(baselinePurchases).toBeGreaterThanOrEqual(15);
    expect(offered!.proposed).toMatchObject({ endTime: auth.expires_at.toISOString() });
    // the baseline is the three days after the start day, and the promotion comes at the first noon after they matured (72 h)
    const startDay = localDate("Asia/Manila", t.started_at!);
    expect(offered!.metrics.baseline).toMatchObject({ from: addDaysLocal(startDay, 1), to: addDaysLocal(startDay, 3) });
    const promoDay = day(n);
    expect(promoDay).toBe(addDaysLocal(startDay, 6));
    t = await test();
    expect(t.state).toBe("scaling");
    expect(promoted.evidence).toMatchObject({ rule: "promote", baseline: { days: 3 } });
    expect(promoted.proposed).toMatchObject({ endTime: auth.expires_at.toISOString() });
    const [after] = await db()<{ end_time: Date; daily_budget_minor: bigint }[]>`select end_time, daily_budget_minor from meta_objects where meta_id = ${adset}`;
    expect(after.end_time).toEqual(auth.expires_at);
    let [rec] = await records();
    expect(rec).toMatchObject({ kind: "promotion", previous_budget_minor: PHP(600), new_budget_minor: PHP(900), status: "unresolved", baseline_purchases: baselinePurchases });
    expect(await records()).toHaveLength(1);

    // ---------------------------------------------------------------- the day after: the raise does not pay
    // about 2.8 purchases a day at PHP 900, fewer than the 6 a day at PHP 600: no lift
    await DemoAdapter.setAdProfile(db(), ad, { purchaseRateBp: 200 });
    const dueAt = rec.review_due_at;
    let heldOn = "";
    while (!heldOn) {
      n++;
      expect(n, "the review is due within a week of the promotion").toBeLessThan(30);
      await runDay(day(n), () => [], async (date) => {
        [rec] = await records();
        if (at(date, "00:00") < dueAt) { expect(rec.status, `${date}: still measured`).toBe("unresolved"); return; }
        // the first refresh past the due time reviews it
        expect(rec.status).toBe("held");
        expect(rec.assessment).toMatchObject({ verdict: "no_further_increase", marginalCpp: null });
        heldOn = date;
      });
    }
    // no increase between the promotion and the review: neither offered nor planned
    expect(offeredIncreases.filter((x) => x.date > promoDay)).toEqual([]);
    expect(plannedIncreases.filter((x) => x.date > promoDay)).toEqual([]);
    // that night's learning labelled the promotion's decision by its record
    const [dec] = await db()<{ outcome_label: string | null }[]>`select outcome_label from autopilot_decisions where brand_id = ${brand} and key = ${`cycle:${promoted.id}`}`;
    expect(dec.outcome_label).toBe("contradicted");

    // ---------------------------------------------------------------- then: it stops selling, and is paused
    await DemoAdapter.setAdProfile(db(), ad, { purchaseRateBp: 0 });
    let paused: PlanActionRow | null = null;
    let first = true;
    while (!paused) {
      n++;
      expect(n, "the loss pause is offered within a week").toBeLessThan(40);
      const r = await runDay(day(n), (ev) => ours(ev.allowedMoves as Array<{ moveId: string; kind: string; metaId: string | null }>, "pause").map((x) => x.moveId));
      if (first) {
        // the morning after the review: the summary shows the one stored verdict
        const inc = (r.summary.increases as Array<{ adsetMetaId: string; verdict: string | null; marginalCpp: string | null }>);
        expect(inc[0]).toMatchObject({ adsetMetaId: adset, verdict: "no_further_increase", marginalCpp: null });
        first = false;
      }
      paused = r.done.find((a) => a.kind === "pause" && a.metaId === adset) ?? null;
    }
    expect(paused.evidence).toMatchObject({ rule: "scaling_loss" });
    n++;
    await twice(day(n), "00:00", "refresh_data");
    expect((await test()).state).toBe("stopped");

    // ---------------------------------------------------------------- over the whole run
    // no increase on this ad set was offered or planned after the promotion
    expect(offeredIncreases.filter((x) => x.date > promoDay)).toEqual([]);
    expect(plannedIncreases.filter((x) => x.date > promoDay)).toEqual([]);
    // one test, created by the cycle; no other test was created by anyone
    const made = (await db()<{ id: string; created_by: string }[]>`select id, created_by from discovery_tests where brand_id = ${brand}`).filter((x) => !before.has(x.id));
    expect(made).toEqual([{ id: testId, created_by: "agent:cycle" }]);
    // every Meta write of the run belongs to one executed action of a cycle plan, each sent once: the launch, the promotion, the pause
    expect(ran.map((a) => a.kind)).toEqual(["launch_test", "budget_increase", "pause"]);
    expect(m.writes).toEqual(cutoffWrites);
    expect(m.writes.slice(-3)).toEqual([`setDailyBudget:${adset}`, `setAdSetSchedule:${adset}`, `setStatus:${adset}`]);
    for (const a of ran) {
      const [p] = await db()<{ proposed_by: string; status: string }[]>`select proposed_by, status from proposals where id = ${a.proposalId}`;
      expect(p, `${a.kind}: an executed cycle proposal`).toEqual({ proposed_by: "agent:cycle", status: "executed" });
    }
    // no write touched an object outside what the brand manages: every changed object's campaign is managed
    for (const w of m.writes.filter((x) => x.startsWith("set"))) {
      const id = w.slice(w.indexOf(":") + 1);
      const [o] = await db()<{ management: string }[]>`select c.management from meta_objects o join meta_objects c on c.meta_id = o.campaign_meta_id and c.level = 'campaign'
        where o.brand_id = ${brand} and o.meta_id = ${id}`;
      expect(o?.management, `${w}: managed`).toBe("managed");
    }
    // and every create went to the authorized account, and everything it made sits under a campaign the brand manages
    const creates = m.writes.filter((x) => x.startsWith("create"));
    expect(creates.length).toBeGreaterThan(0);
    for (const w of creates) expect(w.slice(w.indexOf(":") + 1), `${w}: the authorized account`).toBe(acct);
    const createdObjects = await db()<{ meta_id: string; level: string; management: string | null }[]>`
      select s.meta_id, o.level, c.management from launch_steps s join schedule_batches b on b.launch_id = s.launch_id
        left join meta_objects o on o.meta_id = s.meta_id left join meta_objects c on c.meta_id = o.campaign_meta_id and c.level = 'campaign'
      where b.brand_id = ${brand} and b.requested_by = 'agent:cycle' and s.meta_id is not null
        and (s.step_key in ('campaign', 'adset') or s.step_key like 'adset:%' or s.step_key like 'ad:%')`;
    expect(createdObjects.length).toBeGreaterThanOrEqual(3);
    for (const o of createdObjects) expect(o.management, `${o.level} ${o.meta_id}: under a managed campaign`).toBe("managed");
    // the one increase ran inside the standing authorization, at most the 50% step, with no record before it (nothing failed
    // or unmeasured yet); after its review held it, nothing raised this ad set again
    const [grant] = await db()<{ actions: string[]; created_at: Date; expires_at: Date }[]>`select actions, created_at, expires_at from cycle_authorizations
      where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
    const [ex] = await db()<{ executed_at: Date }[]>`select executed_at from proposals where id = ${promoted.proposalId}`;
    expect(grant.actions).toContain("budget_increase");
    expect(ex.executed_at > grant.created_at && ex.executed_at < grant.expires_at).toBe(true);
    const step = BigInt(String(promoted.proposed!.dailyBudgetMinor)) - BigInt(String(promoted.previous!.dailyBudgetMinor));
    expect(step).toBe(PHP(300));
    const recs = await records();
    expect(recs.map((x) => [x.status, x.new_budget_minor])).toEqual([["held", PHP(900)]]);
    const [raises] = await db()<{ n: number }[]>`select count(*)::int as n from proposals where brand_id = ${brand} and target_meta_id = ${adset} and action = 'change_budget' and status = 'executed'`;
    expect(raises.n).toBe(1);
    // nothing Duet received carried a token or secret: not its own bearer tokens, not a Meta token, not an app secret
    const secrets = [...bearers, ...Object.entries(process.env).filter(([k, v]) => /SECRET|TOKEN|KEY|PASSWORD/i.test(k) && v && v.length >= 8).map(([, v]) => v!)];
    const all = responses.join("\n");
    expect(responses.length).toBeGreaterThan(n * 20);
    for (const word of ["access_token", "refresh_token", "token_ciphertext", "Bearer "]) expect(all.includes(word), word).toBe(false);
    for (const secret of secrets) expect(all.includes(secret), "a secret value in a response").toBe(false);
    // the decision records trace back to the post: each executed action's record and each judgment of its test name the
    // candidate it came from; the holds and the later moves on its ad set name that ad set, which the launch record ties to the post
    const recsOf = await db()<{ key: string; kind: string; status: string; links: Record<string, unknown> | null; target: string | null }[]>`
      select key, kind, status, evidence->'links' as links, evidence->>'target' as target from autopilot_decisions
      where brand_id = ${brand} and (adset_meta_id = ${adset} or test_id = ${testId} or evidence->'links'->>'candidateKey' = ${postKey}) order by created_at`;
    for (const a of ran) {
      const [rec] = recsOf.filter((r) => r.key === `cycle:${a.id}`);
      expect(rec, `${a.kind}: its record`).toBeTruthy();
      if (a.kind === "launch_test") expect(rec.links?.candidateKey).toBe(postKey);
    }
    const judged = recsOf.filter((r) => r.key.startsWith("cycle-test:"));
    expect(judged.length).toBeGreaterThan(0);
    for (const r of judged) expect(r.links?.candidateKey, r.key).toBe(postKey);
    const holds = recsOf.filter((r) => r.key.startsWith("cycle-hold:"));
    expect(holds.length).toBeGreaterThan(0);
    for (const r of holds) expect(r.target, r.key).toBe(adset);
  });
});

async function until(what: string, check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

afterAll(async () => {
  meta.factory = null;
  await db()`delete from worker_heartbeats where worker_id = 'mac-day'`;
});
