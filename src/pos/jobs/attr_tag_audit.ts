import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { attributionOn } from "@/attribution/settings";
import { runTagAudit } from "@/attribution/tag-audit";

/**
 * Job `attr_tag_audit` (sales attribution): the read-only audit of each ad's tracking tags, from what the library sync already
 * read. Database only, no Meta call, never a fix (R5); enqueues nothing. Skipped while the brand's switch is off.
 */
export const handler: Handler = async (job) => {
  const brandId = job.brand_id ?? String(job.payload.brandId ?? "");
  return withSystem(async (tx) => {
    if (!brandId || !(await attributionOn(tx, brandId))) return { skipped: "off" };
    return runTagAudit(tx, brandId, await appNow(tx));
  });
};
