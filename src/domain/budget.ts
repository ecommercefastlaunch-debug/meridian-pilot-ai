import type { Db, Tx } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { bpOf, formatMoney, minorUnitDigits, UnknownCurrencyError } from "@/lib/money";

/** Basis points of a minor-unit amount: the per-change percent limit as the executor applies it (also used by the planner). */
export { bpOf };
import { activeAuthorization } from "@/cycle/authorization";
import { effectivePolicy, type EffectivePolicy } from "./policy";
import { localDate } from "./slots";

/**
 * Spend authority. A positive-spend action must take a reservation before it calls Meta.
 *
 * Correctness under concurrency:
 *   1. pg_advisory_xact_lock on (tenant, currency) serialises every reservation that could
 *      consume the same portfolio limit, so two jobs cannot both see the same headroom.
 *   2. The effective budget owner row (CBO campaign or ABO ad set) is locked FOR UPDATE.
 *   3. proposal_id is UNIQUE in budget_reservations: one proposal can hold at most one reservation.
 * Held reservations count as in-flight writes; committed ones are reflected in meta_objects.
 */

export interface ExposureLine {
  label: string;
  minor: bigint;
}

export interface ReservationRequest {
  tenantId: string;
  brandId: string;
  proposalId: string;
  adAccountId: string;
  budgetOwnerMetaId: string | null; // null for brand-new launches
  campaignMetaId?: string | null;
  currency: string;
  /** Additional daily spend this action authorises (new budget, or increase over current). */
  dailyDeltaMinor: bigint;
  accountDate: string; // account-local date
  policy: EffectivePolicy;
  /** True when the action is an experiment launch funded from the experiment allocation. */
  isExperiment?: boolean;
  /**
   * A scheduled delivery window. Exposure that cannot overlap it (other windows that end before it
   * starts or start after it ends) does not count against it; everything unbounded still does.
   */
  window?: { start: Date; end: Date } | null;
  scheduleItemId?: string | null;
  scheduleVersion?: number | null;
  /**
   * A change that also moves the budget owner's end date (a promotion). The cash ceiling is then charged for the new budget
   * through min(new end, the authorization's last day), less what the owner is already counted for while it can spend.
   */
  extension?: { nextDailyMinor: bigint; newEnd: Date } | null;
  /**
   * The budget increase the per-change limits judge, when it differs from dailyDeltaMinor: a budget change that revives an ad
   * set past its end reserves its whole new budget, but it raises the budget only by the difference.
   */
  increaseMinor?: bigint;
}

export type ReservationResult =
  | { ok: true; reservationId: string; exposure: Record<string, ExposureLine[]>; headroomMinor: bigint }
  | { ok: false; reason: string; exposure?: Record<string, ExposureLine[]> };

export class ExposureUnknownError extends Error {}

/** Daily-equivalent exposure of one budget-owning object, or null when it cannot be known. */
function dailyExposure(o: { daily_budget_minor: bigint | null; lifetime_budget_minor: bigint | null; budget_remaining_minor: bigint | null; end_time: Date | null }, now: Date): bigint | null {
  if (o.daily_budget_minor !== null) return o.daily_budget_minor;
  if (o.lifetime_budget_minor !== null) {
    if (!o.end_time || o.budget_remaining_minor === null) return null;
    const daysLeft = Math.max(1, Math.ceil((o.end_time.getTime() - now.getTime()) / 86_400_000));
    // ceil division: conservative
    return (o.budget_remaining_minor + BigInt(daysLeft) - 1n) / BigInt(daysLeft);
  }
  return null;
}

interface OwnerRow {
  id: string;
  brand_id: string;
  ad_account_meta_id: string;
  meta_id: string;
  campaign_meta_id: string | null;
  management: string;
  daily_budget_minor: bigint | null;
  lifetime_budget_minor: bigint | null;
  budget_remaining_minor: bigint | null;
  end_time: Date | null;
  start_time: Date | null;
  effective_status: string | null;
  status: string | null;
  currency: string | null;
}

/**
 * Objects that can spend: budget owners that are active, or scheduled to start, in accounts of
 * the given currency within the tenant. Includes unmanaged (imported, monitor-only) objects.
 */
