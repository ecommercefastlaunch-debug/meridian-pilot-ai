import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, measurableStep, records, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { MetaApiError } from "@/meta/errors";
import { saveSettings } from "@/autopilot/settings";
import { recentDecisions } from "@/autopilot/decisions";
import { buildCards } from "@/autopilot/chat";
import { reconcileTests } from "@/autopilot/discovery";
import { decisionEvidence, offeredCandidates } from "@/cycle/evidence";
import { currentPlans, NOT_ALLOWED, publishPlans, reviewAction, submitPlan, type PlanActionRow } from "@/cycle/plans";
import { runCutoff, expireStalePlans } from "@/cycle/cutoff";
import { recheckPlans } from "@/cycle/revalidate";
import { reconcileUnknownWrites } from "@/cycle/unknown-writes";
import { publishMorningSummary } from "@/cycle/summary";
import { runDailyLearning } from "@/cycle/learning";
import { adoptLegacyIncreases } from "@/cycle/increases";
import { untrustedText } from "@/lib/untrusted";
import { NO_LAST_DAY } from "@/cycle/calendar";
import { keys, LATER_VERSION, NO_PLAN, readDaySheet, recordNoon, safely, SWITCHED_ON_LATE, writeDaySheet } from "@/cycle/records";

/**
 * A record for every decision, run or not (R9-R14, D1-D8), on the simulated Meta adapter with synthetic data: holds, omitted
 * and refused moves at noon, actions that did not run, tests judged or retired, days with no plan. A record is never an action.
 */
const D = "2026-12-12";
const NEXT = "2026-12-13";
const NOON = at(D, "12:00");
const EIGHT = at(D, "20:00");
const TEN = at(D, "22:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));

const TEST = "demo_rec_test"; // a test past its approved 5 days: pause
const LOSER = "demo_rec_lose"; // a losing scaling ad set: pause, which funds the promotion below
const READY = "demo_rec_ready"; // a test ready to scale: budget increase funded by pausing LOSER
const SCALE = "demo_rec_scale"; // a scaling ad set whose last increase was held: never raised again (an economics hold)
const OBJECTS = [
  { adset: TEST, campaign: "demo_rec_c_test", name: "Records test 1", budget: PHP(300) },
  { adset: LOSER, campaign: "demo_rec_c_lose", name: "Records old winner", budget: PHP(3700) },
  { adset: READY, campaign: "demo_rec_c_ready", name: "Records ready test", budget: PHP(300) },
  { adset: SCALE, campaign: "demo_rec_c_scale", name: "Records held winner", budget: PHP(1200) },
];

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };

const moveOf = (kind: string, metaId: string) => `${kind}:${metaId}`;
const plans = () => sys((tx) => currentPlans(tx, brand, D));
const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const actionsNow = async () => (await plans())[0].actions;

async function resetMeta() {
  await DemoAdapter.clearFaults(db());
  for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
  await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
  await stampSync(brand, acct, at(D, "21:30"));
}

/** Everything a day of the cycle leaves behind, removed: the next case starts the same day again. */
async function freshDay() {
  await db()`drop trigger if exists fail_cycle_records on autopilot_decisions`;
  await db()`truncate plan_review_events`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from meta_calls`;
  await db()`delete from alerts where brand_id = ${brand} and kind in ('cycle_record_missing', 'cycle_decision_missing')`;
  await db()`delete from autopilot_decisions where brand_id = ${brand} and (key like 'cycle:%' or key like 'cycle-%' or key like 'test-rec:%')`;
  await db()`delete from budget_reservations where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from increase_records where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle'`;
  await db()`update discovery_tests set state = case idempotency_key when 'rec:test' then 'testing' when 'rec:ready' then 'ready_to_scale' else 'scaling' end,
    state_reason = null, paused_at = null, decided_at = null where brand_id = ${brand} and created_by = 'test' and idempotency_key in ('rec:test', 'rec:lose', 'rec:ready', 'rec:scale')`;
  await resetMeta();
}

/** Submitted at noon with these moves, then published at 8 PM. */
async function published(moveIds: string[]) {
  await setNow(NOON);
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Records case", actions: moveIds.map((m) => ({ move_id: m })) }, NOON, "test"));
  expect(rejected).toEqual([]);
  await setNow(EIGHT);
  await sys((tx) => publishPlans(tx, brand, EIGHT, "test"));
  return (await plans())[0];
}

async function cutoff(now = TEN, factory?: AdapterFactory) {
  await setNow(now);
  return runCutoff(brand, now, { caller: "test", factory });
}

/** The demo adapter with a hook before every call. */
function hookFactory(before: (prop: string, args: unknown[]) => void): AdapterFactory {
  return async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return async (...args: unknown[]) => { before(prop, args); return v.apply(target, args); };
      },
    }) as MetaAdapter;
  };
}

