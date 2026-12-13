import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { audit, raiseAlert } from "@/domain/audit";
import { effectivePolicy } from "@/domain/policy";
import { localTime } from "@/domain/slots";
import { activeAuthorization } from "./authorization";
import { MANILA, manilaAt, manilaDate, reviewClose, slotFor } from "./clock";
import { decisionEvidence, type DecisionEvidence, type EvidenceMove } from "./evidence";
import { calendarFrom, earliestStart, launchReason, maxCommitment, withCalendarSentence } from "./calendar";
import { getSettings } from "@/autopilot/settings";
import { expireStalePlans } from "./expire";
import { recordNoon, safely, writeDaySheet } from "./records";
import { cycleLock } from "./invalidate";
import type { Caller } from "./runs";

/**
 * The daily plan: Duet submits move ids at noon, the plan is published at 8 PM, RD reviews it until
 * review closes, and the 10 PM cutoff (Task 9) runs what is eligible. This module owns those records
 * and the rules that protect RD's choices:
 *
 * - a plan holds only moves the deterministic rules allow today; everything about an action (ids,
 *   preconditions, money, provenance) is copied from the recomputed move, never from the submission;
 * - a published plan never changes. An owner edit creates version n+1 with only the edited action
 *   changed; that action needs explicit approval, every other choice carries over;
 * - review choices can be reversed until review closes, then they are locked;
 * - a manual change or an automation stop invalidates pending actions; a disapproval blocks the same
 *   object and kind for the rest of the cycle date.
 *
 * Never calls Meta and never calls a model. Every write takes the per-brand cycle lock first.
 */

export const PlanSubmission = z.object({
  account: z.string(),
  summary: z.string().min(1).max(400),
  actions: z.array(z.object({ move_id: z.string().max(240), note: z.string().max(300).optional() })).max(12),
});
export type PlanSubmission = z.infer<typeof PlanSubmission>;

export type PlanStatus = "draft" | "published" | "review_closed" | "executing" | "done" | "expired" | "superseded" | "no_authority";
export type ReviewStatus = "pending" | "approved" | "disapproved" | "invalidated";
export type ExecStatus = "not_dispatched" | "deferred" | "skipped" | "dispatched" | "executed" | "failed" | "ambiguous" | "cancelled" | "expired";

export interface PlanRow {
  id: string;
  brandId: string;
  adAccountMetaId: string;
  /** Manila date, YYYY-MM-DD. */
  cycleDate: string;
  version: number;
  status: PlanStatus;
  summary: string | null;
  projectedSpendMinor: bigint | null;
  currency: string | null;
  publishedAt: Date | null;
  reviewClosesAt: Date | null;
  policyVersionId: string | null;
  authorizationId: string | null;
  submittedBy: string | null;
  parentId: string | null;
  createdAt: Date;
}

export interface PlanActionRow {
  id: string;
  planId: string;
  brandId: string;
  adAccountMetaId: string;
  moveId: string | null;
  kind: string;
  level: string | null;
  metaId: string | null;
  campaignMetaId: string | null;
  adsetMetaId: string | null;
  assetId: string | null;
  postId: string | null;
  /** A launch's exact candidate (discovery_candidates.key), its source type and id, and the creative version it was planned on. Null on other kinds and on launches stored before 0015. */
  candidateKey: string | null;
  sourceType: string | null;
  sourceRef: string | null;
  assetVersion: string | null;
  previous: Record<string, unknown> | null;
  proposed: Record<string, unknown> | null;
  startAt: Date | null;
  /** A launch's calendar as the noon plan set it (and an owner edit re-dated it): its end, the most it can spend, when its first verdict can be made, its hypothesis and audience. Null on other kinds and on launches stored before 0015's calendar. */
  endAt: Date | null;
  maxCommitmentMinor: bigint | null;
  nextCheckAt: Date | null;
  hypothesis: string | null;
  audienceRef: string | null;
  spendImpactMinor: bigint;
  fundedBy: string[];
  priority: number;
  reason: string | null;
  evidence: Record<string, unknown> | null;
  preconditions: Record<string, unknown> | null;
  provenance: Record<string, unknown> | null;
  requestedAt: Date | null;
  expiresAt: Date | null;
  reviewStatus: ReviewStatus;
  invalidReason: string | null;
  materialEdit: boolean;
  carriedFrom: string | null;
  execStatus: ExecStatus;
  skipReason: string | null;
  proposalId: string | null;
  idempotencyKey: string | null;
  receipt: Record<string, unknown> | null;
  createdAt: Date;
}

type User = { id: string; role: string };
type Choice = "approve" | "disapprove";
type Via = "app" | "chat";

export const NOT_ALLOWED = "Not an allowed move today";
export const FUNDING_MISSING = "Its funding action was not included";
export const DISAPPROVED_TODAY = "You disapproved this today.";
const ALREADY_SUBMITTED = "Today's plan for this account was already submitted.";
export const START_TOO_EARLY = "A test cannot start before 10:30 PM, 30 minutes after tonight's 10:00 PM run";
const NOT_OPEN = "This plan is no longer open for review";
const SUPERSEDED = "A newer version of this plan exists; review that one.";
const DEFAULT_DATA_AGE_MINUTES = 180;
const UNDISPATCHED = ["not_dispatched", "deferred"];
const REVIEWERS = ["owner", "operator", "approver"];

