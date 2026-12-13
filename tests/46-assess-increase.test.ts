import { describe, expect, it } from "vitest";
import { assessIncrease, pooledChecks, thresholds, type AssessWindow, type Economics } from "@/autopilot/economics";

const m = (n: number) => BigInt(n) * 100n;
const econ = (currency: string, revenue: number, desired: number): Economics => ({
  offerId: "o1", version: 1, currency, revenueMinor: m(revenue), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n,
  desiredContributionMinor: m(desired), costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "test", effectiveDate: "2026-12-11",
});

const th = thresholds(econ("PHP", 600, 200), "PHP"); // contribution before ads 60000n, max CPP 40000n
const w = (spend: bigint, purchases: number): AssessWindow => ({ days: 3, spendMinor: spend, purchases, valueMinor: BigInt(purchases) * 60_000n, matured: true, covered: true });
const run = (after: AssessWindow, o: Partial<Parameters<typeof assessIncrease>[0]> = {}) => assessIncrease({ baseline: w(300_000n, 10), after, thresholds: th, currency: "PHP", minPurchases: 3, allowReverse: false, ...o });

describe("assessIncrease", () => {
  it("15 purchases: marginal CPP PHP 200, extra contribution PHP 2,000, increase allowed", () => {
    expect(run(w(400_000n, 15))).toMatchObject({ version: 1, verdict: "increase_allowed", failed: [], extraSpendMinor: 100_000n, extraPurchases: 5, marginalCpp: { spendMinor: 100_000n, purchases: 5 }, marginalCppDisplayMinor: 20_000n, extraContributionMinor: 200_000n });
  });
  it("12 purchases: blended PHP 333.33 looks fine, marginal PHP 500 holds", () => {
    expect(run(w(400_000n, 12))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp"], marginalCppDisplayMinor: 50_000n, pooledCppDisplayMinor: 33_333n, extraContributionMinor: 20_000n });
  });
  it("11 purchases: extra contribution -PHP 400, reverse when authorized, else hold", () => {
    expect(run(w(400_000n, 11))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp", "contribution"], marginalCppDisplayMinor: 100_000n, extraContributionMinor: -40_000n });
    expect(run(w(400_000n, 11), { allowReverse: true }).verdict).toBe("reverse");
  });
  it("10 or fewer: no positive lift, no marginal CPP at all, no further increase", () => {
    for (const p of [10, 9]) {
      const a = run(w(400_000n, p));
      expect(a).toMatchObject({ verdict: "no_further_increase", marginalCpp: null, marginalCppDisplayMinor: null });
      expect(a.failed).toContain("no_lift");
      expect(a.explanation).not.toMatch(/PHP 0\.00 (a|per) purchase/);
      expect(run(w(400_000n, p), { allowReverse: true }).verdict).toBe("reverse");
    }
  });
  it("exact equality at the limit passes; one centavo over holds though it still displays PHP 400.00", () => {
    expect(run(w(500_000n, 15)).verdict).toBe("increase_allowed"); // +200_000 for 5 = exactly 40_000
    expect(run(w(500_001n, 15))).toMatchObject({ verdict: "hold", failed: ["marginal_cpp"], marginalCppDisplayMinor: 40_000n });
  });
  it("zero extra contribution holds", () => {
    const even = thresholds(econ("PHP", 600, 0), "PHP"); // max CPP 60000n
    expect(run(w(360_000n, 11), { thresholds: even })).toMatchObject({ verdict: "hold", failed: ["contribution"], extraContributionMinor: 0n });
  });
  it("missing costs: Profit unverified, never an increase", () => {
    const a = run(w(400_000n, 15), { thresholds: thresholds({ ...econ("PHP", 600, 200), costsKnown: false, targetCppMinor: 35_000n }, "PHP") });
    expect(a).toMatchObject({ verdict: "profit_unverified", failed: ["costs_unknown"] });
    expect(a.explanation).toMatch(/^Profit unverified/);
  });
  it("immature, uncovered, unequal or too-small evidence holds with that one reason", () => {
    expect(run({ ...w(400_000n, 15), matured: false }).failed).toEqual(["immature"]);
    expect(run({ ...w(400_000n, 15), covered: false }).failed).toEqual(["coverage"]);
    expect(run({ ...w(400_000n, 15), days: 2 }).failed).toEqual(["window"]);
    expect(run(w(300_000n, 12)).failed).toEqual(["no_spend_delta"]);
    expect(run(w(339_999n, 12)).failed).toEqual(["min_evidence"]);
  });
});

describe("pooledChecks and the ROAS floor (final wave, hardening)", () => {
  // max CPP PHP 400 on PHP 600 revenue: the floor from costs is 600/400 = 1.5
  const win = (spend: bigint, purchases: number, value: bigint): AssessWindow => ({ days: 3, spendMinor: spend, purchases, valueMinor: value, matured: true, covered: true });

  it("the ROAS floor is the stricter of revenue / max CPP and the owner's target", () => {
    expect(th.minRoasRatio).toEqual({ num: 60_000n, den: 40_000n });
    const above = thresholds({ ...econ("PHP", 600, 200), targetRoas: 2 }, "PHP");
    expect(above.minRoasRatio).toEqual({ num: 20_000n, den: 10_000n }); // 2.0 > 1.5: the target decides
    expect(above.minRoas).toBe(2);
    const below = thresholds({ ...econ("PHP", 600, 200), targetRoas: 1.2 }, "PHP");
    expect(below.minRoasRatio).toEqual({ num: 60_000n, den: 40_000n }); // 1.2 < 1.5: never looser than the costs allow
    expect(below.minRoas).toBe(1.5);
    // a cost per purchase target under the max CPP tightens the floor too: 600/300 = 2
    expect(thresholds({ ...econ("PHP", 600, 200), targetCppMinor: m(300) }, "PHP").minRoasRatio).toEqual({ num: 60_000n, den: 30_000n });
    // targets only, no verified costs: no exact floor
    expect(thresholds({ ...econ("PHP", 600, 200), costsKnown: false, targetRoas: 2 }, "PHP").minRoasRatio).toBeNull();
  });

  it("each pooled check fails on its own, exactly at its edge", () => {
    // PHP 1,200 for 3 purchases worth PHP 1,800: CPP exactly 400, ROAS exactly 1.5, exactly 3 purchases
    expect(pooledChecks(win(m(1200), 3, m(1800)), th, 3)).toEqual([]);
    expect(pooledChecks(win(m(1200) + 1n, 3, m(1800) + 2n), th, 3)).toEqual(["pooled_cpp"]); // one centavo over the CPP; value keeps ROAS at the floor
    expect(pooledChecks(win(m(1200), 3, m(1800) - 1n), th, 3)).toEqual(["roas_floor"]); // one centavo under 1.5
    expect(pooledChecks(win(m(1200), 3, m(1800)), th, 4)).toEqual(["min_purchases"]);
    expect(pooledChecks(win(m(1600), 3, m(1800)), th, 4)).toEqual(["pooled_cpp", "roas_floor", "min_purchases"]);
  });
});
