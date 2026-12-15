import { withSystem, type Db } from "@/lib/db";
import { activationEnabled } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { hashObject } from "@/lib/crypto";
import { UserError } from "@/lib/errors";
import { jsonSafe } from "@/lib/json";
import { formatMoney } from "@/lib/money";
import { enqueue } from "@/jobs/queue";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { JournalUnavailable } from "@/meta/journal";
import { LaneDeferred, laneForAccount } from "@/meta/lanes";
import { adsManagerUrl, type MetaAdapter } from "@/meta/types";
import { audit, raiseAlert, resolveAlert } from "./audit";
import { reserveBudget, settleReservation } from "./budget";
import { accountContext, preflight } from "./guards";
import { createPausedLaunch, prepareLaunch, type LaunchPlan } from "./launch";
import { urlTagsFor } from "./url-tags";
import { launchFootprint, MONEY_STAYS } from "@/launch/publish";
import { presetDef, type Preset } from "./measurement";
import { applySnapshot } from "./objects";
import { authorize, effectivePolicy, type Actor } from "./policy";
import { createProposal, currentInputHash, decideProposal, hasValidApproval, type ProposalRow } from "./proposals";
import { addDaysLocal, listSlots, localDate, maxCommitmentMinor, resolveLocal, type Occupied, type Slot, type SlotRule } from "./slots";
import type { AdapterFactory } from "./executor";

/**
 * Paid delivery scheduling. "Scheduling" here means a Meta ad set with a native start and end
 * time and its own daily budget, inside an isolated test campaign (or an existing campaign without
 * a campaign budget). Claude proposes which creative goes into which slot; this service owns the
 * slot arithmetic, budget reservations, approvals, Meta writes and delivery states.
 *
 * Spend authority never comes from a folder, an upload or a calendar gesture: every item needs a
 * person's approval of its exact version, or an unexpired standing authorization for the same
 * template version AND a brand policy in Autopilot that allows "schedule_delivery".
 */

export type ItemStatus =
  | "draft" | "awaiting_capacity" | "review_pending" | "queued" | "paused_draft_verified" | "meta_scheduled" | "eligible"
  | "delivering" | "completed" | "missed" | "held" | "cancelled" | "failed" | "excluded";

export const OCCUPYING: ItemStatus[] = ["review_pending", "queued", "paused_draft_verified", "meta_scheduled", "eligible", "delivering"];
export const TERMINAL: ItemStatus[] = ["completed", "missed", "cancelled", "failed", "excluded"];

export interface TemplateRow {
  id: string;
  brand_id: string;
  offer_id: string;
  name: string;
  version: number;
  status: string;
  objective: string;
  optimization_goal: string;
  custom_event_type: string;
  conversion_event: string;
  ad_account_meta_id: string;
  page_meta_id: string;
  ig_meta_id: string | null;
  dataset_meta_id: string | null;
  destination_url: string;
  parent_campaign_meta_id: string | null;
  placements: LaunchPlan["placements"];
  countries: string[];
  age_min: number;
  age_max: number;
  naming_pattern: string;
  test_daily_budget_minor: bigint;
  currency: string;
  timezone: string;
  slot_rules: SlotRule[];
  duration_hours: number;
  review_lead_hours: number;
  max_simultaneous_tests: number;
  missed_slot_behavior: "hold" | "deliver_within_window";
  expires_at: Date | null;
}

export interface ItemRow {
  id: string;
  batch_id: string;
  brand_id: string;
  template_id: string;
  video_id: string;
  variant_id: string | null;
  drive_file_version_id: string | null;
  role: "control" | "challenger";
  version: number;
  status: ItemStatus;
  status_reason: string | null;
  slot_start: Date | null;
  slot_end: Date | null;
  timezone: string;
  daily_budget_minor: bigint;
  currency: string;
  max_commitment_minor: bigint;
  launch_id: string | null;
  proposal_id: string | null;
  campaign_meta_id: string | null;
  adset_meta_id: string | null;
  ad_meta_id: string | null;
  meta_review: string | null;
  first_delivery_at: Date | null;
  delivery_evidence: Record<string, unknown> | null;
}

export class ScheduleError extends UserError {}

// ---------------------------------------------------------------------------- templates

export interface TemplateInput {
  offerId: string;
  name: string;
  adAccountId: string;
  pageId: string;
  igId?: string | null;
  destinationUrl: string;
  parentCampaignId?: string | null;
  countries: string[];
  testDailyBudgetMinor: bigint;
  slotRules: SlotRule[];
  durationHours: number;
  reviewLeadHours: number;
  maxSimultaneousTests: number;
  missedSlotBehavior?: "hold" | "deliver_within_window";
  expiresAt?: Date | null;
  namingPattern?: string;
}

/** Create or version a launch template. Every value comes from mapped, verified assets: nothing is guessed. */
export async function saveTemplate(db: Db, brandId: string, input: TemplateInput, userId: string, existingId?: string): Promise<TemplateRow> {
  const [offer] = await db<{ id: string; brand_id: string; approved_urls: string[]; markets: string[]; dataset_meta_id: string | null; conversion_event: string | null }[]>`
    select id, brand_id, approved_urls, markets, dataset_meta_id, conversion_event from offers where id = ${input.offerId}`;
  if (!offer || offer.brand_id !== brandId) throw new ScheduleError("Offer not found for this brand");
  const ctx = await accountContext(db, brandId, input.adAccountId);
  if (!ctx) throw new ScheduleError("That ad account is not mapped to this brand");
  if (!ctx.currency || !ctx.timezone) throw new ScheduleError("Account currency or time zone unknown: sync the account first");
  const page = await db`select 1 from asset_grants where brand_id = ${brandId} and kind = 'page' and meta_id = ${input.pageId}`;
  if (!page.length) throw new ScheduleError("That Page is not mapped to this brand");
  if (!offer.approved_urls.includes(input.destinationUrl)) throw new ScheduleError("Destination must be one of the offer's approved URLs");
  if (input.testDailyBudgetMinor <= 0n) throw new ScheduleError("Test daily budget must be positive");
  if (input.durationHours < 24 || input.durationHours > 24 * 14) throw new ScheduleError("Test duration must be between 24 hours and 14 days");
  if (input.maxSimultaneousTests < 1 || input.maxSimultaneousTests > 10) throw new ScheduleError("Maximum simultaneous tests must be 1-10");
  for (const r of input.slotRules) if (r.weekday < 0 || r.weekday > 6 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)) throw new ScheduleError(`Invalid slot rule ${JSON.stringify(r)}`);
  const [b] = await db<{ outcome_preset: Preset | null }[]>`select outcome_preset from brands where id = ${brandId}`;
  const preset = presetDef(b?.outcome_preset ?? "ecommerce");
  if (preset.optimizationGoal !== "LEAD_GENERATION" && !offer.dataset_meta_id) throw new ScheduleError("The offer has no dataset (pixel) for the conversion event");
  const conversionEvent = offer.conversion_event ?? preset.metaOptimizationEvent;

  const values = {
    objective: preset.objective, optimization_goal: preset.optimizationGoal, custom_event_type: preset.metaOptimizationEvent, conversion_event: conversionEvent,
    dataset: preset.optimizationGoal === "LEAD_GENERATION" ? null : offer.dataset_meta_id,
  };
  let row: TemplateRow;
  if (existingId) {
    const [cur] = await db<TemplateRow[]>`select * from launch_templates where id = ${existingId} and brand_id = ${brandId}`;
    if (!cur) throw new ScheduleError("Template not found");
    [row] = await db<TemplateRow[]>`update launch_templates set name = ${input.name}, version = version + 1, offer_id = ${input.offerId}, objective = ${values.objective}, optimization_goal = ${values.optimization_goal},
        custom_event_type = ${values.custom_event_type}, conversion_event = ${values.conversion_event}, ad_account_meta_id = ${input.adAccountId}, page_meta_id = ${input.pageId},
        ig_meta_id = ${input.igId ?? null}, dataset_meta_id = ${values.dataset}, destination_url = ${input.destinationUrl}, parent_campaign_meta_id = ${input.parentCampaignId ?? null},
        countries = ${input.countries.length ? input.countries : offer.markets}, naming_pattern = ${input.namingPattern ?? cur.naming_pattern},
        test_daily_budget_minor = ${input.testDailyBudgetMinor}, currency = ${ctx.currency}, timezone = ${ctx.timezone}, slot_rules = ${db.json(input.slotRules as never)},
        duration_hours = ${input.durationHours}, review_lead_hours = ${input.reviewLeadHours}, max_simultaneous_tests = ${input.maxSimultaneousTests},
        missed_slot_behavior = ${input.missedSlotBehavior ?? "hold"}, expires_at = ${input.expiresAt ?? null}, updated_at = now()
      where id = ${existingId} returning *`;
    // a template change invalidates approvals that were given for the old version
    await db`update schedule_batches set status = 'awaiting_approval', version = version + 1, updated_at = now() where template_id = ${existingId} and status in ('awaiting_approval','approved')`;
  } else {
    [row] = await db<TemplateRow[]>`insert into launch_templates (brand_id, offer_id, name, objective, optimization_goal, custom_event_type, conversion_event, ad_account_meta_id, page_meta_id,
        ig_meta_id, dataset_meta_id, destination_url, parent_campaign_meta_id, countries, naming_pattern, test_daily_budget_minor, currency, timezone, slot_rules, duration_hours,
        review_lead_hours, max_simultaneous_tests, missed_slot_behavior, expires_at, created_by)
      values (${brandId}, ${input.offerId}, ${input.name}, ${values.objective}, ${values.optimization_goal}, ${values.custom_event_type}, ${values.conversion_event}, ${input.adAccountId},
        ${input.pageId}, ${input.igId ?? null}, ${values.dataset}, ${input.destinationUrl}, ${input.parentCampaignId ?? null}, ${input.countries.length ? input.countries : offer.markets},
        ${input.namingPattern ?? "{offer} · {hook} · {date}"}, ${input.testDailyBudgetMinor}, ${ctx.currency}, ${ctx.timezone}, ${db.json(input.slotRules as never)}, ${input.durationHours},
        ${input.reviewLeadHours}, ${input.maxSimultaneousTests}, ${input.missedSlotBehavior ?? "hold"}, ${input.expiresAt ?? null}, ${userId}) returning *`;
  }
  await audit(db, { brandId, actor: `user:${userId}`, action: existingId ? "template.versioned" : "template.created", target: row.id, detail: { version: row.version } });
  return row;
}