/** `op` reaches Meta, then its answer is lost; the next two reads fail too, so the outcome stays unknown at the cutoff. */
function timeoutOn(op: string): AdapterFactory {
  let failReads = 0;
  return async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          if (prop === "getObject" && failReads > 0) { failReads -= 1; throw new MetaApiError("transient", "Meta is temporarily unavailable"); }
          if (prop === op) { await v.apply(target, args); failReads = 2; throw new MetaApiError("ambiguous", `Network failure or timeout on ${prop}: AbortError`); }
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
}

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  // a 50% step: the PHP 300 ready test's promotion can be measured
  await measurableStep(brand, owner);
  // the daily cycle was switched on well before the days these cases run (a no-plan day is only "missing" when a plan was due)
  await db()`update cycle_settings set enabled_at = ${at("2026-12-01", "09:00")} where brand_id = ${brand}`;
  await sys((tx) => saveSettings(tx, brand, { allowReverse: true }, `user:${owner.id}`));
  await setNow(NOON);
  await resetMeta();
  const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_rec_c_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "rec:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(TEST, d, PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_rec_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "rec:lose" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
  await seed.discoveryTest({ adset: READY, campaign: "demo_rec_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "rec:ready" });
  for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);
  // SCALE: raised PHP 1,000 -> 1,200 on Dec 6; after it PHP 4,000 for 12 purchases against PHP 3,000 for 10 before:
  // PHP 1,000 extra for 2 extra purchases, PHP 500 a purchase against the PHP 400 limit. The review held it.
  await seed.discoveryTest({ adset: SCALE, campaign: "demo_rec_c_scale", state: "scaling", daily: PHP(1200), startedAt: at("2026-11-25", "10:00"), key: "rec:scale" });
  for (const [d, p] of [["2026-12-07", 2], ["2026-12-08", 3], ["2026-12-09", 2], ["2026-12-10", 3], ["2026-12-11", 2]] as const) await seed.insight(SCALE, d, PHP(800), p);
  await seed.increase({
    adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "10:00"), status: "held", baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 },
    assessment: {
      version: 1, verdict: "no_further_increase", failed: ["marginal_cpp"], extraSpendMinor: PHP(1000), extraPurchases: 2, marginalCpp: { spendMinor: PHP(1000), purchases: 2 },
      marginalCppDisplayMinor: PHP(500), pooledCppDisplayMinor: PHP(333), extraContributionMinor: PHP(200),
      explanation: "The extra PHP 1,000.00 brought 2 extra purchases, PHP 500.00 each, above the PHP 400.00 limit.",
    },
  });
}, 180_000);

beforeEach(freshDay);

