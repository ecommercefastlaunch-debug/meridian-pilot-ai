import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { currentPlans, publishPlans, reviewAction, submitPlan, type PlanActionRow } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { revalidatePlans } from "@/cycle/revalidate";
import { nextPlanLabel } from "@/cycle/clock";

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

const moves = () => [`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`, `launch_test:${asset}`];
const plans = () => sys((tx) => currentPlans(tx, brand, D));
const byMove = (rows: PlanActionRow[], moveId: string) => rows.find((r) => r.moveId === moveId)!;
const snapshot = () => db()`select id, kind, move_id, proposed, spend_impact_minor, funded_by, idempotency_key from plan_actions where brand_id = ${brand} order by id`;

/** Submitted at noon with every move, published at 8 PM. */
async function published() {
  await setNow(NOON);
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Revalidation case", actions: moves().map((m) => ({ move_id: m })) }, NOON, "test"));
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
  await db()`truncate plan_review_events`;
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
    const removed = await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")));
    const after = await snapshot();
    expect(after).toEqual(before);
    expect(removed.map((r) => r.actionId)).toEqual([increaseId]);
    expect(removed[0].reason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
    const rows = await db()<{ move_id: string; review_status: string; invalid_reason: string | null }[]>`select move_id, review_status, invalid_reason from plan_actions where plan_id = ${p.id} order by move_id`;
    expect(Object.fromEntries(rows.map((r) => [r.move_id, r.review_status]))).toEqual({
      [`pause:${TEST}`]: "pending", [`pause:${LOSER}`]: "pending", [`budget_increase:${READY}`]: "invalidated", [`launch_test:${asset}`]: "pending",
    });
    expect(rows.find((r) => r.move_id === `budget_increase:${READY}`)!.invalid_reason).toBe(removed[0].reason);
  });

  it("an unchanged plan whose evidence still holds keeps every action", async () => {
    const p = await published();
    const before = await snapshot();
    expect(await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")))).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect((await plans())[0].actions.every((a) => a.reviewStatus === "pending")).toBe(true);
    expect(p.actions).toHaveLength(4);
  });

  it("prior veto: a disapproved action stays disapproved and never runs", async () => {
    const p = await published();
    const launch = byMove(p.actions, `launch_test:${asset}`);
    await sys((tx) => reviewAction(tx, brand, owner, launch.id, "disapprove", "app", at(D, "21:00")));
    await sys((tx) => revalidatePlans(tx, brand, TEN));
    const [row] = await db()<{ review_status: string }[]>`select review_status from plan_actions where id = ${launch.id}`;
    expect(row.review_status).toBe("disapproved");
    await setNow(TEN);
    await runCutoff(brand, TEN, { caller: "test", factory: countingFactory().factory });
    const after = byMove((await plans())[0].actions, `launch_test:${asset}`);
    expect({ execStatus: after.execStatus, reason: after.skipReason, review: after.reviewStatus }).toEqual({ execStatus: "skipped", reason: "You disapproved this", review: "disapproved" });
  });

  it("a launch is not removed because another candidate now ranks higher", async () => {
    const p = await published();
    const launch = byMove(p.actions, `launch_test:${asset}`);
    const higher = [await seed.candidate("A newer hook", 50), await seed.candidate("An even newer hook", 60)];
    try {
      expect(await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")))).toEqual([]);
      await db()`update discovery_candidates set status = 'blocked', blocked_reason = 'Claims check failed' where brand_id = ${brand} and asset_id = ${asset}`;
      const removed = await sys((tx) => revalidatePlans(tx, brand, at(D, "18:05")));
      expect(removed.map((r) => r.actionId)).toEqual([launch.id]);
      expect(removed[0].reason).toMatch(/^No longer qualifies: .* The next plan is made at 12:00 PM on 2026-12-13\.$/);
    } finally {
      await db()`delete from discovery_candidates where brand_id = ${brand} and asset_id = any(${higher})`;
    }
  });

  it("a pause or a decrease is never removed by revalidation", async () => {
    const p = await published();
    // the loser recovers after publish: its matured days now show purchases, so the rules would not offer the pause today
    await db()`update insights_daily set actions = '{"purchase":10}', action_values = '{"purchase":600000}' where object_meta_id = ${LOSER}`;
    const removed = await sys((tx) => revalidatePlans(tx, brand, at(D, "18:00")));
    const pause = byMove(p.actions, `pause:${LOSER}`);
    expect(removed.map((r) => r.actionId)).not.toContain(pause.id);
    const [row] = await db()<{ review_status: string; exec_status: string }[]>`select review_status, exec_status from plan_actions where id = ${pause.id}`;
    expect(row).toEqual({ review_status: "pending", exec_status: "not_dispatched" });
    // the increase it funds is re-derived with that funding assumed, as at noon
    expect(removed).toEqual([]);
  });
});
