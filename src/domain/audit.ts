import type { Db } from "@/lib/db";
import { redact } from "@/lib/log";

export interface AuditEntry {
  brandId: string | null;
  tenantId?: string | null;
  actor: string; // 'user:<id>' | 'agent:<role>' | 'system:<component>'
  action: string;
  target?: string | null;
  proposalId?: string | null;
  detail?: Record<string, unknown>;
}

/** Append-only audit trail. The table rejects UPDATE and DELETE at the database level. */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  const detail = redact(e.detail ?? {}) as Record<string, unknown>;
  await db`insert into audit_log (tenant_id, brand_id, actor, action, target, proposal_id, detail)
    values (${e.tenantId ?? null}, ${e.brandId}, ${e.actor}, ${e.action}, ${e.target ?? null}, ${e.proposalId ?? null}, ${db.json(detail as never)})`;
}

export interface AlertInput {
  brandId: string;
  severity: "critical" | "warning" | "info";
  kind: string;
  title: string;
  body: string;
  dedupeKey: string;
  adAccountMetaId?: string | null;
  targetMetaId?: string | null;
  link?: string | null;
  evidence?: Record<string, unknown>;
  suggestedAction?: string | null;
}

/** Raise (or refresh) an alert. One open alert per dedupe key. */
export async function raiseAlert(db: Db, a: AlertInput): Promise<void> {
  await db`insert into alerts (brand_id, severity, kind, title, body, ad_account_meta_id, target_meta_id, link, evidence, suggested_action, dedupe_key)
    values (${a.brandId}, ${a.severity}, ${a.kind}, ${a.title}, ${a.body}, ${a.adAccountMetaId ?? null}, ${a.targetMetaId ?? null},
            ${a.link ?? null}, ${db.json((a.evidence ?? {}) as never)}, ${a.suggestedAction ?? null}, ${a.dedupeKey})
    on conflict (brand_id, dedupe_key) where status <> 'resolved'
    do update set body = excluded.body, evidence = excluded.evidence, severity = excluded.severity, title = excluded.title`;
}

export async function resolveAlert(db: Db, brandId: string, dedupeKey: string): Promise<void> {
  await db`update alerts set status = 'resolved', resolved_at = now()
    where brand_id = ${brandId} and dedupe_key = ${dedupeKey} and status <> 'resolved'`;
}
