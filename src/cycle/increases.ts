import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { raiseAlert } from "@/domain/audit";
import { addDaysLocal, localDate, resolveLocal } from "@/domain/slots";
import type { ProposalRow } from "@/domain/proposals";
import { adsetWindow } from "@/autopilot/loop";
import { assessIncrease, BASELINE_DAYS, CurrencyError, currentEconomics, economicsVersion, thresholds, type AssessWindow, type FailedCheck, type IncreaseAssessment, type Thresholds } from "@/autopilot/economics";
import { getSettings } from "@/autopilot/settings";
import { ACTIVITY_CHECKED, coverage as activityCoverage, SNAPSHOTS_ONLY } from "@/domain/activity";
import type { PlanActionRow } from "./plans";
import { coverageGap, dayLabelShort, measurementEnd, outsideEditReason, pendingOutsideEdits, SETTLE_MS } from "./outside-edits";

/**
 * The increase record (decision 5): one typed row per confirmed budget increase, so it can be reviewed and, when it lost
 * money, reversed to the amount that was verified before it.
 *
 * - Written only from a confirmed execution: the previous amount must agree with the executor's audit row (what the
 *   mirror held when the write was validated) and the new amount with the proposal's read-back. Missing or conflicting
 *   amounts are refused, never guessed.
 * - The baseline is frozen at noon (the reviewed action's `evidence.baseline`): the last 3 complete, matured, covered
 *   account-local days before the increase. The change day mixes both budgets, so the review window starts the day after.
 * - Reviewed once the last review day has matured (00:00 account time, the conversion lag after it). A day counts only
 *   when its data was fetched after it matured, or, with no row, when a sync after it matured confirms no delivery;
 *   otherwise it is unknown and the review waits, until the horizon ends and the record expires with the reason.
 * - At most one unresolved increase per budget owner (a partial unique index).
 *
 * Reads and writes this database only; it never calls Meta. Every time comes from an explicit `now` or the receipt.
 */

export { BASELINE_DAYS } from "@/autopilot/economics";
/** The insights sync refetches this many days, so a sync this long after a day still confirms it had no delivery. */
const REFETCH_DAYS = 7;
const DAY_MS = 86_400_000;

export type IncreaseStatus = "unresolved" | "passed" | "held" | "reversed" | "expired";
/** How a review checked for edits made outside Ads Pilot (D11): the activity log, or snapshots only. Null: not reviewed that far. */
export type EditsChecked = "activity" | "snapshots";
/** The label a stored result carries for how its edits were checked; null when the record does not say. */
export const editsLabel = (e: EditsChecked | null | undefined): string | null => (e === "activity" ? ACTIVITY_CHECKED : e === "snapshots" ? SNAPSHOTS_ONLY : null);

export interface IncreaseRecord {
  id: string;
  brandId: string;
  adAccountMetaId: string;
  budgetOwnerMetaId: string;
  proposalId: string;
  planActionId: string | null;
  testId: string | null;
  kind: "promotion" | "increase";
  previousBudgetMinor: bigint;
  newBudgetMinor: bigint;
  currency: string;
  effectiveAt: Date;
  accountTimezone: string;
  offerId: string | null;
  economicsVersion: number | null;
  attributionBasis: string | null;
  creativeRef: string | null;
  audienceRef: string | null;
  baselineFrom: string | null;
  baselineTo: string | null;
  baselineDays: number | null;
  baselineSpendMinor: bigint | null;
  baselinePurchases: number | null;
  baselineValueMinor: bigint | null;
  reviewFrom: string;
  reviewTo: string;
  reviewDueAt: Date;
  horizonEndsAt: Date;
  status: IncreaseStatus;
  statusReason: string | null;
  assessment: IncreaseAssessment | null;
  resolvedAt: Date | null;
  createdAt: Date;
  editsChecked: EditsChecked | null;
}

export const OUTSIDE_EDIT = "Its budget was changed after this increase, so it is not measured or reversed";
export const NO_BASELINE_ADOPTED = "Adopted without a frozen baseline; not measured";
export const EVENT_CHANGED = "The purchase event changed after this increase, so it is not measured";

// ------------------------------------------------------------------------------------------ pure pieces

/** A budget in minor units from any shape a writer stored: a digit string, a non-negative integer, or `{ dailyBudgetMinor }` of either. Anything else is null. */
export function readBudgetMinor(v: unknown): bigint | null {
  const one = (x: unknown): bigint | null => {
    if (typeof x === "string") return /^\d+$/.test(x) ? BigInt(x) : null;
    if (typeof x === "number") return Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : null;
    if (typeof x === "bigint") return x >= 0n ? x : null;
    return null;
  };
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return one((v as Record<string, unknown>).dailyBudgetMinor);
  return one(v);
}

