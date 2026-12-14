import type { Db } from "@/lib/db";
import { enqueue } from "@/jobs/queue";
import { attributionInstalled } from "@/attribution/settings";
import { enqueueReconcile, reconcileSlot, type ConnRef } from "./keys";

/**
 * The two triggers of the sales attribution plan that are not owner actions or webhooks (Task 7, R1/R7). Neither arms a
 * future run: every job is due now, and the slot key decides whether a second trigger in the same six-hour slot adds
 * anything. Nothing here re-arms itself; a window left pending waits for the next trigger.
 *
 * - `enqueuePosWork`: called by `tick` (inside the cycle refresh at 00:00, 06:00, 12:00 and 18:00 Manila), on a savepoint.
 * - `recoverPosWork`: called by the Mac worker once at start and once each time it regains the database.
 */
const HOUR = 3_600_000;
/** A connection not read for longer than this is caught up by worker recovery. */
export const RECOVER_AFTER_MS = 6 * HOUR;

/** Active connections of active brands whose switch is on; with `staleBefore`, only those whose watermark is older or unset. */
async function enabledConnections(tx: Db, staleBefore?: Date): Promise<ConnRef[]> {
  const rows = await tx<{ id: string; brand_id: string; tenant_id: string }[]>`
    select c.id, c.brand_id, b.tenant_id from pos_connections c
    join brands b on b.id = c.brand_id
    join attribution_settings s on s.brand_id = c.brand_id
    where c.status = 'active' and s.enabled and b.status = 'active'
      and (${staleBefore ?? null}::timestamptz is null or c.watermark_at is null or c.watermark_at < ${staleBefore ?? null}::timestamptz)
    order by c.id`;
  return rows.map((r) => ({ id: r.id, brandId: r.brand_id, tenantId: r.tenant_id }));
}

/**
 * The refresh's POS work for the current slot: `pos_reconcile` (slot key) per active connection of an enabled, active
 * brand; `attr_snapshot` and `attr_tag_audit` per enabled, active brand (lane `internal`, priority 90). Returns the number
 * of jobs created; 0 when migration 0019 is not installed. Every statement runs on `tx`.
 */
export async function enqueuePosWork(tx: Db, now: Date): Promise<number> {
  if (!(await attributionInstalled(tx))) return 0;
  let created = 0;
  for (const c of await enabledConnections(tx)) if (await enqueueReconcile(tx, c, now, "slot")) created += 1;
  const slot = reconcileSlot(now).toISOString();
  const brands = await tx<{ brand_id: string; tenant_id: string }[]>`
    select s.brand_id, b.tenant_id from attribution_settings s join brands b on b.id = s.brand_id
    where s.enabled and b.status = 'active' order by s.brand_id`;
  for (const b of brands) {
    for (const kind of ["attr_snapshot", "attr_tag_audit"] as const) {
      const r = await enqueue(tx, { kind, lane: "internal", brandId: b.brand_id, tenantId: b.tenant_id, priority: 90, payload: { brandId: b.brand_id }, idempotencyKey: `${kind}:${b.brand_id}:${slot}` });
      if (r.created) created += 1;
    }
  }
  return created;
}

/**
 * Worker recovery: the current slot's `pos_reconcile` for every active connection of an enabled, active brand whose
 * watermark is more than six hours old or was never set (never reconciled), and nothing else (`pos_reconcile` resumes an
 * unfinished backfill or drain itself).
 * Returns the number of jobs created; 0 at once when migration 0019 is not installed.
 */
export async function recoverPosWork(tx: Db, now: Date): Promise<number> {
  if (!(await attributionInstalled(tx))) return 0;
  let created = 0;
  for (const c of await enabledConnections(tx, new Date(now.getTime() - RECOVER_AFTER_MS))) {
    if (await enqueueReconcile(tx, c, now, "slot")) created += 1;
  }
  return created;
}