// ------------------------------------------------------------------------------------------ rows

/* eslint-disable @typescript-eslint/no-explicit-any */
const day = (v: unknown): string => (typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));

export function toPlan(r: any): PlanRow {
  return {
    id: r.id, brandId: r.brand_id, adAccountMetaId: r.ad_account_meta_id, cycleDate: day(r.cycle_date), version: r.version, status: r.status, summary: r.summary,
    projectedSpendMinor: r.projected_spend_minor === null ? null : BigInt(r.projected_spend_minor), currency: r.currency, publishedAt: r.published_at, reviewClosesAt: r.review_closes_at,
    policyVersionId: r.policy_version_id, authorizationId: r.authorization_id, submittedBy: r.submitted_by, parentId: r.parent_id, createdAt: r.created_at,
  };
}

export function toAction(r: any): PlanActionRow {
  return {
    id: r.id, planId: r.plan_id, brandId: r.brand_id, adAccountMetaId: r.ad_account_meta_id, moveId: r.move_id, kind: r.kind, level: r.level, metaId: r.meta_id,
    campaignMetaId: r.campaign_meta_id, adsetMetaId: r.adset_meta_id, assetId: r.asset_id, postId: r.post_id,
    candidateKey: r.candidate_key ?? null, sourceType: r.source_type ?? null, sourceRef: r.source_ref ?? null, assetVersion: r.asset_version ?? null, previous: r.previous, proposed: r.proposed, startAt: r.start_at,
    endAt: r.end_at ?? null, maxCommitmentMinor: r.max_commitment_minor == null ? null : BigInt(r.max_commitment_minor), nextCheckAt: r.next_check_at ?? null,
    hypothesis: r.hypothesis ?? null, audienceRef: r.audience_ref ?? null,
    spendImpactMinor: BigInt(r.spend_impact_minor), fundedBy: [...(r.funded_by ?? [])], priority: r.priority, reason: r.reason, evidence: r.evidence, preconditions: r.preconditions,
    provenance: r.provenance, requestedAt: r.requested_at, expiresAt: r.expires_at, reviewStatus: r.review_status, invalidReason: r.invalid_reason, materialEdit: r.material_edit,
    carriedFrom: r.carried_from, execStatus: r.exec_status, skipReason: r.skip_reason, proposalId: r.proposal_id, idempotencyKey: r.idempotency_key, receipt: r.receipt, createdAt: r.created_at,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** jsonb value, keeping SQL null for null. */
const jsonb = (tx: Db, v: unknown) => (v === null || v === undefined ? null : tx.json(v as never));

const lock = cycleLock;

/** "10:00 PM" (Manila). */
function clockLabel(d: Date): string {
  const [hh, mm] = localTime(MANILA, d).split(":").map(Number);
  const h = hh % 24;
  return `${h % 12 === 0 ? 12 : h % 12}:${String(mm).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** "PHP 5,000" for whole amounts, "PHP 5,000.50" otherwise. */
const wholeMoney = (minor: bigint, currency: string) => formatMoney(minor, currency).replace(/\.0+$/, "");

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Requested execution time and expiry of an action on a cycle date: 10 PM, and 23:59:59 Manila. */
const actionTimes = (cycleDate: string) => ({ requestedAt: manilaAt(cycleDate, "22:00"), expiresAt: new Date(manilaAt(cycleDate, "24:00").getTime() - 1000) });

// ------------------------------------------------------------------------------------------ submit

interface MetaRow { level: string; meta_id: string; parent_meta_id: string | null; campaign_meta_id: string | null; state_hash: string | null; status: string | null; daily_budget_minor: bigint | null }

/**
 * Store the noon plan for one account. Recomputes the evidence and keeps only the submitted move ids the
 * rules allow today; the rest are returned as rejected. A move whose funding move was not kept is rejected
 * too, so the plan never holds an increase without the pause that pays for it.
 */
export async function submitPlan(tx: Db, brandId: string, input: PlanSubmission, now: Date, caller: Caller): Promise<{ plan: PlanRow; rejected: Array<{ move_id: string; reason: string }> }> {
  const sub = PlanSubmission.parse(input);
  await lock(tx, brandId);
  await expireStalePlans(tx, brandId, now);
  const slot = slotFor("plan", now);
  if ("refused" in slot) throw new UserError(slot.refused);
  const cycleDate = slot.cycleDate;
  const acct = sub.account;

  const [existing] = await tx<{ id: string }[]>`select id from daily_plans where brand_id = ${brandId} and ad_account_meta_id = ${acct} and cycle_date = ${cycleDate} limit 1`;
  if (existing) throw new UserError(ALREADY_SUBMITTED);

  const ev = await decisionEvidence(tx, brandId, acct, now);
  const auth = await activeAuthorization(tx, brandId, acct, now);
  const allowed = new Map(ev.allowedMoves.map((m) => [m.moveId, m]));

  // which submitted moves survive: allowed, listed once, not disapproved today, and funded
  const rejected: Array<{ move_id: string; reason: string }> = [];
  const kept = new Map<string, { move: EvidenceMove; note: string | null }>();
  for (const a of sub.actions) {
    const move = allowed.get(a.move_id);
    if (!move) { rejected.push({ move_id: a.move_id, reason: NOT_ALLOWED }); continue; }
    if (kept.has(a.move_id)) { rejected.push({ move_id: a.move_id, reason: "Listed twice" }); continue; }
    if (await moveDisapprovedToday(tx, brandId, acct, move, cycleDate)) { rejected.push({ move_id: a.move_id, reason: DISAPPROVED_TODAY }); continue; }
    kept.set(a.move_id, { move, note: a.note ?? null });
  }
  // drop moves whose funding is missing, until nothing changes (a dropped funder can strand another move)
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, k] of kept) {
      if (k.move.fundedBy.every((f) => kept.has(f))) continue;
      kept.delete(id);
      rejected.push({ move_id: id, reason: FUNDING_MISSING });
      changed = true;
    }
  }

  const status: PlanStatus = auth ? "draft" : "no_authority";
  const moves = [...kept.values()];
  const projected = moves.reduce((s, k) => s + BigInt(k.move.spendImpactMinor), 0n);
  const [planRow] = await tx`
    insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, projected_spend_minor, currency, policy_version_id, authorization_id, submitted_by)
    values (${brandId}, ${acct}, ${cycleDate}, 1, ${status}, ${sub.summary}, ${projected}, ${ev.account.currency}, ${auth?.policy_version_id ?? null}, ${auth?.id ?? null}, ${caller})
    returning *`;
  const plan = toPlan(planRow);

  const ids = new Map(moves.map((k) => [k.move.moveId, randomUUID()]));
  const metaIds = moves.map((k) => k.move.metaId).filter((x): x is string => !!x);
  const objects = new Map((await tx<MetaRow[]>`
    select level, meta_id, parent_meta_id, campaign_meta_id, state_hash, status, daily_budget_minor from meta_objects
    where brand_id = ${brandId} and ad_account_meta_id = ${acct} and meta_id = any(${metaIds})`).map((o) => [o.meta_id, o]));
  const dataAge = await dataAgeLimit(tx, brandId, acct);
  const times = actionTimes(cycleDate);

  for (const { move, note } of moves) {
    const id = ids.get(move.moveId)!;
    const o = move.metaId ? objects.get(move.metaId) ?? null : null;
    const preconditions = move.metaId
      ? { level: move.level ?? o?.level ?? null, metaId: move.metaId, stateHash: o?.state_hash ?? null, status: o?.status ?? null, dailyBudgetMinor: o?.daily_budget_minor != null ? String(o.daily_budget_minor) : null, dataAgeLimitMinutes: dataAge }
      : {};
    const provenance = {
      moveId: move.moveId, reason: move.reason, metrics: move.metrics, moveProposed: move.proposed, skillVersion: ev.skill.version, evidenceWindows: windowsFor(ev, move.metaId),
      ...(move.kind === "launch_test" ? { candidate: { key: move.candidateKey, assetId: move.assetId, postId: move.postId, audienceRef: move.proposed.audienceRef ?? "broad" } } : {}),
      submittedBy: caller, note,
    };
    const level = move.level ?? null;
    const campaign = o?.campaign_meta_id ?? (level === "campaign" ? move.metaId : null);
    const adset = level === "adset" ? move.metaId : level === "ad" ? o?.parent_meta_id ?? null : null;
    const src = move.kind === "launch_test" ? move.proposed : {};
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    const instant = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);
    // a launch's calendar is the recomputed move's (the server derived it; the submission carries only move ids)
    await tx`
      insert into plan_actions (id, plan_id, brand_id, ad_account_meta_id, move_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, asset_id, post_id,
        candidate_key, source_type, source_ref, asset_version, start_at, end_at, max_commitment_minor, next_check_at, hypothesis, audience_ref, previous, proposed,
        spend_impact_minor, funded_by, priority, reason, evidence, preconditions, provenance, requested_at, expires_at, idempotency_key)
      values (${id}, ${plan.id}, ${brandId}, ${acct}, ${move.moveId}, ${move.kind}, ${level}, ${move.metaId}, ${campaign}, ${adset}, ${move.assetId}, ${move.postId},
        ${move.candidateKey}, ${text(src.sourceType)}, ${text(src.sourceRef)}, ${text(src.assetVersion)},
        ${instant(src.startAt)}, ${instant(src.endAt)}, ${minorOf(src.maxCommitmentMinor)}, ${instant(src.nextCheckAt)}, ${text(src.hypothesis)}, ${text(src.audienceRef)},
        ${tx.json(move.previous as never)}, ${tx.json(move.proposed as never)}, ${BigInt(move.spendImpactMinor)}, ${move.fundedBy.map((f) => ids.get(f)!)}, ${move.priority}, ${move.reason},
        ${tx.json(move.metrics as never)}, ${tx.json(preconditions as never)}, ${tx.json(provenance as never)}, ${times.requestedAt}, ${times.expiresAt}, ${`plan:${id}:v1`})`;
  }

  await audit(tx, { brandId, actor: `system:cycle:${caller}`, action: "cycle.plan_submitted", target: `plan:${plan.id}`, detail: {
    account: acct, cycleDate, status, actions: moves.length, rejected: rejected.length, projectedSpendMinor: projected.toString() } });
  // the noon records (holds, omitted and refused moves) and the day sheet: records only, written after the plan is stored, never
  // read to decide what runs; a failure raises an alert and the plan stands as stored (D3)
  // even the policy version read runs inside the record's savepoint: its failure cannot fail the noon call
  await safely(tx, brandId, `cycle-noon:${acct}:${cycleDate}`, async (sp) => {
    const [pv] = auth?.policy_version_id ? await sp<{ version: number }[]>`select version from policy_versions where id = ${auth.policy_version_id}` : [];
    await recordNoon(sp, brandId, acct, cycleDate, ev, moves.map((k) => k.move.moveId), rejected.map((r) => ({ moveId: r.move_id, reason: r.reason })), {
      planId: plan.id, planVersion: plan.version, ...(auth ? { authorizationId: auth.id } : {}), ...(pv ? { policyVersion: pv.version } : {}), skillVersion: ev.skill.version,
    }, now);
  });
  await safely(tx, brandId, `sheet:${cycleDate}`, async (sp) => { await writeDaySheet(sp, brandId, cycleDate, now); });
  return { plan, rejected };
}

/** The strictest data age limit of the account's effective policy, in minutes (default 180). */
async function dataAgeLimit(tx: Db, brandId: string, acct: string): Promise<number> {
  const p = await effectivePolicy(tx, brandId, acct);
  const limits = [p.brand?.max_data_age_minutes, p.account?.max_data_age_minutes].filter((x): x is number => typeof x === "number" && x > 0);
  return limits.length ? Math.min(...limits) : DEFAULT_DATA_AGE_MINUTES;
}

/** The evidence windows behind a move, summarised (spend, purchases, days, matured). */
function windowsFor(ev: DecisionEvidence, metaId: string | null): Record<string, unknown> | null {
  const w = metaId ? ev.windows.find((x) => x.metaId === metaId) : undefined;
  if (!w) return null;
  const short = (m: DecisionEvidence["windows"][number]["last7"]) => ({ from: m.from, to: m.to, days: m.days, spendMinor: m.spendMinor, purchases: m.purchases, matured: m.matured });
  return { role: w.role, lastChangeAt: w.lastChangeAt, yesterday: short(w.yesterday), last3: short(w.last3), last7: short(w.last7), sinceChange: short(w.sinceChange) };
}

// ------------------------------------------------------------------------------------------ publish

/**
 * Publish today's drafts (plans with no authority are shown but never published or run). Review closes at
 * max(10 PM, published + 2 h). Raises one in-app alert (not while the cycle is paused) and writes the evening summary. Returns the plans
 * this call published; a repeat call publishes nothing new.
 */
export async function publishPlans(tx: Db, brandId: string, now: Date, caller: Caller): Promise<PlanRow[]> {
  await lock(tx, brandId);
  const slot = slotFor("publish", now);
  if ("refused" in slot) throw new UserError(slot.refused);
  const cycleDate = slot.cycleDate;
  const closes = reviewClose(now, cycleDate);

  const published = (await tx`
    update daily_plans set status = 'published', published_at = ${now}, review_closes_at = ${closes}
    where brand_id = ${brandId} and cycle_date = ${cycleDate} and status = 'draft'
    returning *`).map(toPlan).sort((a, b) => a.adAccountMetaId.localeCompare(b.adAccountMetaId));
  if (published.length === 0) return [];

  const counts = new Map((await tx<{ plan_id: string; n: number }[]>`
    select plan_id, count(*)::int as n from plan_actions where plan_id = any(${published.map((p) => p.id)}) group by plan_id`).map((r) => [r.plan_id, r.n]));
  const total = published.reduce((s, p) => s + (counts.get(p.id) ?? 0), 0);
  const noAuthority = await tx<{ ad_account_meta_id: string }[]>`
    select ad_account_meta_id from daily_plans where brand_id = ${brandId} and cycle_date = ${cycleDate} and status = 'no_authority' order by ad_account_meta_id`;

  // a paused cycle still shows the plan, but nothing runs at 10 PM, so RD is not asked to review it (Ruling R22b)
  const [cs] = await tx<{ enabled: boolean }[]>`select enabled from cycle_settings where brand_id = ${brandId}`;
  if (cs?.enabled) {
    const body = `Tonight's plan is ready: ${plural(total, "action")}, runs at ${clockLabel(closes)} unless you disapprove.`;
    await raiseAlert(tx, {
      brandId, severity: "info", kind: "cycle_plan", title: "Tonight's plan is ready", body, dedupeKey: `cycle_plan:${cycleDate}`, link: "/autopilot",
      evidence: { cycleDate, plans: published.map((p) => p.id), actions: total, reviewClosesAt: closes.toISOString() },
    });
  }
  const summary = {
    publishedAt: now.toISOString(), reviewClosesAt: closes.toISOString(), caller, actions: total,
    plans: published.map((p) => ({ planId: p.id, account: p.adAccountMetaId, version: p.version, actions: counts.get(p.id) ?? 0, summary: p.summary,
      projectedSpendMinor: p.projectedSpendMinor?.toString() ?? null, currency: p.currency })),
    noAuthority: noAuthority.map((r) => r.ad_account_meta_id),
  };
  await tx`insert into cycle_summaries (brand_id, kind, cycle_date, body) values (${brandId}, 'evening', ${cycleDate}, ${tx.json(summary as never)})
    on conflict (brand_id, kind, cycle_date) do update set body = excluded.body, created_at = now()`;
  await audit(tx, { brandId, actor: `system:cycle:${caller}`, action: "cycle.plans_published", detail: { cycleDate, plans: published.map((p) => p.id), actions: total } });
  // the 8 PM state (the veto deadline just set) on record; a failed write changes nothing that runs
  await safely(tx, brandId, `sheet:${cycleDate}`, async (sp) => { await writeDaySheet(sp, brandId, cycleDate, now); });
  return published;
}

