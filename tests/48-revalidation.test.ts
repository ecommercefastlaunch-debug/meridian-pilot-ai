import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, launchMoveId, setNow, stampSync, measurableStep } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import type { Db } from "@/lib/db";
import { assessIncrease, thresholds, type Economics } from "@/autopilot/economics";
import { currentPlans, publishPlans, reviewAction, submitPlan, type PlanActionRow } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { refreshData } from "@/cycle/refresh";
import { revalidatePlans } from "@/cycle/revalidate";
import { movesInputFor } from "@/cycle/evidence";
import { nextPlanLabel } from "@/cycle/clock";
import { MetaApiError } from "@/meta/errors";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";

// the re-derivation's evidence read, wrapped so a case can make it fail once inside the database (a real SQL error)
vi.mock("@/cycle/evidence", async (orig) => {
  const real = await orig<typeof import("@/cycle/evidence")>();
  return { ...real, movesInputFor: vi.fn(real.movesInputFor) };
});
const failOnce = () => vi.mocked(movesInputFor).mockImplementationOnce(async (tx: Db) => {
  await tx`select 1 / 0`;
  throw new Error("unreachable");
});

/**
 * Revalidation (finish-core decision 7): at 18:00 and before the first dispatch the stored plan is re-derived from today's
 * evidence with the noon planner. It only removes: survivors keep every stored field, and nothing is added. Demo data only.
 */
const D = "2026-12-12";
const NOON = at(D, "12:00");
const EIGHT = at(D, "20:00");
const TEN = at(D, "22:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));

const TEST = "demo_rv_test"; // a test past its approved 5 days: pause
const LOSER = "demo_rv_lose"; // a losing scaling ad set: pause, which funds the increase below
const READY = "demo_rv_ready"; // a test ready to scale: budget increase funded by pausing LOSER
const OBJECTS = [
  { adset: TEST, campaign: "demo_rv_c_test", name: "Revalidation test 1", budget: PHP(300) },
  { adset: LOSER, campaign: "demo_rv_c_lose", name: "Revalidation old winner", budget: PHP(3700) },
  { adset: READY, campaign: "demo_rv_c_ready", name: "Revalidation ready test", budget: PHP(300) },
];

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let seed: ReturnType<typeof cycleSeed>;
let asset: string; // the ranked creative the plan tests

const moves = () => [`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`, launchMoveId(`cand:${asset}`)];
/** What revalidation removed; it must have run. */
const revalidate = async (now: Date) => {
  const r = await sys((tx) => revalidatePlans(tx, brand, now));
  expect(r.error).toBeNull();
  return r.removed;
};
/** Meta asks the cutoff to wait whenever it reads this object (the action is deferred, nothing is sent). */
function busyOn(metaId: string): { factory: AdapterFactory; writes: string[] } {
  const writes: string[] = [];
  const factory: AdapterFactory = async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          if (prop === "getObject" && args[1] === metaId) throw new MetaApiError("throttled", "Meta asked us to slow down");
          if (prop === "setStatus" || prop === "setDailyBudget") writes.push(`${prop}:${String(args[1])}`);
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
  return { factory, writes };
}
const plans = () => sys((tx) => currentPlans(tx, brand, D));
const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const snapshot = () => db()`select id, kind, move_id, proposed, spend_impact_minor, funded_by, idempotency_key from plan_actions where brand_id = ${brand} order by id`;

/** Submitted at noon (every move by default), published at 8 PM. */
async function published(moveIds = moves()) {
  await setNow(NOON);
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Revalidation case", actions: moveIds.map((m) => ({ move_id: m })) }, NOON, "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, EIGHT, "test"));
  const [p] = await plans();
  expect(p.status).toBe("published");
  return p;
}

/** After the plan was published, a 17:30 sync reads READY's purchases falling to nothing; the ad set itself is unchanged on Meta. */
const worsenReady = () => db()`update insights_daily set actions = '{"purchase":0}', action_values = '{"purchase":0}', fetched_at = ${at(D, "17:30")} where object_meta_id = ${READY}`;

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  await measurableStep(brand, owner); // a 50% step: the PHP 300 ready test's promotion can be measured (final wave I2)
  await setNow(NOON);
  for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
  seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_rv_c_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "rv:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(TEST, d, PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_rv_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "rv:lose" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
  await seed.discoveryTest({ adset: READY, campaign: "demo_rv_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "rv:ready" });
  for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);
  asset = await seed.candidate("Revalidation hook", 10);
}, 120_000);

