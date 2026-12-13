import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { reconcile } from "@/domain/creative";
import { CurrencyError, currentEconomics, thresholds, type Thresholds } from "@/autopilot/economics";
import { getSettings } from "@/autopilot/settings";
import { perDay, when } from "@/ui/cycle/labels";
import { manilaDate } from "./clock";
import { readDaySheet, roomLeft } from "./records";

/**
 * One reader for the owner's figures (D14-D17). Home, Autopilot, the chat and the morning summary take their numbers from here,
 * so they cannot disagree. It reads stored rows only (never Meta), changes nothing, and nothing that decides what runs reads it.
 *
 * Money is integer minor units; a ratio is worked out from the integers at the last step. A figure whose inputs are missing is
 * null with its reason, never 0. Every query is brand-scoped and limited to the accounts asked for, so it runs in the pages' role.
 *
 * Two profit lines, never mixed (D15): the estimate (purchases x contribution per order before ads - ad spend, summed per ad set
 * by that ad set's own offer, D16) and verified net profit (order records, healthy payment tracking and real costs, counted once
 * per currency for the brand, never per account or campaign).
 */

export const EST_LABEL = "Est. profit after ads";
export const EST_NOTE = "Estimate. Not verified profit.";
export const PROFIT_UNVERIFIED = "Profit unverified: enter this offer's real costs";
/** No offer is tied to these ads (chosen here: the brief gives no sentence for it). */
export const NO_OFFER = "Profit unverified: no offer is chosen for these ads";
export const VERIFIED_LABEL = "Verified net profit";
export const NEEDS_ORDERS = "Needs your order records";
/** Order records are in, but payment tracking is not healthy (chosen here). */
export const NEEDS_TRACKING = "Needs healthy payment tracking";
/** Some order records carry no currency, so the total is not complete (chosen here). */
export const ORDERS_NO_CURRENCY = "Some order records have no currency";
export const needsCosts = (offer: string) => `Needs costs for ${untrustedText(offer, 60) || "this offer"}`;
export const matchedLine = (m: number, t: number) => `${m} of ${t} orders matched to an ad`;
export const MULTI_OFFER = "Not shown for accounts with more than one offer";
export const untiedLine = (n: number) => `${n} purchases are not tied to an offer, so they are left out`;
/** No insights for the window (chosen here). */
export const NO_DATA = "No figures from Meta for these dates yet";
export const LAST_CHANGE_US = "Ads Pilot";
export const LAST_CHANGE_YOU = "You";

/** "Meta, synced 6:02 PM" (today), "Meta, synced yesterday 6:02 PM", "Meta, synced Dec 9, 6:02 PM"; Manila time. */
export const syncedLine = (syncedAt: Date, now: Date) => `Meta, synced ${when(syncedAt, manilaDate(now))}`;

export interface Window { from: string; to: string }
export type EstProfit =
  /** basis "targets": the offer has targets but no real costs, so there is no figure (minor null): show PROFIT_UNVERIFIED. */
  | { kind: "estimate"; minor: bigint; basis: "verified" }
  | { kind: "estimate"; minor: null; basis: "targets" }
  | { kind: "missing"; text: string };
export interface LastChange { at: Date; by: typeof LAST_CHANGE_US | typeof LAST_CHANGE_YOU; text: string }
export interface OwnerNumbers {
  accountId: string; currency: string; window: Window;
  /** Days of the window Meta reported; 0 means no figures (`noData` says why). */
  days: number; noData: string | null;
  spendMinor: bigint | null; purchases: number | null; valueMinor: bigint | null; cppMinor: bigint | null; roas: number | null;
  est: EstProfit; untiedPurchases: number; offers: number;
  lastChange: LastChange | null; roomLeftMinor: bigint | null;
  tonight: { deltaMinor: bigint; actions: number; vetoUntil: Date | null; heldMinor: bigint } | null;
  source: string;
}
export interface VerifiedProfit { currency: string; minor: bigint | null; matched: { matched: number; total: number } | null; needs: string | null }

