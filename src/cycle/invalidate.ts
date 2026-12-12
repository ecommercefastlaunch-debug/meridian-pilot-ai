import type { Db } from "@/lib/db";

/** Plans that may still run: anything else is finished, replaced, or never runs. */
const LIVE_PLAN = ["draft", "published", "review_closed", "executing", "no_authority"];
const UNDISPATCHED = ["not_dispatched", "deferred"];

/**
 * A manual change to an object invalidates pending actions on it (and on anything inside it, for a
 * campaign or ad set). Only actions not yet dispatched, on plans that can still run; RD's disapprovals
 * are kept. Returns how many actions were invalidated.
 */
export async function invalidateFor(tx: Db, brandId: string, metaId: string, reason: string): Promise<number> {
  const rows = await tx`
    update plan_actions a set review_status = 'invalidated', invalid_reason = ${reason}
    from daily_plans p
    where p.id = a.plan_id and a.brand_id = ${brandId} and p.status = any(${LIVE_PLAN})
      and a.review_status in ('pending', 'approved') and a.exec_status = any(${UNDISPATCHED})
      and (a.meta_id = ${metaId} or a.adset_meta_id = ${metaId} or a.campaign_meta_id = ${metaId})
    returning a.id`;
  return rows.length;
}

/** Automation stop: every pending action of the brand that has not been dispatched is invalidated. */
export async function invalidateAllPending(tx: Db, brandId: string, reason: string): Promise<number> {
  const rows = await tx`
    update plan_actions a set review_status = 'invalidated', invalid_reason = ${reason}
    from daily_plans p
    where p.id = a.plan_id and a.brand_id = ${brandId} and p.status = any(${LIVE_PLAN})
      and a.review_status in ('pending', 'approved') and a.exec_status = any(${UNDISPATCHED})
    returning a.id`;
  return rows.length;
}