describe("records at noon", () => {
  it("stores one record per hold, keyed by account, date and target, and queues none of them for Notion", async () => {
    await setNow(NOON);
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Nothing today", actions: [] }, NOON, "test"));
    const holds = await records(brand, "cycle-hold:");
    const scale = holds.find((h) => h.key === `cycle-hold:${acct}:${D}:${SCALE}`);
    expect(scale).toMatchObject({ kind: "hold", status: "held" });
    expect(scale!.evidence).toMatchObject({
      disposition: "held", category: "economics", failedChecks: expect.arrayContaining(["cost per extra purchase"]),
      figures: expect.objectContaining({ extraSpendMinor: "100000", extraPurchases: 2, incrementalCppMinor: "50000", maxCppMinor: "40000" }),
      links: expect.objectContaining({ planId: expect.any(String), planVersion: 1 }),
    });
    // every key is built from server ids and hashes: no subject text in any key
    for (const h of holds) expect(h.key).toMatch(/^cycle-hold:act_demo_ph:2026-12-12:[A-Za-z0-9_:\-]+$/);
    const queued = await db()`select 1 from notion_outbox where brand_id = ${brand} and collection = 'decisions'
      and stable_key in (select 'decision:' || id::text from autopilot_decisions where brand_id = ${brand} and key like 'cycle-%')`;
    expect(queued).toHaveLength(0);
  });

  it("stores allowed moves the plan did not choose, and refused moves under a hashed key", async () => {
    await setNow(NOON);
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "One move", actions: [{ move_id: moveOf("pause", TEST) }, { move_id: "nope; drop table" }] }, NOON, "test"));
    expect(rejected).toEqual([{ move_id: "nope; drop table", reason: NOT_ALLOWED }]);
    const omits = await records(brand, `cycle-omit:${acct}:${D}:`);
    expect(omits.find((o) => o.key === keys.omit(acct, D, moveOf("pause", LOSER)))).toMatchObject({ status: "held", evidence: expect.objectContaining({ disposition: "omitted" }) });
    // the chosen move has no omit record
    expect(omits.some((o) => o.key === keys.omit(acct, D, moveOf("pause", TEST)))).toBe(false);
    const refused = omits.filter((o) => /^cycle-omit:[^:]+:2026-12-12:refused:[0-9a-f]{16}$/.test(o.key));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ status: "rejected", status_reason: NOT_ALLOWED });
    const all = await db()<{ key: string; evidence: unknown }[]>`select key, evidence from autopilot_decisions where brand_id = ${brand}`;
    expect(all.some((r) => r.key.includes("drop table") || JSON.stringify(r.evidence).includes("drop table"))).toBe(false);
  });

  it("an omitted move chosen in a later plan version becomes planned", async () => {
    // one submission a day: submitPlan refuses a second, so the later version is the noon records written again with M chosen
    await setNow(NOON);
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Without M", actions: [{ move_id: moveOf("pause", TEST) }] }, NOON, "test"));
    const m = moveOf("pause", LOSER);
    expect((await records(brand, keys.omit(acct, D, m)))[0]).toMatchObject({ status: "held" });
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    await sys((tx) => recordNoon(tx, brand, acct, D, ev, [moveOf("pause", TEST), m], [], { planVersion: 2 }, NOON));
    expect((await records(brand, keys.omit(acct, D, m)))[0]).toMatchObject({ status: "planned", status_reason: LATER_VERSION });
  });

  it("noon evidence offers exactly the candidate lines offeredCandidates reads, and nothing is written by reading them", async () => {
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    // more ranked candidates than the evidence shows (20), plus low-ranked posts with no organic numbers: the per-route cut
    // keeps the exploration lines, so a plain top-20-by-rank cut would give a different list
    for (let i = 0; i < 24; i++) await seed.candidate(`Records candidate ${i}`, 50 + i);
    const [sources] = await db()<{ creative_sources: string[] }[]>`select creative_sources from autopilot_settings where brand_id = ${brand}`;
    const explore: string[] = [];
    for (let i = 0; i < 3; i++) {
      const asset = await seed.postCandidate(`Records candidate explore ${i}`, 1 + i, `demo_page_rd_rec_explore_${i}`);
      const organic = { standing: { route: "explore", reason: "No organic numbers yet" }, signal: null, publishedAt: at(D, `0${i + 1}:00`).toISOString() };
      const [c] = await db()<{ key: string }[]>`update discovery_candidates set organic = ${db().json(organic)} where brand_id = ${brand} and asset_id = ${asset} returning key`;
      explore.push(c.key);
    }
    const before = await db()<{ n: number }[]>`select (select count(*) from autopilot_decisions)::int + (select count(*) from discovery_candidates)::int + (select count(*) from cycle_summaries)::int as n`;
    const o = await sys((tx) => offeredCandidates(tx, brand, acct, NOON));
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(o.lines.length).toBe(20);
    const keysOut = o.lines.map((x) => x.key);
    for (const k of explore) expect(keysOut, "an exploration line kept by the per-route cut").toContain(k);
    // the cut matters here: the 20 best ranks alone would leave every exploration line out
    // (a line's rank is its place in the list; the stored rank decides a plain cut)
    const stored = await db()<{ key: string }[]>`select key from discovery_candidates where brand_id = ${brand} and hook like 'Records candidate %' and status = 'eligible' order by rank desc, key limit 20`;
    expect(stored.some((c) => explore.includes(c.key))).toBe(false);
    expect(ev.candidates.map((x) => x.key)).toEqual(keysOut);
    expect(ev.candidates).toEqual(o.lines.map((x) => ({ key: x.key, sourceType: x.sourceType, assetId: x.assetId, postId: x.postId, name: x.name, rank: x.rank, why: x.why, route: x.route, organic: x.organic })));
    expect(ev.nextUp).toEqual(o.nextUp);
    expect(o.exploreSlots).toBe(Math.floor(o.openSlots / 3));
    const after = await db()<{ n: number }[]>`select (select count(*) from autopilot_decisions)::int + (select count(*) from discovery_candidates)::int + (select count(*) from cycle_summaries)::int as n`;
    expect(after[0].n).toBe(before[0].n);
    await db()`delete from discovery_candidates where brand_id = ${brand} and hook like 'Records candidate %'`;
    await db()`update autopilot_settings set creative_sources = ${sources.creative_sources} where brand_id = ${brand}`;
  });
});

describe("what the noon plan would launch", () => {
  it("launchKeys are exactly the plan's launch moves, and a blocked calendar names its reason", async () => {
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    for (let i = 0; i < 3; i++) await seed.candidate(`Launch keys candidate ${i}`, 10 + i);
    try {
      const o = await sys((tx) => offeredCandidates(tx, brand, acct, NOON));
      const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
      const launches = ev.allowedMoves.filter((m) => m.kind === "launch_test");
      expect(o.openSlots).toBeGreaterThan(0);
      expect(launches.length).toBeGreaterThan(0);
      expect(o.launchKeys).toEqual(launches.map((m) => ({ candidateKey: m.candidateKey, audienceRef: m.proposed.audienceRef ?? "broad" })));
      expect(o.launchHold).toBeNull();

      // the authorization has no last day: no test can be bounded, so none is offered, and the hold says why
      const [auth] = await db()<{ id: string; expires_at: Date | null }[]>`select id, expires_at from cycle_authorizations where brand_id = ${brand} and ad_account_meta_id = ${acct} and revoked_at is null`;
      await db()`update cycle_authorizations set expires_at = null where id = ${auth.id}`;
      try {
        const blocked = await sys((tx) => offeredCandidates(tx, brand, acct, NOON));
        expect(blocked.openSlots).toBeGreaterThan(0);
        expect(blocked.launchKeys).toEqual([]);
        expect(blocked.launchHold).toBe(NO_LAST_DAY);
        const evBlocked = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
        expect(evBlocked.allowedMoves.filter((m) => m.kind === "launch_test")).toEqual([]);
      } finally {
        await db()`update cycle_authorizations set expires_at = ${auth.expires_at} where id = ${auth.id}`;
      }
    } finally {
      await db()`delete from discovery_candidates where brand_id = ${brand} and hook like 'Launch keys candidate %'`;
    }
  });
});