async function liveOwners(tx: Db, tenantId: string, currency: string, now: Date): Promise<OwnerRow[]> {
  return tx<OwnerRow[]>`
    select o.id, o.brand_id, o.ad_account_meta_id, o.meta_id, o.campaign_meta_id, o.management, o.daily_budget_minor,
      o.lifetime_budget_minor, o.budget_remaining_minor, o.end_time, o.start_time, o.effective_status, o.status, a.currency
    from meta_objects o
    join brands b on b.id = o.brand_id
    left join lateral (select currency from meta_assets ma where ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id limit 1) a on true
    where b.tenant_id = ${tenantId} and o.is_budget_owner and coalesce(a.currency, '') = ${currency}
      and coalesce(o.status, '') = 'ACTIVE'
      and coalesce(o.effective_status, '') not in ('DELETED','ARCHIVED','DISAPPROVED','CAMPAIGN_PAUSED')
      and (o.end_time is null or o.end_time > ${now})
      -- an ad set cannot spend while its campaign is off, whatever its own status says
      and not exists (select 1 from meta_objects c where c.meta_id = o.campaign_meta_id and c.meta_id <> o.meta_id and coalesce(c.status, '') <> 'ACTIVE')`;
}

export async function reserveBudget(tx: Tx, r: ReservationRequest, at?: Date): Promise<ReservationResult> {
  const now = await clockOf(tx, at);
  try {
    minorUnitDigits(r.currency);
  } catch (e) {
    if (e instanceof UnknownCurrencyError) return { ok: false, reason: e.message };
    throw e;
  }
  if (r.dailyDeltaMinor <= 0n) return { ok: false, reason: "Reservations are only for spend increases" };

  // (1) serialise all reservations for this tenant+currency
  await tx`select pg_advisory_xact_lock(hashtextextended(${`budget:${r.tenantId}:${r.currency}`}, 0))`;
  // (2) lock the effective budget owner
  if (r.budgetOwnerMetaId) {
    const locked = await tx`select id from meta_objects where meta_id = ${r.budgetOwnerMetaId} and ad_account_meta_id = ${r.adAccountId} for update`;
    if (locked.length === 0) return { ok: false, reason: `Budget owner ${r.budgetOwnerMetaId} is not in the local mirror; sync first` };
  }

  const measured = await ledgerChecks(tx, r, now);
  if (!measured.ok) return measured;
  const { checks, exposure } = measured;

  let minHeadroom: bigint | null = null;
  for (const c of checks) {
    const headroom = c.limit - c.used;
    if (minHeadroom === null || headroom < minHeadroom) minHeadroom = headroom;
    if (c.used + r.dailyDeltaMinor > c.limit) {
      return { ok: false, reason: `${c.scope} limit: ${formatMoney(c.used, r.currency)} a day already committed + ${formatMoney(r.dailyDeltaMinor, r.currency)} new is more than the ${formatMoney(c.limit, r.currency)} daily limit`, exposure };
    }
  }

  // the authorization's hard cash ceiling, measured inside the same lock: worst case over the rest of the period
  const cash = await cashCeiling(tx, r.brandId, r.adAccountId, now);
  if (cash.blocked) return { ok: false, reason: cash.blocked, exposure };
  if (cash.ceilingMinor !== null && cash.roomMinor !== null) {
    const w = windowOf(r);
    const days = w ? remainingDays({ startTime: w.start, endTime: w.end }, now, cash.expiresAt, cash.tz) : cash.daysToExpiry;
    if (days === null) return { ok: false, reason: "The cash ceiling cannot be guaranteed: this change has no end date and the authorization has no last day", exposure };
    const need = r.extension ? await extensionNeed(tx, r, r.extension, now, cash.expiresAt, cash.tz) : overdelivered(r.dailyDeltaMinor, days);
    if (need === null) return { ok: false, reason: "The cash ceiling cannot be guaranteed: this change has no end date and the authorization has no last day", exposure };
    if (need > cash.roomMinor) return { ok: false, reason: cashCeilingReason(need, cash.roomMinor, cash.ceilingMinor, r.currency), exposure };
  }

  // (3) insert; the UNIQUE(proposal_id) makes a second reservation for the same proposal fail
  const [row] = await tx<{ id: string }[]>`
    insert into budget_reservations (brand_id, tenant_id, proposal_id, ad_account_meta_id, budget_owner_meta_id, currency, daily_delta_minor, account_date,
      window_start, window_end, schedule_item_id, schedule_version)
    values (${r.brandId}, ${r.tenantId}, ${r.proposalId}, ${r.adAccountId}, ${r.budgetOwnerMetaId}, ${r.currency}, ${r.dailyDeltaMinor}, ${r.accountDate},
      ${windowOf(r)?.start ?? null}, ${windowOf(r)?.end ?? null}, ${r.scheduleItemId ?? null}, ${r.scheduleVersion ?? null})
    on conflict do nothing returning id`;
  if (!row) return { ok: false, reason: "This proposal already holds a reservation", exposure };
  return { ok: true, reservationId: row.id, exposure, headroomMinor: (minHeadroom ?? 0n) - r.dailyDeltaMinor };
}