// ------------------------------------------------------------------------------------------ accounts and offers

interface Account { id: string; currency: string | null; connection: string; verification: string }

async function accountsOf(tx: Db, brandId: string, accountIds: string[] | null): Promise<Account[]> {
  const rows = await tx<{ meta_id: string; currency: string | null; status: string; verification_status: string }[]>`
    select g.meta_id, ma.currency, mc.status, g.verification_status from asset_grants g join meta_assets ma on ma.id = g.asset_id join meta_connections mc on mc.id = ma.connection_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' ${accountIds ? tx`and g.meta_id = any(${accountIds})` : tx``} order by g.meta_id`;
  return rows.map((r) => ({ id: r.meta_id, currency: r.currency, connection: r.status, verification: r.verification_status }));
}

/**
 * Which offer each ad set of the account sells: its discovery test's offer, else its launch batch's offer. With exactly one offer
 * chosen in the brand's settings for this account and no ad set tied to another, every ad set sells that one (`single`).
 */
async function offerMap(tx: Db, brandId: string, accountId: string): Promise<{ byAdset: Map<string, string>; single: string | null; offers: string[] }> {
  const s = await getSettings(tx, brandId);
  const tests = await tx<{ adset_meta_id: string; offer_id: string }[]>`
    select distinct on (adset_meta_id) adset_meta_id, offer_id from discovery_tests
    where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and adset_meta_id is not null and offer_id is not null order by adset_meta_id, created_at desc, id`;
  const launches = await tx<{ adset_meta_id: string; offer_id: string }[]>`
    select distinct on (si.adset_meta_id) si.adset_meta_id, b.offer_id from schedule_items si join schedule_batches b on b.id = si.batch_id
      join meta_objects o on o.brand_id = b.brand_id and o.meta_id = si.adset_meta_id and o.ad_account_meta_id = ${accountId}
    where b.brand_id = ${brandId} and si.adset_meta_id is not null and b.offer_id is not null order by si.adset_meta_id, b.created_at desc`;
  const byAdset = new Map<string, string>();
  for (const r of launches) byAdset.set(r.adset_meta_id, r.offer_id);
  for (const r of tests) byAdset.set(r.adset_meta_id, r.offer_id);
  const chosen = s.accountIds.includes(accountId) && s.offerIds.length === 1 ? s.offerIds[0] : null;
  const mapped = new Set(byAdset.values());
  const single = chosen && [...mapped].every((o) => o === chosen) ? chosen : null;
  const offers = [...new Set([...mapped, ...(chosen ? [chosen] : [])])];
  return { byAdset, single, offers };
}

async function offerThresholdsOf(tx: Db, offerId: string, currency: string): Promise<Thresholds | null> {
  try { return thresholds(await currentEconomics(tx, offerId), currency); } catch (e) {
    if (e instanceof CurrencyError) return null;
    throw e;
  }
}

/** The thresholds of the offer this ad set sells (D16), or null when it is tied to none or its economics are in another currency. */
export async function adsetThresholds(tx: Db, brandId: string, accountId: string, adsetMetaId: string, currency: string): Promise<Thresholds | null> {
  const m = await offerMap(tx, brandId, accountId);
  const offer = m.single ?? m.byAdset.get(adsetMetaId) ?? null;
  return offer ? offerThresholdsOf(tx, offer, currency) : null;
}

// ------------------------------------------------------------------------------------------ the window

interface Totals { days: number; spendMinor: bigint; purchases: number; valueMinor: bigint; adsets: Map<string, { spendMinor: bigint; purchases: number }> }