/** 00:00 on an account-local date, as an instant (the earlier one when a clock change repeats it, 01:00 when it skips it). */
export function localMidnight(tz: string, date: string): Date {
  for (const t of ["00:00", "01:00"]) {
    const r = resolveLocal(date, t, tz);
    if (r.kind === "exact") return r.utc;
    if (r.kind === "ambiguous") return r.earlier;
  }
  throw new Error(`Cannot resolve the start of ${date} in ${tz}`);
}

/** Whole days a conversion lag covers, at least one: the last review day must have ended. */
const lagDays = (lagHours: number) => Math.max(1, Math.ceil(lagHours / 24));

/** When an account-local day's purchases are mature: 00:00 account time, the conversion lag (whole days, at least one) after the day. */
export function matureAt(tz: string, day: string, lagHours: number): Date {
  return localMidnight(tz, addDaysLocal(day, lagDays(lagHours)));
}

/** The last complete, matured account-local day at `now`. */
export function lastMaturedDay(tz: string, now: Date, lagHours: number): string {
  return addDaysLocal(localDate(tz, now), -lagDays(lagHours));
}

/** The review window of an increase that took effect at `effectiveAt`, and when it is reviewed and when it expires. */
export function reviewSchedule(tz: string, effectiveAt: Date, lagHours: number, horizonDays: number): { reviewFrom: string; reviewTo: string; reviewDueAt: Date; horizonEndsAt: Date } {
  const day = localDate(tz, effectiveAt);
  const reviewFrom = addDaysLocal(day, 1);
  const reviewTo = addDaysLocal(day, BASELINE_DAYS);
  const reviewDueAt = localMidnight(tz, addDaysLocal(reviewTo, lagDays(lagHours)));
  return { reviewFrom, reviewTo, reviewDueAt, horizonEndsAt: new Date(reviewDueAt.getTime() + horizonDays * DAY_MS) };
}

export const daysOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysLocal(d, 1)) out.push(d);
  return out;
};

/** The assessment as stored in jsonb: bigints as decimal strings. */
const assessmentOut = (a: IncreaseAssessment) => jsonSafe(a);