// ------------------------------------------------------------------------------------------ review

async function loadAction(tx: Db, brandId: string, actionId: string): Promise<{ action: PlanActionRow; plan: PlanRow }> {
  const [a] = await tx`select * from plan_actions where id = ${actionId} and brand_id = ${brandId} for update`;
  if (!a) throw new UserError("That plan action was not found");
  const [p] = await tx`select * from daily_plans where id = ${a.plan_id} and brand_id = ${brandId}`;
  return { action: toAction(a), plan: toPlan(p) };
}

async function loadPlan(tx: Db, brandId: string, planId: string): Promise<PlanRow> {
  const [p] = await tx`select * from daily_plans where id = ${planId} and brand_id = ${brandId} for update`;
  if (!p) throw new UserError("That plan was not found");
  return toPlan(p);
}

/** Refuses unless the plan version is published and its review window is still open. */
function requireOpen(plan: PlanRow, now: Date) {
  if (plan.reviewClosesAt && now >= plan.reviewClosesAt) throw new UserError(`Review closed at ${clockLabel(plan.reviewClosesAt)}`);
  if (plan.status === "superseded") throw new UserError(SUPERSEDED);
  if (plan.status !== "published" || !plan.reviewClosesAt) throw new UserError(NOT_OPEN);
}

function requireReviewer(user: User) {
  if (user.role === "viewer") throw new UserError("Viewers can't review plans");
  if (!REVIEWERS.includes(user.role)) throw new UserError("Only brand members can review plans");
}

