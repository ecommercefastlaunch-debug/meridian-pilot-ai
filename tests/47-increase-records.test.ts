import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, setNow, stampSync } from "./cycle-helpers";
import { assessIncrease, thresholds, type Economics } from "@/autopilot/economics";
import { recordDecision } from "@/autopilot/decisions";
import { audit } from "@/domain/audit";
import { getSettings } from "@/autopilot/settings";
import { adoptLegacyIncreases, baselineWindow, dayCoverage, EVENT_CHANGED, latestIncrease, readBudgetMinor, reviewIncreases } from "@/cycle/increases";
import { decisionEvidence, movesInputFor } from "@/cycle/evidence";
import { allowedMoves } from "@/cycle/moves";
import { currentPlans, publishPlans, submitPlan } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { refreshData } from "@/cycle/refresh";
import type { DemoIds } from "@/demo/seed";
import type { AdapterFactory } from "@/domain/executor";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { createProposal } from "@/domain/proposals";
import { executeProposal } from "@/domain/executor";

/**
 * The increase record (decision 5) on demo data and the simulated Meta adapter: each confirmed increase is one typed row
 * with a frozen baseline, reviewed once its days mature, never overwriting a person's change.
 */
const PHP = (n: number) => BigInt(Math.round(n * 100));
const INC = "as_inc";
const NAME = "Increase winner";
const BASE = { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 };
const EFFECTIVE = at("2026-12-06", "22:05");
const REVIEW_DAYS = ["2026-12-07", "2026-12-08", "2026-12-09"];

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let seed: ReturnType<typeof cycleSeed>;

const econ: Economics = {
  offerId: "o", version: 1, currency: "PHP", revenueMinor: PHP(600), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n, desiredContributionMinor: PHP(200),
  costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "test", effectiveDate: "2026-12-01",
};
const window = (spend: bigint, purchases: number) => ({ days: 3, spendMinor: spend, purchases, valueMinor: PHP(600) * BigInt(purchases), matured: true, covered: true });
/** RD's acceptance case judged with reversing allowed: +PHP 1,000 for +1 purchase. */
const REVERSE = assessIncrease({ baseline: window(PHP(3000), 10), after: window(PHP(4000), 11), thresholds: thresholds(econ, "PHP"), currency: "PHP", minPurchases: 3, allowReverse: true });

/** The review days as RD's acceptance case reports them: PHP 4,000 for `purchases` purchases. */
async function reviewRows(purchases: [number, number, number]) {
  await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id = ${INC} and date between '2026-12-07' and '2026-12-09'`;
  for (const [k, d] of REVIEW_DAYS.entries()) await seed.insight(INC, d, PHP([1334, 1333, 1333][k]), purchases[k]);
}

/** The ad set back to one record: the PHP 1,000 -> PHP 1,200 increase of Dec 6, unresolved unless said otherwise. */
async function reseed(o: { status?: "unresolved" | "held"; assessment?: typeof REVERSE; adset?: string } = {}) {
  const adset = o.adset ?? INC;
  await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id = ${adset}`;
  await db()`delete from proposals where brand_id = ${brand} and target_meta_id = ${adset} and proposed_by = 'test'`;
  return seed.increase({ adset, previous: PHP(1000), next: PHP(1200), effectiveAt: EFFECTIVE, baseline: BASE, status: o.status, assessment: o.assessment });
}

const record = async (adset = INC) => (await sys((tx) => latestIncrease(tx, brand, adset)))!;
const moves = (now: Date) => sys(async (tx) => allowedMoves(await movesInputFor(tx, brand, acct, now)));

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  seed = cycleSeed(brand, acct, ids, at("2026-12-12", "05:00"));
  await seed.adset(INC, "c_inc", NAME, PHP(1200));
  await seed.discoveryTest({ adset: INC, campaign: "c_inc", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "inc:scale" });
  for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await seed.insight(INC, d, PHP(1000), p);
  await seed.insight(INC, "2026-12-06", PHP(1100), 3);
});

