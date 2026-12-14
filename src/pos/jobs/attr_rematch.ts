import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { attributionOn } from "@/attribution/settings";
import { rematchOrder } from "@/attribution/match";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Job `attr_rematch` (sales attribution): decides one order again under the rule and route versions in force (design §8.2).
 * Database only: no Meta or shop call, nothing written to an ad. Enqueues nothing. Skipped while the order's brand has the
 * switch off; the order's own brand decides, so a job never reads another brand's order into its own.
 */
export const handler: Handler = async (job) => {
  const brandId = job.brand_id ?? "";
  const orderId = String(job.payload.orderId ?? "");
  return withSystem(async (tx) => {
    if (!brandId || !(await attributionOn(tx, brandId))) return { skipped: "off" };
    if (!UUID.test(orderId)) return { skipped: "no order" };
    const [o] = await tx<{ brand_id: string }[]>`select brand_id from pos_orders where id = ${orderId}`;
    if (!o) return { skipped: "no order" };
    if (o.brand_id !== brandId && !(await attributionOn(tx, o.brand_id))) return { skipped: "off" };
    return rematchOrder(tx, orderId, await appNow(tx));
  });
};
