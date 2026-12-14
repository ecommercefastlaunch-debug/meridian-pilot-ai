import type { Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { audit } from "./audit";

export const ACTIONS = ["create_paused", "activate", "pause", "resume", "change_budget", "launch_test", "request_review", "emergency_pause", "schedule_delivery", "cancel_schedule"] as const;
export type Action = (typeof ACTIONS)[number];
export type Mode = "observe" | "approval" | "autopilot";

/** Actions that can increase spend. Blank limits never authorise these. */
export const POSITIVE_SPEND_ACTIONS: ReadonlySet<Action> = new Set(["activate", "resume", "change_budget", "launch_test", "schedule_delivery"]);
/** Actions an owner may allow to run unattended in Autopilot. */
export const AUTOPILOT_SELECTABLE: Action[] = ["launch_test", "schedule_delivery", "create_paused", "activate", "pause", "resume", "change_budget"];

export interface PolicyVersion {
  id: string;
  policy_id: string;
  brand_id: string;
  version: number;
  mode: Mode;
  autopilot_actions: string[];
  outcome_metric: string | null;
  target_cost_minor: bigint | null;
  target_roas_bp: number | null;
  currency: string | null;
  daily_envelope_minor: bigint | null;
  lifetime_envelope_minor: bigint | null;
  max_increase_minor: bigint | null;
  max_increase_pct_bp: number | null;
  experiment_allocation_minor: bigint | null;
  reserve_minor: bigint;
  cooldown_hours: number;
  min_spend_minor: bigint | null;
  min_conversions: number | null;
  attribution_maturity_hours: number;
  max_data_age_minutes: number;
  allowed_offer_ids: string[];
  allowed_page_ids: string[];
  allowed_ig_ids: string[];
  allowed_destinations: string[];
  expires_at: Date | null;
  created_at: Date;
}

export interface EffectivePolicy {
  brand: PolicyVersion | null;
  account: PolicyVersion | null;
  campaign: PolicyVersion | null;
  /** Most restrictive mode across brand and account scopes; expired policies count as observe. */
  mode: Mode;
  autopilotActions: Set<string>;
  /** Version ids the decision depends on, in order brand/account/campaign. Approvals bind to these. */
  versionKey: string;
}

const ORDER: Record<Mode, number> = { observe: 0, approval: 1, autopilot: 2 };

function liveMode(v: PolicyVersion | null, now: Date): Mode | null {
  if (!v) return null;
  if (v.expires_at && v.expires_at <= now) return "observe";
  return v.mode;
}

export async function loadPolicyVersion(db: Db, brandId: string, scope: "brand" | "account" | "campaign", ref?: string | null): Promise<PolicyVersion | null> {
  const rows = await db<PolicyVersion[]>`
    select pv.* from policies p join policy_versions pv on pv.id = p.current_version_id
    where p.brand_id = ${brandId} and p.scope = ${scope}
      and coalesce(p.ad_account_meta_id, '') = ${scope === "account" ? (ref ?? "") : ""}
      and coalesce(p.campaign_meta_id, '') = ${scope === "campaign" ? (ref ?? "") : ""}`;
  return rows[0] ?? null;
}

export async function effectivePolicy(db: Db, brandId: string, adAccountId?: string | null, campaignId?: string | null, at?: Date): Promise<EffectivePolicy> {
  const now = await clockOf(db, at);
  const brand = await loadPolicyVersion(db, brandId, "brand");
  const account = adAccountId ? await loadPolicyVersion(db, brandId, "account", adAccountId) : null;
  const campaign = campaignId ? await loadPolicyVersion(db, brandId, "campaign", campaignId) : null;
  const modes = [liveMode(brand, now), liveMode(account, now)].filter((m): m is Mode => m !== null);
  const mode: Mode = modes.length === 0 ? "observe" : modes.reduce((a, b) => (ORDER[a] <= ORDER[b] ? a : b));
  let actions = new Set<string>(brand?.autopilot_actions ?? []);
  if (account) actions = new Set([...actions].filter((a) => account.autopilot_actions.includes(a)));
  return { brand, account, campaign, mode, autopilotActions: actions, versionKey: [brand?.id ?? "-", account?.id ?? "-", campaign?.id ?? "-"].join("/") };
}

export type Authorization =
  | { decision: "execute"; reason: string }
  | { decision: "needs_approval"; reason: string }
  | { decision: "blocked"; reason: string };

export interface Actor {
  kind: "user" | "agent" | "system";
  id: string; // user id or agent role
  role?: "owner" | "operator" | "approver" | "viewer";
}

/**
 * Decide how an action may proceed. This is mode/permission only; limits and live-state guards
 * are applied separately and immediately before execution.
 */
export function authorize(p: EffectivePolicy, action: Action, actor: Actor, hasValidApproval: boolean): Authorization {
  if (action === "emergency_pause") {
    if (actor.kind === "user" && (actor.role === "owner" || actor.role === "approver" || actor.role === "operator")) return { decision: "execute", reason: "Emergency pause is separately authorised for brand members with operate rights" };
    return { decision: "blocked", reason: "Emergency pause can only be requested by a person" };
  }
  if (actor.kind === "user") {
    if (actor.role === "viewer" || !actor.role) return { decision: "blocked", reason: "Viewers cannot change delivery" };
    if (actor.role === "owner" || actor.role === "approver") return { decision: "execute", reason: `Manual action by ${actor.role}` };
    // operators may pause on their own; anything that can spend needs an approver
    if (action === "pause" || action === "request_review" || action === "create_paused") return { decision: "execute", reason: "Manual action by operator" };
    return hasValidApproval ? { decision: "execute", reason: "Operator action with approval" } : { decision: "needs_approval", reason: "Operators need an approver for actions that can spend" };
  }
  // agents and system jobs
  if (hasValidApproval && p.mode !== "observe") return { decision: "execute", reason: "Approved by a person for this exact proposal version" };
  if (p.mode === "observe") return { decision: "blocked", reason: "Observe mode: recommendation only. Act manually or change the mode in Autopilot Settings." };
  if (p.mode === "autopilot" && p.autopilotActions.has(action)) return { decision: "execute", reason: `Autopilot: owner allowed "${action}" to run unattended` };
  return { decision: "needs_approval", reason: p.mode === "autopilot" ? `Autopilot does not include "${action}"` : "Approval Required mode" };
}

// ---------------------------------------------------------------------------- writes to policy

export interface PolicyInput {
  mode: Mode;
  autopilotActions: string[];
  outcomeMetric?: string | null;
  targetCostMinor?: bigint | null;
  targetRoasBp?: number | null;
  currency?: string | null;
  dailyEnvelopeMinor?: bigint | null;
  lifetimeEnvelopeMinor?: bigint | null;
  maxIncreaseMinor?: bigint | null;
  maxIncreasePctBp?: number | null;
  experimentAllocationMinor?: bigint | null;
  reserveMinor?: bigint;
  cooldownHours?: number;
  minSpendMinor?: bigint | null;
  minConversions?: number | null;
  attributionMaturityHours?: number;
  maxDataAgeMinutes?: number;
  allowedOfferIds?: string[];
  allowedPageIds?: string[];
  allowedIgIds?: string[];
  allowedDestinations?: string[];
  expiresAt?: Date | null;
  notes?: string;
}

/**
 * Brand-wide Autopilot is retired: agents never get "execute" from a brand policy. The daily cycle runs under the owner's
 * account authorization (an account-scope version plus a brand version in approval mode, Ruling R1), each change approved
 * by the owner who gave it. Every caller (settings page, chat, MCP) ends here, so it is refused here.
 */
export const BRAND_AUTOPILOT_REFUSED = "Brand-wide Autopilot is no longer available. Use the daily cycle's account authorization on the Autopilot page.";

/** Policies are versioned: every save creates a new immutable version. Nothing rewrites limits silently. */
export async function savePolicyVersion(db: Db, brandId: string, scope: "brand" | "account" | "campaign", ref: string | null, input: PolicyInput, userId: string): Promise<PolicyVersion> {
  if (scope !== "account" && input.mode === "autopilot") throw new Error(BRAND_AUTOPILOT_REFUSED);
  const invalid = input.autopilotActions.filter((a) => !AUTOPILOT_SELECTABLE.includes(a as Action));
  if (invalid.length) throw new Error(`Not selectable for Autopilot: ${invalid.join(", ")}`);
  if (input.mode === "autopilot" && input.autopilotActions.some((a) => POSITIVE_SPEND_ACTIONS.has(a as Action)) && !input.dailyEnvelopeMinor) {
    throw new Error("Autopilot spend actions need a daily envelope. Blank limits never grant spend authority.");
  }
  if (input.dailyEnvelopeMinor !== null && input.dailyEnvelopeMinor !== undefined && !input.currency) throw new Error("An envelope needs a currency");
  const [policy] = await db<{ id: string }[]>`
    insert into policies (brand_id, scope, ad_account_meta_id, campaign_meta_id)
    values (${brandId}, ${scope}, ${scope === "account" ? ref : null}, ${scope === "campaign" ? ref : null})
    on conflict (brand_id, scope, coalesce(ad_account_meta_id,''), coalesce(campaign_meta_id,'')) do update set brand_id = excluded.brand_id
    returning id`;
  const [{ next }] = await db<{ next: number }[]>`select coalesce(max(version), 0) + 1 as next from policy_versions where policy_id = ${policy.id}`;
  const [v] = await db<PolicyVersion[]>`
    insert into policy_versions (policy_id, brand_id, version, mode, autopilot_actions, outcome_metric, target_cost_minor, target_roas_bp, currency,
      daily_envelope_minor, lifetime_envelope_minor, max_increase_minor, max_increase_pct_bp, experiment_allocation_minor, reserve_minor,
      cooldown_hours, min_spend_minor, min_conversions, attribution_maturity_hours, max_data_age_minutes, allowed_offer_ids, allowed_page_ids,
      allowed_ig_ids, allowed_destinations, expires_at, notes, created_by)
    values (${policy.id}, ${brandId}, ${next}, ${input.mode}, ${input.autopilotActions}, ${input.outcomeMetric ?? null}, ${input.targetCostMinor ?? null},
      ${input.targetRoasBp ?? null}, ${input.currency ?? null}, ${input.dailyEnvelopeMinor ?? null}, ${input.lifetimeEnvelopeMinor ?? null},
      ${input.maxIncreaseMinor ?? null}, ${input.maxIncreasePctBp ?? null}, ${input.experimentAllocationMinor ?? null}, ${input.reserveMinor ?? 0n},
      ${input.cooldownHours ?? 24}, ${input.minSpendMinor ?? null}, ${input.minConversions ?? null}, ${input.attributionMaturityHours ?? 72},
      ${input.maxDataAgeMinutes ?? 180}, ${input.allowedOfferIds ?? []}, ${input.allowedPageIds ?? []}, ${input.allowedIgIds ?? []},
      ${input.allowedDestinations ?? []}, ${input.expiresAt ?? null}, ${input.notes ?? ""}, ${userId})
    returning *`;
  await db`update policies set current_version_id = ${v.id} where id = ${policy.id}`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "policy.version_saved", target: `${scope}:${ref ?? brandId}`, detail: { version: next, mode: input.mode, autopilot_actions: input.autopilotActions } });
  return v;
}