/** An edited action changes what RD's standing approval covered, so only an owner or approver may approve it. */
const EDIT_APPROVERS = ["owner", "approver"];
const EDITED_NEEDS_APPROVER = "Only an owner or approver can approve an edited action";

const reviewStatusFor = (c: Choice): ReviewStatus => (c === "approve" ? "approved" : "disapproved");

/** Approve or disapprove one action. Reversible until review closes. */
export async function reviewAction(tx: Db, brandId: string, user: User, actionId: string, choice: Choice, via: Via, now: Date): Promise<PlanActionRow> {
  requireReviewer(user);
  await lock(tx, brandId);
  const { action, plan } = await loadAction(tx, brandId, actionId);
  requireOpen(plan, now);
  if (action.reviewStatus === "invalidated") throw new UserError(`This action was cancelled: ${action.invalidReason ?? "it no longer applies"}`);
  if (!UNDISPATCHED.includes(action.execStatus)) throw new UserError(action.execStatus === "cancelled" ? "This action was cancelled" : "This action has already run");
  if (choice === "approve" && action.materialEdit && !EDIT_APPROVERS.includes(user.role)) throw new UserError(EDITED_NEEDS_APPROVER);
  const [row] = await tx`update plan_actions set review_status = ${reviewStatusFor(choice)} where id = ${action.id} returning *`;
  await tx`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at)
    values (${brandId}, ${plan.id}, ${action.id}, ${plan.version}, ${user.id}, ${choice}, ${via}, ${now})`;
  return toAction(row);
}

