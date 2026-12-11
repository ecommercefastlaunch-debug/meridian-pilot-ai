import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { authorize, effectivePolicy, type Action } from "@/domain/policy";
import { createProposal, type ProposalRow } from "@/domain/proposals";
import { enqueueExecution } from "@/domain/workflow";

/**
 * Every change Autopilot makes goes through the same proposal -> executor path as a person's: the
 * executor re-checks the stop state, data age, policy and the budget ledger right before the Meta
 * call and reads the result back. This only decides whether the proposal may run unattended.
 */
export interface Change {
  brandId: string;
  action: Extract<Action, "pause" | "resume" | "change_budget">;
  level: "campaign" | "adset" | "ad";
  metaId: string;
  adAccountId: string;
  params: Record<string, unknown>;
  rationale: string;
  evidence: Record<string, unknown>;
  spendAtRiskMinor: bigint;
  currency: string | null;
  ruleRef: string;
  nextReviewAt?: Date | null;
  /** "chat:<user id>" when RD asked for it in Ask Ads Pilot; the user is the actor then. */
  requestedBy?: { kind: "agent" } | { kind: "user"; id: string; role: "owner" | "operator" | "approver" | "viewer" };
}

export interface ChangeResult {
  proposal: ProposalRow;
  created: boolean;
  queued: boolean;
  decision: "execute" | "needs_approval" | "blocked";
  reason: string;
}

export async function proposeChange(db: Db, c: Change): Promise<ChangeResult> {
  const who = c.requestedBy ?? { kind: "agent" as const };
  const { proposal, created } = await createProposal(db, {
    brandId: c.brandId, action: c.action, targetLevel: c.level, targetMetaId: c.metaId, adAccountId: c.adAccountId, params: { ...c.params, ad_account_id: c.adAccountId },
    rationale: c.rationale, evidence: c.evidence, dataWindow: {}, spendAtRiskMinor: c.spendAtRiskMinor, currency: c.currency, ruleRef: c.ruleRef, nextReviewAt: c.nextReviewAt ?? null,
    proposedBy: who.kind === "user" ? `user:${who.id}` : "agent:autopilot",
  });
  const policy = await effectivePolicy(db, c.brandId, c.adAccountId);
  const actor = who.kind === "user" ? { kind: "user" as const, id: who.id, role: who.role } : { kind: "agent" as const, id: "autopilot" };
  const auth = authorize(policy, c.action, actor, false);
  let queued = false;
  if (created && auth.decision === "execute") {
    await enqueueExecution(db, proposal, actor);
    queued = true;
  }
  if (created) await audit(db, { brandId: c.brandId, actor: proposal.proposed_by, action: `autopilot.${c.action}_proposed`, target: c.metaId, proposalId: proposal.id, detail: { decision: auth.decision, reason: auth.reason, rule: c.ruleRef } });
  return { proposal, created, queued, decision: auth.decision, reason: auth.reason };
}