export async function getTemplate(db: Db, id: string): Promise<TemplateRow> {
  const [t] = await db<TemplateRow[]>`select * from launch_templates where id = ${id}`;
  if (!t) throw new ScheduleError("Launch template not found");
  return t;
}

async function occupied(db: Db, t: TemplateRow, excludeItemId?: string): Promise<Occupied[]> {
  const rows = await db<{ slot_start: Date; slot_end: Date }[]>`select slot_start, slot_end from schedule_items
    where template_id = ${t.id} and status = any(${OCCUPYING}) and slot_start is not null and id <> ${excludeItemId ?? "00000000-0000-0000-0000-000000000000"}`;
  return rows.map((r) => ({ start: r.slot_start, end: r.slot_end }));
}

export async function listSlotsForTemplate(db: Db, templateId: string, days = 14, excludeItemId?: string): Promise<Slot[]> {
  const t = await getTemplate(db, templateId);
  const now = await appNow(db);
  return listSlots(t, await occupied(db, t, excludeItemId), now, now, days);
}

// ---------------------------------------------------------------------------- events

async function transition(db: Db, item: Pick<ItemRow, "id" | "brand_id" | "status" | "version">, to: ItemStatus, reason: string, actor: string, evidence: Record<string, unknown> = {}, patch: Partial<Record<string, unknown>> = {}) {
  const sets = Object.entries(patch);
  await db`update schedule_items set status = ${to}, status_reason = ${reason}, updated_at = now() where id = ${item.id}`;
  for (const [k, v] of sets) {
    if (!/^[a-z_]+$/.test(k)) throw new Error("bad column");
    await db`update schedule_items set ${db(k)} = ${v as never} where id = ${item.id}`;
  }
  await db`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, evidence, actor)
    values (${item.id}, ${item.brand_id}, ${item.status}, ${to}, ${item.version}, ${reason}, ${db.json(jsonSafe(evidence) as never)}, ${actor})`;
}

// ---------------------------------------------------------------------------- batches

export interface BatchInput {
  brandId: string;
  templateId: string;
  videoIds: string[];
  source: "dashboard" | "drive" | "mcp" | "agent";
  requestedBy: string;
  requestText?: string | null;
  driveVersionIds?: Record<string, string>;
  /** "next" picks the next eligible slots; an ISO instant asks for that exact slot. */
  when?: "next" | string;
}

/** Create a batch (idempotent: the same template + videos + request day returns the same batch). */
export async function createBatch(db: Db, i: BatchInput): Promise<{ batchId: string; created: boolean }> {
  if (i.videoIds.length === 0) throw new ScheduleError("Choose at least one video");
  if (i.videoIds.length > 20) throw new ScheduleError("At most 20 videos per batch");
  const t = await getTemplate(db, i.templateId);
  if (t.brand_id !== i.brandId) throw new ScheduleError("Template belongs to another brand");
  if (t.status !== "active") throw new ScheduleError("Template is retired");
  const vids = await db<{ id: string; brand_id: string; status: string }[]>`select id, brand_id, status from videos where id = any(${i.videoIds})`;
  if (vids.length !== new Set(i.videoIds).size || vids.some((v) => v.brand_id !== i.brandId)) throw new ScheduleError("Every video must belong to this brand");
  const key = `batch:${hashObject({ t: t.id, v: t.version, vids: [...new Set(i.videoIds)].sort(), when: i.when ?? "next" })}`;
  const [existing] = await db<{ id: string }[]>`select id from schedule_batches where idempotency_key = ${key}`;
  if (existing) return { batchId: existing.id, created: false };
  const [b] = await db<{ id: string }[]>`insert into schedule_batches (brand_id, template_id, template_version, source, requested_by, request_text, idempotency_key)
    values (${i.brandId}, ${t.id}, ${t.version}, ${i.source}, ${i.requestedBy}, ${i.requestText?.slice(0, 1000) ?? null}, ${key})
    on conflict (idempotency_key) do nothing returning id`;
  if (!b) {
    const [again] = await db<{ id: string }[]>`select id from schedule_batches where idempotency_key = ${key}`;
    return { batchId: again.id, created: false };
  }
  for (const vid of [...new Set(i.videoIds)]) {
    const [it] = await db<{ id: string }[]>`insert into schedule_items (batch_id, brand_id, template_id, video_id, drive_file_version_id, timezone, daily_budget_minor, currency, max_commitment_minor)
      values (${b.id}, ${i.brandId}, ${t.id}, ${vid}, ${i.driveVersionIds?.[vid] ?? null}, ${t.timezone}, ${t.test_daily_budget_minor}, ${t.currency}, 0) returning id`;
    await db`insert into schedule_events (item_id, brand_id, to_status, version, reason, actor) values (${it.id}, ${i.brandId}, 'draft', 1, 'Created', ${i.requestedBy})`;
  }
  await enqueue(db, { kind: "schedule_prepare", lane: "agent", brandId: i.brandId, priority: 40, payload: { batchId: b.id, when: i.when ?? "next" }, idempotencyKey: `schedule_prepare:${b.id}:1` });
  await audit(db, { brandId: i.brandId, actor: i.requestedBy, action: "schedule.batch_created", target: b.id, detail: { videos: i.videoIds.length, source: i.source } });
  return { batchId: b.id, created: true };
}

export async function getItems(db: Db, batchId: string): Promise<ItemRow[]> {
  return db<ItemRow[]>`select * from schedule_items where batch_id = ${batchId} order by created_at`;
}

// ---------------------------------------------------------------------------- assignment (after the strategist)

export interface Assignment {
  item_id: string;
  variant_id: string;
  slot_start: string;
  role: "control" | "challenger";
  rationale: string;
  evidence_ids: string[];
}

