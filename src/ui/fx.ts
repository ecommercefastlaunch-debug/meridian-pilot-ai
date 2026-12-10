import type { BrandMetrics, Totals } from "@/domain/measurement";
import { minorUnitDigits } from "@/lib/money";

/**
 * Reporting conversion set by the owner on 2026-12-11: when one view mixes currencies, show a combined
 * total in PHP at PHP 65 = USD 1. Display only. Budgets, limits, approvals and every Meta write stay in
 * each ad account's own currency and never pass through this file.
 */
export const REPORTING_CURRENCY = "PHP";
/** Whole PHP per one unit of each currency. A currency missing here is never converted. */
export const PHP_PER_UNIT: Record<string, bigint> = { PHP: 1n, USD: 65n };

export const rateLabel = (currencies: string[]) =>
  currencies.filter((c) => c !== REPORTING_CURRENCY).map((c) => `PHP ${PHP_PER_UNIT[c]} = ${c} 1`).join(", ");

const digits = (c: string) => {
  try {
    return minorUnitDigits(c);
  } catch {
    return 2;
  }
};

/** Convert an amount in minor units of `from` to PHP minor units. Null when no rate is set. */
export function toPhpMinor(minor: bigint, from: string): bigint | null {
  const rate = PHP_PER_UNIT[from];
  if (rate === undefined) return null;
  const shift = digits(REPORTING_CURRENCY) - digits(from);
  const scaled = minor * rate;
  return shift >= 0 ? scaled * 10n ** BigInt(shift) : scaled / 10n ** BigInt(-shift);
}

export const canCombine = (currencies: string[]) => currencies.length > 1 && currencies.every((c) => PHP_PER_UNIT[c] !== undefined);

function combine(list: Totals[]): Totals | undefined {
  if (!list.length) return undefined;
  const out: Totals = {
    currency: REPORTING_CURRENCY, spendMinor: 0n, impressions: 0n, outboundClicks: 0n, landingPageViews: 0n, video3s: 0n, thruplays: 0n,
    p25: 0n, p50: 0n, p75: 0n, p100: 0n, actions: {}, valueMinor: {}, unavailable: new Set(), days: 0,
  };
  for (const t of list) {
    out.spendMinor += toPhpMinor(t.spendMinor, t.currency)!;
    for (const k of ["impressions", "outboundClicks", "landingPageViews", "video3s", "thruplays", "p25", "p50", "p75", "p100"] as const) out[k] += t[k];
    for (const [k, v] of Object.entries(t.actions)) out.actions[k] = (out.actions[k] ?? 0) + v;
    for (const [k, v] of Object.entries(t.valueMinor)) out.valueMinor[k] = (out.valueMinor[k] ?? 0n) + toPhpMinor(v, t.currency)!;
    t.unavailable.forEach((u) => out.unavailable.add(u));
    out.days = Math.max(out.days, t.days);
  }
  return out;
}

/** The same metrics with every currency folded into one PHP total. Call only when canCombine() holds. */
export function inPhp(m: BrandMetrics): BrandMetrics {
  const t = combine([...m.byCurrency.values()]);
  const crm = Object.fromEntries(
    Object.entries(m.crm).map(([k, v]) => [k, v.currency && v.currency !== REPORTING_CURRENCY && PHP_PER_UNIT[v.currency] !== undefined ? { ...v, valueMinor: toPhpMinor(v.valueMinor, v.currency)!, currency: REPORTING_CURRENCY } : v]),
  );
  return { byCurrency: t ? new Map([[REPORTING_CURRENCY, t]]) : new Map(), daily: new Map(), reach: new Map(), crm };
}
