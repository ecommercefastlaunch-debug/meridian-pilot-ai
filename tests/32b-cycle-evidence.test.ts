import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, setNow, measurableStep } from "./cycle-helpers";
import { decisionEvidence, movesInputFor } from "@/cycle/evidence";
import { reviewIncreases } from "@/cycle/increases";
import { envelopes } from "@/cycle/moves";
import { assessIncrease, saveEconomics, thresholds } from "@/autopilot/economics";
import { recordDecision } from "@/autopilot/decisions";
import type { DemoIds } from "@/demo/seed";

/**
 * The noon evidence bundle for one ad account. Demo data only; nothing here reads or writes Meta.
 * Own file (not tests/32) so this brand is not shared with the refresh tests, which move a grant and mock a module.
 */
const D = "2026-12-12";
const NOW = at(D, "12:00");
const SCALE = "as_ev_scale";
const SCALE_CAMPAIGN = "c_ev_scale";
const TEST = "as_ev_test";
const PHP = (n: number) => BigInt(Math.round(n * 100));
let brand: string;
let acct: string;
let ids: DemoIds;

let seed: ReturnType<typeof cycleSeed>;
const insight = (...a: Parameters<typeof seed.insight>) => seed.insight(...a);
const adset = (...a: Parameters<typeof seed.adset>) => seed.adset(...a);
const discoveryTest = (...a: Parameters<typeof seed.discoveryTest>) => seed.discoveryTest(...a);

beforeAll(async () => {
  let owner: { id: string };
  ({ brand, acct, ids, owner } = await cycleBrand());
  await measurableStep(brand, owner); // a 50% step: the PHP 300 and PHP 1,000 steps below can be measured (final wave I2)
  seed = cycleSeed(brand, acct, ids, at(D, "11:30")); // fresh: within the 180-minute data age limit at noon
  await setNow(NOW);

  // A scaling ad set (a promoted test) whose budget went PHP 1,000 -> PHP 1,200 on Dec 6 (Manila).
  // 72 h conversion lag: matured through Dec 9. Before: Dec 3-5, PHP 3,000 for 10 purchases.
  // After: Dec 7-9, PHP 4,000 for 11 purchases. +PHP 1,000 for +1 purchase: RD's acceptance case.
  await adset(SCALE, SCALE_CAMPAIGN, "Masterclass winner", PHP(1200));
  await discoveryTest({ adset: SCALE, campaign: SCALE_CAMPAIGN, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "ev:scale" });
  for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await insight(SCALE, d, PHP(1000), p);
  for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 3]] as const) await insight(SCALE, d, PHP(s), p);
  // the increase is on record with its frozen baseline, still being measured
  await seed.increase({ adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "10:00"), baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } });

  // A test past its approved 5 days: the rules may pause it.
  await adset(TEST, "c_ev_test", "Masterclass test 1", PHP(300));
  await discoveryTest({ adset: TEST, campaign: "c_ev_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "ev:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight(TEST, d, PHP(200), 0);

  // A lesson from an earlier day.
  await sys((tx) => recordDecision(tx, { brandId: brand, key: "ev:lesson", kind: "hold", adAccountId: acct, rationale: "Held the winner: the extra spend did not pay for itself.",
    ruleRef: "autopilot.marginal", status: "held" }));
});

