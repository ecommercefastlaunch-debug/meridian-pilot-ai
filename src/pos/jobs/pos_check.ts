import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { posSettled, runPosCheck } from "@/pos/connect";

/**
 * Job `pos_check` (sales attribution): proves a saved key works, the shop is the expected one and its order ids behave as
 * documented (shop details, one list page, one detail read), then starts the sample or a reconcile. Payload `{ connectionId }`.
 * Skipped while the brand's switch is off; a provider failure is settled by `posSettled` (lane, status, our own words), and a
 * check that gives up (last attempt, or a refusal to run) never leaves the connection 'checking'.
 */
export const handler: Handler = (j) =>
  posSettled(
    String(j.payload.connectionId),
    async () => runPosCheck(String(j.payload.connectionId), await withSystem((tx) => appNow(tx))),
    { finalAttempt: (j.attempts ?? 0) >= (j.max_attempts ?? 5) },
  );