/**
 * Apply the strategist's proposed assignments after re-checking each one against freshly computed
 * slots. Unassigned or invalid items wait for capacity. Returns what was refused and why.
 */
export async function applyAssignments(db: Db, batchId: string, assignments: Assignment[], actor: string): Promise<{ applied: string[]; refused: Array<{ item_id: string; reason: string }> }> {
  const [batch] = await db<{ id: string; brand_id: string; template_id: string }[]>`select id, brand_id, template_id from schedule_batches where id = ${batchId}`;
  const t = await getTemplate(db, batch.template_id);
  const items = await getItems(db, batchId);
  const now = await appNow(db);
  const applied: string[] = [];
  const refused: Array<{ item_id: string; reason: string }> = [];
  const taken: Occupied[] = await occupied(db, t);
  for (const it of items) {
    if (it.status !== "draft" && it.status !== "awaiting_capacity") continue;
    const a = assignments.find((x) => x.item_id === it.id);
    const refuse = async (reason: string) => {
      refused.push({ item_id: it.id, reason });
      await transition(db, it, "awaiting_capacity", reason, actor);
    };
    if (!a) {
      await refuse("No open slot was assigned; waiting for capacity");
      continue;
    }
    const [variant] = await db<{ id: string; video_id: string; internal_screening: string }[]>`select id, video_id, internal_screening from variants where id = ${a.variant_id}`;
    if (!variant || variant.video_id !== it.video_id) {
      await refuse("Proposed copy does not belong to this video");
      continue;
    }
    if (variant.internal_screening === "failed") {
      await refuse("Proposed copy failed internal screening");
      continue;
    }
    const slots = listSlots(t, taken, now, now, 21);
    const slot = slots.find((s) => s.start.toISOString() === new Date(a.slot_start).toISOString());
    if (!slot || slot.status !== "open") {
      await refuse(slot ? `Slot not usable: ${slot.reason}` : "Proposed slot is not one of the template's slots");
      continue;
    }
    const commit = maxCommitmentMinor(t.test_daily_budget_minor, slot.start, slot.end, t.timezone);
    taken.push({ start: slot.start, end: slot.end });
    const evidenceIds = await validEvidenceIds(db, batch.brand_id, a.evidence_ids);
    await db`update schedule_items set variant_id = ${variant.id}, role = ${a.role}, slot_start = ${slot.start}, slot_end = ${slot.end}, max_commitment_minor = ${commit.maxMinor} where id = ${it.id}`;
    await transition(db, it, "review_pending", a.rationale.slice(0, 600), actor, { evidence_ids: evidenceIds, slot: slot.localLabel, max_commitment_minor: commit.maxMinor, expected_minor: commit.expectedMinor });
    applied.push(it.id);
  }
  return { applied, refused };
}

/** Keep only evidence ids that exist for this brand (variants, videos, insights, items). */
async function validEvidenceIds(db: Db, brandId: string, ids: string[]): Promise<string[]> {
  const ok: string[] = [];
  for (const id of ids.slice(0, 12)) {
    const [kind, ref] = id.includes(":") ? [id.split(":")[0], id.split(":")[1]] : ["uuid", id];
    if (kind === "ins") {
      if ((await db`select 1 from insights_daily where brand_id = ${brandId} and object_meta_id = ${ref} limit 1`).length) ok.push(id);
    } else if (kind === "item") {
      if (/^[0-9a-f-]{36}$/.test(ref) && (await db`select 1 from schedule_items where brand_id = ${brandId} and id = ${ref}`).length) ok.push(id);
    } else if (/^[0-9a-f-]{36}$/.test(ref)) {
      if ((await db`select 1 from variants where brand_id = ${brandId} and id = ${ref} union all select 1 from videos where brand_id = ${brandId} and id = ${ref} limit 1`).length) ok.push(id);
    }
  }
  return ok;
}

/** Deterministic default: assign items in order to the earliest open slots with capacity. */
/** Monday 00:00 of the next account-local week. */
export function startOfNextWeek(now: Date, tz: string): Date {
  const today = localDate(tz, now);
  const wd = new Date(`${today}T12:00:00Z`).getUTCDay();
  const r = resolveLocal(addDaysLocal(today, ((8 - wd) % 7) || 7), "00:00", tz);
  return r.kind === "exact" ? r.utc : r.kind === "ambiguous" ? r.earlier : new Date(`${addDaysLocal(today, ((8 - wd) % 7) || 7)}T00:00:00Z`);
}

export async function nextSlotAssignments(db: Db, batchId: string, notBefore: Date | null = null): Promise<Assignment[]> {
  const [batch] = await db<{ template_id: string }[]>`select template_id from schedule_batches where id = ${batchId}`;
  const t = await getTemplate(db, batch.template_id);
  const now = await appNow(db);
  const taken = await occupied(db, t);
  const out: Assignment[] = [];
  const items = (await getItems(db, batchId)).filter((i) => i.status === "draft" || i.status === "awaiting_capacity");
  let n = 0;
  for (const it of items) {
    const [variant] = await db<{ id: string }[]>`select id from variants where video_id = ${it.video_id} and superseded_by is null and internal_screening <> 'failed' order by (internal_screening = 'passed') desc, created_at desc limit 1`;
    if (!variant) continue;
    const slot = listSlots(t, taken, now, notBefore && notBefore > now ? notBefore : now, 21).find((s) => s.status === "open");
    if (!slot) break;
    taken.push({ start: slot.start, end: slot.end });
    out.push({ item_id: it.id, variant_id: variant.id, slot_start: slot.start.toISOString(), role: n++ === 0 ? "control" : "challenger", rationale: `Next eligible slot ${slot.localLabel}`, evidence_ids: [variant.id] });
  }
  return out;
}

// ---------------------------------------------------------------------------- proposals and approval

/** Create the per-item proposal a person approves (or a standing authorization covers). */
export async function proposeItem(db: Db, itemId: string, proposedBy: string): Promise<ProposalRow> {
  const [it] = await db<ItemRow[]>`select * from schedule_items where id = ${itemId}`;
  const t = await getTemplate(db, it.template_id);
  const { proposal } = await createProposal(db, {
    brandId: it.brand_id,
    action: "schedule_delivery",
    adAccountId: t.ad_account_meta_id,
    params: {
      schedule_item_id: it.id, schedule_version: it.version, template_id: t.id, template_version: t.version, variant_id: it.variant_id, video_id: it.video_id,
      slot_start: it.slot_start?.toISOString(), slot_end: it.slot_end?.toISOString(), timezone: t.timezone, daily_budget_minor: it.daily_budget_minor.toString(),
    },
    rationale: `${it.status_reason ?? "Scheduled test"}\n\nRuns ${formatMoney(it.daily_budget_minor, it.currency)}/day from ${it.slot_start?.toISOString()} to ${it.slot_end?.toISOString()} (${t.timezone}). Estimated maximum commitment ${formatMoney(it.max_commitment_minor, it.currency)}.`,
    evidence: { schedule_item_id: it.id },
    dataWindow: {},
    spendAtRiskMinor: it.max_commitment_minor,
    currency: it.currency,
    ruleRef: "schedule.delivery",
    proposedBy,
  });
  await db`update schedule_items set proposal_id = ${proposal.id} where id = ${it.id}`;
  return proposal;
}

export async function finishPreparation(db: Db, batchId: string, actor: string): Promise<{ status: string; autoApproved: boolean }> {
  const items = await getItems(db, batchId);
  for (const it of items.filter((i) => i.status === "review_pending")) await proposeItem(db, it.id, actor);
  const [batch] = await db<{ id: string; brand_id: string; template_id: string; template_version: number; version: number }[]>`select * from schedule_batches where id = ${batchId}`;
  const reviewable = (await getItems(db, batchId)).filter((i) => i.status === "review_pending");
  if (reviewable.length === 0) {
    const status = items.every((i) => i.status === "awaiting_capacity") ? "awaiting_approval" : "failed";
    await db`update schedule_batches set status = ${status}, updated_at = now() where id = ${batchId}`;
    return { status, autoApproved: false };
  }
  await db`update schedule_batches set status = 'awaiting_approval', updated_at = now() where id = ${batchId}`;
  const sa = await matchingStandingAuthorization(db, batchId);
  if (sa.ok) {
    await approveBatchInternal(db, batchId, batch.version, `standing_authorization:${sa.id}`, null, [], "Standing authorization");
    return { status: "approved", autoApproved: true };
  }
  await raiseAlert(db, { brandId: batch.brand_id, severity: "info", kind: "schedule_review", title: "Scheduled tests need your approval", body: `${reviewable.length} ad(s) ready to schedule. ${sa.reason}`, dedupeKey: `schedule_review:${batchId}`, link: `/b/${batch.brand_id}/schedule/${batchId}` });
  return { status: "awaiting_approval", autoApproved: false };
}