/** Approve or disapprove every action of a plan version that can still be reviewed. One event row. Returns how many changed. */
export async function reviewAll(tx: Db, brandId: string, user: User, planId: string, choice: Choice, via: Via, now: Date): Promise<number> {
  requireReviewer(user);
  await lock(tx, brandId);
  const plan = await loadPlan(tx, brandId, planId);
  requireOpen(plan, now);
  if (choice === "approve" && !EDIT_APPROVERS.includes(user.role)) {
    // the whole call is refused (nothing changes) rather than silently skipping the edited actions
    const [edited] = await tx`select id from plan_actions where plan_id = ${plan.id} and material_edit and review_status in ('pending', 'disapproved') and exec_status = any(${UNDISPATCHED}) limit 1`;
    if (edited) throw new UserError(EDITED_NEEDS_APPROVER);
  }
  const rows = await tx`
    update plan_actions set review_status = ${reviewStatusFor(choice)}
    where plan_id = ${plan.id} and brand_id = ${brandId} and review_status <> 'invalidated' and exec_status = any(${UNDISPATCHED})
    returning id`;
  await tx`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at)
    values (${brandId}, ${plan.id}, ${null}, ${plan.version}, ${user.id}, ${choice}, ${via}, ${now})`;
  return rows.length;
}

// ------------------------------------------------------------------------------------------ edit and cancel

const BUDGET_KINDS = ["budget_increase", "budget_decrease", "launch_test"];
const SMALLER_ONLY = "Edits can only make this change smaller";
const minorOf = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;

/**
 * The owner (or an approver) changes one action's daily budget or scheduled start. Creates plan version n+1:
 * every action is copied (new ids and keys, same choices), only the edited one changes, and it needs explicit
 * approval. The old version is superseded.
 */