beforeEach(async () => {
  vi.mocked(movesInputFor).mockReset();
  vi.mocked(movesInputFor).mockImplementation((await vi.importActual<typeof import("@/cycle/evidence")>("@/cycle/evidence")).movesInputFor);
  await db()`truncate plan_review_events`;
  await db()`delete from budget_reservations where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from increase_records where proposal_id in (select id from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle')`;
  await db()`delete from proposals where brand_id = ${brand} and proposed_by = 'agent:cycle'`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from meta_calls`;
  await db()`update discovery_tests set state = case idempotency_key when 'rv:test' then 'testing' when 'rv:lose' then 'scaling' else 'ready_to_scale' end,
    state_reason = null, paused_at = null, decided_at = null where brand_id = ${brand} and idempotency_key in ('rv:test', 'rv:lose', 'rv:ready')`;
  await db()`update insights_daily set actions = '{"purchase":2}', action_values = '{"purchase":120000}', fetched_at = ${at(D, "11:30")} where object_meta_id = ${READY}`;
  await db()`update insights_daily set actions = '{"purchase":0}', action_values = '{"purchase":0}' where object_meta_id = ${LOSER}`;
  await db()`update discovery_candidates set status = 'eligible' where brand_id = ${brand} and asset_id = ${asset}`;
  for (const o of OBJECTS) await demoAdset(brand, acct, owner, o);
  await stampSync(brand, acct, at(D, "21:30"));
});

describe("revalidation", () => {
  it("labels the next plan at noon on the next Manila day", () => {
    expect(nextPlanLabel(at(D, "18:00"))).toBe("12:00 PM on 2026-12-13");
    expect(nextPlanLabel(at(D, "23:59"))).toBe("12:00 PM on 2026-12-13");
  });

  it("revalidation only removes: survivors are identical and nothing is added", async () => {
    const p = await published();
    const increaseId = byMove(p.actions, `budget_increase:${READY}`).id;
    const before = await snapshot();
    await worsenReady();
    const removed = await revalidate(at(D, "18:00"));
    const after = await snapshot();
    expect(after).toEqual(before);
    expect(removed.map((r) => r.actionId)).toEqual([increaseId]);
    expect(removed[0].reason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
    const rows = await db()<{ move_id: string; review_status: string; invalid_reason: string | null }[]>`select move_id, review_status, invalid_reason from plan_actions where plan_id = ${p.id} order by move_id`;
    expect(Object.fromEntries(rows.map((r) => [r.move_id, r.review_status]))).toEqual({
      [`pause:${TEST}`]: "pending", [`pause:${LOSER}`]: "pending", [`budget_increase:${READY}`]: "invalidated", [launchMoveId(`cand:${asset}`)]: "pending",
    });
    expect(rows.find((r) => r.move_id === `budget_increase:${READY}`)!.invalid_reason).toBe(removed[0].reason);
  });

  it("an unchanged plan whose evidence still holds keeps every action", async () => {
    const p = await published();
    const before = await snapshot();
    expect(await revalidate(at(D, "18:00"))).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect((await plans())[0].actions.every((a) => a.reviewStatus === "pending")).toBe(true);
    expect(p.actions).toHaveLength(4);
  });

  it("prior veto: a disapproved action stays disapproved and never runs", async () => {
    const p = await published();
    const launch = byMove(p.actions, launchMoveId(`cand:${asset}`));
    await sys((tx) => reviewAction(tx, brand, owner, launch.id, "disapprove", "app", at(D, "21:00")));
    await revalidate(TEN);
    const [row] = await db()<{ review_status: string }[]>`select review_status from plan_actions where id = ${launch.id}`;
    expect(row.review_status).toBe("disapproved");
    await setNow(TEN);
    await runCutoff(brand, TEN, { caller: "test", factory: countingFactory().factory });
    const after = byMove((await plans())[0].actions, launchMoveId(`cand:${asset}`));
    expect({ execStatus: after.execStatus, reason: after.skipReason, review: after.reviewStatus }).toEqual({ execStatus: "skipped", reason: "You disapproved this", review: "disapproved" });
  });

  it("a launch is not removed because another candidate now ranks higher", async () => {
    const p = await published();
    const launch = byMove(p.actions, launchMoveId(`cand:${asset}`));
    const higher = [await seed.candidate("A newer hook", 50), await seed.candidate("An even newer hook", 60)];
    try {
      expect(await revalidate(at(D, "18:00"))).toEqual([]);
      await db()`update discovery_candidates set status = 'blocked', blocked_reason = 'Claims check failed' where brand_id = ${brand} and asset_id = ${asset}`;
      const removed = await revalidate(at(D, "18:05"));
      expect(removed.map((r) => r.actionId)).toEqual([launch.id]);
      expect(removed[0].reason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
    } finally {
      await db()`delete from discovery_candidates where brand_id = ${brand} and asset_id = any(${higher})`;
    }
  });

  it("a launch is judged over every candidate row of its creative, never on one row picked by time", async () => {
    const p = await published();
    const launch = byMove(p.actions, launchMoveId(`cand:${asset}`));
    const [orig] = await db()<{ key: string; offer_id: string; ad_account_meta_id: string; updated_at: Date }[]>`
      select key, offer_id, ad_account_meta_id, updated_at from discovery_candidates where brand_id = ${brand} and asset_id = ${asset}`;
    /** Another row of the same creative (a second copy variant or offer), stamped at the same moment as the planned one. */
    const sibling = (key: string, status: string) => db()`insert into discovery_candidates (brand_id, key, source, asset_id, offer_id, ad_account_meta_id, hook, rank, reasons, status, updated_at)
      values (${brand}, ${key}, 'drive', ${asset}, ${orig.offer_id}, ${orig.ad_account_meta_id}, 'Revalidation hook', 10, ${db().json(["Strong hook"])}, ${status}, ${orig.updated_at})`;
    const reinsertOriginal = async (status: string) => {
      await db()`delete from discovery_candidates where brand_id = ${brand} and key = ${orig.key}`;
      await sibling(orig.key, status);
    };
    try {
      // an eligible row and a tested sibling with the same updated_at: noon still offers the creative
      await sibling(`${orig.key}:variant-2`, "tested");
      expect(await revalidate(at(D, "18:00"))).toEqual([]);

      // the not-offered row first by key and by insert order, the eligible one after it
      await db()`delete from discovery_candidates where brand_id = ${brand} and asset_id = ${asset} and key <> ${orig.key}`;
      await db()`delete from discovery_candidates where brand_id = ${brand} and key = ${orig.key}`;
      await sibling(`a-first:${asset}`, "blocked");
      await sibling(orig.key, "eligible");
      expect(await revalidate(at(D, "18:05"))).toEqual([]);

      // no row of the creative is offered any more: the launch is removed
      await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and key = ${orig.key}`;
      const removed = await revalidate(at(D, "18:10"));
      expect(removed.map((r) => r.actionId)).toEqual([launch.id]);
      expect(removed[0].reason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
    } finally {
      await db()`delete from discovery_candidates where brand_id = ${brand} and asset_id = ${asset} and key <> ${orig.key}`;
      await reinsertOriginal("eligible");
    }
  });

  it("a pause or a decrease is never removed by revalidation", async () => {
    // a scaling ad set whose last increase was held with a "reverse" verdict: the rules offer a decrease back to PHP 1,000
    const DEC = "demo_rv_dec";
    await demoAdset(brand, acct, owner, { adset: DEC, campaign: "demo_rv_c_dec", name: "Revalidation reverse", budget: PHP(1200) });
    await seed.discoveryTest({ adset: DEC, campaign: "demo_rv_c_dec", state: "scaling", daily: PHP(1200), startedAt: at("2026-11-25", "10:00"), key: "rv:dec" });
    const econ: Economics = {
      offerId: "o", version: 1, currency: "PHP", revenueMinor: PHP(600), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n, desiredContributionMinor: PHP(200),
      costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "test", effectiveDate: "2026-12-01",
    };
    const window = (spend: bigint, purchases: number) => ({ days: 3, spendMinor: spend, purchases, valueMinor: PHP(600) * BigInt(purchases), matured: true, covered: true });
    const reverse = assessIncrease({ baseline: window(PHP(3000), 10), after: window(PHP(4000), 11), thresholds: thresholds(econ, "PHP"), currency: "PHP", minPurchases: 3, allowReverse: true });
    await seed.increase({ adset: DEC, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "22:05"), status: "held", assessment: reverse, baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } });
    await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
    try {
      const p = await published([...moves(), `budget_decrease:${DEC}`]);
      // after publish the loser recovers (its matured days now show purchases) and reversing is turned off: today's rules
      // would offer neither the pause nor the decrease
      await db()`update insights_daily set actions = '{"purchase":10}', action_values = '{"purchase":600000}' where object_meta_id = ${LOSER}`;
      await db()`update autopilot_settings set allow_reverse = false where brand_id = ${brand}`;
      const removed = await revalidate(at(D, "18:00"));
      // and the increase the pause funds is re-derived with that funding assumed, as at noon
      expect(removed).toEqual([]);
      const ids = [byMove(p.actions, `pause:${LOSER}`).id, byMove(p.actions, `budget_decrease:${DEC}`).id];
      const rows = await db()<{ review_status: string; exec_status: string }[]>`select review_status, exec_status from plan_actions where id = any(${ids})`;
      expect(rows).toEqual([{ review_status: "pending", exec_status: "not_dispatched" }, { review_status: "pending", exec_status: "not_dispatched" }]);
    } finally {
      await db()`update autopilot_settings set allow_reverse = false where brand_id = ${brand}`;
      await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${DEC}`;
      await db()`delete from proposals where brand_id = ${brand} and target_meta_id = ${DEC} and proposed_by = 'test'`;
      await db()`update discovery_tests set state = 'stopped' where brand_id = ${brand} and idempotency_key = 'rv:dec'`;
      await db()`update demo_meta_state set data = data || '{"status":"PAUSED"}'::jsonb where meta_id = ${DEC}`;
      await db()`update meta_objects set status = 'PAUSED', effective_status = 'PAUSED' where meta_id = ${DEC}`;
    }
  });
});

describe("when the re-derivation fails", () => {
  const PLAN = () => [`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`];
  const rowsNow = async () => (await plans())[0].actions;

  it("the cutoff still runs the pauses, holds back the increase with the reason, and a later call sends it", async () => {
    await published(PLAN());
    await setNow(TEN);
    failOnce();
    const c = countingFactory();
    await runCutoff(brand, TEN, { caller: "test", factory: c.factory });
    let rows = await rowsNow();
    expect(byMove(rows, `pause:${TEST}`).execStatus).toBe("executed");
    expect(byMove(rows, `pause:${LOSER}`).execStatus).toBe("executed");
    const inc = byMove(rows, `budget_increase:${READY}`);
    expect({ exec: inc.execStatus, review: inc.reviewStatus, reason: inc.skipReason }).toEqual({
      exec: "deferred", review: "pending",
      reason: "Not sent: the plan could not be rechecked before sending (division by zero). Pauses and decreases still ran. It can still run before 11:59 PM; otherwise the next plan is made at 12:00 PM on 2026-12-13.",
    });
    expect(c.writes).not.toContain(`setDailyBudget:${READY}`);
    const [plan] = await db()<{ status: string; revalidated_at: Date | null }[]>`select status, revalidated_at from daily_plans where brand_id = ${brand}`;
    expect(plan).toEqual({ status: "executing", revalidated_at: null });

    // the fault is gone: the next call revalidates the plan and sends what survives
    await setNow(at(D, "22:10"));
    const again = countingFactory();
    await runCutoff(brand, at(D, "22:10"), { caller: "test", factory: again.factory });
    rows = await rowsNow();
    expect(byMove(rows, `budget_increase:${READY}`).execStatus).toBe("executed");
    expect(again.writes).toContain(`setDailyBudget:${READY}`);
    const [after] = await db()<{ revalidated_at: Date | null }[]>`select revalidated_at from daily_plans where brand_id = ${brand}`;
    expect(after.revalidated_at).toEqual(at(D, "22:10"));
  });

  it("the 18:00 refresh is still saved, notes the failure, and removes nothing for it", async () => {
    const p = await published(PLAN());
    await worsenReady();
    await setNow(at(D, "18:00"));
    failOnce();
    const r = await refreshData(brand, at(D, "18:00"), { caller: "test", factory: countingFactory().factory });
    expect(r.recheckFailed).toBe("division by zero");
    expect(r.flagged).toEqual([]);
    const [run] = await db()<{ status: string; result: { recheckFailed?: string } }[]>`select status, result from cycle_runs where brand_id = ${brand} and routine = 'refresh'`;
    expect(run).toMatchObject({ status: "done", result: { recheckFailed: "division by zero" } });
    const statuses = await db()<{ review_status: string }[]>`select review_status from plan_actions where plan_id = ${p.id}`;
    expect(statuses.every((x) => x.review_status === "pending")).toBe(true);
  });

  it("after one successful revalidation, a later cutoff call judges the plan no more", async () => {
    await published(PLAN());
    await setNow(TEN);
    // Meta is busy on the ad set the increase raises: the pauses run, the increase waits
    const busy = busyOn(READY);
    await runCutoff(brand, TEN, { caller: "test", factory: busy.factory });
    expect(byMove(await rowsNow(), `budget_increase:${READY}`).execStatus).toBe("deferred");
    // the evidence then turns against it; the plan was already revalidated after review closed, so it is not judged again
    await worsenReady();
    await setNow(at(D, "22:10"));
    const calls = vi.mocked(movesInputFor).mock.calls.length;
    await runCutoff(brand, at(D, "22:10"), { caller: "test", factory: countingFactory().factory });
    expect(vi.mocked(movesInputFor).mock.calls.length).toBe(calls);
    const rows = await rowsNow();
    expect(rows.every((a) => a.reviewStatus === "pending")).toBe(true);
    expect(byMove(rows, `budget_increase:${READY}`).execStatus).toBe("executed");
  });
});