/** Standing authorization: same template version, unexpired, within its daily and weekly limits, policy in Autopilot with schedule_delivery. */
export async function matchingStandingAuthorization(db: Db, batchId: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const [batch] = await db<{ brand_id: string; template_id: string; template_version: number }[]>`select brand_id, template_id, template_version from schedule_batches where id = ${batchId}`;
  const t = await getTemplate(db, batch.template_id);
  if (t.version !== batch.template_version) return { ok: false, reason: "The template changed since this batch was prepared." };
  const policy = await effectivePolicy(db, batch.brand_id, t.ad_account_meta_id);
  if (policy.mode !== "autopilot" || !policy.autopilotActions.has("schedule_delivery")) return { ok: false, reason: "Approval Required: Autopilot does not include scheduling paid tests." };
  const now = await appNow(db);
  const [sa] = await db<{ id: string; max_daily_minor: bigint; max_items_per_week: number; template_version: number; currency: string }[]>`
    select * from standing_authorizations where template_id = ${t.id} and revoked_at is null and expires_at > ${now} order by created_at desc limit 1`;
  if (!sa) return { ok: false, reason: "No standing authorization for this template." };
  if (sa.template_version !== t.version) return { ok: false, reason: "The standing authorization was given for an earlier template version." };
  if (sa.currency !== t.currency) return { ok: false, reason: "Standing authorization currency differs from the account currency." };
  const items = (await getItems(db, batchId)).filter((i) => i.status === "review_pending");
  if (items.some((i) => i.daily_budget_minor > sa.max_daily_minor)) return { ok: false, reason: "An item's daily budget is above the standing authorization." };
  const flagged = await db`select 1 from schedule_events e join schedule_items i on i.id = e.item_id where i.batch_id = ${batchId} and e.reason like 'Policy review: needs_human_review%'`;
  if (flagged.length) return { ok: false, reason: "The Policy Reviewer asked for a person to look at one or more items." };
  for (const it of items) {
    const weekStart = new Date(it.slot_start!.getTime() - 7 * 86_400_000);
    const [n] = await db<{ n: number }[]>`select count(*)::int as n from schedule_items where template_id = ${t.id} and status = any(${["queued", "meta_scheduled", "eligible", "delivering", "completed"]}) and slot_start > ${weekStart} and slot_start <= ${it.slot_start}`;
    if (n.n + items.length > sa.max_items_per_week) return { ok: false, reason: `More than ${sa.max_items_per_week} tests in 7 days would exceed the standing authorization.` };
  }
  return { ok: true, id: sa.id };
}

async function approveBatchInternal(db: Db, batchId: string, seenVersion: number, approver: string, user: { id: string; role: string } | null, excludeItemIds: string[], note: string) {
  const [batch] = await db<{ id: string; brand_id: string; version: number; status: string }[]>`select * from schedule_batches where id = ${batchId} for update`;
  if (batch.version !== seenVersion) throw new ScheduleError("This batch changed after you opened it. Reload and review again.");
  if (batch.status !== "awaiting_approval") throw new ScheduleError(`Batch is ${batch.status}`);
  const items = (await getItems(db, batchId)).filter((i) => i.status === "review_pending");
  let queued = 0;
  for (const it of items) {
    if (excludeItemIds.includes(it.id)) {
      await transition(db, it, "excluded", "Excluded by a person before approval", approver);
      if (it.proposal_id) await db`update proposals set status = 'cancelled', status_reason = 'Excluded from batch' where id = ${it.proposal_id} and status = 'pending'`;
      continue;
    }
    const [p] = await db<ProposalRow[]>`select * from proposals where id = ${it.proposal_id}`;
    if (!p || p.status !== "pending") throw new ScheduleError(`Item ${it.id} has no pending proposal`);
    if (user) {
      // a person who approves an item the screening flagged for review takes that decision on record
      await db`update variants set internal_screening = 'passed', screening = screening || ${db.json({ reviewed_by: user.id, reviewed_at: new Date().toISOString() } as never)}
        where id = ${it.variant_id} and internal_screening = 'needs_review'`;
    }
    if (user) await decideProposal(db, p.id, user, "approve", p.input_hash, note, Math.max(24, Math.ceil(((it.slot_start?.getTime() ?? Date.now()) - Date.now()) / 3_600_000) + 24));
    else await db`update proposals set status = 'approved', decided_at = now(), status_reason = ${`Covered by ${approver}`} where id = ${p.id}`;
    await transition(db, it, "queued", `Approved by ${user ? "a person" : "standing authorization"}`, approver);
    await enqueueItemExecution(db, it.id);
    queued++;
  }
  await db`update schedule_batches set status = 'approved', approved_by = ${user?.id ?? null}, approved_at = now(), approval_note = ${note}, updated_at = now() where id = ${batchId}`;
  await resolveAlert(db, batch.brand_id, `schedule_review:${batchId}`);
  await audit(db, { brandId: batch.brand_id, actor: approver, action: "schedule.batch_approved", target: batchId, detail: { queued, excluded: excludeItemIds.length } });
}

/** A person approves the batch version they saw, optionally excluding items. */
export async function approveBatch(db: Db, batchId: string, seenVersion: number, user: { id: string; role: string }, excludeItemIds: string[] = [], note = ""): Promise<void> {
  if (!["owner", "approver"].includes(user.role)) throw new ScheduleError("Only owners and approvers can approve paid delivery");
  await approveBatchInternal(db, batchId, seenVersion, `user:${user.id}`, user, excludeItemIds, note);
}

async function enqueueItemExecution(db: Db, itemId: string) {
  const [it] = await db<{ id: string; brand_id: string; version: number; template_id: string }[]>`select id, brand_id, version, template_id from schedule_items where id = ${itemId}`;
  const t = await getTemplate(db, it.template_id);
  await enqueue(db, { kind: "schedule_item_execute", lane: laneForAccount(t.ad_account_meta_id), brandId: it.brand_id, isWrite: true, priority: 45, payload: { itemId, version: it.version }, idempotencyKey: `schedule_exec:${itemId}:v${it.version}` });
}

// ---------------------------------------------------------------------------- amendments, cancel