describe("records never run", () => {
  it("a hold record can never be submitted, approved, dispatched or reserve money", async () => {
    const reserved = async () => (await db()<{ n: string }[]>`select coalesce(sum(daily_delta_minor), 0)::text as n from budget_reservations where brand_id = ${brand} and status in ('held', 'committed')`)[0].n;
    const money = await reserved();
    await setNow(NOON);
    const holdKey = `cycle-hold:${acct}:${D}:${SCALE}`;
    // the plan has real actions beside the hold (a promotion that reserves money, funded by a pause), so the checks below guard
    // the record code and not an empty plan
    const real = [moveOf("pause", LOSER), moveOf("budget_increase", READY)];
    const { plan, rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Try the hold",
      actions: [{ move_id: holdKey }, { move_id: "Records held winner" }, ...real.map((m) => ({ move_id: m }))] }, NOON, "test"));
    expect(rejected).toEqual([{ move_id: holdKey, reason: NOT_ALLOWED }, { move_id: "Records held winner", reason: NOT_ALLOWED }]);
    expect((await records(brand, holdKey))).toHaveLength(1);
    expect(await reserved()).toBe(money);
    const actions = await db()<{ meta_id: string }[]>`select meta_id from plan_actions where plan_id = ${plan.id} order by meta_id`;
    expect(actions.map((a) => a.meta_id)).toEqual([LOSER, READY].sort());
    await setNow(EIGHT);
    await sys((tx) => publishPlans(tx, brand, EIGHT, "test"));
    const c = countingFactory();
    await cutoff(TEN, c.factory);
    expect(c.writes.filter((w) => w.endsWith(READY)).length).toBeGreaterThan(0);
    expect(c.writes.filter((w) => w.endsWith(SCALE))).toEqual([]);
    const byTarget = await db()<{ target: string; n: number }[]>`select p.target_meta_id as target, count(*)::int as n from budget_reservations r join proposals p on p.id = r.proposal_id
      where p.brand_id = ${brand} and p.proposed_by = 'agent:cycle' group by p.target_meta_id`;
    expect(byTarget.find((r) => r.target === READY)?.n ?? 0).toBeGreaterThan(0);
    expect(byTarget.find((r) => r.target === SCALE)).toBeUndefined();
  });

  it("a record that fails to write changes nothing that runs", async () => {
    const day = async () => {
      const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
      await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, moveOf("pause", TEST)).id, "disapprove", "app", at(D, "21:00")));
      await cutoff(TEN, countingFactory().factory);
      const rows = await actionsNow();
      const proposals = await db()<{ action: string; status: string; target_meta_id: string }[]>`
        select action, status, target_meta_id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle' order by action, target_meta_id`;
      return { actions: rows.map((a) => [a.kind, a.metaId, a.execStatus, a.reviewStatus]).sort(), proposals, plan: (await plans())[0].status };
    };
    await db()`create or replace function fail_cycle_records() returns trigger language plpgsql as $$ begin
      if new.key like 'cycle-%' then raise exception 'records down'; end if; return new; end $$`;
    await db()`create trigger fail_cycle_records before insert or update on autopilot_decisions for each row execute function fail_cycle_records()`;
    const broken = await day();
    const alerts = await db()<{ kind: string; body: string }[]>`select kind, body from alerts where brand_id = ${brand} and kind = 'cycle_record_missing' and status <> 'resolved'`;
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts.every((a) => !a.body.includes("records down"))).toBe(true);
    expect(await records(brand, "cycle-")).toEqual([]);
    // the changes that ran still have their own records
    expect(await records(brand, "cycle:")).toHaveLength(2);
    await freshDay();
    const working = await day();
    expect(working).toEqual(broken);
    expect((await records(brand, "cycle-hold:")).length).toBeGreaterThan(0);
  });

  it("safely never throws and raises one alert per failed key", async () => {
    const ok = await sys((tx) => safely(tx, brand, "cycle-hold:x:y:z", async () => { throw Object.assign(new Error("secret token abc"), { code: "XX000" }); }));
    expect(ok).toBe(false);
    const [a] = await db()<{ dedupe_key: string; body: string }[]>`select dedupe_key, body from alerts where brand_id = ${brand} and kind = 'cycle_record_missing'`;
    expect(a.dedupe_key).toBe("record:cycle-hold:x:y:z");
    expect(a.body).not.toMatch(/secret|token/);
  });
});

