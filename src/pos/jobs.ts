import type { Handler } from "@/jobs/handlers";
import { NonRetryableError } from "@/jobs/queue";
import { LaneDeferred } from "@/meta/lanes";
import { MetaApiError } from "@/meta/errors";
import { UserError } from "@/lib/errors";
import { cleanErrorText } from "@/lib/clean-error";
import { PosApiError } from "./types";
import { handler as posCheck } from "./jobs/pos_check";
import { handler as posDiagnose } from "./jobs/pos_diagnose";
import { handler as posBackfill } from "./jobs/pos_backfill";
import { handler as posReconcile } from "./jobs/pos_reconcile";
import { handler as posDrain } from "./jobs/pos_drain";
import { handler as attrRematch } from "./jobs/attr_rematch";
import { handler as attrSnapshot } from "./jobs/attr_snapshot";
import { handler as attrTagAudit } from "./jobs/attr_tag_audit";

/**
 * The sales attribution jobs, registered in src/jobs/handlers/index.ts by one spread line. Each kind has its own file
 * under ./jobs; a later task replaces that file's body and never edits this registry.
 */
export const POS_KINDS = ["pos_check", "pos_diagnose", "pos_backfill", "pos_reconcile", "pos_drain", "attr_rematch", "attr_snapshot", "attr_tag_audit"] as const;
export type PosKind = (typeof POS_KINDS)[number];

/** Errors whose text is our own wording (no value from the failure): they reach jobs.last_error and the log as they are. */
const OWN_WORDS = [NonRetryableError, PosApiError, LaneDeferred, MetaApiError, UserError];

/**
 * Final review M16: any other error a POS job throws (a driver error can quote an id or a field it was given) is replaced
 * by `<kind> could not finish (<SQLSTATE>)` before the queue stores it in jobs.last_error and the worker logs it. A plain
 * Error stays a plain Error, so the queue retries it as before.
 */
export function cleanPosJobErrors(kind: string, h: Handler): Handler {
  const wrapped: Handler = async (job, factory) => {
    try {
      return await h(job, factory);
    } catch (err) {
      if (OWN_WORDS.some((c) => err instanceof c)) throw err;
      const e = new Error(cleanErrorText(err, `${kind} could not finish`));
      e.name = "PosJobError";
      throw e;
    }
  };
  return Object.assign(wrapped, { cleansErrors: true });
}

const RAW: Record<PosKind, Handler> = {
  pos_check: posCheck,
  pos_diagnose: posDiagnose,
  pos_backfill: posBackfill,
  pos_reconcile: posReconcile,
  pos_drain: posDrain,
  attr_rematch: attrRematch,
  attr_snapshot: attrSnapshot,
  attr_tag_audit: attrTagAudit,
};

export const POS_HANDLERS = Object.fromEntries(POS_KINDS.map((k) => [k, cleanPosJobErrors(k, RAW[k])])) as Record<PosKind, Handler>;