/** Change an item's slot or copy. Bumps the version: old approvals and queued jobs no longer apply. */
export async function amendItem(db: Db, itemId: string, change: { slotStart?: string; variantId?: string }, actor: { id: string; role: string }): Promise<void> {
  if (!["owner", "approver", "operator"].includes(actor.role)) throw new ScheduleError("Viewers cannot change schedules");
  const [it] = await db<ItemRow[]>`select * from schedule_items where id = ${itemId} for update`;
  if (!it) throw new ScheduleError("Item not found");
  if (TERMINAL.includes(it.status) || it.status === "delivering") throw new ScheduleError(`Item is ${it.status}; it can no longer be changed${it.status === "delivering" ? " (a delivering creative is never replaced silently: cancel it and schedule a new test)" : ""}`);
  const t = await getTemplate(db, it.template_id);
  const now = await appNow(db);
  let slotStart = it.slot_start;
  let slotEnd = it.slot_end;
  if (change.slotStart) {
    const slot = listSlots(t, await occupied(db, t, it.id), now, now, 28).find((s) => s.start.toISOString() === new Date(change.slotStart!).toISOString());
    if (!slot || slot.status !== "open") throw new ScheduleError(slot ? `Slot not usable: ${slot.reason}` : "Not one of the template's slots");
    if (it.status === "meta_scheduled" || it.status === "eligible") {
      if (it.slot_start && it.slot_start <= now) throw new ScheduleError("The test has already started on Meta; its start time cannot change");
    }
    slotStart = slot.start;
    slotEnd = slot.end;
  }
  let variantId = it.variant_id;
  if (change.variantId) {
    if (it.adset_meta_id) throw new ScheduleError("The ad already exists on Meta; changing its copy needs a new test, not a silent replacement");
    const [v] = await db<{ video_id: string; internal_screening: string }[]>`select video_id, internal_screening from variants where id = ${change.variantId}`;
    if (!v || v.video_id !== it.video_id || v.internal_screening === "failed") throw new ScheduleError("That copy cannot be used for this video");
    variantId = change.variantId;
  }
  const commit = maxCommitmentMinor(it.daily_budget_minor, slotStart!, slotEnd!, t.timezone);
  await db`update schedule_items set version = version + 1, slot_start = ${slotStart}, slot_end = ${slotEnd}, variant_id = ${variantId}, max_commitment_minor = ${commit.maxMinor} where id = ${itemId}`;
  if (it.proposal_id) await db`update proposals set status = 'superseded', status_reason = 'Item amended' where id = ${it.proposal_id} and status in ('pending','approved')`;
  await db`update budget_reservations set status = 'released', settled_at = now() where schedule_item_id = ${itemId} and status = 'held'`;
  await db`update schedule_batches set version = version + 1, status = 'awaiting_approval', updated_at = now() where id = ${it.batch_id}`;
  const fresh = { ...it, version: it.version + 1 };
  await transition(db, fresh, "review_pending", `Amended by a person: ${[change.slotStart ? "new slot" : null, change.variantId ? "new copy" : null].filter(Boolean).join(", ")}. Needs approval again.`, `user:${actor.id}`, { from_slot: it.slot_start, to_slot: slotStart });
  await proposeItem(db, itemId, `user:${actor.id}`);
}

/** Cancel an item. Anything already on Meta is paused and read back by a queued write job. */
export async function cancelItem(db: Db, itemId: string, actor: { id: string; role: string } | { system: string }, reason: string): Promise<{ needsMetaWrite: boolean }> {
  if ("role" in actor && !["owner", "approver", "operator"].includes(actor.role)) throw new ScheduleError("Viewers cannot cancel schedules");
  const who = "role" in actor ? `user:${actor.id}` : actor.system;
  const [it] = await db<ItemRow[]>`select * from schedule_items where id = ${itemId} for update`;
  if (!it) throw new ScheduleError("Item not found");
  if (TERMINAL.includes(it.status)) return { needsMetaWrite: false };
  await db`update schedule_items set version = version + 1 where id = ${itemId}`;
  if (it.proposal_id) await db`update proposals set status = 'cancelled', status_reason = ${reason} where id = ${it.proposal_id} and status in ('pending','approved')`;
  await db`update budget_reservations set status = 'released', settled_at = now() where schedule_item_id = ${itemId} and status = 'held'`;
  const fresh = { ...it, version: it.version + 1 };
  if (it.adset_meta_id || it.launch_id) {
    await transition(db, fresh, "held", `Cancelling: ${reason}`, who);
    const t = await getTemplate(db, it.template_id);
    await enqueue(db, { kind: "schedule_item_cancel", lane: laneForAccount(t.ad_account_meta_id), brandId: it.brand_id, isWrite: true, priority: 5, payload: { itemId, reason, actor: who }, idempotencyKey: `schedule_cancel:${itemId}:v${fresh.version}` });
    return { needsMetaWrite: true };
  }
  await transition(db, fresh, "cancelled", reason, who);
  await audit(db, { brandId: it.brand_id, actor: who, action: "schedule.item_cancelled", target: itemId, detail: { reason } });
  return { needsMetaWrite: false };
}

export async function cancelBatch(db: Db, batchId: string, actor: { id: string; role: string }, reason: string): Promise<number> {
  const items = await getItems(db, batchId);
  let n = 0;
  for (const it of items) if (!TERMINAL.includes(it.status)) {
    await cancelItem(db, it.id, actor, reason);
    n++;
  }
  await db`update schedule_batches set status = 'cancelled', version = version + 1, updated_at = now() where id = ${batchId}`;
  return n;
}

// ---------------------------------------------------------------------------- execution (worker)

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export type ItemOutcome = { status: string; detail: string };

/**
 * Execute one approved item version. Re-checks everything right before the first spend-enabling
 * write: proposal + approval, item version, batch state, template version, mapping, Drive source,
 * policy version, stop flags, permissions, time, then the window-aware reservation.
 */