/** Per day the account-level row when Meta gave one, else the ad sets added up; ad set purchases kept apart for the estimate. */
async function windowTotals(tx: Db, brandId: string, accountId: string, goalEvent: string, w: Window): Promise<Totals> {
  const action = EVENT_ACTION_TYPE[goalEvent.toLowerCase()] ?? "purchase";
  const rows = await tx<{ date: string; level: string; object_meta_id: string; spend: bigint | null; purchases: string | null; value: string | null }[]>`
    select date::text as date, level, object_meta_id, sum(spend_minor)::bigint as spend, sum(coalesce((actions->>${action})::numeric, 0))::text as purchases,
      sum(coalesce((action_values->>${action})::numeric, 0))::text as value
    from insights_daily where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and level in ('account', 'adset') and date between ${w.from}::date and ${w.to}::date
    group by date, level, object_meta_id`;
  const dates = [...new Set(rows.map((r) => r.date))];
  let spend = 0n; let purchases = 0; let value = 0;
  for (const d of dates) {
    const acct = rows.filter((r) => r.date === d && r.level === "account");
    const use = acct.length ? acct : rows.filter((r) => r.date === d && r.level === "adset");
    for (const r of use) { spend += BigInt(r.spend ?? 0); purchases += Number(r.purchases ?? 0); value += Number(r.value ?? 0); }
  }
  const adsets = new Map<string, { spendMinor: bigint; purchases: number }>();
  for (const r of rows.filter((x) => x.level === "adset")) {
    const t = adsets.get(r.object_meta_id) ?? { spendMinor: 0n, purchases: 0 };
    t.spendMinor += BigInt(r.spend ?? 0);
    t.purchases += Number(r.purchases ?? 0);
    adsets.set(r.object_meta_id, t);
  }
  return { days: dates.length, spendMinor: spend, purchases, valueMinor: BigInt(Math.round(value)), adsets };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The estimate (D15, D16) and the purchases left out of it. */
async function estimate(tx: Db, t: Totals, m: Awaited<ReturnType<typeof offerMap>>, currency: string): Promise<{ est: EstProfit; untied: number }> {
  // purchases per offer: one offer takes them all; otherwise only ad sets tied to an offer count
  const perOffer = new Map<string, number>();
  let tied = 0;
  if (m.single) {
    perOffer.set(m.single, t.purchases);
    tied = t.purchases;
  } else {
    for (const [adset, a] of t.adsets) {
      const o = m.byAdset.get(adset);
      if (!o) continue;
      perOffer.set(o, (perOffer.get(o) ?? 0) + a.purchases);
      tied += a.purchases;
    }
  }
  const untied = Math.max(0, t.purchases - tied);
  if (perOffer.size === 0) return { est: { kind: "missing", text: NO_OFFER }, untied };
  let contribution = 0n;
  let targets = false;
  for (const [offer, n] of perOffer) {
    const th = await offerThresholdsOf(tx, offer, currency);
    if (!th || th.basis === "missing") return { est: { kind: "missing", text: PROFIT_UNVERIFIED }, untied };
    if (th.basis === "targets" || th.contributionBeforeAdsMinor === null) { targets = true; continue; }
    contribution += BigInt(n) * th.contributionBeforeAdsMinor;
  }
  if (targets) return { est: { kind: "estimate", minor: null, basis: "targets" }, untied };
  // the whole account's spend stays in, untied ad sets' too: the estimate can only be lower than the truth (D16)
  return { est: { kind: "estimate", minor: contribution - t.spendMinor, basis: "verified" }, untied };
}

// ------------------------------------------------------------------------------------------ last change, source

const minorOf = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;
const KIND_WORDS: Record<string, string> = { pause: "Paused", resume: "Resumed", stop_test: "Stopped a test", launch_test: "Started a test", reverse: "Reversed an increase" };

/** The latest change that ran (Ads Pilot) or the latest edit made outside Ads Pilot on a managed object (You), whichever is later. */
async function lastChange(tx: Db, brandId: string, accountId: string, currency: string, now: Date): Promise<LastChange | null> {
  const [ours] = await tx<{ created_at: Date; kind: string; new_value: Record<string, unknown> | null }[]>`
    select created_at, kind, new_value from autopilot_decisions
    where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and starts_with(key, 'cycle:') and status = 'executed' and created_at <= ${now}
    order by created_at desc, id desc limit 1`;
  // a snapshot that found an outside edit sets the 7-day hold from the application clock: the edit was seen 7 days before it ends
  const [theirs] = await tx<{ seen: Date; daily_budget_minor: bigint | null; status: string | null }[]>`
    select manual_override_until - interval '7 days' as seen, daily_budget_minor, status from meta_objects
    where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and management = 'managed' and manual_override_until is not null
      and manual_override_until - interval '7 days' <= ${now}
    order by manual_override_until desc limit 1`;
  const a: LastChange | null = ours ? (() => {
    const budget = minorOf(ours.new_value?.dailyBudgetMinor);
    const text = budget !== null ? (ours.kind === "launch_test" ? `New test at ${perDay(budget, currency)}` : perDay(budget, currency)) : KIND_WORDS[ours.kind] ?? "Changed";
    return { at: new Date(ours.created_at), by: LAST_CHANGE_US, text };
  })() : null;
  const b: LastChange | null = theirs ? {
    at: new Date(theirs.seen), by: LAST_CHANGE_YOU,
    text: theirs.status === "PAUSED" ? "Paused" : theirs.daily_budget_minor !== null ? perDay(BigInt(theirs.daily_budget_minor), currency) : "Changed",
  } : null;
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

/**
 * Where the figures come from and when they were last read, Manila time: "Meta, synced 6:02 PM". With several accounts the OLDEST
 * last successful insights sync is named, so a stale account is never hidden. An account whose access was lost says so; one never
 * synced says "Meta: not synced yet".
 */
export async function sourceLine(tx: Db, brandId: string, accountIds: string[], now: Date): Promise<string> {
  const accounts = await accountsOf(tx, brandId, accountIds);
  if (accounts.length === 0) return "Meta: not connected";
  const syncs = await tx<{ ad_account_meta_id: string; last_success_at: Date | null }[]>`
    select ad_account_meta_id, last_success_at from sync_state where brand_id = ${brandId} and kind = 'insights' and ad_account_meta_id = any(${accounts.map((a) => a.id)})`;
  const times = accounts.map((a) => syncs.find((s) => s.ad_account_meta_id === a.id)?.last_success_at ?? null);
  const oldest = times.some((t) => t === null) ? null : new Date(Math.min(...times.map((t) => new Date(t!).getTime())));
  const lost = accounts.some((a) => a.connection !== "active" || a.verification === "failed");
  if (lost) return oldest ? `Meta: needs reconnecting (last synced ${when(oldest, manilaDate(now))})` : "Meta: needs reconnecting";
  return oldest ? syncedLine(oldest, now) : "Meta: not synced yet";
}

// ------------------------------------------------------------------------------------------ the reader

/** The owner's figures for one ad account and a window of its reporting dates (inclusive). Throws when the account is not the brand's. */
export async function ownerNumbers(tx: Db, brandId: string, adAccountId: string, window: Window, now: Date): Promise<OwnerNumbers> {
  const [acct] = await accountsOf(tx, brandId, [adAccountId]);
  if (!acct) throw new Error("This ad account is not connected to this brand");
  const currency = acct.currency ?? "";
  const s = await getSettings(tx, brandId);
  const t = await windowTotals(tx, brandId, adAccountId, s.goalEvent, window);
  const m = await offerMap(tx, brandId, adAccountId);
  const has = t.days > 0 && currency !== "";
  const { est, untied } = has ? await estimate(tx, t, m, currency) : { est: { kind: "missing", text: NO_DATA } as EstProfit, untied: 0 };

  const sheet = await readDaySheet(tx, brandId, manilaDate(now));
  const day = sheet?.accounts.find((a) => a.accountId === adAccountId) ?? null;
  return {
    accountId: adAccountId, currency, window, days: t.days, noData: has ? null : NO_DATA,
    spendMinor: has ? t.spendMinor : null, purchases: has ? t.purchases : null, valueMinor: has ? t.valueMinor : null,
    cppMinor: has && t.purchases > 0 ? t.spendMinor / BigInt(t.purchases) : null,
    roas: has && t.spendMinor > 0n ? round2(Number(t.valueMinor) / Number(t.spendMinor)) : null,
    est, untiedPurchases: untied, offers: m.offers.length,
    lastChange: currency ? await lastChange(tx, brandId, adAccountId, currency, now) : null,
    roomLeftMinor: currency ? await roomLeft(tx, brandId, adAccountId, currency) : null,
    tonight: day ? { deltaMinor: BigInt(day.tonightDeltaMinor), actions: day.tonightActions, vetoUntil: day.vetoUntil ? new Date(day.vetoUntil) : null, heldMinor: BigInt(day.heldMinor) } : null,
    source: await sourceLine(tx, brandId, [adAccountId], now),
  };
}

/**
 * Verified net profit, once per currency for the brand (never per account or campaign; unmatched orders are not spread over
 * campaigns): order revenue - refunds - payment fees - cost per sale - ad spend, from the signed order import (`reconcile`).
 * Shown only when the window has order records, payment tracking is healthy and the offer's costs are real; otherwise `needs`
 * names what is missing. An account with more than one offer (or a currency whose accounts sell different offers) is not shown.
 */
export async function verifiedProfit(tx: Db, brandId: string, window: Window, _now: Date): Promise<VerifiedProfit[]> {
  const s = await getSettings(tx, brandId);
  const accounts = (await accountsOf(tx, brandId, null)).filter((a): a is Account & { currency: string } => !!a.currency);
  const currencies = [...new Set(accounts.map((a) => a.currency))].sort();
  const out: VerifiedProfit[] = [];
  for (const currency of currencies) {
    const inCurrency = accounts.filter((a) => a.currency === currency);
    let multi = false;
    const offers = new Set<string>();
    let spend = 0n;
    for (const a of inCurrency) {
      const m = await offerMap(tx, brandId, a.id);
      if (m.offers.length > 1) multi = true;
      for (const o of m.offers) offers.add(o);
      const t = await windowTotals(tx, brandId, a.id, s.goalEvent, window);
      spend += t.spendMinor;
    }
    if (multi || offers.size > 1) { out.push({ currency, minor: null, matched: null, needs: MULTI_OFFER }); continue; }
    const offerId = [...offers][0] ?? null;
    const r = (await reconcile(tx, brandId, offerId, window.from, window.to)).find((x) => x.currency === currency);
    const matched = r && r.crmSales > 0 ? { matched: r.matchedToAd, total: r.crmSales } : null;
    const need = async (): Promise<string | null> => {
      if (!offerId) return NO_OFFER;
      if (!r || r.crmSales === 0) return NEEDS_ORDERS;
      const econ = await currentEconomics(tx, offerId);
      if (!econ?.costsKnown || r.feesMinor === null || r.variableCostMinor === null) {
        const [o] = await tx<{ name: string }[]>`select name from offers where id = ${offerId} and brand_id = ${brandId}`;
        return needsCosts(o?.name ?? "this offer");
      }
      if (r.tracking !== "healthy") return NEEDS_TRACKING;
      if (r.missing.length > 0) return ORDERS_NO_CURRENCY;
      return null;
    };
    const needs = await need();
    // the ad spend is the reader's own (account rows, else the ad sets), so it matches every other surface
    const minor = needs === null && r ? r.crmRevenueMinor - r.refundsMinor - r.feesMinor! - r.variableCostMinor! - spend : null;
    out.push({ currency, minor, matched, needs });
  }
  return out;
}
