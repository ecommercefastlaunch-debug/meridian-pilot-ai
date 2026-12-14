import type { Handler } from "@/jobs/handlers";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { keyStamp, posSettled } from "@/pos/connect";
import { MAX_REFS, runDiagnose } from "@/pos/diagnostic";

/**
 * Job `pos_diagnose` (sales attribution): the 30-order diagnostic (design §11). Payload `{ connectionId }`, and for "Run
 * again" `kind: "manual"` with, optionally, `refs` (at most 30 order numbers to re-read). Reads the shop's most recent orders,
 * stores them through the ledger, writes the report, and after a clean sample starts the history import and the current
 * slot's reconcile. Skipped while the brand's switch is off. A provider failure is settled by `posSettled` (lane, status, our
 * own words), gated on the key saved when the job started. Its result holds counts only.
 */
export const handler: Handler = async (j) => {
  const connectionId = String(j.payload?.connectionId ?? "");
  const kind = j.payload?.kind === "manual" ? "manual" : "auto";
  const refs = Array.isArray(j.payload?.refs) ? (j.payload.refs as unknown[]).filter((r): r is string => typeof r === "string").slice(0, MAX_REFS) : undefined;
  const keySavedAt = await withSystem((tx) => keyStamp(tx, connectionId));
  const r = await posSettled(
    connectionId,
    async () => runDiagnose(connectionId, await withSystem((tx) => appNow(tx)), { kind, refs }),
    { finalAttempt: (j.attempts ?? 0) >= (j.max_attempts ?? 5), keySavedAt },
  );
  if (r.skipped) return { skipped: r.skipped };
  const [run] = await withSystem((tx) => tx<{ sample_size: number | null }[]>`select sample_size from pos_diagnostic_runs where id = ${r.runId}`);
  return { runId: r.runId, contractOk: r.contractOk, sampleSize: run?.sample_size ?? 0 };
};