export async function executeItem(itemId: string, version: number, factory: AdapterFactory = defaultFactory): Promise<ItemOutcome> {
  const prep = await withSystem(async (tx) => {
    const [it] = await tx<ItemRow[]>`select * from schedule_items where id = ${itemId} for update`;
    if (!it) return { done: { status: "stale", detail: "Item no longer exists" } };
    if (it.version !== version) return { done: { status: "stale", detail: `Item changed (v${it.version}); this job was for v${version}` } };
    if (it.status !== "queued") return { done: { status: "stale", detail: `Item is ${it.status}` } };
    const now = await appNow(tx); // one clock for the whole validation
    const [batch] = await tx<{ status: string; template_version: number }[]>`select status, template_version from schedule_batches where id = ${it.batch_id}`;
    const t = await getTemplate(tx, it.template_id);
    const block = async (reason: string, to: ItemStatus = "held") => {
      await transition(tx, it, to, reason, "system:scheduler");
      await db_release(tx, it.id);
      await raiseAlert(tx, { brandId: it.brand_id, severity: "warning", kind: "schedule_blocked", title: "A scheduled test was not sent to Meta", body: reason, dedupeKey: `schedule_blocked:${it.id}:${it.version}`, link: `/b/${it.brand_id}/schedule/${it.batch_id}` });
      return { done: { status: to, detail: reason } };
    };
    if (batch.status === "cancelled") return block("Batch was cancelled", "cancelled");
    if (t.version !== batch.template_version || t.status !== "active") return block("The launch template changed or was retired after approval; approve again");
    const [p] = await tx<ProposalRow[]>`select * from proposals where id = ${it.proposal_id}`;
    if (!p || p.status !== "approved") return block("No approved proposal for this item version");
    if (Number(p.params.schedule_version) !== it.version) return block("Approval was for an earlier version of this item");
    const current = await currentInputHash(tx, p, t.ad_account_meta_id);
    if (current.hash !== p.input_hash) return block("Policy changed since approval; approvals do not carry over");
    const approvedByPerson = await hasValidApproval(tx, p, now);
    const coveredByStanding = !approvedByPerson && (p.status_reason ?? "").startsWith("Covered by standing_authorization:");
    if (coveredByStanding) {
      const saId = (p.status_reason ?? "").split(":")[1];
      const [sa] = await tx<{ revoked_at: Date | null; expires_at: Date }[]>`select revoked_at, expires_at from standing_authorizations where id = ${saId}`;
      if (!sa || sa.revoked_at || sa.expires_at <= now) return block("The standing authorization was revoked or expired");
    } else if (!approvedByPerson) return block("Approval expired before execution");
    if (it.drive_file_version_id) {
      const [dv] = await tx<{ status: string; file_status: string }[]>`select v.status, f.status as file_status from drive_file_versions v join drive_files f on f.id = v.drive_file_row_id where v.id = ${it.drive_file_version_id}`;
      if (!dv || dv.status === "blocked" || dv.status === "superseded" || ["removed", "access_lost"].includes(dv.file_status)) return block("The Drive source file was removed, replaced or access was lost; review before launching");
    }
    const ctx = await accountContext(tx, it.brand_id, t.ad_account_meta_id);
    const policy = await effectivePolicy(tx, it.brand_id, t.ad_account_meta_id, null, now);
    const actor: Actor = approvedByPerson ? { kind: "user", id: "approval", role: "approver" } : { kind: "agent", id: "scheduler" };
    const auth = coveredByStanding ? authorize(policy, "schedule_delivery", { kind: "agent", id: "scheduler" }, false) : { decision: "execute" as const, reason: "Approved by a person" };
    if (auth.decision !== "execute") return block(`Not authorised now: ${auth.reason}`);
    const reasons = await preflight(tx, { ctx, action: "schedule_delivery", actor: { kind: "agent", id: "scheduler" }, policy, target: null, now });
    if (reasons.length) return block(reasons.join("; "));

    // time: never activate late unless the template explicitly allows delivering within the window
    let start = it.slot_start!;
    const end = it.slot_end!;
    if (start.getTime() - now.getTime() < 10 * 60_000) {
      if (t.missed_slot_behavior !== "deliver_within_window" || end.getTime() - now.getTime() < 6 * 3_600_000) {
        return block(`Missed the slot (${start.toISOString()}). Held and not activated late; reschedule it.`, "missed");
      }
      start = new Date(now.getTime() + 15 * 60_000); // explicit policy: deliver the rest of the window; never extend the end
    }
    if (!ctx?.currency || ctx.currency !== it.currency) return block("Account currency changed since approval");
    const r = await reserveBudget(tx, {
      tenantId: ctx.tenantId, brandId: it.brand_id, proposalId: p.id, adAccountId: t.ad_account_meta_id, budgetOwnerMetaId: null, currency: it.currency,
      dailyDeltaMinor: it.daily_budget_minor, accountDate: localDate(t.timezone, start), policy, isExperiment: true,
      window: { start, end }, scheduleItemId: it.id, scheduleVersion: it.version,
    }, now);
    if (!r.ok) return block(`Budget limits: ${r.reason}`);
    await tx`update proposals set status = 'executing' where id = ${p.id}`;
    return { it, t, p, ctx, start, end };
  });
  if ("done" in prep && prep.done) return prep.done;
  const { it, t, p, ctx, start, end } = prep as Exclude<typeof prep, { done: unknown }>;
  const adapter = await factory(ctx.connectionId, "write");

  try {
    let launchId = it.launch_id;
    if (it.adset_meta_id) {
      // reschedule of an existing Meta schedule: change start/end on the isolated test ad set, then verify
      await adapter.setAdSetSchedule(it.adset_meta_id, start.toISOString(), end.toISOString());
      const snap = await adapter.getObject("adset", it.adset_meta_id);
      if (snap.startTime?.getTime() !== start.getTime() || snap.endTime?.getTime() !== end.getTime()) throw new MetaApiError("invalid", "Meta did not keep the new start/end time");
      await withSystem((tx) => applySnapshot(tx, it.brand_id, snap, { kind: "own_write", proposalId: p.id }));
    } else {
      if (!launchId) launchId = await withSystem((tx) => createLaunchForItem(tx, it, t, start, end, p.id));
      const prepRes = await prepareLaunch(launchId, factory);
      if (prepRes.status !== "ready") throw new MetaApiError("invalid", `Pre-launch checks failed: ${prepRes.missing ?? prepRes.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ")}`);
      const created = await createPausedLaunch(launchId, factory);
      if (created.status !== "created_paused") throw new MetaApiError("invalid", `Paused draft not verified (${created.status})`);
      const ids = await withSystem((tx) => tx<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${launchId} and status = 'done'`);
      const campaignId = ids.find((s) => s.step_key === "campaign")?.meta_id ?? t.parent_campaign_meta_id;
      const adsetId = ids.find((s) => s.step_key.startsWith("adset:"))!.meta_id;
      const adId = ids.find((s) => s.step_key.startsWith("ad:"))!.meta_id;
      await withSystem(async (tx) => {
        await tx`update schedule_items set launch_id = ${launchId}, campaign_meta_id = ${campaignId}, adset_meta_id = ${adsetId}, ad_meta_id = ${adId} where id = ${it.id}`;
        await transition(tx, it, "paused_draft_verified", "Paused draft created on Meta and read back (start/end, budget, status)", "system:scheduler", { campaign: campaignId, adset: adsetId, ad: adId });
      });
      it.status = "paused_draft_verified";
      if (!activationEnabled()) {
        await withSystem(async (tx) => {
          await settleReservation(tx, p.id, "released");
          await tx`update proposals set status = 'executed', executed_at = now(), result = ${tx.json({ staging: true, campaign: campaignId, adset: adsetId, ad: adId } as never)} where id = ${p.id}`;
          await tx`update schedule_items set status_reason = 'Activation is disabled in this environment (staging): verified paused draft only. Nothing can spend.' where id = ${it.id}`;
        });
        return { status: "paused_draft_verified", detail: "Staging: paused draft verified; activation disabled" };
      }
      // switch on: ad, then ad set, then our own campaign. Meta holds delivery until start_time.
      await adapter.setStatus("ad", adId, "ACTIVE");
      await adapter.setStatus("adset", adsetId, "ACTIVE");
      if (!t.parent_campaign_meta_id && campaignId) await adapter.setStatus("campaign", campaignId, "ACTIVE");
      const snaps = [await adapter.getObject("ad", adId), await adapter.getObject("adset", adsetId), ...(campaignId ? [await adapter.getObject("campaign", campaignId)] : [])];
      const adset = snaps[1];
      const problems: string[] = [];
      if (adset.status !== "ACTIVE") problems.push("ad set not active");
      if (adset.startTime?.getTime() !== start.getTime()) problems.push("start time differs on Meta");
      if (adset.endTime?.getTime() !== end.getTime()) problems.push("end time differs on Meta");
      const camp = snaps[2];
      if (camp?.endTime && camp.endTime < end) problems.push("campaign stop time is earlier than the ad set end (inherited cut-off)");
      await withSystem(async (tx) => {
        for (const s of snaps) {
          await applySnapshot(tx, it.brand_id, s, { kind: "own_write", proposalId: p.id });
          await tx`update meta_objects set pause_reason = null where meta_id = ${s.metaId} and pause_reason = 'policy'`;
        }
      });
      if (problems.length) throw new MetaApiError("invalid", `Read-back mismatch: ${problems.join(", ")}`);
    }
    return await withSystem(async (tx) => {
      await settleReservation(tx, p.id, "committed");
      await tx`update proposals set status = 'executed', executed_at = now(), result = ${tx.json(jsonSafe({ start, end }) as never)} where id = ${p.id}`;
      const [cur] = await tx<ItemRow[]>`select * from schedule_items where id = ${it.id}`;
      await transition(tx, cur, "meta_scheduled", `Meta accepted the schedule: delivers from ${start.toISOString()} until ${end.toISOString()} after Meta's ad review. Exact first-delivery minute is not guaranteed.`, "system:scheduler", { start, end }, { slot_start: start });
      await audit(tx, { brandId: it.brand_id, actor: "system:scheduler", action: "schedule.meta_scheduled", target: cur.adset_meta_id, proposalId: p.id, detail: { start, end, daily: formatMoney(it.daily_budget_minor, it.currency) } });
      return { status: "meta_scheduled", detail: "Scheduled on Meta" };
    });
  } catch (err) {
    if (err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"))) {
      await withSystem(async (tx) => {
        await settleReservation(tx, p.id, "released");
        await tx`update budget_reservations set status = 'released' where schedule_item_id = ${it.id} and status = 'held'`;
        await tx`update proposals set status = 'approved' where id = ${p.id}`;
        // the reservation is unique per item version: a retry needs it released and re-taken
        await tx`delete from budget_reservations where proposal_id = ${p.id} and status = 'released'`;
      });
      throw err;
    }
    // safety: whatever was switched on goes back off, and the draft is kept for correction
    const message = err instanceof Error ? err.message : String(err);
    let pausedBack = true;
    const [cur] = await withSystem((tx) => tx<ItemRow[]>`select * from schedule_items where id = ${it.id}`);
    for (const [level, id] of [["adset", cur.adset_meta_id], ["ad", cur.ad_meta_id]] as const) {
      if (!id) continue;
      try {
        await adapter.setStatus(level, id, "PAUSED");
      } catch {
        pausedBack = false;
      }
    }
    await withSystem(async (tx) => {
      // a pause-back that failed may have left it live: the money stays held (counted by every limit) and is settled by the
      // read-back after the next complete structure sync (settleHeldLaunches), as for a folder launch (X1)
      const alertKey = `schedule_failed:${it.id}:${it.version}`;
      const mayBeLive = !pausedBack && !!cur.launch_id && (await launchFootprint(tx, cur.launch_id)).ids.length > 0;
      if (!mayBeLive) await settleReservation(tx, p.id, pausedBack ? "released" : "committed");
      const since = mayBeLive ? { may_be_live: { since: (await appNow(tx)).toISOString(), launch_id: cur.launch_id, batch_id: null, alert: alertKey } } : {};
      await tx`update proposals set status = 'failed', status_reason = ${message.slice(0, 500)}, result = coalesce(result, '{}'::jsonb) || ${tx.json(since as never)} where id = ${p.id}`;
      // a write the journal refused first never left (M1): its fixed sentence, never worded as Meta's refusal
      const notSent = err instanceof JournalUnavailable;
      await transition(tx, cur, "failed", `${notSent ? message : `Meta did not accept the schedule: ${message}.`} The draft is kept; correct it and approve again.${pausedBack ? "" : " Some objects could not be paused back: check Ads Manager."}`, "system:scheduler");
      await raiseAlert(tx, { brandId: it.brand_id, severity: pausedBack ? "warning" : "critical", kind: "schedule_failed", title: notSent ? "A scheduled test was not sent" : "Meta did not accept a scheduled test", body: mayBeLive ? `${message} ${MONEY_STAYS}` : message, dedupeKey: alertKey, link: metaLink(t.ad_account_meta_id, cur.campaign_meta_id) });
    });
    return { status: "failed", detail: message };
  }
}