const windowOf = (r: { window?: { start: Date; end: Date } | null }) => r.window ?? null;

/**
 * What a change that moves an owner's end date adds to the worst case: its new budget through min(new end, last day), less what
 * the owner is already counted for (its current budget to its current end) when it can spend now. A paused or ended owner is
 * counted for nothing, so the whole new budget is charged. Null when neither the new end nor the last day bounds it.
 */
async function extensionNeed(tx: Db, r: ReservationRequest, x: { nextDailyMinor: bigint; newEnd: Date }, now: Date, expiresAt: Date | null, tz: string): Promise<bigint | null> {
  const owner = r.budgetOwnerMetaId ? (await liveOwners(tx, r.tenantId, r.currency, now)).find((o) => o.meta_id === r.budgetOwnerMetaId) ?? null : null;
  const newDays = remainingDays({ startTime: owner?.start_time ?? null, endTime: x.newEnd }, now, expiresAt, tz);
  if (newDays === null) return null;
  let counted = 0n;
  if (owner) {
    const daily = dailyExposure(owner, now) ?? 0n;
    const oldDays = remainingDays({ startTime: owner.start_time, endTime: owner.end_time }, now, expiresAt, tz) ?? 0;
    counted = overdelivered(daily, oldDays);
  }
  const need = overdelivered(x.nextDailyMinor, newDays) - counted;
  return need > 0n ? need : 0n;
}

// ---------------------------------------------------------------- the hard cash ceiling (finish-core decision 2)

/**
 * A Meta daily budget is an average: on any one day Meta may spend up to 175% of it (basis points of the daily budget).
 * The stricter of the two figures Meta documents (75% over in the v24 changelog, 25% on the budgets page); Meta's
 * weekly cap is not relied on. From documentation, not verified live. See docs/meta-capabilities.md.
 */
export const OVERDELIVERY_BP = 17_500n;

/** The most `dailyMinor` a day can spend over `days` account days, at the overdelivery allowance. */
export const overdelivered = (dailyMinor: bigint, days: number): bigint => (dailyMinor * OVERDELIVERY_BP * BigInt(days)) / 10_000n;

/** The refusal when new spend does not fit under the authorization's total limit. */
export function cashCeilingReason(needMinor: bigint, roomMinor: bigint, ceilingMinor: bigint | null, currency: string): string {
  const room = formatMoney(roomMinor > 0n ? roomMinor : 0n, currency);
  return `Cash ceiling: this could add up to ${formatMoney(needMinor, currency)}, and only ${room} of your ${ceilingMinor !== null ? `${formatMoney(ceilingMinor, currency)} ` : ""}limit is left`;
}

/** A budget owner that can still spend: its daily budget and its delivery window on Meta. */
export interface LiabilityOwner { metaId: string; dailyBudgetMinor: bigint; startTime: Date | null; endTime: Date | null }

const dayNumber = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86_400_000;

/**
 * Account-local days that can still spend: from today (or the start day, if later) through the day of
 * min(endTime, expiresAt), inclusive. 0 when that moment has passed; null when neither bound exists.
 */
export function remainingDays(o: Pick<LiabilityOwner, "startTime" | "endTime">, now: Date, expiresAt: Date | null, tz: string): number | null {
  const bounds = [o.endTime, expiresAt].filter((d): d is Date => d !== null);
  if (bounds.length === 0) return null;
  const last = bounds.reduce((a, b) => (b < a ? b : a));
  if (last <= now) return 0;
  const today = localDate(tz, now);
  const startDay = o.startTime ? localDate(tz, o.startTime) : today;
  const from = startDay > today ? startDay : today;
  const to = localDate(tz, last);
  return to < from ? 0 : dayNumber(to) - dayNumber(from) + 1;
}

