import { describe, expect, it } from "vitest";
import { CurrencyError, marginal, performance, thresholds, type Economics } from "@/autopilot/economics";

const php = (n: number) => BigInt(Math.round(n * 100));

const econ = (o: Partial<Economics> = {}): Economics => ({
  offerId: "o1", version: 1, currency: "PHP", revenueMinor: php(600), refundBp: 0, cogsMinor: 0n, paymentFeeMinor: 0n, fulfillmentMinor: 0n,
  desiredContributionMinor: php(200), costsKnown: true, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "test", effectiveDate: "2026-12-11", ...o,
});

describe("profit maths", () => {
  it("derives the cost per purchase ceiling from contribution per order: PHP 600 before ads - PHP 200 desired = PHP 400", () => {
    const t = thresholds(econ(), "PHP");
    expect(t.basis).toBe("verified");
    expect(t.contributionBeforeAdsMinor).toBe(php(600));
    expect(t.maxCppMinor).toBe(php(400));
    expect(t.minRoas).toBe(1.5); // PHP 600 revenue / PHP 400
  });

  it("takes refunds, cost of goods, fees and fulfilment off revenue before ads", () => {
    const t = thresholds(econ({ revenueMinor: php(1000), refundBp: 500, cogsMinor: php(250), paymentFeeMinor: php(35), fulfillmentMinor: php(65) }), "PHP");
    expect(t.contributionBeforeAdsMinor).toBe(php(600)); // 1000 - 50 - 250 - 35 - 65
    expect(t.maxCppMinor).toBe(php(400));
    expect(t.minRoas).toBe(2.5);
  });

  it("an owner target can only make the bar stricter", () => {
    expect(thresholds(econ({ targetCppMinor: php(300) }), "PHP").maxCppMinor).toBe(php(300));
    expect(thresholds(econ({ targetCppMinor: php(900) }), "PHP").maxCppMinor).toBe(php(400));
    expect(thresholds(econ({ targetRoas: 3 }), "PHP").minRoas).toBe(3);
  });

  it("revenue alone is not profit: without costs it uses targets and says profitability is unverified", () => {
    const none = thresholds(econ({ costsKnown: false }), "PHP");
    expect(none.basis).toBe("missing");
    const targets = thresholds(econ({ costsKnown: false, targetCppMinor: php(350) }), "PHP");
    expect(targets.basis).toBe("targets");
    expect(targets.maxCppMinor).toBe(php(350));
    expect(targets.contributionBeforeAdsMinor).toBeNull();
    expect(targets.note).toMatch(/unverified/);
    expect(thresholds(null, "PHP").basis).toBe("missing");
  });

  it("refuses economics in another currency instead of converting", () => {
    expect(() => thresholds(econ(), "USD")).toThrow(CurrencyError);
  });

  it("contribution after ads = purchases x contribution before ads - spend", () => {
    const t = thresholds(econ(), "PHP");
    expect(performance({ spendMinor: php(3000), purchases: 10, valueMinor: php(6000), matured: true }, t)).toEqual({ cppMinor: php(300), roas: 2, contributionMinor: php(3000) });
    expect(performance({ spendMinor: php(500), purchases: 0, valueMinor: 0n, matured: true }, t).cppMinor).toBeNull();
  });

  it("acceptance: PHP 1,000 more spend for 1 more mature purchase is an incremental CPP of PHP 1,000 and -PHP 400 contribution, so it holds", () => {
    const t = thresholds(econ(), "PHP");
    const before = { spendMinor: php(3000), purchases: 10, valueMinor: php(6000), matured: true, days: 3 };
    const after = { spendMinor: php(4000), purchases: 11, valueMinor: php(6600), matured: true, days: 3 };
    const m = marginal(before, after, t, { minExtraSpendMinor: php(500), allowReverse: false });
    expect(m.extraSpendMinor).toBe(php(1000));
    expect(m.extraPurchases).toBe(1);
    expect(m.incrementalCppMinor).toBe(php(1000));
    expect(m.incrementalContributionMinor).toBe(-php(400));
    expect(m.verdict).toBe("hold");
    // pooled numbers still look fine: CPP 4000/11 = PHP 363.64 is under the PHP 400 ceiling
    expect(performance(after, t).cppMinor! < t.maxCppMinor!).toBe(true);
    // with reversing allowed by the policy, the same evidence reverses the increase
    expect(marginal(before, after, t, { minExtraSpendMinor: php(500), allowReverse: true }).verdict).toBe("reverse");
  });

  it("late purchases change the conclusion: 3 more mature purchases make the same increase profitable", () => {
    const t = thresholds(econ(), "PHP");
    const before = { spendMinor: php(3000), purchases: 10, valueMinor: php(6000), matured: true, days: 3 };
    const after = { spendMinor: php(4000), purchases: 13, valueMinor: php(7800), matured: true, days: 3 };
    const m = marginal(before, after, t, { minExtraSpendMinor: php(500), allowReverse: false });
    expect(m.incrementalContributionMinor).toBe(php(800)); // 3 x 600 - 1000
    expect(m.verdict).toBe("expand");
  });

  it("does not judge while conversions are still maturing or the extra spend is too small", () => {
    const t = thresholds(econ(), "PHP");
    const before = { spendMinor: php(3000), purchases: 10, valueMinor: php(6000), matured: true, days: 3 };
    expect(marginal(before, { ...before, spendMinor: php(4000), matured: false }, t, { minExtraSpendMinor: php(500), allowReverse: false }).verdict).toBe("insufficient_evidence");
    expect(marginal(before, { ...before, spendMinor: php(3200) }, t, { minExtraSpendMinor: php(500), allowReverse: false }).verdict).toBe("insufficient_evidence");
  });

  it("compares windows of different lengths on the same daily basis", () => {
    const t = thresholds(econ(), "PHP");
    // 7 days before at PHP 1,000/day with 3/day, 3 days after at PHP 1,500/day with 4.5/day: extra PHP 1,500 for 4.5 purchases
    const m = marginal({ spendMinor: php(7000), purchases: 21, valueMinor: 0n, matured: true, days: 7 }, { spendMinor: php(4500), purchases: 13.5 as unknown as number, valueMinor: 0n, matured: true, days: 3 }, t, { minExtraSpendMinor: php(500), allowReverse: false });
    expect(m.extraSpendMinor).toBe(php(1500));
    expect(m.extraPurchases).toBe(4.5);
    expect(m.verdict).toBe("expand");
  });
});