function metaLink(account: string, campaignId: string | null): string {
  return campaignId ? adsManagerUrl(account, "campaign", campaignId) : adsManagerUrl(account, "account");
}

async function db_release(tx: Db, itemId: string) {
  await tx`update budget_reservations set status = 'released', settled_at = now() where schedule_item_id = ${itemId} and status = 'held'`;
}

async function createLaunchForItem(tx: Db, it: ItemRow, t: TemplateRow, start: Date, end: Date, proposalId: string): Promise<string> {
  const [offer] = await tx<{ name: string; special_ad_category: string }[]>`select name, special_ad_category from offers where id = ${t.offer_id}`;
  const [variant] = await tx<{ label: string; hook_tag: string | null }[]>`select label, hook_tag from variants where id = ${it.variant_id}`;
  const date = localDate(t.timezone, start);
  const name = t.naming_pattern.replace("{offer}", offer.name).replace("{hook}", variant?.hook_tag ?? variant?.label ?? "test").replace("{date}", date).slice(0, 180);
  const sac = offer.special_ad_category;
  const plan: LaunchPlan = {
    objective: t.objective, optimization_goal: t.optimization_goal, custom_event_type: t.custom_event_type, countries: t.countries, age_min: t.age_min, age_max: t.age_max,
    placements: t.placements, special_ad_categories: sac === "NONE" || sac === "REVIEW_REQUIRED" ? [] : [sac], start_time: start.toISOString(), end_time: end.toISOString(),
    campaign_name: name, adset_name_prefix: name.slice(0, 60), url_tags: (await urlTagsFor(tx, it.brand_id, t.destination_url)).tags,
    hypothesis: it.status_reason ?? "Scheduled creative test",
  };
  const [l] = await tx<{ id: string }[]>`insert into launches (brand_id, offer_id, ad_account_meta_id, page_meta_id, ig_meta_id, dataset_meta_id, conversion_event, destination_url,
      daily_budget_minor, currency, plan, variant_ids, status, idempotency_key, proposal_id, created_by, parent_campaign_meta_id, schedule_item_id)
    values (${it.brand_id}, ${t.offer_id}, ${t.ad_account_meta_id}, ${t.page_meta_id}, ${t.ig_meta_id}, ${t.dataset_meta_id}, ${t.conversion_event}, ${t.destination_url},
      ${it.daily_budget_minor}, ${it.currency}, ${tx.json(plan as never)}, ${[it.variant_id!]}, 'draft', ${`schedule:${it.id}`}, ${proposalId}, 'system:scheduler', ${t.parent_campaign_meta_id}, ${it.id})
    on conflict (idempotency_key) do update set updated_at = now() returning id`;
  await tx`update schedule_items set launch_id = ${l.id} where id = ${it.id}`;
  return l.id;
}

/** Cancel / emergency: pause what exists on Meta, read it back, report partial failure. */
export async function executeCancel(itemId: string, reason: string, actor: string, factory: AdapterFactory = defaultFactory): Promise<ItemOutcome> {
  const [it] = await withSystem((tx) => tx<ItemRow[]>`select * from schedule_items where id = ${itemId}`);
  if (!it) return { status: "stale", detail: "Item no longer exists" };
  const t = await withSystem((tx) => getTemplate(tx, it.template_id));
  const ctx = await withSystem((tx) => accountContext(tx, it.brand_id, t.ad_account_meta_id));
  if (!ctx) return { status: "failed", detail: "Ad account no longer mapped" };
  const adapter: MetaAdapter = await factory(ctx.connectionId, "write");
  const failures: string[] = [];
  const confirmed: string[] = [];
  const objs: Array<["ad" | "adset" | "campaign", string | null]> = [["ad", it.ad_meta_id], ["adset", it.adset_meta_id]];
  if (!t.parent_campaign_meta_id) objs.push(["campaign", it.campaign_meta_id]);
  for (const [level, id] of objs) {
    if (!id) continue;
    try {
      await adapter.setStatus(level, id, "PAUSED");
      const snap = await adapter.getObject(level, id);
      if (snap.status !== "PAUSED") failures.push(`${level} ${id} still ${snap.status}`);
      else confirmed.push(`${level} ${id}`);
      await withSystem((tx) => applySnapshot(tx, it.brand_id, snap, { kind: "own_write", proposalId: null }));
    } catch (err) {
      if (err instanceof LaneDeferred) throw err;
      failures.push(`${level} ${id}: ${(err as Error).message}`);
    }
  }
  return withSystem(async (tx) => {
    const [cur] = await tx<ItemRow[]>`select * from schedule_items where id = ${itemId}`;
    if (failures.length) {
      await transition(tx, cur, "failed", `Cancel partly failed: ${failures.join("; ")}. Check Ads Manager now.`, actor, { confirmed, failures });
      await raiseAlert(tx, { brandId: it.brand_id, severity: "critical", kind: "cancel_partial", title: "A scheduled test could not be fully paused", body: failures.join("; "), dedupeKey: `cancel_partial:${it.id}`, link: metaLink(t.ad_account_meta_id, it.campaign_meta_id), suggestedAction: "Pause it in Ads Manager" });
      return { status: "failed", detail: failures.join("; ") };
    }
    await transition(tx, cur, "cancelled", `${reason} (paused on Meta and read back)`, actor, { confirmed });
    await audit(tx, { brandId: it.brand_id, actor, action: "schedule.item_cancelled", target: it.adset_meta_id, detail: { confirmed } });
    return { status: "cancelled", detail: confirmed.join(", ") };
  });
}

// ---------------------------------------------------------------------------- delivery monitor

/**
 * Advance delivery states from observed evidence only. "delivering" needs insights rows with
 * impressions inside the window, stamped with when they were fetched. Insights lag by hours, so a
 * test can be delivering before it shows here; the UI says so.
 */
