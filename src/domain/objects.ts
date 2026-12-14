import type { Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { hashObject } from "@/lib/crypto";
import { jsonSafe } from "@/lib/json";
import type { MetaObjectSnapshot } from "@/meta/types";
import { adsManagerUrl } from "@/meta/types";
import { audit, raiseAlert } from "./audit";

/** Days a managed object edited outside Ads Pilot is left alone (its `manual_override_until`, from the application clock). */
export const OUTSIDE_EDIT_HOLD_DAYS = 7;
/** The manual-edit alert (D13): it never promises a release, because nothing releases the hold before it ends. */
export const OUTSIDE_EDIT_BODY = `This was changed outside Ads Pilot. Ads Pilot leaves it alone for ${OUTSIDE_EDIT_HOLD_DAYS} days and does not measure increases made before the change.`;
export const OUTSIDE_EDIT_ACTION = "Nothing to do if the change was yours.";
/** Stored beside `manual_override_until`. */
export const OUTSIDE_EDIT_NOTE = `Edited outside Ads Pilot; left alone for ${OUTSIDE_EDIT_HOLD_DAYS} days`;

/**
 * The one manual-edit alert, raised by a snapshot difference (applySnapshot) and by an unmatched activity entry
 * (cycle/outside-edits.ts): same kind and dedupe key, so one edit seen both ways is one alert.
 */
export async function manualEditAlert(db: Db, a: { brandId: string; adAccountMetaId: string; level: StoredObject["level"]; metaId: string; name: string; superseded?: number }): Promise<void> {
  const n = a.superseded ?? 0;
  await raiseAlert(db, {
    brandId: a.brandId,
    severity: "warning",
    kind: "manual_override",
    title: `Manual edit detected on ${a.name}`,
    body: `${OUTSIDE_EDIT_BODY}${n ? ` ${n} pending change(s) were cancelled.` : ""}`,
    dedupeKey: `manual:${a.metaId}`,
    adAccountMetaId: a.adAccountMetaId,
    targetMetaId: a.metaId,
    link: adsManagerUrl(a.adAccountMetaId, a.level === "creative" ? "account" : a.level, a.metaId),
    suggestedAction: OUTSIDE_EDIT_ACTION,
  });
}

/** Fields whose change means "someone edited this object". */
export function stateHash(s: Pick<MetaObjectSnapshot, "status" | "dailyBudgetMinor" | "lifetimeBudgetMinor" | "bidStrategy" | "optimizationGoal" | "name">): string {
  return hashObject({
    status: s.status,
    daily: s.dailyBudgetMinor?.toString() ?? null,
    lifetime: s.lifetimeBudgetMinor?.toString() ?? null,
    bid: s.bidStrategy ?? null,
    opt: s.optimizationGoal ?? null,
    name: s.name,
  });
}

export interface StoredObject {
  id: string;
  brand_id: string;
  ad_account_meta_id: string;
  level: "campaign" | "adset" | "ad" | "creative";
  meta_id: string;
  parent_meta_id: string | null;
  campaign_meta_id: string | null;
  name: string;
  status: string | null;
  effective_status: string | null;
  daily_budget_minor: bigint | null;
  lifetime_budget_minor: bigint | null;
  start_time: Date | null;
  end_time: Date | null;
  is_budget_owner: boolean;
  management: "monitor_only" | "managed";
  managed_by_policy_id: string | null;
  pause_reason: string | null;
  manual_override_until: Date | null;
  local_version: number;
  state_hash: string | null;
  last_synced_at: Date | null;
  review_feedback: unknown;
}

export async function getStoredObject(db: Db, metaId: string): Promise<StoredObject | null> {
  const [o] = await db<StoredObject[]>`select * from meta_objects where meta_id = ${metaId}`;
  return o ?? null;
}

export type SyncOrigin = { kind: "sync" } | { kind: "own_write"; proposalId: string | null };

/**
 * Upsert a snapshot from Meta. When the observed state differs from what we last stored and the
 * change did not come from our own execution service, it is an external (human) edit:
 *   - local_version bumps, which invalidates pending proposals/approvals bound to the old version
 *   - a status change to PAUSED records pause_reason 'human' (never auto-resumed)
 *   - DISAPPROVED records 'rejected'; WITH_ISSUES records 'restricted'
 */
export async function applySnapshot(db: Db, brandId: string, s: MetaObjectSnapshot, origin: SyncOrigin, at?: Date): Promise<{ changed: boolean; external: boolean }> {
  const now = await clockOf(db, at);
  const hash = stateHash(s);
  const prev = await getStoredObject(db, s.metaId);
  const isBudgetOwner = (s.level === "campaign" || s.level === "adset") && (s.dailyBudgetMinor !== null || s.lifetimeBudgetMinor !== null);
  const external = origin.kind === "sync" && !!prev && prev.state_hash !== null && prev.state_hash !== hash;
  const statusChanged = !!prev && prev.effective_status !== s.effectiveStatus;
  const changed = !prev || prev.state_hash !== hash || statusChanged;

  let pauseReason: string | null = prev?.pause_reason ?? null;
  if (s.effectiveStatus === "DISAPPROVED") pauseReason = "rejected";
  else if (s.effectiveStatus === "WITH_ISSUES" || s.effectiveStatus === "PENDING_BILLING_INFO") pauseReason = "restricted";
  else if (external && s.status === "PAUSED" && prev?.status === "ACTIVE") pauseReason = "human";
  else if (origin.kind === "own_write" && s.status === "ACTIVE") pauseReason = null;

  const json = (v: unknown) => db.json(jsonSafe(v ?? null) as never);
  if (!prev) {
    await db`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, objective, status, effective_status,
        daily_budget_minor, lifetime_budget_minor, budget_remaining_minor, spend_cap_minor, is_budget_owner, bid_strategy, optimization_goal, conversion_event,
        special_ad_categories, placements, start_time, end_time, review_feedback, issues_info, page_meta_id, link_url, pause_reason, state_hash,
        meta_updated_time, last_synced_at, management, creative_meta_id, meta_created_time)
      values (${brandId}, ${s.accountMetaId}, ${s.level}, ${s.metaId}, ${s.parentMetaId}, ${s.campaignMetaId}, ${s.name}, ${s.objective ?? null}, ${s.status},
        ${s.effectiveStatus}, ${s.dailyBudgetMinor}, ${s.lifetimeBudgetMinor}, ${s.budgetRemainingMinor ?? null}, ${s.spendCapMinor ?? null}, ${isBudgetOwner},
        ${s.bidStrategy ?? null}, ${s.optimizationGoal ?? null}, ${s.conversionEvent ?? null}, ${s.specialAdCategories ?? []}, ${json(s.placements ?? {})},
        ${s.startTime ?? null}, ${s.endTime ?? null}, ${json(s.reviewFeedback)}, ${json(s.issuesInfo)}, ${s.pageMetaId ?? null}, ${s.linkUrl ?? null},
        ${pauseReason}, ${hash}, ${s.updatedTime ?? null}, ${now}, ${origin.kind === "own_write" ? "managed" : "monitor_only"},
        ${s.creativeMetaId ?? null}, ${s.createdTime ?? null})`;
    return { changed: true, external: false };
  }

  await db`update meta_objects set
      name = ${s.name}, parent_meta_id = ${s.parentMetaId}, campaign_meta_id = ${s.campaignMetaId}, objective = ${s.objective ?? null}, status = ${s.status},
      effective_status = ${s.effectiveStatus}, daily_budget_minor = ${s.dailyBudgetMinor}, lifetime_budget_minor = ${s.lifetimeBudgetMinor},
      budget_remaining_minor = ${s.budgetRemainingMinor ?? null}, spend_cap_minor = ${s.spendCapMinor ?? null}, is_budget_owner = ${isBudgetOwner},
      bid_strategy = ${s.bidStrategy ?? null}, optimization_goal = ${s.optimizationGoal ?? null}, conversion_event = ${s.conversionEvent ?? null},
      special_ad_categories = ${s.specialAdCategories ?? []}, placements = ${json(s.placements ?? {})}, start_time = ${s.startTime ?? null}, end_time = ${s.endTime ?? null},
      review_feedback = ${json(s.reviewFeedback)}, issues_info = ${json(s.issuesInfo)}, page_meta_id = coalesce(${s.pageMetaId ?? null}, page_meta_id),
      link_url = coalesce(${s.linkUrl ?? null}, link_url), pause_reason = ${pauseReason}, state_hash = ${hash}, meta_updated_time = ${s.updatedTime ?? null},
      last_synced_at = ${now},
      creative_meta_id = coalesce(${s.creativeMetaId ?? null}, creative_meta_id), meta_created_time = coalesce(${s.createdTime ?? null}, meta_created_time),
      local_version = local_version + ${changed ? 1 : 0},
      manual_override_until = case when ${external} and management = 'managed' then ${now}::timestamptz + make_interval(days => ${OUTSIDE_EDIT_HOLD_DAYS}::int) else manual_override_until end,
      manual_override_note = case when ${external} and management = 'managed' then ${OUTSIDE_EDIT_NOTE} else manual_override_note end
    where id = ${prev.id}`;
  if (statusChanged && s.level === "ad")
    await audit(db, { brandId, actor: origin.kind === "sync" ? "system:sync" : "system:executor", action: "object.status_changed", target: `ad:${s.metaId}`, detail: { from: prev.effective_status, to: s.effectiveStatus } });

  if (external) {
    // a manual edit invalidates every pending write bound to the old object version
    const superseded = await db`update proposals set status = 'superseded', status_reason = 'Object was edited outside this app after the proposal was made'
      where target_meta_id = ${s.metaId} and status in ('pending','approved') returning id`;
    await audit(db, { brandId, actor: "system:sync", action: "object.external_edit_detected", target: `${s.level}:${s.metaId}`, detail: { previous_status: prev.status, status: s.status, previous_daily: prev.daily_budget_minor, daily: s.dailyBudgetMinor, superseded: superseded.length } });
    if (prev.management === "managed") {
      await manualEditAlert(db, { brandId, adAccountMetaId: s.accountMetaId, level: s.level, metaId: s.metaId, name: s.name, superseded: superseded.length });
    }
  }
  if (s.effectiveStatus === "DISAPPROVED" && prev.effective_status !== "DISAPPROVED") {
    await raiseAlert(db, {
      brandId,
      severity: "critical",
      kind: "ad_rejected",
      title: `Meta rejected ${s.name}`,
      body: `Meta review status: DISAPPROVED. ${describeFeedback(s.reviewFeedback)} The workflow for this ad is stopped. Correct the creative and request review, or appeal in Ads Manager. Do not duplicate the ad to get around review.`,
      dedupeKey: `rejected:${s.metaId}`,
      adAccountMetaId: s.accountMetaId,
      targetMetaId: s.metaId,
      link: adsManagerUrl(s.accountMetaId, "ad", s.metaId),
      evidence: { review_feedback: jsonSafe(s.reviewFeedback) as Record<string, unknown> },
      suggestedAction: "Open the decision to see Meta's reason and the correction path.",
    });
    await db`update variants set meta_review = 'rejected', meta_review_detail = ${json(s.reviewFeedback)}
      where id::text in (select split_part(step_key, ':', 2) from launch_steps where meta_id = ${s.metaId} and step_key like 'ad:%')`;
  } else if (s.level === "ad" && s.effectiveStatus === "ACTIVE" && prev.effective_status !== "ACTIVE") {
    await db`update variants set meta_review = 'approved'
      where id::text in (select split_part(step_key, ':', 2) from launch_steps where meta_id = ${s.metaId} and step_key like 'ad:%')`;
  }
  return { changed, external };
}

function describeFeedback(f: Record<string, unknown> | null | undefined): string {
  if (!f) return "Meta did not return a reason.";
  const parts: string[] = [];
  for (const [scope, v] of Object.entries(f)) {
    if (v && typeof v === "object") for (const [k, msg] of Object.entries(v as Record<string, unknown>)) parts.push(`${scope} · ${k}: ${String(msg)}`);
  }
  return parts.length ? `Reason: ${parts.join("; ")}.` : "Meta did not return a reason.";
}