beforeEach(async () => {
  await db()`update autopilot_settings set conversion_lag_hours = 72, allow_reverse = false where brand_id = ${brand}`;
  await db()`update meta_objects set daily_budget_minor = ${PHP(1200)} where brand_id = ${brand} and meta_id = ${INC}`;
  await db()`delete from sync_state where brand_id = ${brand}`;
  await reviewRows([4, 4, 3]);
  await reseed();
});

describe("the increase record", () => {
  it("legacy string and object amounts round-trip; anything else is rejected", () => {
    for (const v of ["100000", 100000, { dailyBudgetMinor: "100000" }, { dailyBudgetMinor: 100000 }]) expect(readBudgetMinor(v)).toBe(100000n);
    for (const v of [null, undefined, {}, "PHP 1,000", "1e5", -5, 1.5, { dailyBudgetMinor: null }]) expect(readBudgetMinor(v)).toBeNull();
  });

  it("lag boundaries: reviewed from 00:00 on the day the last review day matures, at 24 h and at 72 h", async () => {
    for (const [lag, due] of [[72, "2026-12-12"], [24, "2026-12-10"]] as const) {
      await db()`update autopilot_settings set conversion_lag_hours = ${lag} where brand_id = ${brand}`;
      await db()`update increase_records set status = 'unresolved', status_reason = null, assessment = null, resolved_at = null, review_due_at = ${at(due, "00:00")}
        where brand_id = ${brand} and budget_owner_meta_id = ${INC}`;
      expect(await sys((tx) => reviewIncreases(tx, brand, new Date(at(due, "00:00").getTime() - 60_000)))).toEqual([]);
      expect((await sys((tx) => reviewIncreases(tx, brand, at(due, "00:00"))))[0]).toMatchObject({ status: "held" });
    }
  });

  it("the review dates follow the record: days after the change day, due once the last one matures", async () => {
    const r = await record();
    expect(r).toMatchObject({ reviewFrom: "2026-12-07", reviewTo: "2026-12-09", status: "unresolved", previousBudgetMinor: PHP(1000), newBudgetMinor: PHP(1200) });
    expect(r.reviewDueAt).toEqual(at("2026-12-12", "00:00"));
    expect(r.horizonEndsAt).toEqual(at("2026-12-19", "00:00"));
  });

  it("late attribution: purchases that arrive before the review is due are counted", async () => {
    await reviewRows([3, 3, 3]);
    expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-11", "18:00")))).toEqual([]);
    await reviewRows([5, 5, 5]);
    expect((await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00"))))[0]).toMatchObject({ status: "passed" });
    expect((await record()).assessment).toMatchObject({ verdict: "increase_allowed", extraPurchases: 5, extraSpendMinor: PHP(1000) });
  });

  it("missing data: a review day with no row and no later sync stays unresolved, then expires with the reason", async () => {
    await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id = ${INC} and date = '2026-12-08'`;
    await stampSync(brand, acct, at("2026-12-08", "18:00"));
    expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00")))).toEqual([]);
    expect((await record()).status).toBe("unresolved");
    const r = await record();
    const out = await sys((tx) => reviewIncreases(tx, brand, r.horizonEndsAt));
    expect(out).toEqual([{ id: r.id, status: "expired", reason: "The review horizon ended before these days were confirmed: 2026-12-08." }]);
    // never figures from an assessment made on unconfirmed days
    expect(out[0].reason).not.toMatch(/PHP \d/);
    expect(await record()).toMatchObject({ status: "expired", statusReason: out[0].reason });
  });

  it("a day with no row is zero only when a later sync confirms it", async () => {
    // lag 24 h: Dec 8 matures at 00:00 on Dec 9
    const cover = () => sys((tx) => dayCoverage(tx, acct, INC, "2026-12-07", "2026-12-09", 24));
    await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id = ${INC} and date = '2026-12-08'`;
    await stampSync(brand, acct, at("2026-12-08", "18:00"));
    expect(await cover()).toEqual({ covered: false, missing: ["2026-12-08"] });
    await stampSync(brand, acct, at("2026-12-09", "06:00"));
    expect(await cover()).toEqual({ covered: true, missing: [] });
    // a sync after the day ended but before it matured confirms nothing (lag 72 h: Dec 8 matures on Dec 11)
    expect(await sys((tx) => dayCoverage(tx, acct, INC, "2026-12-07", "2026-12-09", 72))).toEqual({ covered: false, missing: ["2026-12-08"] });
    // a sync more than the refetch window after the day does not confirm it
    await stampSync(brand, acct, at("2026-12-17", "06:00"));
    expect((await cover()).covered).toBe(false);
  });

  it("a review day fetched before it matured is unknown: the record waits until a sync after maturity", async () => {
    // lag 24 h: the review is due at 00:00 on Dec 10. The last good sync ran at 18:00 on Dec 9 (the last review day) and
    // every sync since failed, so Dec 9 is partial and its late purchases are missing.
    await db()`update autopilot_settings set conversion_lag_hours = 24 where brand_id = ${brand}`;
    await db()`update increase_records set review_due_at = ${at("2026-12-10", "00:00")} where brand_id = ${brand} and budget_owner_meta_id = ${INC}`;
    await db()`update insights_daily set fetched_at = ${at("2026-12-09", "18:00")} where brand_id = ${brand} and object_meta_id = ${INC} and date between '2026-12-07' and '2026-12-09'`;
    await stampSync(brand, acct, at("2026-12-09", "18:00"));
    expect(await sys((tx) => dayCoverage(tx, acct, INC, "2026-12-07", "2026-12-09", 24))).toEqual({ covered: false, missing: ["2026-12-09"] });
    expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-10", "00:00")))).toEqual([]);
    expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-11", "12:00")))).toEqual([]);
    expect(await record()).toMatchObject({ status: "unresolved", assessment: null });
    // a sync after the due time refetches the days: now they are known and the review resolves
    await db()`update insights_daily set fetched_at = ${at("2026-12-11", "13:00")} where brand_id = ${brand} and object_meta_id = ${INC} and date between '2026-12-07' and '2026-12-09'`;
    await stampSync(brand, acct, at("2026-12-11", "13:00"));
    expect((await sys((tx) => reviewIncreases(tx, brand, at("2026-12-11", "13:05"))))[0]).toMatchObject({ status: "held" });
  });

  it("a baseline is never frozen from days fetched before they matured", async () => {
    const { goalEvent } = await sys((tx) => getSettings(tx, brand));
    const base = () => sys((tx) => baselineWindow(tx, { adAccountId: acct, adsetMetaId: INC, tz: "Asia/Manila", goalEvent, lagHours: 72, now: at("2026-12-12", "12:00"), after: "2026-12-06" }));
    expect(await base()).toMatchObject({ from: "2026-12-07", to: "2026-12-09", days: 3, covered: true });
    // Dec 9 matures at 00:00 on Dec 12; a fetch at 20:00 on Dec 11 missed its late purchases
    await db()`update insights_daily set fetched_at = ${at("2026-12-11", "20:00")} where brand_id = ${brand} and object_meta_id = ${INC} and date = '2026-12-09'`;
    expect(await base()).toBeNull();
  });

  it("a review after the purchase event changed holds the record, unmeasured", async () => {
    try {
      await db()`update autopilot_settings set goal_event = 'COMPLETE_REGISTRATION' where brand_id = ${brand}`;
      expect(await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00")))).toEqual([{ id: (await record()).id, status: "held", reason: EVENT_CHANGED }]);
      expect(await record()).toMatchObject({ status: "held", statusReason: "The purchase event changed after this increase, so it is not measured", assessment: null });
      // the plan shows the record's own reason
      const r = await moves(at("2026-12-12", "12:00"));
      expect(r.holds).toContainEqual(expect.objectContaining({ subject: NAME, reason: EVENT_CHANGED }));
    } finally {
      await db()`update autopilot_settings set goal_event = 'PURCHASE' where brand_id = ${brand}`;
    }
  });

  it("an intervening edit: a budget changed outside Ads Pilot holds the record and offers no reverse", async () => {
    await db()`update meta_objects set daily_budget_minor = 110000 where meta_id = 'as_inc'`;
    expect((await sys((tx) => reviewIncreases(tx, brand, at("2026-12-12", "00:00"))))[0]).toMatchObject({ status: "held", reason: "Its budget was changed outside Ads Pilot after this increase, so it is not measured or reversed" });
    const r = await moves(at("2026-12-12", "12:00"));
    expect(r.moves.some((m) => m.kind === "budget_decrease")).toBe(false);
  });

  it("a second raise before maturity is impossible: one unresolved record per budget owner", async () => {
    await expect(seed.increase({ adset: "as_inc", previous: PHP(1200), next: PHP(1440), effectiveAt: at("2026-12-07", "22:05"), baseline: BASE })).rejects.toThrow(/increase_records_one_unresolved/);
    const r = await moves(at("2026-12-08", "12:00"));
    expect(r.moves.some((m) => m.kind === "budget_increase")).toBe(false);
    expect(r.holds.some((h) => /still being measured; review due 2026-12-12\./.test(h.reason))).toBe(true);
    expect(r.holds).toContainEqual(expect.objectContaining({ subject: NAME, reason: `The last increase on ${NAME} is still being measured; review due 2026-12-12.` }));
  });

  it("an old rollback never overwrites a human change", async () => {
    await reseed({ status: "held", assessment: REVERSE });
    await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
    const offered = await moves(at("2026-12-12", "12:00"));
    const dec = offered.moves.find((m) => m.kind === "budget_decrease" && m.metaId === INC);
    expect(dec).toMatchObject({ previous: { dailyBudgetMinor: "120000" }, proposed: { dailyBudgetMinor: "100000" }, metrics: { increaseRecordId: (await record()).id } });
    expect(dec!.spendImpactMinor).toBe(-PHP(200));
    await db()`update meta_objects set daily_budget_minor = 130000 where meta_id = ${INC}`;
    const later = await moves(at("2026-12-12", "12:00"));
    expect(later.moves.some((m) => m.kind === "budget_decrease")).toBe(false);
    expect(later.holds).toContainEqual(expect.objectContaining({ subject: NAME, reason: "Its budget is no longer what the increase set, so the old amount is not restored." }));
  });

  it("a reversal that runs restores the last verified amount and marks the record reversed", async () => {
    const D = "2026-12-12";
    await demoAdset(brand, acct, owner, { adset: "demo_inc", campaign: "demo_inc_c", name: "Increase case", budget: PHP(1200) });
    await seed.discoveryTest({ adset: "demo_inc", campaign: "demo_inc_c", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "inc:demo" });
    try {
      const { recordId } = await reseed({ adset: "demo_inc", status: "held", assessment: REVERSE });
      await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
      await setNow(at(D, "12:00"));
      const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Reverse the losing increase", actions: [{ move_id: "budget_decrease:demo_inc" }] }, at(D, "12:00"), "test"));
      expect(rejected).toEqual([]);
      await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
      await stampSync(brand, acct, at(D, "21:30"));
      await setNow(at(D, "22:00"));
      await runCutoff(brand, at(D, "22:00"), { caller: "test" });
      const [plan] = await sys((tx) => currentPlans(tx, brand, D));
      expect(plan.actions.find((a) => a.moveId === "budget_decrease:demo_inc")).toMatchObject({ execStatus: "executed" });
      const [state] = await db()<{ data: { daily_budget: string } }[]>`select data from demo_meta_state where meta_id = 'demo_inc' and kind = 'adset'`;
      expect(state.data.daily_budget).toBe("100000");
      expect(await record("demo_inc")).toMatchObject({ id: recordId, status: "reversed" });

      const again = countingFactory();
      await runCutoff(brand, at(D, "22:10"), { caller: "test", factory: again.factory });
      expect(again.writes).toEqual([]);
      expect(await db()`select id from increase_records where brand_id = ${brand} and budget_owner_meta_id = 'demo_inc'`).toHaveLength(1);
    } finally {
      await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and idempotency_key = 'inc:demo'`;
      await db()`delete from daily_plans where brand_id = ${brand}`;
      await db()`delete from cycle_runs where brand_id = ${brand}`;
    }
  });

  it("a budget decrease runs on stale data and needs no refresh: it adds no spend", async () => {
    const D = "2026-12-12";
    await demoAdset(brand, acct, owner, { adset: "demo_inc", campaign: "demo_inc_c", name: "Increase case", budget: PHP(1200) });
    await seed.discoveryTest({ adset: "demo_inc", campaign: "demo_inc_c", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "inc:demo:stale" });
    // the case above reversed this ad set tonight: its change (and the cooldown it starts) is not this case's
    const earlier = db()`select id from proposals where brand_id = ${brand} and target_meta_id = 'demo_inc' and proposed_by = 'agent:cycle'`;
    await db()`delete from autopilot_decisions where brand_id = ${brand} and proposal_id in (${earlier})`;
    await db()`delete from budget_reservations where proposal_id in (${earlier})`;
    await db()`delete from increase_records where proposal_id in (${earlier})`;
    await db()`delete from proposals where id in (${earlier})`;
    try {
      await reseed({ adset: "demo_inc", status: "held", assessment: REVERSE });
      await db()`update autopilot_settings set allow_reverse = true where brand_id = ${brand}`;
      await setNow(at(D, "12:00"));
      const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Reverse the losing increase", actions: [{ move_id: "budget_decrease:demo_inc" }] }, at(D, "12:00"), "test"));
      expect(rejected).toEqual([]);
      await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
      // the data is from the 18:00 refresh (240 minutes old at 10 PM); Meta would fail every insights read, were one made
      await stampSync(brand, acct, at(D, "18:00"));
      const insightsDown: AdapterFactory = async (id, p) => {
        const inner = await adapterForConnection(id, p);
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === "getInsightsDaily") return async () => { throw new MetaApiError("transient", "Meta is temporarily unavailable"); };
            return Reflect.get(target, prop, receiver);
          },
        });
      };
      const c = countingFactory({ inner: insightsDown });
      await setNow(at(D, "22:00"));
      await runCutoff(brand, at(D, "22:00"), { caller: "test", factory: c.factory });
      const [plan] = await sys((tx) => currentPlans(tx, brand, D));
      expect(plan.actions.find((a) => a.moveId === "budget_decrease:demo_inc")).toMatchObject({ execStatus: "executed" });
      expect(c.writes).toEqual(["setDailyBudget:demo_inc"]);
      expect(c.reads.filter((r) => r.startsWith("listObjects:") || r.startsWith("getInsightsDaily:"))).toEqual([]); // no refresh was needed
    } finally {
      await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and idempotency_key = 'inc:demo:stale'`;
      await db()`delete from daily_plans where brand_id = ${brand}`;
      await db()`delete from cycle_runs where brand_id = ${brand}`;
    }
  });

  it("a decrease that also moves the end date extends delivery, so stale data still blocks it", async () => {
    // no successful sync on record (beforeEach clears sync_state)
    const target = (await db()<{ daily_budget_minor: bigint }[]>`select daily_budget_minor from meta_objects where meta_id = ${INC}`)[0];
    const lower = (BigInt(target.daily_budget_minor) - PHP(200)).toString();
    const mk = (params: Record<string, unknown>) => sys((tx) => createProposal(tx, { brandId: brand, action: "change_budget", targetMetaId: INC, adAccountId: acct,
      params, rationale: "t", evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: "PHP", ruleRef: "t", proposedBy: "user:test" }));
    const withEnd = (await mk({ new_daily_budget_minor: lower, new_end_time: "2026-12-31T15:59:59.000Z" })).proposal;
    const r = await executeProposal(withEnd.id, { kind: "user", id: owner.id, role: "owner" });
    expect(r.status === "blocked" ? r.reasons.some((x) => /^No successful (structure|insights) sync yet$/.test(x)) : r).toBe(true);
    const plain = (await mk({ new_daily_budget_minor: lower })).proposal;
    const p = await executeProposal(plain.id, { kind: "user", id: owner.id, role: "owner" });
    expect(p.status === "blocked" ? p.reasons.filter((x) => /sync/.test(x)) : []).toEqual([]);
    await db()`delete from proposals where id in (${withEnd.id}, ${plain.id})`;
  });

  it("legacy increases are adopted only with one agreeing, verified old amount", async () => {
    const legacy = async (adset: string, name: string, oldValue: unknown, baseline: Record<string, unknown> | null) => {
      await seed.adset(adset, `${adset}_c`, name, PHP(1200));
      const testId = await seed.discoveryTest({ adset, campaign: `${adset}_c`, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: `inc:${adset}` });
      const [p] = await db()<{ id: string }[]>`
        insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at, result)
        values (${brand}, 'change_budget', 'adset', ${adset}, ${db().json({ new_daily_budget_minor: "120000" })}, 'Promote', 'autopilot.promote', 'agent:autopilot', ${`h-${adset}`}, ${`legacy:${adset}`},
          'executed', ${EFFECTIVE}, ${db().json({ status: "ACTIVE", daily_budget_minor: 120000 })})
        returning id`;
      await sys((tx) => audit(tx, { brandId: brand, actor: "agent:autopilot", action: "execution.change_budget", target: adset, proposalId: p.id,
        detail: { before: { status: "ACTIVE", daily_budget_minor: 100000n }, after: { status: "ACTIVE", daily_budget_minor: 120000n } } }));
      await sys((tx) => recordDecision(tx, { brandId: brand, key: `legacy:${adset}`, kind: "promote", adAccountId: acct, adsetMetaId: adset, testId, rationale: "Promoted to scaling.",
        oldValue, newValue: "120000", baseline, currency: "PHP", ruleRef: "autopilot.promote", status: "executed", proposalId: p.id }));
    };
    try {
      await legacy("as_leg_scalar", "Legacy scalar", "100000", { from: "2026-12-03", to: "2026-12-05", days: 3, spendMinor: "300000", purchases: 10, valueMinor: "600000" });
      await legacy("as_leg_object", "Legacy object", { dailyBudgetMinor: "100000" }, null);
      await legacy("as_leg_conflict", "Legacy conflict", "90000", null);
      expect(await sys((tx) => adoptLegacyIncreases(tx, brand, at("2026-12-12", "12:00")))).toBe(2);
      expect(await record("as_leg_scalar")).toMatchObject({ status: "unresolved", kind: "promotion", previousBudgetMinor: PHP(1000), newBudgetMinor: PHP(1200), baselineFrom: "2026-12-03", baselineSpendMinor: PHP(3000) });
      expect(await record("as_leg_object")).toMatchObject({ status: "held", statusReason: "Adopted without a frozen baseline; not measured", previousBudgetMinor: PHP(1000) });
      expect(await sys((tx) => latestIncrease(tx, brand, "as_leg_conflict"))).toBeNull();
      // adopting again changes nothing
      expect(await sys((tx) => adoptLegacyIncreases(tx, brand, at("2026-12-12", "12:00")))).toBe(0);
      const r = await moves(at("2026-12-12", "12:00"));
      expect(r.moves.some((m) => m.metaId === "as_leg_conflict")).toBe(false);
      expect(r.holds).toContainEqual(expect.objectContaining({ subject: "Legacy conflict", reason: "No verified record of the last increase on Legacy conflict, so it is not raised or reversed automatically." }));
    } finally {
      await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and idempotency_key like 'inc:as_leg_%'`;
    }
  });

  it("a refresh that sees a failed review holds the record, and the next plan offers no increase", async () => {
    try {
      await setNow(at("2026-12-12", "06:00"));
      await refreshData(brand, at("2026-12-12", "06:00"), { caller: "test" });
      expect(await record()).toMatchObject({ status: "held", assessment: { verdict: "hold" } });
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-12", "12:00")));
      expect(e.allowedMoves.some((m) => m.metaId === INC && m.kind === "budget_increase")).toBe(false);
      expect(e.holds.find((h) => h.subject === NAME)?.reason).toMatch(/^Hold: PHP 1,000\.00 extra spend brought 1 extra purchase/);
    } finally {
      await db()`delete from cycle_runs where brand_id = ${brand}`;
    }
  });
});