export async function monitorSchedules(brandId: string, factory: AdapterFactory = defaultFactory): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const items = await withSystem((tx) => tx<ItemRow[]>`select * from schedule_items where brand_id = ${brandId} and status = any(${["review_pending", "queued", "meta_scheduled", "eligible", "delivering", "awaiting_capacity", "paused_draft_verified"]})`);
  const [ctl] = await withSystem((tx) => tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`);
  for (const it of items) {
    // a Drive batch still waiting for its settings has no template (and no slot) yet: nothing to watch, and it must not
    // stop the monitor for the brand's other items
    if (!it.template_id) continue;
    await withSystem(async (tx) => {
      const now = await appNow(tx);
      const t = await getTemplate(tx, it.template_id);
      if (it.status === "review_pending" && it.slot_start) {
        if (it.slot_start <= now) {
          await transition(tx, it, "missed", "The slot started before anyone approved it. Held: never activated late.", "system:monitor");
          await raiseAlert(tx, { brandId, severity: "warning", kind: "schedule_missed", title: "A test slot was missed", body: "It was not approved before its start time. Reschedule it from the calendar.", dedupeKey: `missed:${it.id}`, link: `/b/${brandId}/schedule/${it.batch_id}` });
          bump("missed");
        } else if (it.slot_start.getTime() - now.getTime() < t.review_lead_hours * 3_600_000) {
          await raiseAlert(tx, { brandId, severity: "warning", kind: "review_lead", title: "Approve soon: Meta review time is running out", body: `A test starts ${it.slot_start.toISOString()} and needs approval at least ${t.review_lead_hours}h ahead for Meta's ad review.`, dedupeKey: `review_lead:${it.id}`, link: `/b/${brandId}/schedule/${it.batch_id}` });
        }
      }
      if (it.status === "queued" && ctl?.automation_stopped) {
        await transition(tx, it, "held", "Automation is stopped for this brand; held, not sent to Meta", "system:monitor");
        await db_release(tx, it.id);
        bump("held");
      }
    });
  }
  // delivery evidence needs Meta reads; group by account
  const live = items.filter((i) => ["meta_scheduled", "eligible", "delivering"].includes(i.status) && i.ad_meta_id);
  for (const it of live) {
    const t = await withSystem((tx) => getTemplate(tx, it.template_id));
    const ctx = await withSystem((tx) => accountContext(tx, brandId, t.ad_account_meta_id));
    if (!ctx) continue;
    const adapter = await factory(ctx.connectionId, "read");
    const ad = await adapter.getObject("ad", it.ad_meta_id!);
    const adset = await adapter.getObject("adset", it.adset_meta_id!);
    const campaign = it.campaign_meta_id ? await adapter.getObject("campaign", it.campaign_meta_id) : null;
    const now = await withSystem((tx) => appNow(tx));
    await withSystem(async (tx) => {
      await applySnapshot(tx, brandId, ad, { kind: "sync" });
      await applySnapshot(tx, brandId, adset, { kind: "sync" });
      const cur = (await tx<ItemRow[]>`select * from schedule_items where id = ${it.id}`)[0];
      if (ad.effectiveStatus === "DISAPPROVED") {
        await transition(tx, cur, "failed", `Meta rejected the ad: ${JSON.stringify(ad.reviewFeedback ?? {}).slice(0, 300)}. The draft is kept; nothing was duplicated or disguised.`, "system:monitor", { review: ad.reviewFeedback });
        await raiseAlert(tx, { brandId, severity: "warning", kind: "ad_rejected", title: "Meta rejected a scheduled ad", body: "See the reason on the schedule. Fix the copy or video and request review.", dedupeKey: `rejected:${it.id}`, link: metaLink(t.ad_account_meta_id, cur.campaign_meta_id) });
        bump("failed");
        return;
      }
      if (adset.status === "PAUSED" && cur.status !== "completed") {
        // a pause with no recorded reason was made by a person in Ads Manager: their decision wins, and it is never resumed
        // automatically. A pause Ads Pilot recorded (the cycle at a test's limit, an emergency stop) keeps its own reason.
        const [mine] = await tx<{ pause_reason: string | null }[]>`select pause_reason from meta_objects where brand_id = ${brandId} and meta_id = ${adset.metaId}`;
        if (mine?.pause_reason && mine.pause_reason !== "human") {
          const why = ["agent", "emergency"].includes(mine.pause_reason) ? "Paused by Ads Pilot." : `Paused on Meta (${mine.pause_reason}).`;
          await transition(tx, cur, "held", why, "system:monitor");
        } else {
          await transition(tx, cur, "held", "Paused by a person outside the dashboard. Not resumed automatically.", "system:monitor");
          await tx`update meta_objects set pause_reason = 'human' where meta_id = ${adset.metaId}`;
        }
        bump("held");
        return;
      }
      if (campaign && campaign.status === "PAUSED" && cur.status !== "completed") {
        // the ad set is still on but its campaign (a shared parent, or ours) was paused by a person:
        // nothing delivers, and the campaign is never switched back on automatically
        await applySnapshot(tx, brandId, campaign, { kind: "sync" });
        await transition(tx, cur, "held", `${t.parent_campaign_meta_id ? "The parent campaign" : "The campaign"} was paused by a person, so this test cannot deliver. It is not switched back on automatically; resume it in Ads Manager or cancel the test.`, "system:monitor");
        await tx`update meta_objects set pause_reason = 'human' where meta_id = ${campaign.metaId}`;
        await raiseAlert(tx, { brandId, severity: "warning", kind: "parent_paused", title: "A scheduled test is held: its campaign was paused", body: "Someone paused the campaign in Ads Manager. The test ad set is still on but cannot deliver.", dedupeKey: `parent_paused:${it.id}`, link: metaLink(t.ad_account_meta_id, campaign.metaId) });
        bump("held");
        return;
      }
      const rows = await tx<{ date: string; impressions: bigint | null; spend_minor: bigint | null; fetched_at: Date }[]>`
        select date::text, impressions, spend_minor, fetched_at from insights_daily where brand_id = ${brandId} and level = 'ad' and object_meta_id = ${it.ad_meta_id}
          and date >= ${localDate(t.timezone, cur.slot_start!)}::date and coalesce(impressions, 0) > 0 order by date limit 1`;
      if (cur.slot_end && cur.slot_end <= now) {
        await transition(tx, cur, rows.length ? "completed" : "missed", rows.length ? "Window ended" : "Window ended without observed delivery", "system:monitor", rows.length ? { first: rows[0] } : {});
        bump(rows.length ? "completed" : "missed");
        return;
      }
      if (rows.length && cur.status !== "delivering") {
        await transition(tx, cur, "delivering", `Observed delivery in Insights for ${rows[0].date} (fetched ${rows[0].fetched_at.toISOString()})`, "system:monitor", { first: rows[0] }, { first_delivery_at: rows[0].fetched_at, delivery_evidence: tx.json(jsonSafe(rows[0]) as never), insights_fetched_at: rows[0].fetched_at });
        bump("delivering");
        return;
      }
      if (cur.status === "meta_scheduled" && cur.slot_start && cur.slot_start <= now && ad.effectiveStatus === "ACTIVE") {
        await transition(tx, cur, "eligible", "Start time passed and Meta reports the ad active. Waiting for Insights to show delivery (usually a few hours).", "system:monitor");
        bump("eligible");
      }
      await tx`update schedule_items set last_checked_at = now(), meta_review = ${ad.effectiveStatus} where id = ${it.id}`;
    });
  }
  // capacity freed: waiting items get the next eligible slot and go back to a person (or standing authorization)
  const waiting = await withSystem((tx) => tx<{ batch_id: string }[]>`select distinct batch_id from schedule_items where brand_id = ${brandId} and status = 'awaiting_capacity'`);
  for (const w of waiting) {
    await withSystem(async (tx) => {
      const a = await nextSlotAssignments(tx, w.batch_id);
      if (!a.length) return;
      const res = await applyAssignments(tx, w.batch_id, a, "system:monitor");
      if (res.applied.length) {
        await tx`update schedule_batches set status = 'awaiting_approval', version = version + 1 where id = ${w.batch_id} and status <> 'cancelled'`;
        await finishPreparation(tx, w.batch_id, "system:monitor");
        bump("reassigned");
      }
    });
  }
  return counts;
}

/** For the UI: seconds/hours lags and what is guaranteed. */
export const DELIVERY_NOTES = {
  review: "Meta reviews new ads before delivery, usually within 24 hours but sometimes longer. Approve at least the template's review lead time ahead.",
  insights: "Insights lag: spend and impressions usually appear within a few hours, and conversion counts keep changing for days.",
  minute: "Meta starts delivery at or after the scheduled start time; the exact first-impression minute is not guaranteed.",
};
