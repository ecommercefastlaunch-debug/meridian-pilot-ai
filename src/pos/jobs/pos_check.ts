import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { keyStamp, posSettled, runPosCheck } from "@/pos/connect";

/**
 * Job `pos_check` (sales attribution): proves a saved key works, the shop is the expected one and its order ids behave as
 * documented (shop details, one list page, one detail read), then starts the sample or a reconcile. Payload `{ connectionId }`.
 * Skipped while the brand's switch is off; a provider failure is settled by `posSettled` (lane, status, our own words), and a
 * check that gives up (last attempt, or a refusal to run) never leaves the connection 'checking'. Those status writes are
 * gated on the key saved when the job started: a refusal of an old key never speaks for a key saved since.
 */
export const handler: Handler = async (j) => {
  const connectionId = String(j.payload.connectionId);
  const keySavedAt = await withSystem((tx) => keyStamp(tx, connectionId));
  return posSettled(
    connectionId,
    async () => runPosCheck(connectionId, await withSystem((tx) => appNow(tx))),
    { finalAttempt: (j.attempts ?? 0) >= (j.max_attempts ?? 5), keySavedAt },
  );
};