/** A stored assessment back with its bigints. */
export function assessmentIn(j: unknown): IncreaseAssessment | null {
  if (!j || typeof j !== "object") return null;
  const r = j as Record<string, unknown>;
  const b = (v: unknown) => (v === null || v === undefined ? null : BigInt(String(v)));
  const mc = r.marginalCpp as { spendMinor: unknown; purchases: number } | null | undefined;
  return {
    ...(r as unknown as IncreaseAssessment),
    extraSpendMinor: b(r.extraSpendMinor), marginalCpp: mc ? { spendMinor: BigInt(String(mc.spendMinor)), purchases: mc.purchases } : null,
    marginalCppDisplayMinor: b(r.marginalCppDisplayMinor), pooledCppDisplayMinor: b(r.pooledCppDisplayMinor), extraContributionMinor: b(r.extraContributionMinor),
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const ymd = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
const bigOrNull = (v: unknown) => (v === null || v === undefined ? null : BigInt(v as string));

function toRecord(r: any): IncreaseRecord {
  return {
    id: r.id, brandId: r.brand_id, adAccountMetaId: r.ad_account_meta_id, budgetOwnerMetaId: r.budget_owner_meta_id, proposalId: r.proposal_id, planActionId: r.plan_action_id,
    testId: r.test_id, kind: r.kind, previousBudgetMinor: BigInt(r.previous_budget_minor), newBudgetMinor: BigInt(r.new_budget_minor), currency: r.currency,
    effectiveAt: new Date(r.effective_at), accountTimezone: r.account_timezone, offerId: r.offer_id, economicsVersion: r.economics_version, attributionBasis: r.attribution_basis,
    creativeRef: r.creative_ref, audienceRef: r.audience_ref, baselineFrom: ymd(r.baseline_from), baselineTo: ymd(r.baseline_to), baselineDays: r.baseline_days,
    baselineSpendMinor: bigOrNull(r.baseline_spend_minor), baselinePurchases: r.baseline_purchases, baselineValueMinor: bigOrNull(r.baseline_value_minor),
    reviewFrom: ymd(r.review_from)!, reviewTo: ymd(r.review_to)!, reviewDueAt: new Date(r.review_due_at), horizonEndsAt: new Date(r.horizon_ends_at), status: r.status,
    statusReason: r.status_reason, assessment: assessmentIn(r.assessment), resolvedAt: r.resolved_at ? new Date(r.resolved_at) : null, createdAt: new Date(r.created_at),
    editsChecked: r.edits_checked === "activity" || r.edits_checked === "snapshots" ? r.edits_checked : null,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ------------------------------------------------------------------------------------------ coverage and the baseline

async function accountOf(tx: Db, adAccountId: string): Promise<{ tz: string | null; currency: string | null }> {
  const [a] = await tx<{ tz: string | null; currency: string | null }[]>`
    select ma.timezone_name as tz, ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.kind = 'ad_account' and g.meta_id = ${adAccountId} order by g.created_at desc limit 1`;
  return a ?? { tz: null, currency: null };
}

/**
 * Whether every account-local day in [from, to] is known, with mature purchases, for this ad set. A day is covered only
 * when (a) its insights row was fetched at or after the day matured (`matureAt`), or (b) it has no row and the account's
 * last successful insights sync finished at or after the day matured and within the sync's refetch window: no delivery,
 * confirmed. A row fetched before the day matured, or a day with neither, is unknown, never zero.
 */
export async function dayCoverage(tx: Db, adAccountId: string, adsetMetaId: string, from: string, to: string, lagHours: number): Promise<{ covered: boolean; missing: string[] }> {
  const days = daysOf(from, to);
  const { tz } = await accountOf(tx, adAccountId);
  if (!tz) return { covered: days.length === 0, missing: days };
  // the oldest fetch of a day's rows: every row of the day must have been fetched after it matured
  const rows = new Map((await tx<{ d: string; fetched: Date }[]>`
    select to_char(date, 'YYYY-MM-DD') as d, min(fetched_at) as fetched from insights_daily
    where ad_account_meta_id = ${adAccountId} and level = 'adset' and object_meta_id = ${adsetMetaId} and date between ${from}::date and ${to}::date
    group by date`).map((r) => [r.d, new Date(r.fetched)]));
  const [s] = await tx<{ at: Date | null }[]>`select max(last_success_at) as at from sync_state where ad_account_meta_id = ${adAccountId} and kind = 'insights'`;
  const missing = uncoveredDays(tz, days, rows, s?.at ? new Date(s.at) : null, lagHours);
  return { covered: missing.length === 0, missing };
}

/**
 * The coverage rule itself (one copy, used by `dayCoverage` and the numbers reader): of `days`, those not known. A day is
 * known when its rows' oldest fetch (`fetched`) is at or after the day matured, or it has no rows and the last successful
 * insights sync (`synced`) finished at or after it matured and within the sync's refetch window.
 */
export function uncoveredDays(tz: string, days: string[], fetched: Map<string, Date>, synced: Date | null, lagHours: number): string[] {
  return days.filter((d) => {
    const mature = matureAt(tz, d, lagHours);
    const f = fetched.get(d);
    if (f) return f < mature;
    const end = localMidnight(tz, addDaysLocal(d, 1));
    return !(synced && synced >= mature && synced.getTime() <= end.getTime() + REFETCH_DAYS * DAY_MS);
  });
}

/**
 * The comparison baseline at `now`: the last BASELINE_DAYS complete account-local days that have matured, all later than
 * `after` (the day of the last change, or the test's start day: both mix two states) and all covered. Null otherwise.
 */
export async function baselineWindow(tx: Db, a: { adAccountId: string; adsetMetaId: string; tz: string; goalEvent: string; lagHours: number; now: Date; after: string | null }): Promise<(AssessWindow & { from: string; to: string }) | null> {
  const to = lastMaturedDay(a.tz, a.now, a.lagHours);
  const from = addDaysLocal(to, -(BASELINE_DAYS - 1));
  if (a.after !== null && from <= a.after) return null;
  // never frozen from days whose data was fetched before they matured
  const cov = await dayCoverage(tx, a.adAccountId, a.adsetMetaId, from, to, a.lagHours);
  if (!cov.covered) return null;
  const w = await adsetWindow(tx, a.adAccountId, a.adsetMetaId, a.goalEvent, from, to, to);
  return { from, to, days: BASELINE_DAYS, spendMinor: w.spendMinor, purchases: w.purchases, valueMinor: w.valueMinor, matured: true, covered: true };
}

/** The frozen baseline as the reviewed action carries it (`metrics.baseline`): strings and numbers. */
export function baselineOut(b: AssessWindow & { from: string; to: string }) {
  return { from: b.from, to: b.to, days: b.days, spendMinor: b.spendMinor.toString(), purchases: b.purchases, valueMinor: b.valueMinor.toString() };
}

/** A stored baseline read back, or null when any part is missing or malformed. */
function baselineIn(v: unknown): { from: string; to: string; days: number; spendMinor: bigint; purchases: number; valueMinor: bigint } | null {
  if (!v || typeof v !== "object") return null;
  const b = v as Record<string, unknown>;
  const date = (x: unknown) => (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null);
  const from = date(b.from);
  const to = date(b.to);
  const spend = readBudgetMinor(b.spendMinor);
  const purchases = typeof b.purchases === "number" && Number.isInteger(b.purchases) && b.purchases >= 0 ? b.purchases : null;
  if (!from || !to || to < from || spend === null || purchases === null) return null;
  const span = daysOf(from, to).length;
  const days = typeof b.days === "number" && Number.isInteger(b.days) && b.days > 0 ? b.days : span;
  return { from, to, days, spendMinor: spend, purchases, valueMinor: readBudgetMinor(b.valueMinor) ?? 0n };
}

// ------------------------------------------------------------------------------------------ writing a record

/** The purchase event part of an attribution basis (`event=<goal event>`). */
const eventPart = (goalEvent: string) => `event=${goalEvent.toLowerCase()}`;

interface TestFacts { id: string; offer_id: string | null; ad_meta_id: string | null; source: string; source_ref: string }

async function auditBefore(tx: Db, proposalId: string): Promise<bigint | null> {
  const [a] = await tx<{ detail: { before?: { daily_budget_minor?: unknown } } | null }[]>`
    select detail from audit_log where proposal_id = ${proposalId} and action = 'execution.change_budget' order by id desc limit 1`;
  return readBudgetMinor(a?.detail?.before?.daily_budget_minor);
}

/** What the record says about where the increase ran: offer, economics version, attribution, creative and audience. */
async function context(tx: Db, brandId: string, adsetMetaId: string, testId: string | null, goalEvent: string, lagHours: number) {
  const [t] = testId
    ? await tx<TestFacts[]>`select id, offer_id, ad_meta_id, source, source_ref from discovery_tests where id = ${testId} and brand_id = ${brandId}`
    : await tx<TestFacts[]>`select id, offer_id, ad_meta_id, source, source_ref from discovery_tests where brand_id = ${brandId} and adset_meta_id = ${adsetMetaId} order by created_at desc, id limit 1`;
  const s = await getSettings(tx, brandId);
  const offerId = t?.offer_id ?? s.offerIds[0] ?? null;
  const econ = offerId ? await currentEconomics(tx, offerId) : null;
  return {
    testId: t?.id ?? null, offerId, economicsVersion: econ?.version ?? null,
    attributionBasis: `${eventPart(goalEvent)};revenue=${econ?.revenueBasis ?? "unknown"};lag_hours=${lagHours}`,
    creativeRef: t ? (t.ad_meta_id ?? `${t.source}:${t.source_ref}`) : null, audienceRef: adsetMetaId,
  };
}

interface Insert {
  brandId: string; adAccountId: string; owner: string; proposalId: string; planActionId: string | null; kind: "promotion" | "increase"; previous: bigint; next: bigint;
  currency: string; effectiveAt: Date; tz: string; ctx: Awaited<ReturnType<typeof context>>;
  baseline: ReturnType<typeof baselineIn>; lagHours: number; horizonDays: number; status: IncreaseStatus; statusReason: string | null; now: Date | null;
}

async function insert(tx: Db, i: Insert): Promise<IncreaseRecord | null> {
  const r = reviewSchedule(i.tz, i.effectiveAt, i.lagHours, i.horizonDays);
  const b = i.baseline;
  const [row] = await tx`
    insert into increase_records (brand_id, ad_account_meta_id, budget_owner_meta_id, proposal_id, plan_action_id, test_id, kind, previous_budget_minor, new_budget_minor, currency,
      effective_at, account_timezone, offer_id, economics_version, attribution_basis, creative_ref, audience_ref, baseline_from, baseline_to, baseline_days, baseline_spend_minor,
      baseline_purchases, baseline_value_minor, review_from, review_to, review_due_at, horizon_ends_at, status, status_reason, resolved_at)
    values (${i.brandId}, ${i.adAccountId}, ${i.owner}, ${i.proposalId}, ${i.planActionId}, ${i.ctx.testId}, ${i.kind}, ${i.previous}, ${i.next}, ${i.currency},
      ${i.effectiveAt}, ${i.tz}, ${i.ctx.offerId}, ${i.ctx.economicsVersion}, ${i.ctx.attributionBasis}, ${i.ctx.creativeRef}, ${i.ctx.audienceRef},
      ${b?.from ?? null}, ${b?.to ?? null}, ${b?.days ?? null}, ${b?.spendMinor ?? null}, ${b?.purchases ?? null}, ${b?.valueMinor ?? null},
      ${r.reviewFrom}, ${r.reviewTo}, ${r.reviewDueAt}, ${r.horizonEndsAt}, ${i.status}, ${i.statusReason}, ${i.status === "unresolved" ? null : i.now})
    on conflict do nothing
    returning *`;
  return row ? toRecord(row) : null;
}

const unresolvedFor = async (tx: Db, brandId: string, owner: string) =>
  (await tx<{ id: string }[]>`select id from increase_records where brand_id = ${brandId} and budget_owner_meta_id = ${owner} and status = 'unresolved' limit 1`)[0] ?? null;

/**
 * Records a confirmed increase (a budget_increase plan action whose proposal executed). Idempotent per proposal. Refused,
 * writing nothing, when the previous amount is missing or disagrees with the executor's audit row, the new amount is
 * missing or disagrees with the read-back, the reviewed action carries no frozen baseline, or another increase on the same
 * budget owner is still unresolved. A refusal never undoes the change: the caller tells the owner, and the planner then
 * holds the ad set ("no verified record").
 */
export async function recordIncrease(tx: Db, i: { brandId: string; action: PlanActionRow; proposal: ProposalRow; testId: string | null; lagHours: number; horizonDays: number; goalEvent: string }): Promise<IncreaseRecord | { refused: string }> {
  const { action: a, proposal: p } = i;
  const [done] = await tx`select * from increase_records where proposal_id = ${p.id}`;
  if (done) return toRecord(done);
  const owner = a.metaId;
  if (!owner || p.target_meta_id !== owner || p.action !== "change_budget") return { refused: "This action is not a budget change on one ad set" };
  if (p.status !== "executed" || !p.executed_at) return { refused: "The change is not confirmed as executed" };
  const previous = readBudgetMinor(a.previous);
  const before = await auditBefore(tx, p.id);
  if (previous === null || before === null) return { refused: "The budget before this increase is not on record, so it cannot be verified" };
  if (previous !== before) return { refused: `The budget before this increase (${previous}) does not match what was on Meta when it ran (${before})` };
  const next = readBudgetMinor(a.proposed);
  const readBack = readBudgetMinor((p.result ?? {}).daily_budget_minor);
  if (next === null || readBack === null) return { refused: "The new budget is not confirmed by a read-back" };
  if (next !== readBack) return { refused: `The new budget (${next}) does not match the read-back (${readBack})` };
  if (!(next > previous && previous > 0n)) return { refused: "This change did not raise the budget" };
  const baseline = baselineIn((a.evidence ?? {}).baseline);
  if (!baseline) return { refused: "The reviewed action carries no frozen baseline" };
  if (await unresolvedFor(tx, i.brandId, owner)) return { refused: "Another increase on this budget is still being measured" };
  const acct = await accountOf(tx, a.adAccountMetaId);
  if (!acct.tz || !acct.currency) return { refused: "The ad account's time zone or currency is unknown" };
  const ev = a.evidence ?? {};
  const testId = i.testId ?? (typeof ev.testId === "string" ? ev.testId : null);
  const kind = ev.rule === "promote" || ev.increaseKind === "promotion" ? "promotion" : "increase";
  const ctx = await context(tx, i.brandId, owner, testId, i.goalEvent, i.lagHours);
  const rec = await insert(tx, {
    brandId: i.brandId, adAccountId: a.adAccountMetaId, owner, proposalId: p.id, planActionId: a.id, kind, previous, next, currency: acct.currency, effectiveAt: new Date(p.executed_at),
    tz: acct.tz, ctx, baseline, lagHours: i.lagHours, horizonDays: i.horizonDays, status: "unresolved", statusReason: null, now: null,
  });
  if (rec) return rec;
  // a racing call for the same proposal inserted it first: that row is the record
  const [raced] = await tx`select * from increase_records where proposal_id = ${p.id}`;
  return raced ? toRecord(raced) : { refused: "Another increase on this budget is still being measured" };
}

/** The increase was reversed by an executed decrease back to its previous amount. */
export async function markReversed(tx: Db, recordId: string, now: Date): Promise<void> {
  await tx`update increase_records set status = 'reversed', status_reason = 'Reversed to the budget before the increase', resolved_at = ${now}
    where id = ${recordId} and status <> 'reversed'`;
}

/** The last confirmed increase on a budget owner, by when it took effect (never "the latest proposal"). */
export async function latestIncrease(tx: Db, brandId: string, budgetOwnerMetaId: string): Promise<IncreaseRecord | null> {
  const [r] = await tx`select * from increase_records where brand_id = ${brandId} and budget_owner_meta_id = ${budgetOwnerMetaId} order by effective_at desc, created_at desc, id desc limit 1`;
  return r ? toRecord(r) : null;
}

/** The record of the increase a proposal made, or null when it has none. */
export async function increaseByProposal(tx: Db, proposalId: string): Promise<IncreaseRecord | null> {
  const [r] = await tx`select * from increase_records where proposal_id = ${proposalId}`;
  return r ? toRecord(r) : null;
}

/** The brand's increases that took effect in [since, now], newest first, with the ad set's name from the mirror. */
export async function recentIncreases(tx: Db, brandId: string, since: Date, now: Date): Promise<Array<IncreaseRecord & { name: string }>> {
  const rows = await tx`
    select r.*, (select o.name from meta_objects o where o.brand_id = r.brand_id and o.meta_id = r.budget_owner_meta_id limit 1) as adset_name
    from increase_records r where r.brand_id = ${brandId} and r.effective_at >= ${since} and r.effective_at <= ${now}
    order by r.effective_at desc, r.id`;
  return rows.map((r) => ({ ...toRecord(r), name: (r.adset_name as string | null) ?? (r.budget_owner_meta_id as string) }));
}

/** The thresholds a record was judged with: its stored economics version when still on record, else the offer's current ones. Null: none, or another currency. */
export async function recordThresholds(tx: Db, r: Pick<IncreaseRecord, "offerId" | "economicsVersion" | "currency">): Promise<Thresholds | null> {
  if (!r.offerId) return null;
  const econ = (r.economicsVersion !== null ? await economicsVersion(tx, r.offerId, r.economicsVersion) : null) ?? await currentEconomics(tx, r.offerId);
  try { return econ ? thresholds(econ, r.currency) : null; } catch (e) {
    if (e instanceof CurrencyError) return null;
    throw e;
  }
}

// ------------------------------------------------------------------------------------------ legacy increases

/**
 * A scaling test with no record gets one from its last executed raising budget change, only when exactly one old amount
 * is on record and verified: the decision's old value (scalar or `{ dailyBudgetMinor }`) must equal the executor's audit
 * before-amount. With the decision's frozen baseline it is reviewed like any other; without one it is held, unmeasured.
 * Missing or conflicting amounts are not adopted (the planner then holds the ad set). Returns how many were adopted.
 */
export async function adoptLegacyIncreases(tx: Db, brandId: string, now: Date): Promise<number> {
  const tests = await tx<{ id: string; ad_account_meta_id: string; adset_meta_id: string }[]>`
    select t.id, t.ad_account_meta_id, t.adset_meta_id from discovery_tests t
    where t.brand_id = ${brandId} and t.state = 'scaling' and t.adset_meta_id is not null
      and not exists (select 1 from increase_records r where r.brand_id = t.brand_id and r.budget_owner_meta_id = t.adset_meta_id)
    order by t.created_at, t.id`;
  if (tests.length === 0) return 0;
  const s = await getSettings(tx, brandId);
  let adopted = 0;
  for (const t of tests) {
    const proposals = await tx<ProposalRow[]>`
      select * from proposals where brand_id = ${brandId} and target_meta_id = ${t.adset_meta_id} and action = 'change_budget' and status = 'executed'
        and executed_at is not null and executed_at <= ${now}
      order by executed_at desc, id desc`;
    let p: ProposalRow | null = null;
    let before: bigint | null = null;
    for (const x of proposals) {
      const b = await auditBefore(tx, x.id);
      const n = readBudgetMinor(x.params.new_daily_budget_minor);
      if (b === null || n === null || n > b) { p = x; before = b; break; } // a raise, or one that cannot be told apart from one
    }
    if (!p || before === null) continue;
    const [d] = await tx<{ kind: string; old_value: unknown; baseline: unknown }[]>`
      select kind, old_value, baseline from autopilot_decisions where brand_id = ${brandId} and proposal_id = ${p.id} and key not like 'cycle-%' order by created_at desc, id desc limit 1`;
    const old = readBudgetMinor(d?.old_value);
    if (old === null || old !== before) continue;
    const next = readBudgetMinor(p.params.new_daily_budget_minor);
    const readBack = p.result ? readBudgetMinor(p.result.daily_budget_minor) : null;
    if (next === null || (readBack !== null && readBack !== next) || !(next > old && old > 0n)) continue;
    const acct = await accountOf(tx, t.ad_account_meta_id);
    if (!acct.tz || !acct.currency) continue;
    const baseline = baselineIn(d.baseline);
    if (baseline && (await unresolvedFor(tx, brandId, t.adset_meta_id))) continue;
    const [pa] = await tx<{ id: string }[]>`select id from plan_actions where brand_id = ${brandId} and proposal_id = ${p.id} order by created_at desc limit 1`;
    const ctx = await context(tx, brandId, t.adset_meta_id, t.id, s.goalEvent, s.conversionLagHours);
    const rec = await insert(tx, {
      brandId, adAccountId: t.ad_account_meta_id, owner: t.adset_meta_id, proposalId: p.id, planActionId: pa?.id ?? null, kind: d.kind === "promote" ? "promotion" : "increase",
      previous: old, next, currency: acct.currency, effectiveAt: new Date(p.executed_at!), tz: acct.tz, ctx, baseline, lagHours: s.conversionLagHours, horizonDays: s.reviewHorizonDays,
      status: baseline ? "unresolved" : "held", statusReason: baseline ? null : NO_BASELINE_ADOPTED, now,
    });
    if (rec) adopted++;
  }
  return adopted;
}

// ------------------------------------------------------------------------------------------ the review

/** The hold and Campaigns line of an increase whose review is due and waits on coverage of the activity log. */
export const waitingGap = (days: string[]): string => `Waiting: edits outside Ads Pilot could not be checked for ${days.map(dayLabelShort).join(", ")}`;

/**
 * The dates the activity log could not be checked for, for an unresolved increase whose review is due at `now`: the review
 * waits on them (and expires at its horizon if they stay unchecked). Null when its review is not due yet or coverage is not
 * incomplete (complete, or not available: then the review runs on snapshots).
 */
export async function waitingOnEdits(tx: Db, r: { brandId: string; adAccountMetaId: string; effectiveAt: Date; accountTimezone: string; reviewTo: string; reviewDueAt: Date }, now: Date): Promise<string[] | null> {
  if (now < r.reviewDueAt) return null;
  const ac = await activityCoverage(tx, r.brandId, r.adAccountMetaId, r.effectiveAt, measurementEnd(r.accountTimezone, r.reviewTo));
  return ac.state === "incomplete" ? ac.missingDates : null;
}

/** One warning per record when it expires because edits outside Ads Pilot could not be checked. */
async function uncheckedAlert(tx: Db, r: IncreaseRecord, reason: string): Promise<void> {
  await raiseAlert(tx, {
    brandId: r.brandId, severity: "warning", kind: "cycle_increase_unchecked", title: "An increase could not be reviewed: edits outside Ads Pilot could not be checked",
    body: `${reason}. The increase is not measured, and Ads Pilot will not raise this budget again automatically.`,
    dedupeKey: `cycle_increase_unchecked:${r.id}`, adAccountMetaId: r.adAccountMetaId, targetMetaId: r.budgetOwnerMetaId, link: "/autopilot", evidence: { recordId: r.id },
  });
}

/** Checks that only say "not enough evidence yet": the record waits for them, until its horizon. */
const WAITING: FailedCheck[] = ["immature", "coverage", "window", "no_spend_delta", "min_evidence"];

/**
 * Reviews the brand's unresolved increases at `now` (adopting legacy ones first). A budget changed outside Ads Pilot holds
 * the record; before its review is due nothing changes; then the frozen baseline is compared with the review window by
 * assessIncrease: allowed passes, "not enough evidence yet" waits until the horizon and then expires with the reason, and
 * anything else is held. Returns the records whose status changed.
 */
export async function reviewIncreases(tx: Db, brandId: string, now: Date): Promise<Array<{ id: string; status: IncreaseStatus; reason: string }>> {
  await adoptLegacyIncreases(tx, brandId, now);
  const open = (await tx`select * from increase_records where brand_id = ${brandId} and status = 'unresolved' order by effective_at, id`).map(toRecord);
  if (open.length === 0) return [];
  const s = await getSettings(tx, brandId);
  const out: Array<{ id: string; status: IncreaseStatus; reason: string }> = [];
  const settle = async (r: IncreaseRecord, status: IncreaseStatus, reason: string, assessment: IncreaseAssessment | null, edits: EditsChecked | null = null) => {
    const [u] = await tx`update increase_records set status = ${status}, status_reason = ${reason}, resolved_at = ${now},
        assessment = coalesce(${assessment ? tx.json(assessmentOut(assessment) as never) : null}, assessment), edits_checked = coalesce(${edits}, edits_checked)
      where id = ${r.id} and status = 'unresolved' returning id`;
    if (u) out.push({ id: r.id, status, reason });
  };
  for (const r of open) {
    const [o] = await tx<{ daily_budget_minor: bigint | null }[]>`select daily_budget_minor from meta_objects where brand_id = ${brandId} and meta_id = ${r.budgetOwnerMetaId}`;
    const current = o?.daily_budget_minor == null ? null : BigInt(o.daily_budget_minor);
    if (current !== r.newBudgetMinor) { await settle(r, "held", OUTSIDE_EDIT, null); continue; }
    if (now < r.reviewDueAt) continue;
    if (r.baselineFrom === null || r.baselineSpendMinor === null || r.baselinePurchases === null || r.baselineDays === null) {
      await settle(r, "held", NO_BASELINE_ADOPTED, null);
      continue;
    }
    // like for like: the purchase event the record was measured with must still be the goal
    if (r.attributionBasis !== null && r.attributionBasis.split(";")[0] !== eventPart(s.goalEvent)) { await settle(r, "held", EVENT_CHANGED, null); continue; }
    // edits outside Ads Pilot over the increase and its review days (D11): complete -> judged, checked by the activity log;
    // incomplete (a failed, throttled or partial read, a gap, or an unmatched edit not yet acted on) -> waits, then expires
    // naming the dates; not available (refused, never read, or before the journal of our own writes) -> snapshots only
    const reviewEnd = measurementEnd(r.accountTimezone, r.reviewTo);
    const ac = await activityCoverage(tx, brandId, r.adAccountMetaId, r.effectiveAt, reviewEnd);
    let edits: EditsChecked = "snapshots";
    if (ac.state !== "not_available") {
      // only entries inside the measurement window are waited for (an edit after the review days holds nothing of it)
      const pending = ac.state === "complete" ? await pendingOutsideEdits(tx, brandId, r.adAccountMetaId, r.budgetOwnerMetaId, r.effectiveAt, reviewEnd, now) : [];
      if (ac.state === "incomplete" || pending.length) {
        if (now < r.horizonEndsAt) continue;
        if (ac.state === "complete" && pending.length) {
          // an outside edit was read but has not acted yet when the horizon ends: held for that edit (it was read), never expired
          // as if the edits could not be checked; while every such entry is younger than 30 minutes (a provisional match) the
          // record waits one more refresh
          const settled = pending.find((p) => p.at.getTime() <= now.getTime() - SETTLE_MS);
          if (!settled) continue;
          await settle(r, "held", outsideEditReason(settled.kind, localDate(r.accountTimezone, settled.at)), null, "activity");
          continue;
        }
        const reason = coverageGap(ac.state === "incomplete" ? ac.missingDates : []);
        const before = out.length;
        await settle(r, "expired", reason, null);
        if (out.length > before) await uncheckedAlert(tx, r, reason);
        continue;
      }
      edits = "activity";
    }
    const lastMatured = lastMaturedDay(r.accountTimezone, now, s.conversionLagHours);
    const w = await adsetWindow(tx, r.adAccountMetaId, r.budgetOwnerMetaId, s.goalEvent, r.reviewFrom, r.reviewTo, lastMatured);
    const cov = await dayCoverage(tx, r.adAccountMetaId, r.budgetOwnerMetaId, r.reviewFrom, r.reviewTo, s.conversionLagHours);
    const after: AssessWindow = { days: daysOf(r.reviewFrom, r.reviewTo).length, spendMinor: w.spendMinor, purchases: w.purchases, valueMinor: w.valueMinor, matured: w.matured && cov.covered, covered: cov.covered };
    const baseline: AssessWindow = { days: r.baselineDays, spendMinor: r.baselineSpendMinor, purchases: r.baselinePurchases, valueMinor: r.baselineValueMinor ?? 0n, matured: true, covered: true };
    // the economics the increase was decided with, when that version is still on record; else the current one
    const econ = r.offerId ? ((r.economicsVersion !== null ? await economicsVersion(tx, r.offerId, r.economicsVersion) : null) ?? await currentEconomics(tx, r.offerId)) : null;
    let th: Thresholds;
    try { th = thresholds(econ, r.currency); } catch (e) {
      if (!(e instanceof CurrencyError) || !econ) throw e;
      th = thresholds(econ, econ.currency); // assessIncrease reports the currency mismatch
    }
    const a = assessIncrease({ baseline, after, thresholds: th, currency: r.currency, minPurchases: s.minPurchases, allowReverse: s.allowReverse });
    // a review day not fetched after it matured is never judged: the record waits, then expires at its horizon
    if (!cov.covered || (a.failed.length > 0 && a.failed.every((f) => WAITING.includes(f)))) {
      if (now < r.horizonEndsAt) continue;
      // never repeat figures from an assessment that may rest on unconfirmed days
      const reason = cov.missing.length
        ? `The review horizon ended before these days were confirmed: ${cov.missing.join(", ")}.`
        : "The review horizon ended without enough evidence, so it is held and not raised again.";
      await settle(r, "expired", reason, a, edits);
      continue;
    }
    if (a.verdict === "increase_allowed") { await settle(r, "passed", a.explanation, a, edits); continue; }
    await settle(r, "held", a.explanation, a, edits);
  }
  return out;
}

// ------------------------------------------------------------------------------------------ after an executed change

/**
 * For an executed plan action, in the caller's transaction: an increase is recorded with its frozen baseline, and a
 * reverse marks the increase it undid. Returns why an increase could not be recorded, or null. Used by the cutoff and
 * when an unknown write is settled by read-back.
 */
export async function settleIncrease(tx: Db, brandId: string, a: PlanActionRow, p: ProposalRow, now: Date): Promise<string | null> {
  if (a.kind === "budget_decrease") {
    const id = (a.evidence ?? {}).increaseRecordId;
    if (typeof id === "string") await markReversed(tx, id, now);
    return null;
  }
  if (a.kind !== "budget_increase") return null;
  const s = await getSettings(tx, brandId);
  const r = await recordIncrease(tx, { brandId, action: a, proposal: p, testId: null, lagHours: s.conversionLagHours, horizonDays: s.reviewHorizonDays, goalEvent: s.goalEvent });
  return "refused" in r ? r.refused : null;
}

/** The increase ran but has no record: the owner is told, and the planner holds the ad set ("no verified record"). */
export async function unrecordedAlert(tx: Db, brandId: string, account: string, a: PlanActionRow, why: string): Promise<void> {
  await raiseAlert(tx, {
    brandId, severity: "warning", kind: "cycle_increase_unrecorded", title: "A budget increase ran, but it could not be recorded for review",
    body: `The budget increase${a.metaId ? ` on ${a.metaId}` : ""} ran on Meta. It was not recorded: ${why.slice(0, 300)}. Ads Pilot will not raise or reverse this ad set automatically.`,
    dedupeKey: `cycle_increase_unrecorded:${a.id}`, adAccountMetaId: account, targetMetaId: a.metaId, link: "/autopilot", evidence: { actionId: a.id, proposalId: a.proposalId, reason: why },
  });
}
