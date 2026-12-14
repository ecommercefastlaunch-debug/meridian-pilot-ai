import type { Handler } from "@/jobs/handlers";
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

export const POS_HANDLERS: Record<PosKind, Handler> = {
  pos_check: posCheck,
  pos_diagnose: posDiagnose,
  pos_backfill: posBackfill,
  pos_reconcile: posReconcile,
  pos_drain: posDrain,
  attr_rematch: attrRematch,
  attr_snapshot: attrSnapshot,
  attr_tag_audit: attrTagAudit,
};
