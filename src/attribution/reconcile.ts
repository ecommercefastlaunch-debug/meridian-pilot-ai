import type { Db } from "@/lib/db";
import { isKept } from "@/pos/money";
import { bucketOf, mainCurrency, pendingMoney, scopedOrders, type Bucket, type Scope, type ScopedOrder } from "@/attribution/report";

export type { Bucket } from "@/attribution/report";

/**
 * Reconciliation to the shop's own totals (design §10.7). Every sale order of the scope is in exactly one bucket; the buckets'
 * counts and net collected sales must equal the shop's for the same dates, accounts and currency. An order that cannot be
 * valued or dated is never hidden: it is a `differences` row of its own. Reads only.
 */
export const BUCKETS: Bucket[] = ["matched_ad", "adset_or_campaign", "post_only", "conflict", "unknown_ad", "unattributed", "non_meta", "route_not_confirmed", "needs_brand"];

const DIFFERENCES = [
  { label: "orders with unknown currency", test: (o: ScopedOrder, _dated: boolean) => _dated && o.money_state === "unknown_currency" },
  { label: "orders with an unreadable amount", test: (o: ScopedOrder, dated: boolean) => dated && o.money_state === "bad_amount" },
  { label: "orders with an unreadable time", test: (_o: ScopedOrder, dated: boolean) => !dated },
  { label: "orders with amount pending", test: (o: ScopedOrder, dated: boolean) => dated && o.money_state === "ok" && pendingMoney(o) },
  { label: "orders not matched yet", test: (o: ScopedOrder, dated: boolean) => dated && bucketOf(o) === null },
] as const;

const keptValue = (o: ScopedOrder, currency: string | null): bigint =>
  o.currency !== null && o.currency === currency
  && isKept({ orderKind: "sale", stage: o.stage, paymentKind: o.payment_kind, retainedMinor: o.retained_minor, collectedMinor: o.collected_minor })
    ? o.retained_minor!
    : 0n;

/**
 * One row per currency. An order without a currency (unknown currency, unreadable amount) is counted in the main currency's
 * row (the currency most of the scope's valued orders use) and never valued; `currency` is null only when no order of the
 * scope has one. Orders whose placed time could not be read belong to no date: each is a difference ("orders with an
 * unreadable time") on every scope of its shop, in its currency's row. `netMinor` is net collected sales (retained value of
 * kept purchases). Amounts are as stored: screens show them only when the shop's amounts are confirmed.
 */
export async function reconciliation(
  tx: Db,
  brandId: string,
  scope: Scope,
): Promise<Array<{ currency: string | null; buckets: Record<Bucket, { count: number; netMinor: bigint }>; shop: { count: number; netMinor: bigint }; differences: Array<{ label: string; count: number }>; balanced: boolean }>> {
  const { dated, undated } = await scopedOrders(tx, brandId, scope);
  const main = mainCurrency(dated, undated.map((o) => o.currency));
  const currencyOf = (o: ScopedOrder) => o.currency ?? main;
  const currencies = [...new Set([...dated.map(currencyOf), ...undated.map(currencyOf)])]
    .sort((a, b) => (a === main ? -1 : b === main ? 1 : (a ?? "").localeCompare(b ?? "")));
  return currencies.map((currency) => {
    const mine = dated.filter((o) => currencyOf(o) === currency);
    const lost = undated.filter((o) => currencyOf(o) === currency);
    const buckets = Object.fromEntries(BUCKETS.map((b) => [b, { count: 0, netMinor: 0n }])) as Record<Bucket, { count: number; netMinor: bigint }>;
    // the shop's own totals, counted from the orders themselves, apart from any match
    const shop = { count: mine.length, netMinor: mine.reduce((s, o) => s + keptValue(o, currency), 0n) };
    for (const o of mine) {
      const b = bucketOf(o);
      if (b === null) continue;
      buckets[b].count += 1;
      buckets[b].netMinor += keptValue(o, currency);
    }
    const differences = DIFFERENCES.map((d) => ({ label: d.label, count: mine.filter((o) => d.test(o, true)).length + lost.filter((o) => d.test(o, false)).length }))
      .filter((d) => d.count > 0);
    const totals = Object.values(buckets).reduce((t, b) => ({ count: t.count + b.count, netMinor: t.netMinor + b.netMinor }), { count: 0, netMinor: 0n });
    return { currency, buckets, shop, differences, balanced: totals.count === shop.count && totals.netMinor === shop.netMinor };
  });
}
