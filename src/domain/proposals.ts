import type { Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { hashObject } from "@/lib/crypto";
import { jsonSafe } from "@/lib/json";
import { audit } from "./audit";
import { effectivePolicy, type Action } from "./policy";
import { getStoredObject } from "./objects";

export interface ProposalInput {
  brandId: string;
  action: Action;
  targetLevel?: "campaign" | "adset" | "ad" | null;
  targetMetaId?: string | null;
  adAccountId?: string | null;
  launchId?: string | null;
  params: Record<string, unknown>;
  rationale: string;
  evidence: Record<string, unknown>;
  dataWindow: Record<string, unknown>;
  spendAtRiskMinor: bigint;
  currency: string | null;
  ruleRef: string;
  nextReviewAt?: Date | null;
  proposedBy: string; // 'agent:media_buyer' | 'user:<id>'
}

export interface ProposalRow {
  id: string;
  brand_id: string;
  action: Action;
  target_level: string | null;
  target_meta_id: string | null;
  launch_id: string | null;
  params: Record<string, unknown>;
  rationale: string;
  evidence: Record<string, unknown>;
  data_window: Record<string, unknown>;
  spend_at_risk_minor: bigint;
  currency: string | null;
  rule_ref: string;
  next_review_at: Date | null;
  proposed_by: string;
  version: number;
  input_hash: string;
  policy_version_id: string | null;
  object_version: number | null;
  status: string;
  status_reason: string | null;
  idempotency_key: string;
  result: Record<string, unknown> | null;
  created_at: Date;
  executed_at: Date | null;
}

/** What an approval binds to: the exact action, params, object version and policy versions. */
export function inputHashOf(p: { action: string; targetMetaId: string | null; launchId: string | null; params: unknown; objectVersion: number | null; policyKey: string }): string {
  return hashObject({ a: p.action, t: p.targetMetaId, l: p.launchId, p: jsonSafe(p.params), v: p.objectVersion, pk: p.policyKey });
}

export async function currentInputHash(db: Db, p: ProposalRow, adAccountId: string | null): Promise<{ hash: string; objectVersion: number | null; policyKey: string }> {
  const obj = p.target_meta_id ? await getStoredObject(db, p.target_meta_id) : null;
  const policy = await effectivePolicy(db, p.brand_id, adAccountId, obj?.campaign_meta_id ?? null);
  const objectVersion = obj?.local_version ?? null;
  return { hash: inputHashOf({ action: p.action, targetMetaId: p.target_meta_id, launchId: p.launch_id, params: p.params, objectVersion, policyKey: policy.versionKey }), objectVersion, policyKey: policy.versionKey };
}

/**
 * Record a structured proposal. Duplicate agent output (same action, target, params, object version
 * and policy) collapses onto the same row via the idempotency key.
 */
export async function createProposal(db: Db, input: ProposalInput): Promise<{ proposal: ProposalRow; created: boolean }> {
  const obj = input.targetMetaId ? await getStoredObject(db, input.targetMetaId) : null;
  const policy = await effectivePolicy(db, input.brandId, input.adAccountId ?? obj?.ad_account_meta_id ?? null, obj?.campaign_meta_id ?? null);
  const objectVersion = obj?.local_version ?? null;
  // hash exactly what is stored, so a later re-check computes the same value
  const params = jsonSafe({ ...input.params, ad_account_id: input.adAccountId ?? obj?.ad_account_meta_id ?? null }) as Record<string, unknown>;
  const hash = inputHashOf({ action: input.action, targetMetaId: input.targetMetaId ?? null, launchId: input.launchId ?? null, params, objectVersion, policyKey: policy.versionKey });
  const idem = hashObject({ h: hash, by: input.proposedBy });
  const rows = await db<ProposalRow[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, launch_id, params, rationale, evidence, data_window, spend_at_risk_minor, currency,
      rule_ref, next_review_at, proposed_by, input_hash, policy_version_id, object_version, idempotency_key)
    values (${input.brandId}, ${input.action}, ${input.targetLevel ?? obj?.level ?? null}, ${input.targetMetaId ?? null}, ${input.launchId ?? null},
      ${db.json(params as never)}, ${input.rationale}, ${db.json(jsonSafe(input.evidence) as never)}, ${db.json(jsonSafe(input.dataWindow) as never)},
      ${input.spendAtRiskMinor}, ${input.currency}, ${input.ruleRef}, ${input.nextReviewAt ?? null}, ${input.proposedBy}, ${hash},
      ${policy.brand?.id ?? null}, ${objectVersion}, ${idem})
    on conflict (idempotency_key) do nothing
    returning *`;
  if (rows.length) {
    await audit(db, { brandId: input.brandId, actor: input.proposedBy, action: `proposal.created`, target: input.targetMetaId ?? input.launchId ?? null, proposalId: rows[0].id, detail: { action: input.action, rule: input.ruleRef } });
    return { proposal: rows[0], created: true };
  }
  const [existing] = await db<ProposalRow[]>`select * from proposals where idempotency_key = ${idem}`;
  return { proposal: existing, created: false };
}

export async function getProposal(db: Db, id: string): Promise<ProposalRow | null> {
  const [p] = await db<ProposalRow[]>`select * from proposals where id = ${id}`;
  return p ?? null;
}

export class ApprovalError extends Error {}

/**
 * A person approves one exact proposal version. The approval stores the input hash the person saw;
 * if anything it depends on changed since, the approval is refused. Agents cannot approve.
 */
export async function decideProposal(
  db: Db,
  proposalId: string,
  user: { id: string; role: string },
  decision: "approve" | "reject",
  seenInputHash: string,
  note = "",
  ttlHours = 24,
): Promise<ProposalRow> {
  const p = await getProposal(db, proposalId);
  if (!p) throw new ApprovalError("Proposal not found");
  if (!["owner", "approver"].includes(user.role)) throw new ApprovalError("Only owners and approvers can decide proposals");
  if (p.proposed_by === `user:${user.id}`) throw new ApprovalError("You cannot approve your own proposal");
  if (p.status !== "pending") throw new ApprovalError(`Proposal is ${p.status}`);
  if (seenInputHash !== p.input_hash) throw new ApprovalError("The proposal changed after you opened it. Reload and review again.");
  const current = await currentInputHash(db, p, (p.params.ad_account_id as string) ?? null);
  if (current.hash !== p.input_hash) {
    await db`update proposals set status = 'expired', status_reason = 'Inputs changed since the proposal was made (object or policy version)' where id = ${p.id}`;
    throw new ApprovalError("Inputs changed since this proposal was made. It has expired; a fresh proposal is needed.");
  }
  const decidedAt = await clockOf(db);
  const expiresAt = new Date(decidedAt.getTime() + ttlHours * 3_600_000);
  await db`insert into approvals (brand_id, proposal_id, proposal_version, input_hash, decision, decided_by, note, expires_at)
    values (${p.brand_id}, ${p.id}, ${p.version}, ${p.input_hash}, ${decision}, ${user.id}, ${note}, ${expiresAt})`;
  const [updated] = await db<ProposalRow[]>`update proposals set status = ${decision === "approve" ? "approved" : "rejected"}, decided_at = ${decidedAt}
    where id = ${p.id} and status = 'pending' returning *`;
  await audit(db, { brandId: p.brand_id, actor: `user:${user.id}`, action: `proposal.${decision}d`, target: p.target_meta_id, proposalId: p.id, detail: { input_hash: p.input_hash, note } });
  return updated;
}

/** True when a person approved this exact proposal version and the approval has not expired. */
export async function hasValidApproval(db: Db, p: ProposalRow, at?: Date): Promise<boolean> {
  const now = await clockOf(db, at);
  const [a] = await db<{ input_hash: string; expires_at: Date }[]>`
    select input_hash, expires_at from approvals where proposal_id = ${p.id} and decision = 'approve' order by created_at desc limit 1`;
  return !!a && a.input_hash === p.input_hash && a.expires_at > now;
}
