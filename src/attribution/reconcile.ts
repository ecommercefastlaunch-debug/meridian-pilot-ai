import type { Db } from "@/lib/db";
import { addDaysLocal } from "@/domain/slots";
import { isKept } from "@/pos/money";
import { bucketOf, mainCurrency, NOT_CONFIRMED, pendingMoney, scopedOrders, scopeTrust, type Bucket, type Scope, type ScopedOrder } from "@/attribution/report";

export type { Bucket } from "@/attribution/report";

/**
 * Reconciliation to the shop's own totals (design §10.7). Every sale order of the scope's shops is in exactly one bucket; the
 * buckets' counts and net collected sales must equal the shop's own totals for the same dates, shops and currency. The shop's
 * totals are counted straight from `pos_orders` with no join at all, so a decision missing or doubled (a fan-out) shows as
 * `balanced: false`. Every order is dated by the shop's own (Manila) day, as Pancake counts it, not by an ad account's day.
 * An order that cannot be valued or dated is never hidden: it is a `differences` row of its own. Reads only.
 */
export const BUCKETS: Bucket[] = ["matched_ad", "adset_or_campaign", "post_only", "conflict", "unknown_ad", "unattributed", "non_meta", "route_not_confirmed", "needs_brand"];

const DIFFERENCES = [
  { label: "orders with unknown currency", test: (o: ScopedOrder, dated: boolean) => dated && o.money_state === "unknown_currency" },
  { label: "orders with an unreadable amount", test: (o: ScopedOrder, dated: boolean) => dated && o.money_state === "bad_amount" },
  { label: "orders with an unreadable time", test: (_o: ScopedOrder, dated: boolean) => !dated },
  // in the shop's count, but in no figure of `shopSummary`: the difference between the two, named
  { label: "orders that need a brand (in no shop figure)", test: (o: ScopedOrder, dated: boolean) => dated && bucketOf(o) === "needs_brand" },
  { label: "orders with amount pending", test: (o: ScopedOrder, dated: boolean) => dated && o.money_state === "ok" && pendingMoney(o) },
  { label: "orders not matched yet", test: (o: ScopedOrder, dated: boolean) => dated && bucketOf(o) === null },
] as const;

const keptValue = (o: ScopedOrder, currency: string | null): bigint =>
  o.currency !== null && o.currency === currency
  && isKept({ orderKind: "sale", stage: o.stage, paymentKind: o.payment_kind, retainedMinor: o.retained_minor, collectedMinor: o.collected_minor })
    ? o.retained_minor!
    : 0n;

type Row = {
  currency: string | null;
  buckets: Record<Bucket, { count: number | null; netMinor: bigint | null }>;
  shop: { count: number | null; netMinor: bigint | null };
  differences: Array<{ label: string; count: number }>;
  balanced: boolean | null;
  /** Why counts or amounts are null: the feed does not cover the scope (everything), or amounts are not confirmed (amounts). */
  withheld: string | null;
};

/**
 * One row per currency. An order without a currency (unknown currency, unreadable amount) is counted in the main currency's
 * row (the currency most of the scope's valued orders use) and never valued; `currency` is null only when nothing names one.
 * Orders whose placed time could not be read belong to no date: each is a difference ("orders with an unreadable time") on
 * every scope of its shop, in its currency's row. `netMinor` is net collected sales (retained value of kept purchases).
 * Fail closed: when the feed does not cover the scope every count and amount is null and `balanced` is null; when amounts
 * are not confirmed every amount is null and `balanced` compares the counts.
 */
