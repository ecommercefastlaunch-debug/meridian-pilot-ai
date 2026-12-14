import type { Handler } from "@/jobs/handlers";
import { runDrain, runSyncJob } from "@/pos/sync";

/**
 * Job `pos_drain` (sales attribution): one detail read per order marked dirty (a webhook hint, a thin list row, an
 * ambiguous pair, a stuck order), applied through the ledger. Payload `{ connectionId }`. A run that had no room for every
 * dirty order queues its continuation (`<key>:+`). Skipped while the switch is off.
 */
export const handler: Handler = (j) => runSyncJob(j, (id, now) => runDrain(id, now, { jobId: j.id }));