describe("records at cutoff and after", () => {
  it("vetoed, removed and skipped actions each get one cycle-not record with their reason", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    const vetoed = byMove(p.actions, moveOf("pause", TEST));
    const removed = byMove(p.actions, moveOf("pause", LOSER));
    const skipped = byMove(p.actions, moveOf("budget_increase", READY));
    await sys((tx) => reviewAction(tx, brand, owner, vetoed.id, "disapprove", "app", at(D, "21:00")));
    // LOSER changed on Meta after the plan was made: the 6 PM re-check removes it, so the increase it funds is skipped
    await db()`update meta_objects set state_hash = 'changed-elsewhere' where brand_id = ${brand} and meta_id = ${LOSER}`;
    await sys((tx) => recheckPlans(tx, brand, at(D, "21:10")));
    expect((await records(brand, keys.notRun(removed.id)))[0]).toMatchObject({ status: "rejected", evidence: expect.objectContaining({ disposition: "removed" }) });
    await cutoff(TEN, countingFactory().factory);
    const v = (await records(brand, keys.notRun(vetoed.id)))[0];
    expect(v).toMatchObject({ status: "rejected", status_reason: "You disapproved this", evidence: expect.objectContaining({ disposition: "vetoed" }) });
    expect((v.evidence.links as Record<string, unknown>).review).toEqual({ choice: "disapprove", via: "app", at: at(D, "21:00").toISOString() });
    expect((await records(brand, keys.notRun(skipped.id)))[0]).toMatchObject({ status: "held", status_reason: "Its funding action did not run", evidence: expect.objectContaining({ disposition: "skipped" }) });
    // one record each, never two
    expect(await records(brand, "cycle-not:")).toHaveLength(3);
    // and none of them queued for Notion one by one
    expect(await db()`select 1 from notion_outbox where brand_id = ${brand} and stable_key in (select 'decision:' || id::text from autopilot_decisions where key like 'cycle-not:%')`).toHaveLength(0);
  });

  it("an action not run by 11:59 PM, and one whose write failed, each get one cycle-not record", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    // LOSER is never reached: Meta asks the cutoff to wait every time it is read
    const busy = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[1] === TEST) throw new Error("Ad set is archived");
      if (prop === "getObject" && args[1] === LOSER) throw new MetaApiError("throttled", "Meta asked us to slow down");
    });
    await cutoff(TEN, busy);
    await setNow(at(NEXT, "00:05"));
    await sys((tx) => expireStalePlans(tx, brand, at(NEXT, "00:05")));
    const rows = await actionsNow();
    const failed = byMove(rows, moveOf("pause", TEST));
    const expired = byMove(rows, moveOf("pause", LOSER));
    expect(failed.execStatus).toBe("failed");
    expect(expired.execStatus).toBe("expired");
    expect((await records(brand, keys.notRun(failed.id)))[0]).toMatchObject({ status: "failed", evidence: expect.objectContaining({ disposition: "failed" }) });
    expect((await records(brand, keys.notRun(expired.id)))[0]).toMatchObject({ status: "rejected", status_reason: "Not run by 11:59 PM", evidence: expect.objectContaining({ disposition: "expired" }) });
    expect(p.id).toBeTruthy();
  });

  it("every record carries its links; a reverse names the record it corrects", async () => {
    const p = await published([moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    await cutoff(TEN, countingFactory().factory);
    const inc = byMove(await actionsNow(), moveOf("budget_increase", READY));
    expect(inc.execStatus).toBe("executed");
    const [r] = await records(brand, keys.ran(inc.id));
    expect(r).toMatchObject({ kind: "promote", status: "executed" });
    const auth = (await db()<{ id: string }[]>`select id from cycle_authorizations where brand_id = ${brand} and revoked_at is null`)[0];
    expect(r.evidence.links).toMatchObject({
      planId: p.id, planVersion: 1, actionId: inc.id, moveId: moveOf("budget_increase", READY), authorizationId: auth.id, economicsVersion: expect.any(Number),
      proposalId: inc.proposalId, increaseRecordId: expect.any(String), review: { choice: "none", via: "silence", at: null },
    });

    // a reverse of an increase a cycle run made: its record names that increase's record
    await freshDay();
    const [rec] = await db()<{ id: string; proposal_id: string }[]>`select id, proposal_id from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${SCALE}`;
    const prior = await db()<{ assessment: unknown }[]>`select assessment from increase_records where id = ${rec.id}`;
    await db()`update increase_records set assessment = jsonb_set(assessment, '{verdict}', '"reverse"') where id = ${rec.id}`;
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, adset_meta_id, rationale, rule_ref, source, status, proposal_id)
      values (${brand}, 'cycle:seeded-increase', 'increase', ${acct}, ${SCALE}, 'Seeded increase', 'test', 'loop', 'executed', ${rec.proposal_id})`;
    try {
      const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
      const rev = ev.allowedMoves.find((m) => m.kind === "budget_decrease" && m.metaId === SCALE);
      expect(rev, "the reverse is offered").toBeTruthy();
      await published([rev!.moveId]);
      await cutoff(TEN, countingFactory().factory);
      const a = byMove(await actionsNow(), rev!.moveId);
      expect(a.execStatus).toBe("executed");
      const [rr] = await records(brand, keys.ran(a.id));
      expect(rr.evidence.links).toMatchObject({ increaseRecordId: rec.id, corrects: "cycle:seeded-increase" });
    } finally {
      await db()`update increase_records set assessment = ${db().json(prior[0].assessment as never)}, status = 'held', new_budget_minor = ${PHP(1200)} where id = ${rec.id}`;
      await db()`delete from autopilot_decisions where key = 'cycle:seeded-increase'`;
    }
  });

  it("a write settled by a later read gets the same record as a normal run, once", async () => {
    await published([moveOf("pause", TEST)]);
    await cutoff(TEN, timeoutOn("setStatus"));
    const a = byMove(await actionsNow(), moveOf("pause", TEST));
    expect(a.execStatus).toBe("ambiguous");
    expect(await records(brand, keys.ran(a.id))).toEqual([]);
    await setNow(at(NEXT, "00:05"));
    const r = await reconcileUnknownWrites(brand, at(NEXT, "00:05"), countingFactory().factory);
    expect(r.settled).toEqual([{ proposalId: a.proposalId, outcome: "executed" }]);
    await reconcileUnknownWrites(brand, at(NEXT, "06:05"), countingFactory().factory);
    const ran = await records(brand, keys.ran(a.id));
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ kind: "pause", status: "executed", evidence: expect.objectContaining({ disposition: "ran" }) });
    expect(await records(brand, keys.notRun(a.id))).toEqual([]);
  });

  it("a retired test gets one record and is never retried", async () => {
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    const asset = await seed.candidate("Records retired creative", 10);
    const [cand] = await db()<{ id: string }[]>`select id from discovery_candidates where brand_id = ${brand} and asset_id = ${asset}`;
    await seed.adset("demo_rec_retired", "demo_rec_c_retired", "Records retired test", PHP(300));
    const testId = await seed.discoveryTest({ adset: "demo_rec_retired", campaign: "demo_rec_c_retired", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "rec:retired" });
    await seed.insight("demo_rec_retired", "2026-12-08", PHP(450), 0);
    await db()`update discovery_tests set candidate_id = ${cand.id} where id = ${testId}`;
    await db()`update discovery_candidates set status = 'testing' where id = ${cand.id}`;
    // paused and archived on Meta, as the mirror verified it
    await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where brand_id = ${brand} and meta_id = 'demo_rec_retired'`;
    await sys((tx) => reconcileTests(tx, brand, at(NEXT, "00:05")));
    await sys((tx) => reconcileTests(tx, brand, at(NEXT, "06:05")));
    const r = await records(brand, `cycle-test:${testId}:`);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ key: keys.test(testId, "retired"), kind: "stop_test", status: "executed" });
    expect(r[0].evidence.figures).toMatchObject({ spendMinor: String(PHP(450)), purchases: 0 });
    const [c] = await db()<{ status: string }[]>`select status from discovery_candidates where id = ${cand.id}`;
    expect(c.status).toBe("tested");
    // the test row stays: never deleted
    expect(await db()`select 1 from discovery_tests where id = ${testId}`).toHaveLength(1);
  });
});

