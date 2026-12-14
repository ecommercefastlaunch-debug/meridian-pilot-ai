import type { Db } from "@/lib/db";

/**
 * The crosswalk (design §9): the same sale reported by another source is LINKED to its POS order, never counted again.
 * `crm_events` and every reader of it are left exactly as they are; only `pos_order_xref` is written. One brand at a time:
 * an event is linked only to an order of its own brand.
 */

/**
 * Links each CRM `purchase` or `refund` whose `external_id` equals one of the brand's order ids (or, failing that, one
 * order's display reference) in `pos_order_xref` (source 'crm'). A reference that names more than one order is left
 * unlinked rather than guessed. Returns how many links were added; a second run adds none.
 */
export async function linkCrm(tx: Db, brandId: string): Promise<number> {
  const rows = await tx`
    with refs as (
      select distinct e.external_id from crm_events e where e.brand_id = ${brandId} and e.event_type in ('purchase', 'refund')
    ), by_id as (
      select r.external_id, min(o.id::text) as order_id, count(*) as n from refs r
      join pos_orders o on o.brand_id = ${brandId} and o.order_external_id = r.external_id group by r.external_id
    ), by_ref as (
      select r.external_id, min(o.id::text) as order_id, count(*) as n from refs r
      join pos_orders o on o.brand_id = ${brandId} and o.display_ref = r.external_id
      where not exists (select 1 from by_id b where b.external_id = r.external_id) group by r.external_id
    ), picked as (
      select external_id, order_id from by_id where n = 1
      union all
      select external_id, order_id from by_ref where n = 1
    )
    insert into pos_order_xref (order_id, brand_id, source, external_id)
    select p.order_id::uuid, ${brandId}, 'crm', p.external_id from picked p
    on conflict (brand_id, source, external_id) do nothing
    returning id`;
  return rows.length;
}

/** How many of the brand's orders also arrive through the CRM import. */
export async function crmOverlap(tx: Db, brandId: string): Promise<number> {
  const [r] = await tx<{ n: number }[]>`select count(distinct order_id)::int as n from pos_order_xref where brand_id = ${brandId} and source = 'crm'`;
  return r.n;
}
