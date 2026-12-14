import type { Handler } from "@/jobs/handlers";
import { runReconcile, runSyncJob } from "@/pos/sync";

/**
 * Job `pos_reconcile` (sales attribution): reads the orders changed since the shop's watermark, in 24-hour windows, then
 * (database only) marks stuck orders for a re-read, re-matches unknown ads, dates creatives and resumes an unfinished drain or
 * backfill. Payload `{ connectionId }`. Only a run that used its budget queues its continuation (`<key>:+`); a window left
 * pending for any other reason waits for the next trigger (R1/R7). Skipped while the switch is off.
 */
export const handler: Handler = (j) => runSyncJob(j, (id, now) => runReconcile(id, now));