/**
 * The account days a new test can be charged for, without knowing its start: a test's schedule window runs from its start to
 * the same time `testMaxDays` days later, so it touches `testMaxDays + 1` account days, never more than are left to the
 * authorization's last day. This is never less than remainingDays() of that window, which is what reserveBudget charges it at the
 * cutoff, so the noon plan never offers a test the cutoff then refuses for the cash ceiling.
 */
export function testWindowDays(testMaxDays: number, daysToExpiry: number): number {
  return Math.min(testMaxDays + 1, daysToExpiry);
}

/**
 * Worst-case liability for the rest of the authorization: spend already delivered, plus each budget owner once at 175% of its
 * daily budget for each remaining day, plus in-flight reservations at 175% to the authorization's last day.
 */
export function worstCaseLiability(i: { spentMinor: bigint; owners: LiabilityOwner[]; heldDailyMinor: bigint; now: Date; expiresAt: Date | null; tz: string }):
  { ok: true; liabilityMinor: bigint } | { ok: false; reason: string } {
  let total = i.spentMinor;
  const seen = new Set<string>();
  for (const o of i.owners) {
    if (seen.has(o.metaId)) continue;
    seen.add(o.metaId);
    const days = remainingDays(o, i.now, i.expiresAt, i.tz);
    if (days === null) return { ok: false, reason: `The cash ceiling cannot be guaranteed: ${o.metaId} has no end date and the authorization has no last day` };
    total += overdelivered(o.dailyBudgetMinor, days);
  }
  if (i.heldDailyMinor > 0n) {
    const days = remainingDays({ startTime: null, endTime: null }, i.now, i.expiresAt, i.tz);
    if (days === null) return { ok: false, reason: "The cash ceiling cannot be guaranteed: changes being sent to Meta have no end date and the authorization has no last day" };
    total += overdelivered(i.heldDailyMinor, days);
  }
  return { ok: true, liabilityMinor: total };
}

export interface CashCeiling {
  /** The authorization's total limit (the account policy version's lifetime_envelope_minor); null: none was authorized. */
  ceilingMinor: bigint | null;
  /** Worst-case liability; 0 when there is no ceiling (not measured). */
  liabilityMinor: bigint;
  /** Spend already delivered in the period by this brand's managed budget owners in the account; 0 when there is no ceiling (not measured). */
  spentMinor: bigint;
  /** ceiling - liability (negative when already over); null without a ceiling. */
  roomMinor: bigint | null;
  /** Account days from today through the authorization's last day; null when it has none. */
  daysToExpiry: number | null;
  /** Why no new spend can be guaranteed under the ceiling; null when it can, or when there is no ceiling. */
  blocked: string | null;
  /** The account's time zone the days were counted in, and the authorization's end. */
  tz: string;
  expiresAt: Date | null;
}

/**
 * The authorization's hard cash ceiling for one ad account at `now`. Counts only the account's managed budget owners (never
 * unmanaged campaigns): their spend since the authorization's first account-local day, and their worst case from today on.
 * Reads only the database; the caller decides. `ended` (Setup's display after a revoke only) is the ended authorization's
 * save time and end time: with no authorization active, the period runs from its save day through the day it ended.
 */