export async function editAction(tx: Db, brandId: string, user: User, actionId: string, change: { dailyBudgetMinor?: bigint; startAt?: Date | null }, now: Date, via: Via = "app"): Promise<PlanRow> {
  if (user.role !== "owner" && user.role !== "approver") throw new UserError("Only the owner or an approver can edit a plan");
  await lock(tx, brandId);
  const { action, plan } = await loadAction(tx, brandId, actionId);
  requireOpen(plan, now);
  if (action.reviewStatus === "invalidated") throw new UserError(`This action was cancelled: ${action.invalidReason ?? "it no longer applies"}`);
  if (!UNDISPATCHED.includes(action.execStatus)) throw new UserError(action.execStatus === "cancelled" ? "This action was cancelled" : "This action has already run");
  if (change.dailyBudgetMinor === undefined && change.startAt === undefined) throw new UserError("Nothing to change");

  const proposed: Record<string, unknown> = { ...(action.proposed ?? {}) };
  let spendImpact = action.spendImpactMinor;
  let startAt = action.startAt;
  if (change.dailyBudgetMinor !== undefined) {
    if (!BUDGET_KINDS.includes(action.kind)) throw new UserError("Only a budget change or a new test has a daily budget to edit");
    const budget = change.dailyBudgetMinor;
    if (budget <= 0n) throw new UserError("Enter a daily budget above zero");
    const auth = await activeAuthorization(tx, brandId, plan.adAccountMetaId, now);
    if (!auth || auth.daily_budget_minor === null) throw new UserError("This account has no standing authorization");
    const limit = BigInt(auth.daily_budget_minor);
    if (budget > limit) throw new UserError(`Above your standing authorization (${wholeMoney(limit, auth.currency ?? plan.currency ?? "")}/day)`);
    // edits never add authority: the new value stays between today's budget and what the rules offered (R14)
    const prev = minorOf((action.previous ?? {}).dailyBudgetMinor);
    const offered = minorOf(((action.provenance ?? {}).moveProposed as Record<string, unknown> | undefined ?? action.proposed ?? {}).dailyBudgetMinor);
    const within =
      action.kind === "budget_increase" ? prev !== null && offered !== null && budget > prev && budget <= offered
      : action.kind === "budget_decrease" ? prev !== null && offered !== null && budget >= offered && budget < prev
      : offered !== null && budget <= offered;
    if (!within) throw new UserError(SMALLER_ONLY);
    proposed.dailyBudgetMinor = budget.toString();
    spendImpact = action.kind === "launch_test" ? budget : budget - (prev ?? 0n);
  }
  // the launch's calendar: carried as stored, re-dated through the same rule the noon plan used when the start moves
  let cal = { endAt: action.endAt, maxCommitmentMinor: action.maxCommitmentMinor, nextCheckAt: action.nextCheckAt };
  const daily = minorOf(proposed.dailyBudgetMinor);
  if (change.startAt !== undefined) {
    if (action.kind !== "launch_test") throw new UserError("Only a new test can have a start time");
    if (change.startAt && change.startAt <= now) throw new UserError("Pick a start time in the future");
    // the plan's 10:00 PM run sends it at least MIN_START_LEAD_MINUTES before its start, at whatever minute it reaches it: the
    // earliest start that run can reliably keep is the plan day's earliest slot, so nothing earlier is accepted
    if (change.startAt && change.startAt < earliestStart(plan.cycleDate)) throw new UserError(START_TOO_EARLY);
    const auth = await activeAuthorization(tx, brandId, plan.adAccountMetaId, now);
    if (!auth) throw new UserError("This account has no standing authorization");
    // a later start never stretches the owner's grant: the test must start while the authorization still lasts (M7)
    if (change.startAt && auth.expires_at && change.startAt > auth.expires_at) throw new UserError(`That start is after your standing authorization ends (${manilaDate(auth.expires_at)})`);
    // no start chosen: back to the earliest slot of the plan's day
    const start = change.startAt ?? earliestStart(plan.cycleDate);
    if (daily === null) throw new UserError("This test has no daily budget to schedule");
    const s = await getSettings(tx, brandId);
    const c = calendarFrom(start, {
      dailyMinor: daily, testMaxDays: s.testMaxDays, maxSpendCapMinor: s.currency === plan.currency ? s.testMaxSpendMinor : null,
      authorizationExpiresAt: auth.expires_at ? new Date(auth.expires_at) : null, conversionLagHours: s.conversionLagHours,
    });
    if ("blocked" in c) throw new UserError(c.blocked);
    startAt = c.startAt;
    cal = { endAt: c.endAt, maxCommitmentMinor: c.maxCommitmentMinor, nextCheckAt: c.nextCheckAt };
  } else if (change.dailyBudgetMinor !== undefined && action.kind === "launch_test" && action.startAt && action.endAt && daily !== null) {
    // a smaller daily amount over the same days: the most it can spend follows it, under the same per-test maximum
    const s = await getSettings(tx, brandId);
    const days = Math.ceil((action.endAt.getTime() - action.startAt.getTime()) / 86_400_000);
    cal = { ...cal, maxCommitmentMinor: maxCommitment(daily, days, s.currency === plan.currency ? s.testMaxSpendMinor : null) };
  }
  let reason = action.reason;
  if (action.kind === "launch_test" && cal.endAt && startAt && cal.maxCommitmentMinor !== null && daily !== null) {
    // the reason the owner reviews is rebuilt whole by the noon move's own builder from the action's values (its daily amount
    // and calendar), so it states the same figures as the card's line; one stored without the parts keeps its text up to the
    // calendar sentence, which is rewritten
    const ev = action.evidence ?? {};
    const name = (action.proposed ?? {}).name;
    const c = { startAt, endAt: cal.endAt, maxCommitmentMinor: cal.maxCommitmentMinor, dailyMinor: daily };
    reason = typeof ev.why === "string" && typeof ev.rank === "number" && typeof name === "string"
      ? launchReason({ name, dailyMinor: daily, rank: ev.rank, why: ev.why, audienceName: typeof ev.audienceName === "string" ? ev.audienceName : null, destination: destinationOf(ev.destination) }, c, plan.currency ?? "")
      : withCalendarSentence(action.reason, c, plan.currency ?? "");
  }
  if (action.kind === "launch_test" && cal.endAt) {
    // the action's own copy of what it was offered stays in step with its columns
    Object.assign(proposed, { startAt: startAt?.toISOString() ?? null, endAt: cal.endAt.toISOString(), nextCheckAt: cal.nextCheckAt?.toISOString() ?? null, maxCommitmentMinor: cal.maxCommitmentMinor?.toString() ?? null });
  }

  const version = plan.version + 1;
  const actions = (await tx`select * from plan_actions where plan_id = ${plan.id} order by priority, created_at, id`).map(toAction);
  const ids = new Map(actions.map((a) => [a.id, randomUUID()]));
  const projected = actions.reduce((s, a) => s + (a.id === action.id ? spendImpact : a.spendImpactMinor), 0n);

  await tx`update daily_plans set status = 'superseded' where id = ${plan.id}`;
  const [np] = await tx`
    insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, projected_spend_minor, currency, published_at, review_closes_at,
      policy_version_id, authorization_id, submitted_by, parent_id)
    values (${brandId}, ${plan.adAccountMetaId}, ${plan.cycleDate}, ${version}, 'published', ${plan.summary}, ${projected}, ${plan.currency}, ${plan.publishedAt}, ${plan.reviewClosesAt},
      ${plan.policyVersionId}, ${plan.authorizationId}, ${plan.submittedBy}, ${plan.id})
    returning *`;
  const next = toPlan(np);

  for (const a of actions) {
    const id = ids.get(a.id)!;
    const edited = a.id === action.id;
    await tx`
      insert into plan_actions (id, plan_id, brand_id, ad_account_meta_id, move_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, asset_id, post_id,
        candidate_key, source_type, source_ref, asset_version, end_at, max_commitment_minor, next_check_at, hypothesis, audience_ref, previous, proposed,
        start_at, spend_impact_minor, funded_by, priority, reason, evidence, preconditions, provenance, requested_at, expires_at, review_status, invalid_reason, material_edit,
        carried_from, exec_status, skip_reason, idempotency_key)
      values (${id}, ${next.id}, ${brandId}, ${a.adAccountMetaId}, ${a.moveId}, ${a.kind}, ${a.level}, ${a.metaId}, ${a.campaignMetaId}, ${a.adsetMetaId}, ${a.assetId}, ${a.postId},
        ${a.candidateKey}, ${a.sourceType}, ${a.sourceRef}, ${a.assetVersion},
        ${edited ? cal.endAt : a.endAt}, ${edited ? cal.maxCommitmentMinor : a.maxCommitmentMinor}, ${edited ? cal.nextCheckAt : a.nextCheckAt}, ${a.hypothesis}, ${a.audienceRef}, ${jsonb(tx, a.previous)}, ${jsonb(tx, edited ? proposed : a.proposed)}, ${edited ? startAt : a.startAt}, ${edited ? spendImpact : a.spendImpactMinor},
        ${a.fundedBy.map((f) => ids.get(f) ?? f)}, ${a.priority}, ${edited ? reason : a.reason}, ${jsonb(tx, a.evidence)}, ${jsonb(tx, a.preconditions)}, ${jsonb(tx, a.provenance)},
        ${a.requestedAt}, ${a.expiresAt}, ${edited ? "pending" : a.reviewStatus}, ${a.invalidReason}, ${edited ? true : a.materialEdit},
        ${a.id}, ${a.execStatus}, ${a.skipReason}, ${`plan:${id}:v${version}`})`;
  }
  await tx`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at)
    values (${brandId}, ${next.id}, ${ids.get(action.id)!}, ${version}, ${user.id}, 'edit', ${via}, ${now})`;
  await audit(tx, { brandId, actor: `user:${user.id}`, action: "cycle.plan_edited", target: `plan:${next.id}`, detail: {
    from: plan.id, version, actionId: ids.get(action.id), carriedFrom: action.id, dailyBudgetMinor: change.dailyBudgetMinor?.toString() ?? null,
    startAt: change.startAt === undefined ? undefined : change.startAt?.toISOString() ?? null } });
  return next;
}

