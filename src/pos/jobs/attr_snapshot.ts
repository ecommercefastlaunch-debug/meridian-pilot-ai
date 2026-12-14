import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { attributionOn } from "@/attribution/settings";
import { snapshotHistory } from "@/attribution/history";

/**
 * Job `attr_snapshot` (sales attribution): dates each ad's creative from the mirror the syncs already hold. Database only, no
 * Meta call; enqueues nothing. Skipped while the brand's switch is off.
 */
export const handler: Handler = async (job) => {
  const brandId = job.brand_id ?? String(job.payload.brandId ?? "");
  return withSystem(async (tx) => {
    if (!brandId || !(await attributionOn(tx, brandId))) return { skipped: "off" };
    return snapshotHistory(tx, brandId, await appNow(tx));
  });
};