export async function cashCeiling(tx: Db, brandId: string, adAccountId: string, now: Date, ended?: { since: Date; endedAt: Date }): Promise<CashCeiling> {
  const policy = await effectivePolicy(tx, brandId, adAccountId, null, now);
  const rawCeiling = policy.account?.lifetime_envelope_minor ?? null;
  // no total limit was authorized: nothing to measure (reserveBudget calls this inside its lock for every reservation).
  // liabilityMinor and spentMinor are 0 here because they were not computed, not because nothing was spent.
  if (rawCeiling === null) return { ceilingMinor: null, liabilityMinor: 0n, spentMinor: 0n, roomMinor: null, daysToExpiry: null, blocked: null, tz: "UTC", expiresAt: policy.account?.expires_at ?? null };
  const ceilingMinor = BigInt(rawCeiling);
  const auth = await activeAuthorization(tx, brandId, adAccountId, now);
  const [acct] = await tx<{ currency: string | null; timezone_name: string | null; tenant_id: string }[]>`
    select ma.currency, ma.timezone_name, b.tenant_id from asset_grants g join meta_assets ma on ma.id = g.asset_id join brands b on b.id = g.brand_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${adAccountId}`;
  const tz = acct?.timezone_name ?? null;
  const expiresAt = auth?.expires_at ?? policy.account?.expires_at ?? null;
  const unknown = (why: string, spentMinor = 0n): CashCeiling => ({ ceilingMinor, liabilityMinor: spentMinor, spentMinor, roomMinor: 0n, daysToExpiry: null, blocked: `The cash ceiling cannot be guaranteed: ${why}`, tz: tz ?? "UTC", expiresAt });
  if (!acct || !tz || !acct.currency) return unknown("the ad account's currency and time zone are not known; sync it first");

  // each saved authorization is a new period: the total counts from the day it was saved (`ended`: for display only, the
  // save day of the authorization the owner ended, when none is active)
  // save day of the authorization the owner ended, when none is active; the figure then stops on the day it ended: spend
  // after that day is not "under" it. Insights are daily, so the day it ended counts whole)
  const endedOnly = !auth && ended ? ended : null;
  const periodStart = auth?.created_at ?? endedOnly?.since ?? policy.account?.created_at ?? now;
  const from = localDate(tz, new Date(periodStart));
  const today = localDate(tz, endedOnly && endedOnly.endedAt < now ? endedOnly.endedAt : now);
  // this brand's managed budget owners only, each at its own level, one figure per day whatever the attribution setting
  const [{ spent: spentRaw }] = await tx<{ spent: bigint }[]>`
    select coalesce(sum(d.spend), 0)::bigint as spent from (
      select max(i.spend_minor) as spend from insights_daily i
      where i.brand_id = ${brandId} and i.ad_account_meta_id = ${adAccountId} and i.date between ${from}::date and ${today}::date
        and (i.level, i.object_meta_id) in (
          select o.level, o.meta_id from meta_objects o
          where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.is_budget_owner and o.management = 'managed')
      group by i.level, i.object_meta_id, i.date) d`;
  const spentMinor = BigInt(spentRaw);

  const owners: LiabilityOwner[] = [];
  const mine = (await liveOwners(tx, acct.tenant_id, acct.currency, now)).filter((x) => x.brand_id === brandId && x.ad_account_meta_id === adAccountId && x.management === "managed");
  for (const o of mine) {
    const daily = dailyExposure(o, now);
    if (daily === null) return unknown(`${o.meta_id} has a lifetime budget without a known end date or remaining amount`, spentMinor);
    owners.push({ metaId: o.meta_id, dailyBudgetMinor: daily, startTime: o.start_time, endTime: o.end_time });
  }
  const [{ held }] = await tx<{ held: bigint }[]>`
    select coalesce(sum(daily_delta_minor), 0)::bigint as held from budget_reservations
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'held'`;

  const daysToExpiry = remainingDays({ startTime: null, endTime: null }, now, expiresAt, tz);
  const w = worstCaseLiability({ spentMinor, owners, heldDailyMinor: BigInt(held), now, expiresAt, tz });
  if (!w.ok) return { ...unknown("", spentMinor), daysToExpiry, blocked: w.reason };
  return { ceilingMinor, liabilityMinor: w.liabilityMinor, spentMinor, roomMinor: ceilingMinor - w.liabilityMinor, daysToExpiry, blocked: null, tz, expiresAt };
}

/** What a headroom check needs: a reservation request without the money, the proposal and the dates. */
export type HeadroomRequest = Omit<ReservationRequest, "proposalId" | "dailyDeltaMinor" | "accountDate"> & { dailyDeltaMinor?: bigint };

export interface LedgerCheck { scope: string; limit: bigint; used: bigint }

/**
 * Read-only: the same limits reserveBudget enforces (brand envelope minus reserve, experiment allocation,
 * account and campaign envelopes, portfolio), each with what is already committed. Takes no lock and
 * writes nothing; a later reservation still decides. Used to re-price a plan before it runs.
 */
export async function budgetHeadroom(tx: Db, r: HeadroomRequest, at?: Date): Promise<{ ok: true; checks: LedgerCheck[] } | { ok: false; reason: string }> {
  const now = await clockOf(tx, at);
  try {
    minorUnitDigits(r.currency);
  } catch (e) {
    if (e instanceof UnknownCurrencyError) return { ok: false, reason: e.message };
    throw e;
  }
  const m = await ledgerChecks(tx, r, now);
  return m.ok ? { ok: true, checks: m.checks } : { ok: false, reason: m.reason };
}

