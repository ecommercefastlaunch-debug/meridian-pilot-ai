import { describe, expect, it } from "vitest";
import type { BrandMetrics, Totals } from "@/domain/measurement";
import { canCombine, inPhp, toPhpMinor } from "@/ui/fx";
import { bySpend } from "@/ui/campaign-data";

const t = (currency: string, spendMinor: bigint, regs: number, revenue = 0n): Totals => ({
  currency, spendMinor, impressions: 1000n, outboundClicks: 10n, landingPageViews: 5n, video3s: 0n, thruplays: 0n, p25: 0n, p50: 0n, p75: 0n, p100: 0n,
  actions: { complete_registration: regs }, valueMinor: { purchase: revenue }, unavailable: new Set(), days: 7,
});
const m = (...ts: Totals[]): BrandMetrics => ({ byCurrency: new Map(ts.map((x) => [x.currency, x])), daily: new Map(), reach: new Map(), crm: {} });

describe("reporting conversion at the owner's fixed rate (PHP 65 = USD 1)", () => {
  it("converts USD minor units to PHP minor units", () => {
    expect(toPhpMinor(100n, "USD")).toBe(6500n); // USD 1.00 -> PHP 65.00
    expect(toPhpMinor(12345n, "PHP")).toBe(12345n);
  });

  it("never converts a currency without a rate", () => {
    expect(toPhpMinor(100n, "EUR")).toBeNull();
    expect(canCombine(["PHP", "EUR"])).toBe(false);
    expect(canCombine(["PHP"])).toBe(false);
    expect(canCombine(["PHP", "USD"])).toBe(true);
  });

  it("folds spend and revenue into PHP and adds counts as they are", () => {
    const c = inPhp(m(t("PHP", 1_000_000n, 100), t("USD", 50_000n, 40, 20_000n))).byCurrency.get("PHP")!;
    expect(c.spendMinor).toBe(1_000_000n + 3_250_000n);
    expect(c.actions.complete_registration).toBe(140);
    expect(c.valueMinor.purchase).toBe(1_300_000n);
  });

  it("ranks campaigns across currencies by PHP equivalent", () => {
    const rows = [{ spend: 600_000n, currency: "PHP" }, { spend: 62_700n, currency: "USD" }, { spend: null, currency: "PHP" }];
    expect([...rows].sort(bySpend).map((r) => r.currency)).toEqual(["USD", "PHP", "PHP"]);
  });
});