/** The owner or an operator cancels an action that has not been dispatched, at any time before it is. */
export async function cancelAction(tx: Db, brandId: string, user: User, actionId: string, now: Date): Promise<PlanActionRow> {
  if (user.role !== "owner" && user.role !== "operator") throw new UserError("Only the owner or an operator can cancel an action");
  await lock(tx, brandId);
  const { action, plan } = await loadAction(tx, brandId, actionId);
  if (plan.status === "superseded") throw new UserError("A newer version of this plan exists; cancel the action there.");
  if (!UNDISPATCHED.includes(action.execStatus) || plan.status === "done" || plan.status === "expired") throw new UserError("This action can no longer be cancelled");
  const [row] = await tx`update plan_actions set exec_status = 'cancelled', skip_reason = 'Cancelled by you' where id = ${action.id} returning *`;
  await tx`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at)
    values (${brandId}, ${plan.id}, ${action.id}, ${plan.version}, ${user.id}, 'cancel', 'app', ${now})`;
  return toAction(row);
}

// ------------------------------------------------------------------------------------------ manual changes win

// In their own small module so the shared manual path (domain/workflow) and the emergency stop can call them without importing the evidence code.
export { cycleLock, invalidateAllPending, invalidateFor } from "./invalidate";

// ------------------------------------------------------------------------------------------ reading