async function ledgerChecks(tx: Db, r: HeadroomRequest, now: Date): Promise<{ ok: true; checks: LedgerCheck[]; exposure: Record<string, ExposureLine[]> } | { ok: false; reason: string; exposure?: Record<string, ExposureLine[]> }> {
  const p = r.policy;
  const brandEnvelope = p.brand?.daily_envelope_minor ?? null;
  if (brandEnvelope === null) return { ok: false, reason: "No brand daily envelope: blank limits never grant spend authority" };
  if (p.brand?.currency !== r.currency) return { ok: false, reason: `Brand envelope is in ${p.brand?.currency ?? "no currency"}; action is in ${r.currency}. Mixed currencies are blocked without a dated FX rate.` };
  if (p.account && p.account.daily_envelope_minor !== null && p.account.currency !== r.currency) return { ok: false, reason: "Account envelope currency differs from account currency" };

  // per-change caps
  if (r.budgetOwnerMetaId && !r.isExperiment && r.dailyDeltaMinor !== undefined) {
    const [cur] = await tx<{ daily_budget_minor: bigint | null }[]>`select daily_budget_minor from meta_objects where meta_id = ${r.budgetOwnerMetaId}`;
    const base = cur?.daily_budget_minor ?? 0n;
    const capAbs = p.brand?.max_increase_minor ?? null;
    const capPct = p.brand?.max_increase_pct_bp ?? null;
    if (capAbs === null && capPct === null) return { ok: false, reason: "No increase limit set: blank limits never grant spend authority" };
    const increase = r.increaseMinor ?? r.dailyDeltaMinor;
    if (capAbs !== null && increase > capAbs) return { ok: false, reason: `Increase exceeds the absolute per-change limit` };
    if (capPct !== null && base > 0n && increase > bpOf(base, capPct)) return { ok: false, reason: `Increase exceeds the ${capPct / 100}% per-change limit` };
  }

  const w = r.window ?? null;
  const overlaps = (start: Date | null, end: Date | null) => !w || ((start === null || start < w.end) && (end === null || end > w.start));
  const owners = (await liveOwners(tx, r.tenantId, r.currency, now)).filter((o) => overlaps(o.start_time, o.end_time));
  for (const o of owners) {
    if (dailyExposure(o, now) === null && (o.ad_account_meta_id === r.adAccountId || o.brand_id === r.brandId)) {
      return { ok: false, reason: `Shared exposure unknown: ${o.meta_id} has a lifetime budget without a known end date or remaining amount. Increases are blocked until it is known.` };
    }
  }
  const held = (
    await tx<{ brand_id: string; ad_account_meta_id: string; budget_owner_meta_id: string | null; daily_delta_minor: bigint; window_start: Date | null; window_end: Date | null; schedule_item_id: string | null }[]>`
    select br.brand_id, br.ad_account_meta_id, br.budget_owner_meta_id, br.daily_delta_minor, br.window_start, br.window_end, br.schedule_item_id from budget_reservations br
    where br.tenant_id = ${r.tenantId} and br.currency = ${r.currency} and br.status = 'held'`
  ).filter((h) => overlaps(h.window_start, h.window_end));

  const sum = (rows: Array<{ minor: bigint }>) => rows.reduce((a, b) => a + b.minor, 0n);
  const ownersAs = (filter: (o: OwnerRow) => boolean, label: (o: OwnerRow) => string) =>
    owners.filter(filter).map((o) => ({ label: label(o), minor: dailyExposure(o, now) ?? 0n }));
  const heldAs = (filter: (h: (typeof held)[number]) => boolean) => held.filter(filter).map((h) => ({ label: `in-flight write ${h.budget_owner_meta_id ?? "new launch"}`, minor: h.daily_delta_minor }));

  const exposure: Record<string, ExposureLine[]> = {};
  const checks: Array<{ scope: string; limit: bigint; lines: ExposureLine[] }> = [];

  // brand: everything the brand's managed objects can spend + in-flight, against envelope minus reserve
  exposure.brand = [
    ...ownersAs((o) => o.brand_id === r.brandId && o.management === "managed", (o) => `managed ${o.meta_id}`),
    ...heldAs((h) => h.brand_id === r.brandId),
  ];
  checks.push({ scope: "brand", limit: brandEnvelope - (p.brand?.reserve_minor ?? 0n), lines: exposure.brand });

  if (r.isExperiment && p.brand?.experiment_allocation_minor !== null && p.brand?.experiment_allocation_minor !== undefined) {
    const [exp] = await tx<{ total: bigint }[]>`
      select coalesce(sum(e.budget_minor / greatest(e.duration_days, 1)), 0)::bigint as total from experiments e
      where e.brand_id = ${r.brandId} and e.status in ('launching','running') and e.currency = ${r.currency}`;
    // scheduled test ad sets count against the same allocation while their windows overlap this one
    const sched = await tx<{ minor: bigint }[]>`
      select coalesce(sum(m), 0)::bigint as minor from (
        -- ads launched from one folder share one ad set budget: count each ad set once
        select distinct on (coalesce(adset_meta_id, id::text)) daily_budget_minor as m from schedule_items
        where brand_id = ${r.brandId} and currency = ${r.currency} and status in ('meta_scheduled','eligible','delivering')
          and (${r.scheduleItemId ?? null}::uuid is null or id <> ${r.scheduleItemId ?? null}::uuid)
          and (${w?.end ?? null}::timestamptz is null or slot_start < ${w?.end ?? null}::timestamptz)
          and (${w?.start ?? null}::timestamptz is null or slot_end > ${w?.start ?? null}::timestamptz)
        order by coalesce(adset_meta_id, id::text), daily_budget_minor desc) x`;
    const schedHeld = held.filter((h) => h.brand_id === r.brandId && h.schedule_item_id && h.schedule_item_id !== r.scheduleItemId).reduce((a, h) => a + h.daily_delta_minor, 0n);
    exposure.experiments = [
      { label: "running experiments (daily share)", minor: exp.total },
      { label: "scheduled tests overlapping this window", minor: sched[0].minor },
      { label: "scheduled tests being sent to Meta", minor: schedHeld },
    ];
    checks.push({ scope: "experiment allocation", limit: p.brand.experiment_allocation_minor, lines: exposure.experiments });
  }

  // account: all known spend in the account, managed or not, if the account has its own envelope
  exposure.account = [
    ...ownersAs((o) => o.ad_account_meta_id === r.adAccountId, (o) => `${o.management === "managed" ? "managed" : "unmanaged"} ${o.meta_id}`),
    ...heldAs((h) => h.ad_account_meta_id === r.adAccountId),
  ];
  if (p.account?.daily_envelope_minor !== null && p.account?.daily_envelope_minor !== undefined) {
    checks.push({ scope: "account", limit: p.account.daily_envelope_minor - p.account.reserve_minor, lines: exposure.account });
  }

  // campaign allocation
  if (p.campaign?.daily_envelope_minor !== null && p.campaign?.daily_envelope_minor !== undefined && r.campaignMetaId) {
    exposure.campaign = [
      ...ownersAs((o) => o.campaign_meta_id === r.campaignMetaId, (o) => `object ${o.meta_id}`),
      ...heldAs((h) => h.budget_owner_meta_id === r.budgetOwnerMetaId),
    ];
    checks.push({ scope: "campaign", limit: p.campaign.daily_envelope_minor, lines: exposure.campaign });
  }

  // portfolio: every known budget in this currency across the tenant
  const [portfolio] = await tx<{ daily_limit_minor: bigint }[]>`select daily_limit_minor from portfolio_limits where tenant_id = ${r.tenantId} and currency = ${r.currency}`;
  exposure.portfolio = [...ownersAs(() => true, (o) => `${o.ad_account_meta_id} ${o.meta_id}`), ...heldAs(() => true)];
  if (!portfolio) return { ok: false, reason: `No portfolio daily limit for ${r.currency}: blank limits never grant spend authority`, exposure };
  checks.push({ scope: "portfolio", limit: portfolio.daily_limit_minor, lines: exposure.portfolio });

  return { ok: true, checks: checks.map((c) => ({ scope: c.scope, limit: c.limit, used: sum(c.lines) })), exposure };
}

export async function settleReservation(db: Db, proposalId: string, outcome: "committed" | "released"): Promise<void> {
  await db`update budget_reservations set status = ${outcome}, settled_at = ${await clockOf(db)} where proposal_id = ${proposalId} and status = 'held'`;
}
