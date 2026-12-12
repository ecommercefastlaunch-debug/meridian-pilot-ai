import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { manilaDate } from "./clock";

/** Plans that could still have run. Done, expired and superseded plans are left as they are. */
const OPEN_PLAN = ["draft", "published", "review_closed", "executing", "no_authority"];
export const NOT_RUN_BY_CUTOFF = "Not run by 11:59 PM";

/**
 * A plan not run by 23:59 Manila on its cycle date is expired, and every action of it that was never
 * dispatched is expired with it. Dispatched, executed, failed and ambiguous actions keep their state.
 * Called at the start of refreshData and submitPlan. Writes only our own tables.
 */
export async function expireStalePlans(tx: Db, brandId: string, now: Date): Promise<number> {
  const today = manilaDate(now);
  const plans = await tx<{ id: string }[]>`
    update daily_plans set status = 'expired'
    where brand_id = ${brandId} and cycle_date < ${today} and status = any(${OPEN_PLAN})
    returning id`;
  if (plans.length === 0) return 0;
  const ids = plans.map((p) => p.id);
  await tx`update plan_actions set exec_status = 'expired', skip_reason = ${NOT_RUN_BY_CUTOFF}
    where plan_id = any(${ids}) and exec_status in ('not_dispatched', 'deferred')`;
  await audit(tx, { brandId, actor: "system:cycle", action: "cycle.plans_expired", detail: { plans: ids } });
  return plans.length;
}