/** Today's plans that are not superseded (latest version per account), each with its actions in priority order. */
export async function currentPlans(tx: Db, brandId: string, cycleDate: string): Promise<Array<PlanRow & { actions: PlanActionRow[] }>> {
  const plans = (await tx`
    select * from daily_plans where brand_id = ${brandId} and cycle_date = ${cycleDate} and status <> 'superseded'
    order by ad_account_meta_id, version desc`).map(toPlan);
  if (plans.length === 0) return [];
  const actions = (await tx`select * from plan_actions where plan_id = any(${plans.map((p) => p.id)}) order by priority, created_at, id`).map(toAction);
  return plans.map((p) => ({ ...p, actions: actions.filter((a) => a.planId === p.id) }));
}

const KIND_GROUP: Record<string, string[]> = {
  budget_increase: ["budget_increase", "budget_decrease"],
  budget_decrease: ["budget_increase", "budget_decrease"],
  launch_test: ["launch_test", "schedule_test"],
  schedule_test: ["launch_test", "schedule_test"],
};

/**
 * True when RD disapproved this move's object today (disapprovedToday). A launch is refused when its own candidate key or
 * the asset or post under it was disapproved: a sibling candidate (another copy variant or offer of the same creative) or
 * an action stored under the old id form (launch_test:<asset or post>) cannot bring a disapproved creative back. The
 * audience is not compared (controller ruling on A6): a veto of the creative to one audience blocks every launch of it, to
 * any audience, for the rest of that cycle date; the next day's plan may offer it again to an approved audience not taken.
 */
export async function moveDisapprovedToday(tx: Db, brandId: string, account: string, move: Pick<EvidenceMove, "kind" | "metaId" | "candidateKey" | "assetId" | "postId">, cycleDate: string): Promise<boolean> {
  const objects = move.kind === "launch_test" ? [move.candidateKey, move.assetId, move.postId] : [move.metaId];
  for (const object of objects) if (object && (await disapprovedToday(tx, brandId, account, object, move.kind, cycleDate))) return true;
  return false;
}

/**
 * True when RD's latest choice on this object (an ad set or campaign id, a candidate key, or a creative's asset or post id) for
 * this kind of change is a disapproval (R13). The current version of today's plan for the account decides: if
 * it holds an action on the object and kind, only its review status counts (a reversal or an edit clears the
 * block). Only when the current version has no such action does a disapproval in any version today count.
 * Budget increases and decreases count as one kind. submitPlan refuses such moves; chat test_creative and
 * set_budget (Task 12) refuse with DISAPPROVED_TODAY.
 */
export async function disapprovedToday(tx: Db, brandId: string, account: string, objectId: string, kind: string, cycleDate: string): Promise<boolean> {
  const kinds = KIND_GROUP[kind] ?? [kind];
  const rows = await tx<{ current: boolean; review_status: string }[]>`
    with cur as (
      select id from daily_plans where brand_id = ${brandId} and ad_account_meta_id = ${account} and cycle_date = ${cycleDate} and status <> 'superseded'
      order by version desc limit 1
    )
    select (a.plan_id = (select id from cur)) as current, a.review_status
    from plan_actions a join daily_plans p on p.id = a.plan_id
    where p.brand_id = ${brandId} and p.ad_account_meta_id = ${account} and p.cycle_date = ${cycleDate}
      and a.kind = any(${kinds}) and (a.meta_id = ${objectId} or a.asset_id::text = ${objectId} or a.post_id = ${objectId} or a.candidate_key = ${objectId})`;
  const current = rows.filter((r) => r.current);
  if (current.length) return current.some((r) => r.review_status === "disapproved");
  return rows.some((r) => r.review_status === "disapproved");
}

/** An Instagram launch's stored destination (its move's metrics): the offer and landing page host, or null. */
function destinationOf(v: unknown): { offerName: string; host: string } | null {
  const d = v as { offerName?: unknown; host?: unknown } | null | undefined;
  return d && typeof d.offerName === "string" && typeof d.host === "string" ? { offerName: d.offerName, host: d.host } : null;
}