export async function reconciliation(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Row[]> {
  const s = await scopedOrders(tx, brandId, scope, now, { shopDay: true });
  const { stale, confirmed: speakersConfirmed, unconfirmed } = scopeTrust(s, scope.to);
  const main = mainCurrency(s.dated, [...s.undated.map((o) => o.currency), ...s.accts.map((a) => s.accounts.get(a)?.currency ?? null)]);
  const currencyOf = (c: string | null) => c ?? main;

  // the shop's own totals: straight from pos_orders, the shop's day, no join. Kept is the same rule as isKept
  // (src/pos/money.ts): a collected sale still in a fulfilled stage with retained value above zero.
  const totals = new Map<string | null, { count: number; netMinor: bigint }>();
  if (s.conns.length) {
    const rows = await tx<{ currency: string | null; n: number; net: bigint }[]>`
      select o.currency, count(*)::int as n,
        coalesce(sum(o.retained_minor) filter (where o.collected_minor is not null and o.retained_minor > 0 and o.currency is not null
          and ((o.payment_kind in ('cod', 'mixed') and o.stage in ('collected', 'partial_return'))
            or (o.payment_kind = 'prepaid' and o.stage in ('delivered', 'collected', 'partial_return')))), 0)::bigint as net
      from pos_orders o
      where o.brand_id = ${brandId} and o.connection_id = any(${s.conns.map((c) => c.id)}::uuid[]) and o.order_kind = 'sale'
        and o.placed_at >= ${new Date(`${scope.from}T00:00:00+08:00`)} and o.placed_at < ${new Date(`${addDaysLocal(scope.to, 1)}T00:00:00+08:00`)}
      group by o.currency`;
    for (const r of rows) {
      const c = currencyOf(r.currency);
      const t = totals.get(c) ?? { count: 0, netMinor: 0n };
      t.count += r.n;
      // an order without a currency is counted, never valued
      if (r.currency !== null) t.netMinor += r.net;
      totals.set(c, t);
    }
  }

  const currencies = [...new Set([...totals.keys(), ...s.dated.map((o) => currencyOf(o.currency)), ...s.undated.map((o) => currencyOf(o.currency))])];
  if (currencies.length === 0 && main !== null) currencies.push(main);
  currencies.sort((a, b) => (a === main ? -1 : b === main ? 1 : (a ?? "").localeCompare(b ?? "")));

  return currencies.map((currency) => {
    const mine = s.dated.filter((o) => currencyOf(o.currency) === currency);
    const lost = s.undated.filter((o) => currencyOf(o.currency) === currency);
    const buckets = Object.fromEntries(BUCKETS.map((b) => [b, { count: 0, netMinor: 0n }])) as Record<Bucket, { count: number; netMinor: bigint }>;
    for (const o of mine) {
      const b = bucketOf(o);
      if (b === null) continue;
      buckets[b].count += 1;
      buckets[b].netMinor += keptValue(o, currency);
    }
    const shop = totals.get(currency) ?? { count: 0, netMinor: 0n };
    // amounts only when every connection with an order here is confirmed, a retired shop's included (T11-R3)
    const confirmed = speakersConfirmed && ![...mine, ...lost].some((o) => unconfirmed.has(o.connection_id));
    if (stale !== null)
      return {
        currency,
        buckets: Object.fromEntries(BUCKETS.map((b) => [b, { count: null, netMinor: null }])) as Row["buckets"],
        shop: { count: null, netMinor: null },
        differences: [],
        balanced: null,
        withheld: stale,
      };
    const differences = DIFFERENCES.map((d) => ({ label: d.label, count: mine.filter((o) => d.test(o, true)).length + lost.filter((o) => d.test(o, false)).length }))
      .filter((d) => d.count > 0);
    const sum = Object.values(buckets).reduce((t, b) => ({ count: t.count + b.count, netMinor: t.netMinor + b.netMinor }), { count: 0, netMinor: 0n });
    const balanced = sum.count === shop.count && (!confirmed || sum.netMinor === shop.netMinor);
    const hide = (v: bigint) => (confirmed ? v : null);
    return {
      currency,
      buckets: Object.fromEntries(BUCKETS.map((b) => [b, { count: buckets[b].count, netMinor: hide(buckets[b].netMinor) }])) as Row["buckets"],
      shop: { count: shop.count, netMinor: hide(shop.netMinor) },
      differences,
      balanced,
      withheld: confirmed ? null : NOT_CONFIRMED,
    };
  });
}
