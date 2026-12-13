import type { Db, Tx } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { bpOf, formatMoney, minorUnitDigits, UnknownCurrencyError } from "@/lib/money";
import type { EffectivePolicy } from "./policy";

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
    if (capAbs !== null && r.dailyDeltaMinor > capAbs) return { ok: false, reason: `Increase exceeds the absolute per-change limit` };
    if (capPct !== null && base > 0n && r.dailyDeltaMinor > bpOf(base, capPct)) return { ok: false, reason: `Increase exceeds the ${capPct / 100}% per-change limit` };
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
