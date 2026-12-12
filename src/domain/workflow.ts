import type { Db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { audit } from "./audit";
import { invalidateFor } from "@/cycle/invalidate";
import type { LaunchPlan, LaunchRow } from "./launch";
import { authorize, effectivePolicy, type Action, type Actor } from "./policy";
import { createProposal, decideProposal, getProposal, type ProposalRow } from "./proposals";

/**
 * Glue used by API routes, agents and the demo: every change - manual or agent - becomes a
 * proposal and runs through the same executor, as a queued write job in the worker.
 */

export function enqueueExecution(db: Db, p: ProposalRow, actor: Actor) {
  const account = String(p.params.ad_account_id ?? "");
  const kind = p.launch_id ? "activate_launch" : "execute_proposal";
  return enqueue(db, {
    kind,
    lane: laneForAccount(account),
    brandId: p.brand_id,
    isWrite: true,
    priority: p.action === "pause" || p.action === "emergency_pause" ? 10 : 50,
    // one execution per proposal version and actor: a duplicated job cannot run twice
    idempotencyKey: `exec:${p.id}:${p.version}`,
    payload: { proposalId: p.id, actor },
  });
}

/** After a launch is verified paused, propose its activation (the experiment's spend). */
export async function requestLaunchActivation(db: Db, launchId: string, proposedBy = "agent:strategist"): Promise<ProposalRow> {
  const [l] = await db<LaunchRow[]>`select * from launches where id = ${launchId}`;
  if (l.status !== "created_paused") throw new Error(`Launch is ${l.status}`);
  const plan = l.plan as LaunchPlan;
  const { proposal, created } = await createProposal(db, {
    brandId: l.brand_id,
    action: "launch_test",
    launchId: l.id,
    adAccountId: l.ad_account_meta_id,
    params: { daily_budget_minor: l.daily_budget_minor!.toString(), variants: l.variant_ids.length, experiment_id: l.experiment_id },
    rationale: `${plan.hypothesis}\n\nActivates ${l.variant_ids.length} paused ad set(s) at ${formatMoney(l.daily_budget_minor, l.currency)}/day in total. All objects were created paused and read back from Meta.`,
    evidence: { checks: l.check_results },
    dataWindow: {},
    spendAtRiskMinor: l.daily_budget_minor!,
    currency: l.currency,
    ruleRef: "launch.activate_verified_paused",
    proposedBy,
  });
  await db`update launches set proposal_id = ${proposal.id} where id = ${l.id}`;
  if (created) {
    const policy = await effectivePolicy(db, l.brand_id, l.ad_account_meta_id);
    const actor: Actor = { kind: "agent", id: proposedBy.replace(/^agent:/, "") };
    if (authorize(policy, "launch_test", actor, false).decision === "execute") await enqueueExecution(db, proposal, actor);
  }
  return proposal;
}

/** A person acts directly (create/edit/pause/resume) through the same controls agents use. */
export async function manualAction(
  db: Db,
  user: { id: string; role: Actor["role"] },
  brandId: string,
  action: Action,
  target: { metaId: string; level: "campaign" | "adset" | "ad"; adAccountId: string },
  params: Record<string, unknown>,
  note: string,
): Promise<{ proposal: ProposalRow; queued: boolean; detail: string }> {
  const [obj] = await db<{ daily_budget_minor: bigint | null; currency: string | null }[]>`
    select mo.daily_budget_minor, ma.currency from meta_objects mo left join meta_assets ma on ma.meta_id = mo.ad_account_meta_id and ma.kind = 'ad_account'
    where mo.meta_id = ${target.metaId} and mo.brand_id = ${brandId}`;
  if (!obj) throw new Error("Object not found for this brand");
  const atRisk = action === "change_budget" ? BigInt(String(params.new_daily_budget_minor)) - (obj.daily_budget_minor ?? 0n) : action === "resume" ? (obj.daily_budget_minor ?? 0n) : 0n;
  const { proposal } = await createProposal(db, {
    brandId,
    action,
    targetLevel: target.level,
    targetMetaId: target.metaId,
    adAccountId: target.adAccountId,
    params,
    rationale: note || `Manual ${action} by a person`,
    evidence: {},
    dataWindow: {},
    spendAtRiskMinor: atRisk > 0n ? atRisk : 0n,
    currency: obj.currency,
    ruleRef: "manual",
    proposedBy: `user:${user.id}`,
  });
  const policy = await effectivePolicy(db, brandId, target.adAccountId);
  const actor: Actor = { kind: "user", id: user.id, role: user.role };
  const auth = authorize(policy, action, actor, false);
  if (auth.decision === "execute") {
    await enqueueExecution(db, proposal, actor);
    // manual changes win: tonight's plan no longer acts on this object (page and chat both come through here)
    await invalidateFor(db, brandId, target.metaId, "You changed this manually");
    return { proposal, queued: true, detail: "Queued for the executor; live state is checked again just before the write." };
  }
  return { proposal, queued: false, detail: auth.reason };
}

/** Approve (and queue) or reject. The approver's identity is the actor for execution. */
export async function decideAndQueue(db: Db, proposalId: string, user: { id: string; role: Actor["role"] }, decision: "approve" | "reject", seenHash: string, note = ""): Promise<ProposalRow> {
  const p = await decideProposal(db, proposalId, { id: user.id, role: user.role ?? "viewer" }, decision, seenHash, note);
  if (decision === "approve") {
    // executes as the proposing agent with a person's approval of this exact version
    const by = p.proposed_by.startsWith("agent:") ? ({ kind: "agent", id: p.proposed_by.slice(6) } as Actor) : ({ kind: "user", id: user.id, role: user.role } as Actor);
    await enqueueExecution(db, p, by);
  }
  await audit(db, { brandId: p.brand_id, actor: `user:${user.id}`, action: `decision.${decision}`, proposalId: p.id });
  return (await getProposal(db, p.id))!;
}

/**
 * Internal screening review by a person. Only "needs_review" can be cleared (with a note); a
 * "failed" screening is a hard block that needs a copy change, never an override. Separate from
 * Meta's own review, which happens after submission and is tracked in variants.meta_review.
 */
export async function reviewScreening(db: Db, variantId: string, user: { id: string; role: Actor["role"] }, decision: "passed" | "failed", note: string): Promise<void> {
  if (user.role !== "owner" && user.role !== "approver") throw new Error("Only owners and approvers can review screening");
  if (!note.trim()) throw new Error("A review note is required");
  const [v] = await db<{ brand_id: string; internal_screening: string; created_by: string }[]>`select brand_id, internal_screening, created_by from variants where id = ${variantId}`;
  if (!v) throw new Error("Variant not found");
  if (v.internal_screening !== "needs_review") throw new Error(`Screening is ${v.internal_screening}; only "needs_review" can be reviewed`);
  if (v.created_by === `user:${user.id}`) throw new Error("You cannot review your own copy");
  await db`update variants set internal_screening = ${decision}, screening = screening || ${db.json({ reviewed_by: user.id, reviewed_at: new Date().toISOString(), review_note: note } as never)} where id = ${variantId}`;
  await audit(db, { brandId: v.brand_id, actor: `user:${user.id}`, action: `screening.${decision}`, target: variantId, detail: { note } });
}

/**
 * Opt an imported (monitor-only) campaign into management by this brand's policy. Claims each
 * budget-carrying object for the policy; refuses if another brand policy already owns one, so two
 * policies never control the same budget.
 */
export async function optInManagement(db: Db, brandId: string, campaignMetaId: string, user: { id: string; role: Actor["role"] }): Promise<{ objects: number }> {
  if (user.role !== "owner") throw new Error("Only the brand owner can hand a campaign to the autopilot policy");
  const [pol] = await db<{ id: string }[]>`select id from policies where brand_id = ${brandId} and scope = 'brand' and current_version_id is not null`;
  if (!pol) throw new Error("Save an Autopilot policy for this brand first");
  const objs = await db<{ id: string; meta_id: string; is_budget_owner: boolean; brand_id: string }[]>`
    select id, meta_id, is_budget_owner, brand_id from meta_objects where campaign_meta_id = ${campaignMetaId} or meta_id = ${campaignMetaId} for update`;
  if (!objs.length) throw new Error("Campaign not found in the local mirror; wait for the next sync");
  if (objs.some((o) => o.brand_id !== brandId)) throw new Error("Campaign belongs to another brand");
  for (const o of objs.filter((x) => x.is_budget_owner)) {
    const [owner] = await db<{ brand_id: string; policy_id: string }[]>`select brand_id, policy_id from budget_owners where meta_object_id = ${o.id}`;
    if (owner && owner.policy_id !== pol.id) throw new Error(`Budget of ${o.meta_id} is already controlled by another policy`);
    await db`insert into budget_owners (meta_object_id, brand_id, policy_id, claimed_by) values (${o.id}, ${brandId}, ${pol.id}, ${user.id}) on conflict (meta_object_id) do nothing`;
  }
  await db`update meta_objects set management = 'managed', managed_by_policy_id = ${pol.id} where id = any(${objs.map((o) => o.id)})`;
  await audit(db, { brandId, actor: `user:${user.id}`, action: "management.opt_in", target: campaignMetaId, detail: { objects: objs.length } });
  return { objects: objs.length };
}

export async function optOutManagement(db: Db, brandId: string, campaignMetaId: string, userId: string): Promise<void> {
  const objs = await db<{ id: string }[]>`select id from meta_objects where brand_id = ${brandId} and (campaign_meta_id = ${campaignMetaId} or meta_id = ${campaignMetaId})`;
  await db`delete from budget_owners where meta_object_id = any(${objs.map((o) => o.id)})`;
  await db`update meta_objects set management = 'monitor_only', managed_by_policy_id = null where id = any(${objs.map((o) => o.id)})`;
  await db`update proposals set status = 'cancelled', status_reason = 'Campaign returned to monitor-only' where brand_id = ${brandId} and status in ('pending','approved') and target_meta_id in (select meta_id from meta_objects where id = any(${objs.map((o) => o.id)}))`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "management.opt_out", target: campaignMetaId });
}
