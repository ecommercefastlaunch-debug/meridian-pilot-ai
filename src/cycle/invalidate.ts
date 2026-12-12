import type { Db, Tx } from "@/lib/db";

/**
 * The per-brand cycle lock. Held by plan submit, publish, review, edit and cancel, and by the invalidations
 * below, so an edit in flight can never copy stale choices into a new version after a manual change or a stop.
 * Transaction-scoped: callers pass a transaction (a pool is wrapped in one).
 */
export const cycleLock = (tx: Db, brandId: string) => tx`select pg_advisory_xact_lock(hashtext(${`cycle:${brandId}`}))`;

/** Runs fn in the caller's transaction, or in a new one when given the pool, so the lock lasts until the update commits. */
function inTx<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  return "begin" in db ? (db.begin((tx) => fn(tx as Tx)) as Promise<T>) : fn(db);
}

/** Plans that may still run: anything else is finished, replaced, or never runs. */
const LIVE_PLAN = ["draft", "published", "review_closed", "executing", "no_authority"];
const UNDISPATCHED = ["not_dispatched", "deferred"];

/**
 * A manual change to an object invalidates pending actions on it (and on anything inside it, for a
 * campaign or ad set). The id may also be a creative's library asset id or post id (a test started from
 * chat), matching tests of that creative. Only actions not yet dispatched, on plans that can still run;
 * RD's disapprovals are kept. Returns how many actions were invalidated.
 */
export function invalidateFor(db: Db, brandId: string, metaId: string, reason: string): Promise<number> {
  return inTx(db, async (tx) => {
    await cycleLock(tx, brandId);
    const rows = await tx`
      update plan_actions a set review_status = 'invalidated', invalid_reason = ${reason}
      from daily_plans p
      where p.id = a.plan_id and a.brand_id = ${brandId} and p.status = any(${LIVE_PLAN})
        and a.review_status in ('pending', 'approved') and a.exec_status = any(${UNDISPATCHED})
        and (a.meta_id = ${metaId} or a.adset_meta_id = ${metaId} or a.campaign_meta_id = ${metaId} or a.asset_id::text = ${metaId} or a.post_id = ${metaId})
      returning a.id`;
    return rows.length;
  });
}

/** Automation stop: every pending action of the brand that has not been dispatched is invalidated. */
export function invalidateAllPending(db: Db, brandId: string, reason: string): Promise<number> {
  return inTx(db, async (tx) => {
    await cycleLock(tx, brandId);
    const rows = await tx`
      update plan_actions a set review_status = 'invalidated', invalid_reason = ${reason}
      from daily_plans p
      where p.id = a.plan_id and a.brand_id = ${brandId} and p.status = any(${LIVE_PLAN})
        and a.review_status in ('pending', 'approved') and a.exec_status = any(${UNDISPATCHED})
      returning a.id`;
    return rows.length;
  });
}