describe("days and readers", () => {
  it("a day with no noon call gets one record and a sheet at 8 AM the next day", async () => {
    await setNow(at(NEXT, "08:00"));
    await sys((tx) => publishMorningSummary(tx, brand, at(NEXT, "08:00")));
    await sys((tx) => publishMorningSummary(tx, brand, at(NEXT, "08:05")));
    const r = await records(brand, keys.day(acct, D));
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "no_action", status: "held", status_reason: NO_PLAN });
    const sheet = await sys((tx) => readDaySheet(tx, brand, D));
    expect(sheet!.accounts.find((a) => a.accountId === acct)).toMatchObject({ noPlanReason: NO_PLAN, planId: null, tonightActions: 0 });
  });

  it("the day sheet holds tonight's amount, the veto deadline, room left, held spend and hold counts", async () => {
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER), moveOf("budget_increase", READY)]);
    // the sheet as noon wrote it, read after publishing (the review deadline is set at 8 PM): rewritten at the cutoff
    await cutoff(TEN, countingFactory().factory);
    const sheet = (await sys((tx) => readDaySheet(tx, brand, D)))!;
    const a = sheet.accounts.find((x) => x.accountId === acct)!;
    const rows = await actionsNow();
    const delta = rows.reduce((s, x) => s + x.spendImpactMinor, 0n);
    expect(a).toMatchObject({ planId: p.id, planVersion: 1, noPlanReason: null, tonightActions: 3, tonightDeltaMinor: delta.toString(), currency: "PHP" });
    expect(a.vetoUntil).toBe((await plans())[0].reviewClosesAt!.toISOString());
    expect(a.roomLeftMinor === null || /^-?\d+$/.test(a.roomLeftMinor)).toBe(true);
    const [scale] = await records(brand, `cycle-hold:${acct}:${D}:${SCALE}`);
    expect(BigInt(a.heldMinor)).toBeGreaterThanOrEqual(BigInt((scale.evidence.figures as Record<string, string>).amountMinor));
    expect(a.holdCounts.economics).toBeGreaterThanOrEqual(1);
    expect(a.recordKeys).toContain(`cycle-hold:${acct}:${D}:${SCALE}`);
    expect(a.recordKeys).toContain(keys.ran(byMove(rows, moveOf("pause", TEST)).id));
  });

  it("lessons, chat facts and the activity card never read hold, omit, not-run, test or day records", async () => {
    await setNow(NOON);
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "One move", actions: [{ move_id: moveOf("pause", TEST) }] }, NOON, "test"));
    expect((await records(brand, "cycle-")).length).toBeGreaterThan(1);
    // a record made today on the real clock, the day the activity card shows
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, rationale, rule_ref, source, status, created_at)
      values (${brand}, ${`cycle-test:00000000-0000-0000-0000-000000000000:retired`}, 'stop_test', ${acct}, 'Retired record', 'test', 'loop', 'executed', now())`;
    const lessons = await sys((tx) => recentDecisions(tx, brand, 50));
    expect(lessons.some((d) => d.key.startsWith("cycle-"))).toBe(false);
    // an ordinary decision the planner does read, so the check below is not empty
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, rationale, rule_ref, source, status, created_at)
      values (${brand}, 'test-rec:lesson', 'pause', ${acct}, 'Ordinary lesson record', 'test', 'loop', 'executed', now())`;
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(ev.priorLessons.some((l) => l.lesson.startsWith("Ordinary lesson record"))).toBe(true);
    // what the planner's lessons are built from is each decision's rationale: none of the record-only rows' rationales is there
    const recordOnly = (await db()<{ rationale: string }[]>`select rationale from autopilot_decisions where brand_id = ${brand} and key like 'cycle-%'`).map((r) => r.rationale);
    expect(recordOnly.length).toBeGreaterThan(1);
    expect(ev.priorLessons.some((l) => recordOnly.some((r) => l.lesson.startsWith(r.slice(0, 40))))).toBe(false);
    const cards = await sys((tx) => buildCards(tx, brand, "activity", { account: acct }));
    expect(JSON.stringify(cards)).not.toMatch(/Retired record/);
  });

  it("learning's day entry counts only the changes that ran; held and omitted equal their records", async () => {
    // the promotion is left out (an omitted move); of the two pauses one is vetoed: one change runs
    const p = await published([moveOf("pause", TEST), moveOf("pause", LOSER)]);
    await sys((tx) => reviewAction(tx, brand, owner, byMove(p.actions, moveOf("pause", TEST)).id, "disapprove", "app", at(D, "21:00")));
    await cutoff(TEN, countingFactory().factory);
    await setNow(at(D, "23:00"));
    await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    const ran = await records(brand, "cycle:");
    expect(ran).toHaveLength(1);
    // record-only rows of every kind are there, so the filter is what keeps them out of the count
    for (const prefix of ["cycle-hold:", "cycle-omit:", "cycle-not:"]) expect((await records(brand, prefix)).length, prefix).toBeGreaterThan(0);
    const kinds = new Map<string, number>();
    for (const r of ran) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
    const expected = [...kinds].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`).join(", ");
    const [entry] = await db()<{ payload: Record<string, unknown> }[]>`select payload from notion_outbox where brand_id = ${brand} and stable_key = ${`day:${D}`}`;
    expect(entry.payload.changed).toBe(expected);
    const held = await records(brand, `cycle-hold:${acct}:${D}:`);
    const omitted = (await records(brand, `cycle-omit:${acct}:${D}:`)).filter((r) => r.status === "held");
    expect(entry.payload.held).toBe(held.length);
    expect(entry.payload.omitted).toBe(omitted.length);
  });

  it("a day on which automation was switched on after noon says no plan was due", async () => {
    await db()`update cycle_settings set enabled_at = ${at(D, "15:00")} where brand_id = ${brand}`;
    try {
      await setNow(at(NEXT, "08:00"));
      const s = await sys((tx) => publishMorningSummary(tx, brand, at(NEXT, "08:00")));
      expect(s.exceptions).not.toContain("No plan was made yesterday");
      const r = await records(brand, keys.day(acct, D));
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ status_reason: SWITCHED_ON_LATE });
      expect(SWITCHED_ON_LATE).toBe("Automation was switched on after noon, so no plan was due");
      const sheet = await sys((tx) => readDaySheet(tx, brand, D));
      expect(sheet!.accounts.find((a) => a.accountId === acct)!.noPlanReason).toBe(SWITCHED_ON_LATE);
      // the 8 PM rule of the day sheet follows the same switch-on time, with no day record at all
      await db()`delete from autopilot_decisions where brand_id = ${brand} and key = ${keys.day(acct, D)}`;
      const late = await sys((tx) => writeDaySheet(tx, brand, D, at(D, "21:00")));
      expect(late.accounts.find((a) => a.accountId === acct)!.noPlanReason).toBe(SWITCHED_ON_LATE);
      // switched on only after the day: nothing was due, nothing is said
      await db()`update cycle_settings set enabled_at = ${at(NEXT, "07:00")} where brand_id = ${brand}`;
      const none = await sys((tx) => writeDaySheet(tx, brand, D, at(D, "21:00")));
      expect(none.accounts.find((a) => a.accountId === acct)!.noPlanReason).toBeNull();
    } finally {
      await db()`update cycle_settings set enabled_at = ${at("2026-12-01", "09:00")} where brand_id = ${brand}`;
    }
  });

  it("held spend on the day sheet counts each target once", async () => {
    await setNow(NOON);
    await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Nothing today", actions: [] }, NOON, "test"));
    const sheetHeld = async () => BigInt((await sys((tx) => writeDaySheet(tx, brand, D, NOON))).accounts.find((a) => a.accountId === acct)!.heldMinor);
    const before = await sheetHeld();
    const [h] = await db()<{ key: string; evidence: Record<string, unknown>; budget_change_minor: bigint | null }[]>`
      select key, evidence, budget_change_minor from autopilot_decisions where brand_id = ${brand} and key like ${`cycle-hold:${acct}:${D}:%`} and budget_change_minor > 0 order by key limit 1`;
    expect(h, "a hold with an amount").toBeTruthy();
    const amount = BigInt(h.budget_change_minor!);
    // a second hold on the same target with the same amount: one budget, counted once
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, rationale, rule_ref, source, status, budget_change_minor, currency, evidence)
      values (${brand}, ${`${h.key}:2`}, 'hold', ${acct}, 'Second hold', 'cycle:noon', 'loop', 'held', ${amount}, 'PHP', ${db().json(h.evidence as never)})`;
    expect(await sheetHeld()).toBe(before);
    // a larger one on the same target: the largest counts, once
    await db()`update autopilot_decisions set budget_change_minor = ${amount + PHP(50)} where brand_id = ${brand} and key = ${`${h.key}:2`}`;
    expect(await sheetHeld()).toBe(before + PHP(50));
    // older rows carry no `evidence.target`: the key without its ":2" suffix names the target, so the pair still counts once
    const { target: _t, ...old } = h.evidence;
    await db()`update autopilot_decisions set evidence = ${db().json(old as never)} where brand_id = ${brand} and key in (${h.key}, ${`${h.key}:2`})`;
    await db()`update autopilot_decisions set budget_change_minor = ${amount} where brand_id = ${brand} and key = ${`${h.key}:2`}`;
    expect(await sheetHeld()).toBe(before);
  });

  it("an address glued to a name with a dot is removed; the name alone is kept", () => {
    expect(untrustedText("Mr.Smith-example.ph", 200)).not.toMatch(/example\.ph/);
    expect(untrustedText("Order from Mr.Smith-example.ph today", 200)).toBe("Order from today");
    expect(untrustedText("Mr.Smith", 200)).toBe("Mr.Smith");
    for (const kept of ["Buy now.Shop today", "Dr.Me", "Mr.Co", "St.Louis"]) expect(untrustedText(kept, 200)).toBe(kept);
  });

  it("a record that is not a change is never adopted as an ad set's increase", async () => {
    const LEGACY = "demo_rec_legacy";
    const seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
    const testId = await seed.discoveryTest({ adset: LEGACY, campaign: "demo_rec_c_legacy", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-20", "10:00"), key: "rec:legacy" });
    const [p] = await db()<{ id: string }[]>`
      insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at, result)
      values (${brand}, 'change_budget', 'adset', ${LEGACY}, ${db().json({ new_daily_budget_minor: String(PHP(1200)), ad_account_id: acct })}, 'Raise', 'test.legacy', 'agent:cycle',
        'h-rec-legacy', 'rec-legacy', 'executed', ${at("2026-12-06", "10:00")}, ${db().json({ daily_budget_minor: String(PHP(1200)) })})
      returning id`;
    await db()`insert into audit_log (brand_id, actor, action, target, proposal_id, detail) values (${brand}, 'system:executor', 'execution.change_budget', ${`adset:${LEGACY}`}, ${p.id},
      ${db().json({ before: { daily_budget_minor: String(PHP(1000)) } })})`;
    // the only decision naming the proposal is a hold record carrying the same old amount: never adopted
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, adset_meta_id, rationale, rule_ref, source, status, proposal_id, old_value)
      values (${brand}, ${`cycle-hold:${acct}:${D}:${LEGACY}`}, 'increase', ${acct}, ${LEGACY}, 'Held', 'cycle:noon', 'loop', 'held', ${p.id}, ${db().json({ dailyBudgetMinor: String(PHP(1000)) })})`;
    try {
      expect(await sys((tx) => adoptLegacyIncreases(tx, brand, NOON))).toBe(0);
      expect(await db()`select 1 from increase_records where budget_owner_meta_id = ${LEGACY}`).toHaveLength(0);
      // the same row as an ordinary decision is adopted: the seed is a real legacy increase, so the filter is what refused it
      await db()`update autopilot_decisions set key = 'test-rec:legacy' where brand_id = ${brand} and proposal_id = ${p.id}`;
      expect(await sys((tx) => adoptLegacyIncreases(tx, brand, NOON))).toBe(1);
    } finally {
      await db()`delete from increase_records where budget_owner_meta_id = ${LEGACY}`;
      await db()`delete from autopilot_decisions where brand_id = ${brand} and proposal_id = ${p.id}`;
      await db()`delete from proposals where id = ${p.id}`;
      await db()`delete from discovery_tests where id = ${testId}`;
    }
  });
});
