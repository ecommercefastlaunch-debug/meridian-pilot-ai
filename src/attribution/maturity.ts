import type { Db } from "@/lib/db";
import { attributionSettings } from "@/attribution/settings";

/**
 * How long the shop's orders take to settle (design §10.6). A cohort of orders is mature once its newest day is older than
 * this; before that it is "still collecting". Reads only.
 */
export const DEFAULT_SETTLE_DAYS = 14;
/** Settled orders needed before the shop's own time to settle replaces the default. */
export const DERIVE_FROM = 50;

/**
 * `attribution_settings.maturity_days` when the owner set it (`setting`); else the 90th percentile (nearest rank) of whole days
 * from placed to settled over the brand's settled sale orders, once at least 50 have settled (`derived`); else 14 (`default`).
 * `sample` is how many settled orders were there to learn from, in every case.
 *
 * Settled, and when: collected (the collection time), canceled or deleted in POS (the cancel time), returned (the return time),
 * a prepaid order delivered and so collected (the delivery time), and a partial return whose kept value is known. An order
 * still on its way, delivered but not collected, or with an unknown time teaches nothing.
 */
export async function settleDays(tx: Db, brandId: string): Promise<{ days: number; basis: "setting" | "derived" | "default"; sample: number }> {
  const rows = await tx<{ days: number }[]>`
    select extract(epoch from (s.at - o.placed_at))::float8 / 86400 as days from pos_orders o
    cross join lateral (select case
        when o.stage = 'collected' then o.collected_at
        when o.stage = 'returned' then o.returned_at
        when o.stage in ('canceled', 'removed') then o.canceled_at
        when o.stage = 'delivered' and o.collected_minor is not null then coalesce(o.collected_at, o.delivered_at)
        when o.stage = 'partial_return' and o.retained_minor is not null then coalesce(o.returned_at, o.collected_at, o.delivered_at)
      end as at) s
    where o.brand_id = ${brandId} and o.order_kind = 'sale' and o.brand_state = 'ok' and o.placed_at is not null and s.at is not null and s.at >= o.placed_at`;
  const sample = rows.length;
  const set = (await attributionSettings(tx, brandId)).maturityDays;
  if (set !== null && set > 0) return { days: set, basis: "setting", sample };
  if (sample < DERIVE_FROM) return { days: DEFAULT_SETTLE_DAYS, basis: "default", sample };
  const sorted = rows.map((r) => Number(r.days)).sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(0.9 * sorted.length) - 1];
  return { days: Math.max(1, Math.ceil(p90 - 1e-9)), basis: "derived", sample };
}
