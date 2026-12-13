import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, setNow } from "./cycle-helpers";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";
import { makeDemoVideo, type DemoIds } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { syncLocalAssets } from "@/library/sync";
import { refreshCandidates } from "@/autopilot/discovery";
import { syncInsights, syncStructure } from "@/domain/sync";
import { optInManagement } from "@/domain/workflow";
import { exchange, issueCode, principalFor, registerClient, type McpPrincipal, type Scope } from "@/mcp/oauth";
import { handleRpc } from "@/mcp/server";
import { currentPlans, reviewAction, type PlanActionRow } from "@/cycle/plans";
import { ask, confirmAction } from "@/autopilot/chat";
import { setClaudeCliExec } from "@/agents/runtime/claude-cli";
import { resetEnvCache } from "@/lib/env";
import { addDaysLocal } from "@/domain/slots";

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
const rpc = async (p: McpPrincipal, name: string, args: Record<string, unknown> = {}) =>
  (await handleRpc({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, p)) as CallResult;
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

/** A real token through the OAuth path, so roles are the user's live memberships on the consented brands. */
async function connect(userId: string, scopes: Scope[]): Promise<McpPrincipal> {
  const c = await registerClient({ client_name: "Duet", redirect_uris: [REDIRECT] });
  const verifier = randomBytes(32).toString("base64url");
  const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId, tenantId: ids.tenantId, brandIds: [brand], scopes, codeChallenge: createHash("sha256").update(verifier).digest("base64url"), redirectUri: REDIRECT, resource: null }));
  const t = await exchange(new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: REDIRECT }));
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
  for (const o of OBJECTS) {
    const now = new Date().toISOString();
    for (const row of [
      { id: o.campaign, account: acct, level: "campaign", name: `${o.name} campaign`, objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [], updated_time: now },
      { id: o.adset, account: acct, level: "adset", name: o.name, campaign_id: o.campaign, status: "ACTIVE", daily_budget: o.budget.toString(), optimization_goal: "OFFSITE_CONVERSIONS", updated_time: now },
    ]) {
      await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, ${row.level}, ${row.id}, ${db().json(row as never)})
        on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
    }
  }
  await syncStructure(brand, acct);
  for (const o of OBJECTS) {
    const [m] = await db()<{ management: string }[]>`select management from meta_objects where meta_id = ${o.campaign}`;
    if (m.management !== "managed") await sys((tx) => optInManagement(tx, brand, o.campaign, owner));
  }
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
  const seed = cycleSeed(brand, acct, ids, at(PREV, "23:30"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_day_c_test", state: "testing", daily: PHP(300), startedAt: at(day(-6), "10:00"), key: "day:test" });
  for (const n of [-5, -4, -3, -2, -1]) await seed.insight(TEST, day(n), PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_day_c_lose", state: "scaling", daily: PHP(3700), startedAt: at(day(-22), "10:00"), key: "day:lose" });
  for (const n of [-5, -4, -3]) await seed.insight(LOSER, day(n), PHP(1000), 0);
  await seed.discoveryTest({ adset: READY, campaign: "demo_day_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at(day(-4), "10:00"), key: "day:ready" });
  for (const n of [-4, -3, -2, -1]) await seed.insight(READY, day(n), PHP(200), 2);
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
    await syncStructure(brand, acct); await syncInsights(brand, acct);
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

  it("the midnight boundary: a 23:50 cutoff runs on today's account day, a 00:10 refresh on tomorrow's", async () => {
    const m = countMeta();
    let launch = "";
    await noonPlan((e) => [PAUSE_TEST, PAUSE_LOSER, RAISE_READY, (launch = launchMoveOf(e))]);
    // published late (9:50 PM), so review lasts until 11:50 PM; the 10 PM call does nothing for it
    await routine("21:50", "publish_evening_review");
    const early = await routine("22:00", "run_cutoff");
    await syncStructure(brand, acct); await syncInsights(brand, acct);
    expect((early.plans as Array<{ result: string }>)[0].result).toBe("Review still open until 11:50 PM");
    expect(m.writes).toEqual([]);
    // Duet's retry at 23:50 resumes the same 10 PM slot of today's cycle date
    await routine("23:50", "run_cutoff");
    const [plan] = await plans();
    expect(plan.status).toBe("done");
    expect(plan.actions.map((a) => a.execStatus)).toEqual(["executed", "executed", "executed", "executed"]);
    expectOneWriteEach(m.writes, plan.actions);
    // the increase the 23:50 cutoff ran: reserved on the account day the cutoff ran in, executed at the cycle's clock
    const increase = byMove(plan.actions, RAISE_READY);
    const [reservation] = await db()<{ account_date: string }[]>`select account_date::text from budget_reservations where proposal_id = ${increase.proposalId}`;
    expect(reservation.account_date).toBe(D);
    const [proposal] = await db()<{ executed_at: Date }[]>`select executed_at from proposals where id = ${increase.proposalId}`;
    expect(Math.abs(proposal.executed_at.getTime() - at(D, "23:50").getTime())).toBeLessThan(5 * 60_000);
    const [cutRun] = await db()<{ slot: Date; status: string }[]>`select slot, status from cycle_runs where brand_id = ${brand} and routine = 'cutoff'`;
    expect(cutRun).toEqual({ slot: at(D, "22:00"), status: "done" });
    // the test starts 30 minutes later, 00:20 Manila on the 2nd (still the 1st in UTC): its money is reserved on the
    // account-local date, the 2nd
    const r = byMove(plan.actions, launch).receipt as { start: string; proposal_id: string };
    expect(new Date(r.start) >= at(NEXT, "00:20") && new Date(r.start) < at(NEXT, "00:22")).toBe(true);
    expect(r.start.slice(0, 10)).toBe(D);
    const [res] = await db()<{ account_date: string }[]>`select account_date::text from budget_reservations where proposal_id = ${r.proposal_id}`;
    expect(res.account_date).toBe(NEXT);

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
    await syncStructure(brand, acct); await syncInsights(brand, acct);
    const [x, y] = await Promise.all([rpc(duet, "run_cutoff"), rpc(duet, "run_cutoff")]);
    expect(x.result?.isError).toBeFalsy();
    expect(y.result?.isError).toBeFalsy();
    const after = [...m.writes];
    const [raced] = await plans();
    expectOneWriteEach(after, raced.actions.filter((a) => a.execStatus === "executed"));
    // then twice in a row: the stored result, and nothing more is sent
    const cut = await twice("22:01", "run_cutoff");
    expect(cut.again.result!.structuredContent).toEqual(cut.first);
    expect(m.writes).toEqual(after);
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

    // RD asks the floating chat (answered by the Claude CLI on the Mac) to set the ready ad set to PHP 400 a day
    process.env.CHAT_PROVIDER = "mac_cli";
    resetEnvCache();
    await db()`delete from worker_heartbeats`;
    await db()`insert into worker_heartbeats (worker_id, environment, host, pid, started_at, last_seen_at) values ('mac-day', 'demo', 'mac', 1, now(), now())`;
    setClaudeCliExec(async () => ({ code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false,
      result: JSON.stringify({ reply: "Setting it to PHP 400 a day needs your Confirm.", question: null, actions: [{ type: "set_budget", level: "adset", metaId: READY, dailyBudget: "400" }] }) }) }));
    let chatActionId: string;
    try {
      await setNow(at(D, "21:58"));
      const t = await ask(brand, owner, { threadId: null, clientId: "day-chat-0001-xxxx", text: "Set the ready test to PHP 400 a day", context: { account: acct } });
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
    await syncStructure(brand, acct); await syncInsights(brand, acct);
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
    expect(p.params.new_daily_budget_minor).toBe(PHP(400).toString());
    expect(BigInt(p.spend_at_risk_minor)).toBe(PHP(400) - raised);
    // it then runs through the same executor: its inputs still match, so it writes once, from the new budget
    await drain(undefined, 5, ["execute_proposal"]);
    const [after] = await db()<{ status: string }[]>`select status from proposals where id = ${proposalId}`;
    expect(after.status).toBe("executed");
    const [o] = await db()<{ daily_budget_minor: bigint }[]>`select daily_budget_minor from meta_objects where meta_id = ${READY}`;
    expect(BigInt(o.daily_budget_minor)).toBe(PHP(400));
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
    // fresh data for the cutoff, as the day above does (the 18:00 data alone is too old at 10 PM: finding B)
    await setNow(at(D, "21:59"));
    await syncStructure(brand, acct); await syncInsights(brand, acct);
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
