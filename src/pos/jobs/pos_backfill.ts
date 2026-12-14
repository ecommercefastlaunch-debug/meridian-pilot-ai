import type { Handler } from "@/jobs/handlers";
import { runBackfill, runSyncJob } from "@/pos/sync";

/**
 * Job `pos_backfill` (sales attribution): imports the shop's order history once, 30-day intervals newest first, back to the
 * first day of Meta spend Ads Pilot holds (at most 180 days). Payload `{ connectionId }`. A run that used its budget queues
 * its immediate continuation (`<key>:+`); anything else left waits for the next trigger. Skipped while the switch is off.
 */
export const handler: Handler = (j) => runSyncJob(j, (id, now) => runBackfill(id, now));