describe("evidence", () => {
  it("evidence lists allowed moves and prior lessons and holds no customer data", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.length).toBeGreaterThan(0);
    expect(e.priorLessons.some((l) => l.lesson.includes("did not pay for itself"))).toBe(true);
    expect(JSON.stringify(e)).not.toMatch(/@|phone|email/i);
    // JSON-safe for MCP: no bigint (stringify would throw) and no Date objects (they would not round-trip)
    expect(JSON.parse(JSON.stringify(e))).toEqual(e);
    expect(e.account).toMatchObject({ id: acct, currency: "PHP", timezone: "Asia/Manila" });
    expect(e.cycleDate).toBe(D);
    expect(e.authorization).toMatchObject({ dailyBudgetMinor: String(PHP(5000)), dailyBudget: "PHP 5,000.00" });
    expect(e.economics).toMatchObject({ currency: "PHP", maxCppMinor: String(PHP(400)), maxCpp: "PHP 400.00", basis: "verified" });
    expect(e.skill.version).toBeTruthy();
    expect(e.skill.guidance.length).toBeGreaterThan(0);
    expect(e.skill.guidance.length).toBeLessThanOrEqual(6000);
    for (const l of e.priorLessons) expect(l.lesson.length).toBeLessThanOrEqual(300);
  });

  it("the test past its approved limit gets a pause; windows cover only managed ad sets, each once", async () => {
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.find((m) => m.moveId === `pause:${TEST}`)).toMatchObject({ kind: "pause", spendImpactMinor: String(-PHP(300)) });
    const metaIds = e.windows.map((w) => w.metaId);
    expect([...metaIds].sort()).toEqual([SCALE, TEST].sort());
    const w = e.windows.find((x) => x.metaId === SCALE)!;
    expect(w.sinceChange).toMatchObject({ from: "2026-12-07", to: "2026-12-11" });
    expect(w.last7).toMatchObject({ from: "2026-12-05", to: "2026-12-11" });
    expect(w.yesterday).toMatchObject({ from: "2026-12-11", to: "2026-12-11", matured: false });
    expect(e.tests.map((t) => t.state).sort()).toEqual(["scaling", "testing"]);
    expect(e.tests.find((t) => t.state === "testing")!.verdict).toMatchObject({ state: "stopped", pause: true });
    // a scaling ad set is never also treated as a test
    expect(e.allowedMoves.filter((m) => m.metaId === SCALE).map((m) => m.kind)).not.toContain("pause");
    expect(e.ledger).toMatchObject({ allocationMinor: String(PHP(1000)), committedMinor: String(PHP(300)), openSlots: 2, unassignedMinor: String(PHP(100)) });
  });

  it("RD's acceptance case: +PHP 1,000 for +1 purchase after the last change is held, not scaled", async () => {
    // its review days (Dec 7-9) matured on Dec 12: the review holds it
    expect((await sys((tx) => reviewIncreases(tx, brand, NOW)))).toMatchObject([{ status: "held" }]);
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.allowedMoves.find((m) => m.metaId === SCALE && m.kind === "budget_increase")).toBeUndefined();
    const hold = e.holds.find((h) => h.subject === "Masterclass winner");
    expect(hold?.reason).toContain("PHP 1,000");
    expect(hold?.reason).toMatch(/marginal cost per purchase PHP 1,000\.00 against a PHP 400\.00 limit/);
  });

  it("is deterministic for the same data and time", async () => {
    const a = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    const b = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(b.allowedMoves).toEqual(a.allowedMoves);
    expect(b).toEqual(a);
  });

  it("I8: a scaling ad set past its end date is held as ended and offered no raise", async () => {
    // promoted under an authorization whose last day was Dec 11 (Manila): Meta stopped it at the end of that day
    await db()`update meta_objects set end_time = ${new Date("2026-12-11T15:59:59Z")} where meta_id = ${SCALE}`;
    try {
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
      expect(e.allowedMoves.filter((m) => m.metaId === SCALE)).toEqual([]);
      expect(e.holds.filter((h) => h.subject === "Masterclass winner")).toEqual([{ subject: "Masterclass winner", category: "evidence",
        reason: "Masterclass winner ended on 2026-12-11, the last day of the authorization it was promoted under; it does not restart by itself." }]);
      expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).scaling.some((l) => l.adsetMetaId === SCALE)).toBe(false);
    } finally {
      await db()`update meta_objects set end_time = null where meta_id = ${SCALE}`;
    }
  });

  it("an authorization limited to other campaigns leaves the scaling ad set out", async () => {
    await db()`update cycle_authorizations set campaign_ids = ${["c_somewhere_else"]} where brand_id = ${brand} and revoked_at is null`;
    try {
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
      expect(e.allowedMoves.some((m) => m.metaId === SCALE)).toBe(false);
      expect(e.windows.some((w) => w.metaId === SCALE)).toBe(false);
      expect(e.holds.find((h) => h.subject === "Masterclass winner")?.reason).toMatch(/not in the campaigns your standing authorization covers/i);
      // still spending, so it still counts against the scaling envelope
      expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).otherScalingCommittedMinor).toBe(PHP(1200));
    } finally {
      await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
    }
  });

  describe("fix round 1", () => {
    const cleanup = async () => {
      await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key like 'fx:%'`;
      await db()`delete from meta_objects where brand_id = ${brand} and meta_id like 'as_fx_%'`;
      await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id like 'as_fx_%'`;
      await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
      await db()`delete from increase_records where brand_id = ${brand} and budget_owner_meta_id like 'as_fx_%'`;
      await db()`delete from proposals where brand_id = ${brand} and idempotency_key like 'seed-increase:as_fx_%'`;
    };

    it("a second account's running tests do not reduce this account's open slots", async () => {
      try {
        await discoveryTest({ adset: "as_fx_other", campaign: "c_fx_other", state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "10:00"), key: "fx:other1", account: "act_demo_us" });
        await discoveryTest({ adset: "as_fx_other2", campaign: "c_fx_other2", state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "10:00"), key: "fx:other2", account: "act_demo_us" });
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.ledger).toMatchObject({ committedMinor: String(PHP(300)), openSlots: 2 });
      } finally { await cleanup(); }
    });

    it("excluded scaling ad sets still count against the envelope; unknown spending holds promotions", async () => {
      try {
        // a winner ready to scale: PHP 1,200 for 12 purchases since Dec 6
        await adset("as_fx_ready", "c_fx_ready", "Masterclass ready test", PHP(300));
        // started Dec 5: three full matured days after its start (Dec 7-9) are the promotion's baseline
        await discoveryTest({ adset: "as_fx_ready", campaign: "c_fx_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "fx:ready" });
        for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight("as_fx_ready", d, PHP(200), 2);
        const promoted = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(promoted.allowedMoves.find((m) => m.moveId === "budget_increase:as_fx_ready")).toBeTruthy();

        // a PHP 3,000 scaling ad set outside the authorized campaigns: 1,200 + 3,000 > the PHP 3,900 envelope
        await adset("as_fx_big", "c_fx_big", "Big winner elsewhere", PHP(3000));
        await discoveryTest({ adset: "as_fx_big", campaign: "c_fx_big", state: "scaling", daily: PHP(3000), startedAt: at("2026-11-20", "10:00"), key: "fx:big" });
        await db()`update cycle_authorizations set campaign_ids = ${[SCALE_CAMPAIGN]} where brand_id = ${brand} and revoked_at is null`;
        const input = await sys((tx) => movesInputFor(tx, brand, acct, NOW));
        expect(input.otherScalingCommittedMinor).toBe(PHP(3000));
        expect(input.scalingExposureUnknown).toBe(false);
        const full = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(full.allowedMoves.filter((m) => m.metaId === "as_fx_ready" && (m.kind === "budget_increase" || m.kind === "resume"))).toEqual([]);
        expect(full.holds.find((h) => h.subject === "Masterclass ready test")?.reason).toMatch(/^Ready to scale, but the ad sets on the scaling budget already use PHP 4,200\.00/);

        // a campaign-budget scaling ad set whose campaign is not synced: what it spends is unknown
        await db()`update cycle_authorizations set campaign_ids = null where brand_id = ${brand} and revoked_at is null`;
        await db()`delete from discovery_tests where brand_id = ${brand} and idempotency_key = 'fx:big'`;
        await adset("as_fx_cbo", "c_fx_cbo", "Campaign budget winner", null, { campaign: false }); // its campaign is not synced
        await discoveryTest({ adset: "as_fx_cbo", campaign: "c_fx_cbo", state: "scaling", daily: PHP(500), startedAt: at("2026-11-20", "10:00"), key: "fx:cbo" });
        const unknown = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect((await sys((tx) => movesInputFor(tx, brand, acct, NOW))).scalingExposureUnknown).toBe(true);
        expect(unknown.allowedMoves.filter((m) => m.kind === "budget_increase" || m.kind === "resume")).toEqual([]);
        expect(unknown.holds.find((h) => h.subject === "Masterclass ready test")?.reason).toMatch(/^Spending on some managed ad sets is unknown; sync first\./);
        expect(unknown.allowedMoves.find((m) => m.moveId === `pause:${TEST}`)).toBeTruthy(); // protective pauses still offered
      } finally { await cleanup(); }
    });

    it("a scaling ad set of an offer without economics is Profit unverified, and its budget still counts", async () => {
      try {
        await adset("as_fx_shop", "c_fx_shop", "Shop winner", PHP(500));
        await discoveryTest({ adset: "as_fx_shop", campaign: "c_fx_shop", state: "scaling", daily: PHP(500), startedAt: at("2026-11-20", "10:00"), key: "fx:shop", offer: ids.offers.shop });
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.holds.find((h) => h.subject === "Shop winner")).toMatchObject({ category: "economics", reason: expect.stringMatching(/^Profit unverified/) });
        expect(e.allowedMoves.some((m) => m.metaId === "as_fx_shop")).toBe(false);
        // it is a line judged on its own (missing) economics, so its budget counts in the scaling envelope
        const input = await sys((tx) => movesInputFor(tx, brand, acct, NOW));
        expect(input.scaling.find((l) => l.adsetMetaId === "as_fx_shop")?.thresholds.basis).toBe("missing");
        expect(envelopes(input).scalingCommittedMinor).toBe(PHP(1200) + PHP(500));
      } finally { await cleanup(); }
    });

    it("a ready test of an offer without economics is not promoted, but is still paused at its limit", async () => {
      try {
        // 8 purchases for PHP 800 since Dec 8: ready to scale, but its offer has no verified costs
        await adset("as_fx_shopready", "c_fx_shopready", "Shop ready test", PHP(300));
        await discoveryTest({ adset: "as_fx_shopready", campaign: "c_fx_shopready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-08", "10:00"), key: "fx:shopready", offer: ids.offers.shop });
        for (const d of ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight("as_fx_shopready", d, PHP(200), 2);
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.allowedMoves.filter((m) => m.metaId === "as_fx_shopready")).toEqual([]);
        expect(e.holds.find((h) => h.subject === "Shop ready test")?.reason).toMatch(/^Profit unverified/);

        // past its approved 5 days: the pause is still offered
        await db()`update discovery_tests set started_at = ${at("2026-12-06", "10:00")} where brand_id = ${brand} and idempotency_key = 'fx:shopready'`;
        const limit = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(limit.allowedMoves.filter((m) => m.metaId === "as_fx_shopready").map((m) => m.moveId)).toEqual(["pause:as_fx_shopready"]);
        expect(limit.holds.find((h) => h.subject === "Shop ready test")?.reason).toMatch(/^Profit unverified/);
      } finally { await cleanup(); }
    });

    it("a scaling ad set and a ready test with no offer are Profit unverified, never judged on another offer's economics", async () => {
      try {
        await adset("as_fx_nooffer", "c_fx_nooffer", "No-offer winner", PHP(500));
        await discoveryTest({ adset: "as_fx_nooffer", campaign: "c_fx_nooffer", state: "scaling", daily: PHP(500), startedAt: at("2026-11-20", "10:00"), key: "fx:nooffer" });
        await adset("as_fx_noready", "c_fx_noready", "No-offer ready test", PHP(300));
        await discoveryTest({ adset: "as_fx_noready", campaign: "c_fx_noready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "fx:noready" });
        for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) {
          await insight("as_fx_nooffer", d, PHP(200), 2);
          await insight("as_fx_noready", d, PHP(200), 2);
        }
        await db()`update discovery_tests set offer_id = null where brand_id = ${brand} and idempotency_key in ('fx:nooffer', 'fx:noready')`;
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        for (const name of ["No-offer winner", "No-offer ready test"]) {
          expect(e.holds.find((h) => h.subject === name)).toMatchObject({ category: "economics", reason: expect.stringMatching(/^Profit unverified/) });
        }
        expect(e.allowedMoves.filter((m) => ["as_fx_nooffer", "as_fx_noready"].includes(m.metaId ?? "") && (m.kind === "budget_increase" || m.kind === "resume"))).toEqual([]);
      } finally {
        await cleanup();
        await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id like 'as_fx_%'`;
      }
    });

    it("two offers in one account are each judged on their own economics", async () => {
      try {
        // offer B: PHP 1,000 before ads, PHP 200 wanted, so max CPP PHP 800; the masterclass offer allows PHP 400
        const offerB = await seed.secondOffer("Offer B", PHP(1000), PHP(200));
        const passed = assessIncrease({
          baseline: { days: 3, spendMinor: PHP(3000), purchases: 10, valueMinor: PHP(6000), matured: true, covered: true },
          after: { days: 3, spendMinor: PHP(4000), purchases: 15, valueMinor: PHP(9000), matured: true, covered: true },
          thresholds: thresholds({ offerId: "x", version: 1, currency: "PHP", revenueMinor: PHP(600), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n, desiredContributionMinor: PHP(200), costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "t", effectiveDate: "2026-12-01" }, "PHP"),
          currency: "PHP", minPurchases: 3, allowReverse: false,
        });
        for (const [as, name, offer] of [["as_fx_mc", "Masterclass scaler", ids.offers.masterclass], ["as_fx_b", "Offer B scaler", offerB]] as const) {
          await adset(as, `c_${as}`, name, PHP(1000));
          await discoveryTest({ adset: as, campaign: `c_${as}`, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-20", "10:00"), key: `fx:${as}`, offer });
          // the last 3 matured days at this budget: PHP 4,000 for 8 purchases (CPP PHP 500), PHP 1,000 attributed per purchase
          for (const [d, sp, p] of [["2026-12-07", 1334, 3], ["2026-12-08", 1333, 3], ["2026-12-09", 1333, 2]] as const) await insight(as, d, PHP(sp), p);
          await db()`update insights_daily set action_values = jsonb_build_object('purchase', (actions->>'purchase')::int * 100000) where brand_id = ${brand} and object_meta_id = ${as}`;
          await seed.increase({ adset: as, previous: PHP(800), next: PHP(1000), effectiveAt: at("2026-12-05", "10:00"), status: "passed", baseline: { from: "2026-12-01", to: "2026-12-03", spend: PHP(3000), purchases: 10 }, assessment: passed });
        }
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.holds.find((h) => h.subject === "Masterclass scaler")).toMatchObject({ category: "economics", metrics: { failed: ["pooled_cpp"], maxCppMinor: String(PHP(400)) } });
        expect(e.allowedMoves.find((m) => m.metaId === "as_fx_mc")).toBeUndefined();
        expect(e.allowedMoves.find((m) => m.moveId === "budget_increase:as_fx_b")).toMatchObject({ metrics: { maxCppMinor: String(PHP(800)), verdict: "increase_allowed" } });
      } finally {
        await cleanup();
        await db()`delete from insights_daily where brand_id = ${brand} and object_meta_id like 'as_fx_%'`;
      }
    });

    it("an offer with targets but no costs is Profit unverified: tests only, no scaling", async () => {
      try {
        await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: false, targetCppMinor: PHP(350), source: "test" }, "test"));
        // a ready test of the same offer, and a creative waiting for a test slot
        await adset("as_fx_ready", "c_fx_ready", "Masterclass ready test", PHP(300));
        await discoveryTest({ adset: "as_fx_ready", campaign: "c_fx_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "fx:ready" });
        for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await insight("as_fx_ready", d, PHP(200), 2);
        await seed.candidate("Targets-only hook", 4);
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
        expect(e.allowedMoves.filter((m) => m.kind === "budget_increase")).toEqual([]);
        expect(e.allowedMoves.filter((m) => m.kind === "resume" && (m.metaId === SCALE || m.metaId === "as_fx_ready"))).toEqual([]);
        expect(e.holds.find((h) => h.subject === "Masterclass winner")?.reason).toMatch(/^Profit unverified/);
        expect(e.holds.find((h) => h.subject === "Masterclass ready test")?.reason).toMatch(/^Profit unverified/);
        expect(e.allowedMoves.some((m) => m.kind === "launch_test")).toBe(true);
      } finally {
        await cleanup();
        await db()`delete from discovery_candidates where brand_id = ${brand} and hook = 'Targets-only hook'`;
        await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, "test"));
      }
    });

    it("an account without a known currency or time zone must be synced first", async () => {
      const restore = () => db()`update meta_assets set currency = 'PHP', timezone_name = 'Asia/Manila' where kind = 'ad_account' and meta_id = ${acct}`;
      try {
        await db()`update meta_assets set timezone_name = null where kind = 'ad_account' and meta_id = ${acct}`;
        await expect(sys((tx) => decisionEvidence(tx, brand, acct, NOW))).rejects.toThrow("Sync this ad account first");
        await restore();
        await db()`update meta_assets set currency = null where kind = 'ad_account' and meta_id = ${acct}`;
        await expect(sys((tx) => decisionEvidence(tx, brand, acct, NOW))).rejects.toThrow("Sync this ad account first");
      } finally { await restore(); }
    });
  });

  it("a structured previous budget written by the cycle is read back", async () => {
    // the cycle itself raised the scaling ad set PHP 1,000 -> PHP 1,200 on Dec 10; its record keeps the verified amounts in minor units
    const { recordId, proposalId } = await seed.increase({ adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-10", "22:00"), baseline: { from: "2026-12-07", to: "2026-12-09", spend: PHP(4000), purchases: 11 } });
    try {
      const input = await sys((tx) => movesInputFor(tx, brand, acct, NOW));
      expect(input.scaling.map((l) => l.adsetMetaId)).toEqual([SCALE]);
      expect(input.scaling[0].record!.previousBudgetMinor).toBe(100000n);
      expect(input.scaling[0].record).toMatchObject({ id: recordId, status: "unresolved", newBudgetMinor: 120000n });
    } finally {
      await db()`delete from increase_records where id = ${recordId}`;
      await db()`delete from proposals where id = ${proposalId}`;
    }
  });

  it("without an authorization the bundle still returns, with holds only", async () => {
    await db()`update cycle_authorizations set revoked_at = now() where brand_id = ${brand} and revoked_at is null`;
    await seed.candidate("Untested hook", 5); // a candidate waits, yet the missing authorization is the only reason nothing runs
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOW));
    expect(e.authorization).toBeNull();
    expect(e.allowedMoves).toEqual([]);
    expect(e.holds.length).toBeGreaterThan(0);
    expect(e.holds[0].reason).toMatch(/no standing authorization/i);
    expect(e.holds.map((h) => h.reason)).not.toContain("Confirm the test amount for this account");
  });
});
