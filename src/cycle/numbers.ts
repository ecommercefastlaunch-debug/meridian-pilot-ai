import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { reconcile } from "@/domain/creative";
import { OUTSIDE_EDIT_HOLD_DAYS } from "@/domain/objects";
import { CurrencyError, currentEconomics, thresholds, type Thresholds } from "@/autopilot/economics";
import { getSettings } from "@/autopilot/settings";
import { amount, perDay, shortDate, when } from "./format";
import { SETTLE_MS } from "./outside-edits";
import { activityUse } from "@/domain/activity";
import { manilaDate } from "./clock";
import { daysOf, localMidnight, uncoveredDays } from "./increases";
import { localDate, addDaysLocal } from "@/domain/slots";
import { roomLeftWhy, tonight as tonightOf } from "./records";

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
/** "Dec 1 to Dec 11"; one day: "Dec 11" (the app's date wording). */
export const dateRange = (w: Window) => w.from === w.to ? shortDate(w.from) : `${shortDate(w.from)} to ${shortDate(w.to)}`;
/** "Verified net profit, Dec 1 to Dec 11": the figure is for these final days only. */
export const verifiedLabel = (covered: Window) => `${VERIFIED_LABEL}, ${dateRange(covered)}`;
/** "Est. profit after ads, Dec 1 to Dec 13": the estimate is for the whole selected window. */
export const estLabel = (w: Window) => `${EST_LABEL}, ${dateRange(w)}`;
/**
 * The line under a verified figure whose window runs past its final days: "Dec 12 to Dec 13 are not final yet" (one day: "Dec 13
 * is not final yet"). When a final day follows the gap, the left-out dates and the ones not final are both named:
 * "Dec 8 to Dec 9 are left out: Dec 8 is not final yet".
 */
export function notFinalLine(rest: Window, notFinalDays: string[]): string {
  const d = [...new Set(notFinalDays)].sort();
  const verb = (n: number) => (n === 1 ? "is" : "are");
  const restDays = daysOf(rest.from, rest.to);
  if (restDays.every((x) => d.includes(x))) return `${dateRange(rest)} ${verb(restDays.length)} not final yet`;
  return `${dateRange(rest)} ${verb(restDays.length)} left out: ${dayList(d)} ${verb(d.length)} not final yet`;
}

/**
 * Days named truthfully, Manila style: each run of consecutive days as one range, single days alone, in order:
 * "Dec 8, Dec 10, Dec 12 to Dec 13" (never "Dec 8 to Dec 13" when Dec 9 and Dec 11 are fine).
 */
export function dayList(days: string[]): string {
  const d = [...new Set(days)].sort();
  const runs: Array<[string, string]> = [];
  for (const x of d) {
    const last = runs[runs.length - 1];
    if (last && addDaysLocal(last[1], 1) === x) last[1] = x;
    else runs.push([x, x]);
  }
  return runs.map(([from, to]) => dateRange({ from, to })).join(", ");
}
export const NEEDS_ORDERS = "Needs your order records";
/** Order records are in, but payment tracking is not healthy (chosen here). */
export const NEEDS_TRACKING = "Needs healthy payment tracking";
/** Some order records carry no currency, so the total is not complete (chosen here). */
export const ORDERS_NO_CURRENCY = "Some order records have no currency";
export const needsCosts = (offer: string) => `Needs costs for ${untrustedText(offer, 60) || "this offer"}`;
/** Setup's "costs are real" box is not ticked (or nothing is entered there): names that place, as the screen labels it. */
export const needsRealCosts = (offer: string) => `${needsCosts(offer)}: tick "These costs are real (any may be zero)" under "What an order is worth" in Autopilot's Setup`;
/** Settings' payment fees and cost per sale are not entered for the offer: names that page, as the menu labels it. */
export const needsCostEntries = (offer: string) => `${needsCosts(offer)}: enter its payment fees and cost per sale in Settings, "Costs and margin"`;
/** A window day whose ad spend is not final yet (or was never read): the dates, Manila style, runs of days as ranges (`dayList`). */
export function needsSpend(days: string[]): string {
  return `Needs complete ad spend for ${dayList(days)}`;
}
/** The labels of the counted event and its cost (M4): "Purchases" only for purchases; another event is named. */
export function countLabels(event: string): { count: string; cost: string; none: string } {
  const e = event.toLowerCase();
  if (e === "purchase") return { count: "Purchases", cost: "Cost per purchase", none: "No purchases yet" };
  if (e === "lead") return { count: "Leads", cost: "Cost per lead", none: "No leads yet" };
  if (e === "registration") return { count: "Registrations", cost: "Cost per registration", none: "No registrations yet" };
  const words = e.replace(/_/g, " ");
  return { count: `Results (${words})`, cost: `Cost per result (${words})`, none: "No results yet" };
}

/** The accounts of one currency keep their days in different time zones, so orders cannot be cut to the same days. */
export const NEEDS_ONE_TZ = "Needs accounts in one time zone";
/**
 * I3: the orders carry no ad account, so with ad spend in a second currency in the same days nobody can tell which spend earned
 * them (chosen here, word for word).
 */
export const oneCurrency = (currencies: string[]) =>
  `Needs ad spend in one currency: this brand's accounts report in ${currencies.slice(0, -1).join(", ")} and ${currencies[currencies.length - 1]}`;
/** An account's time zone is not known (Meta has not given it yet), so its days cannot be cut. */
export const NEEDS_TZ = "Needs this account's time zone from Meta; refresh the account";
/** The offer's values are in another currency than the account's figures: no conversion is assumed. */
export const currencyMismatch = (offerCurrency: string, accountCurrency: string) =>
  `This offer's values are in ${offerCurrency}; this account reports in ${accountCurrency}, so profit is not shown`;
/** ROAS as screens and the summary print it: two decimals (the reader keeps the exact ratio). */
export const roasShown = (roas: number) => Math.round(roas * 100) / 100;
/** Only part of the window's days have final figures: shown with the plain figures so a partial window is never read as a full one. */
export const partialLine = (covered: number, total: number) => `Complete for ${covered} of ${total} days`;
export const matchedLine = (m: number, t: number) => `${m} of ${t} orders matched to an ad`;
export const MULTI_OFFER = "Not shown for accounts with more than one offer";
export const untiedLine = (n: number) => `${n} purchases are not tied to an offer, so they are left out`;
/** One of the event, in the words `countLabels` uses: "purchase", "lead", "registration" or "result (<event>)". */
function countOne(event: string): string {
  const e = event.toLowerCase();
  return ["purchase", "lead", "registration"].includes(e) ? e : `result (${e.replace(/_/g, " ")})`;
}
/**
 * Beside the estimate when the counted event is not the goal event: what the estimate (and ROAS) is computed from (I-3).
 * "(from 1 purchase)" for one, "(from N purchases)" otherwise (M-5).
 */
export const estFromLine = (n: number, goalEvent: string) => `(from ${n} ${n === 1 ? countOne(goalEvent) : countLabels(goalEvent).count.toLowerCase()})`;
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
/**
 * `noticed`: the change was found by comparing snapshots (M8), so only THAT the object was changed and WHEN it was noticed are
 * known (`at` is when it was noticed); never its current budget as if that were the change.
 */
export interface LastChange { at: Date; by: typeof LAST_CHANGE_US | typeof LAST_CHANGE_YOU; text: string; noticed?: true }
/** The words of a change found only by comparing snapshots. */
export const CHANGED_OUTSIDE = "Changed";
export interface OwnerNumbers {
  accountId: string; currency: string; window: Window;
  /** The event `purchases` counts (lower case; "purchase" unless the caller or the settings name another): `countLabels` names it. */
  event: string;
  /** Days of the window Meta reported; 0 means no figures (`noData` says why). */
  days: number; noData: string | null;
  /** Days of the window whose figures are final by the coverage rule, of all its days; `partial` says so when fewer. */
  coveredDays: number; totalDays: number; partial: string | null;
  spendMinor: bigint | null; purchases: number | null;
  /** The value and ROAS always come from the goal event (purchases), whatever `event` counts, so ROAS means the same everywhere (I-3). */
  valueMinor: bigint | null; cppMinor: bigint | null; roas: number | null;
  est: EstProfit;
  /** "(from N purchases)" when the counted event is not the goal event (the estimate is computed from the goal event); else null. */
  estFrom: string | null;
  untiedPurchases: number; offers: number;
  lastChange: LastChange | null; roomLeftMinor: bigint | null;
  /** Why the room left is not given (null when it is). */
  roomLeftReason: string | null;
  tonight: { deltaMinor: bigint; actions: number; vetoUntil: Date | null; heldMinor: bigint } | null;
  source: string;
}
/**
 * `covered`: the dates the figure counts (the final part of the window: the longest run of final days from its start), null when
 * there is no figure. `label`: "Verified net profit, Dec 1 to Dec 11" with a figure, else VERIFIED_LABEL. `notFinal`: the line under
 * it when the window runs past the covered dates ("Dec 12 to Dec 13 are not final yet"), else null.
 */
export interface VerifiedProfit {
  currency: string; minor: bigint | null; matched: { matched: number; total: number } | null; needs: string | null;
  covered: Window | null; label: string; notFinal: string | null;
}

// ------------------------------------------------------------------------------------------ accounts and offers

interface Account { id: string; currency: string | null; tz: string | null; connection: string; verification: string }

async function accountsOf(tx: Db, brandId: string, accountIds: string[] | null): Promise<Account[]> {
  const rows = await tx<{ meta_id: string; currency: string | null; tz: string | null; status: string; verification_status: string }[]>`
    select g.meta_id, ma.currency, ma.timezone_name as tz, mc.status, g.verification_status from asset_grants g join meta_assets ma on ma.id = g.asset_id join meta_connections mc on mc.id = ma.connection_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' ${accountIds ? tx`and g.meta_id = any(${accountIds})` : tx``} order by g.meta_id`;
  return rows.map((r) => ({ id: r.meta_id, currency: r.currency, tz: r.tz, connection: r.status, verification: r.verification_status }));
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

/**
 * The window days of one account whose figures are not final, by the project's coverage rule (`uncoveredDays`, the one
 * `dayCoverage` uses) over the rows this reader sums (account and ad set rows): a day is final when its rows were fetched after it
 * matured, or it has no rows and an insights sync finished after it matured. A day that is today or later in the account's time
 * zone is never final. Without a time zone nothing is final.
 */
export async function notFinalDays(tx: Db, brandId: string, a: Pick<Account, "id" | "tz">, w: Window, lagHours: number, now: Date): Promise<string[]> {
  const days = daysOf(w.from, w.to);
  if (!a.tz) return days;
  const rows = new Map((await tx<{ d: string; fetched: Date }[]>`
    select to_char(date, 'YYYY-MM-DD') as d, min(fetched_at) as fetched from insights_daily
    where brand_id = ${brandId} and ad_account_meta_id = ${a.id} and level in ('account', 'adset') and date between ${w.from}::date and ${w.to}::date group by date`)
    .map((r) => [r.d, new Date(r.fetched)]));
  const [s] = await tx<{ at: Date | null }[]>`select max(last_success_at) as at from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${a.id} and kind = 'insights'`;
  const today = localDate(a.tz, now);
  const missing = new Set(uncoveredDays(a.tz, days, rows, s?.at ? new Date(s.at) : null, lagHours));
  for (const d of days) if (d >= today) missing.add(d);
  return days.filter((d) => missing.has(d));
}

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
    if (!th) {
      // economics in another currency: say so (never "enter real costs", which would not help)
      const econ = await currentEconomics(tx, offer);
      if (econ && econ.currency !== currency) return { est: { kind: "missing", text: currencyMismatch(econ.currency, currency) }, untied };
      return { est: { kind: "missing", text: PROFIT_UNVERIFIED }, untied };
    }
    if (th.basis === "missing") return { est: { kind: "missing", text: PROFIT_UNVERIFIED }, untied };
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

/**
 * The latest change that ran (Ads Pilot) or the latest edit made outside Ads Pilot on a managed object (You), whichever is later.
 * Edits come from the account activity log's stored entries when there are any, else from the snapshot hold stamp.
 */
async function lastChange(tx: Db, brandId: string, accountId: string, currency: string, now: Date): Promise<LastChange | null> {
  const [ours] = await tx<{ created_at: Date; kind: string; new_value: Record<string, unknown> | null }[]>`
    select created_at, kind, new_value from autopilot_decisions
    where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and starts_with(key, 'cycle:') and status = 'executed' and created_at <= ${now}
    order by created_at desc, id desc limit 1`;
  // a snapshot that found an outside edit sets the 7-day hold from the application clock: the edit was seen 7 days before it ends
  const [theirs] = await tx<{ seen: Date; meta_id: string }[]>`
    select manual_override_until - make_interval(days => ${OUTSIDE_EDIT_HOLD_DAYS}::int) as seen, meta_id from meta_objects
    where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and management = 'managed' and manual_override_until is not null
      and manual_override_until - make_interval(days => ${OUTSIDE_EDIT_HOLD_DAYS}::int) <= ${now}
    order by manual_override_until desc limit 1`;
  const a: LastChange | null = ours ? (() => {
    const budget = minorOf(ours.new_value?.dailyBudgetMinor);
    const text = budget !== null ? (ours.kind === "launch_test" ? `New test at ${perDay(budget, currency)}` : perDay(budget, currency)) : KIND_WORDS[ours.kind] ?? "Changed";
    return { at: new Date(ours.created_at), by: LAST_CHANGE_US, text };
  })() : null;
  // a snapshot difference tells only that the object was changed and when it was noticed (M8): its budget now is not the change
  // only when the owner switched the log on, and only entries from that moment on (off: as before, snapshots only)
  const use = await activityUse(tx, brandId);
  // with the log on, a snapshot notice that a settled log entry on the same object already explains (made before it was noticed,
  // inside its hold) is that same edit: the log's entry says what it was
  const [explained] = use.on && theirs ? await tx<{ n: number }[]>`
    select 1 as n from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${accountId} and object_meta_id = ${theirs.meta_id}
      and match_state = 'unmatched' and kind in ('budget', 'status', 'schedule') and not time_unparsed and event_at >= ${use.since}
      and event_at <= ${theirs.seen} and event_at <= ${new Date(now.getTime() - SETTLE_MS)} and event_at > ${theirs.seen}::timestamptz - make_interval(days => ${OUTSIDE_EDIT_HOLD_DAYS}::int) limit 1` : [];
  const b: LastChange | null = theirs && !explained ? { at: new Date(theirs.seen), by: LAST_CHANGE_YOU, text: CHANGED_OUTSIDE, noticed: true } : null;
  // the account activity log, when it has an entry: who is "Ads Pilot" (a journaled write of ours) or "you" (anyone else);
  // never a person's name, none is stored
  // an unmatched entry younger than SETTLE_MS is provisional (it may still be matched to a write of ours): not shown as "you" yet
  const settled = new Date(now.getTime() - SETTLE_MS);
  const acts = !use.on ? [] : await tx<{ event_at: Date; kind: string; event_type: string; match_state: string; new_value: string | null; daily: boolean; lifetime: boolean }[]>`
    select distinct on (a.match_state) a.event_at, a.kind, a.event_type, a.match_state, a.new_value,
      o.daily_budget_minor is not null as daily, o.lifetime_budget_minor is not null as lifetime from meta_activity a
    join meta_objects o on o.brand_id = a.brand_id and o.ad_account_meta_id = a.ad_account_meta_id and o.meta_id = a.object_meta_id
    where a.brand_id = ${brandId} and a.ad_account_meta_id = ${accountId} and a.match_state in ('ours', 'unmatched') and a.kind in ('budget', 'status', 'schedule')
      and o.management = 'managed' and a.event_at <= ${now} and a.event_at >= ${use.since} and not a.time_unparsed and (a.match_state = 'ours' or a.event_at <= ${settled})
    order by a.match_state, a.event_at desc, a.id desc`;
  const fromLog = (state: string): LastChange | null => {
    const e = acts.find((x) => x.match_state === state);
    if (!e) return null;
    const v = e.new_value;
    // "/day" only for a daily budget; a spend cap or a lifetime budget is a plain amount with its kind in words
    const budgetText = (minor: bigint) => /spend_cap/.test(e.event_type) ? `Spend cap ${amount(minor, currency)}`
      : /budget_split|scheduling/.test(e.event_type) ? "Budget changed"
      : e.daily ? perDay(minor, currency) : e.lifetime ? `Lifetime budget ${amount(minor, currency)}` : `Budget ${amount(minor, currency)}`;
    const text = e.kind === "budget" && v !== null && /^\d+$/.test(v) ? budgetText(BigInt(v))
      : e.kind === "status" ? (v === "PAUSED" || v === "INACTIVE" ? "Paused" : v === "ACTIVE" ? "Turned on" : "Changed")
      : e.kind === "schedule" ? "Schedule changed" : "Changed";
    return { at: new Date(e.event_at), by: state === "ours" ? LAST_CHANGE_US : LAST_CHANGE_YOU, text };
  };
  /** The later of two; on the same moment the first (the more specific record). */
  const later = (x: LastChange | null, y: LastChange | null) => (!x ? y : !y ? x : y.at > x.at ? y : x);
  const us = later(a, fromLog("ours"));
  const you = later(fromLog("unmatched"), b);
  if (!us) return you;
  if (!you) return us;
  return you.at > us.at ? you : us;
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
export async function ownerNumbers(tx: Db, brandId: string, adAccountId: string, window: Window, now: Date, opts: { event?: string } = {}): Promise<OwnerNumbers> {
  const [acct] = await accountsOf(tx, brandId, [adAccountId]);
  if (!acct) throw new Error("This ad account is not connected to this brand");
  const currency = acct.currency ?? "";
  const s = await getSettings(tx, brandId);
  // the counted event: the caller's (Home counts the brand's outcome event, as its headline does: M4), else the Autopilot's
  const event = (opts.event ?? s.goalEvent).toLowerCase();
  const t = await windowTotals(tx, brandId, adAccountId, event, window);
  // the estimate stays on the Autopilot's own event (its contribution per order is per purchase of that event)
  const g = event === s.goalEvent.toLowerCase() ? t : await windowTotals(tx, brandId, adAccountId, s.goalEvent, window);
  const m = await offerMap(tx, brandId, adAccountId);
  const has = t.days > 0 && currency !== "";
  const { est, untied } = has ? await estimate(tx, g, m, currency) : { est: { kind: "missing", text: NO_DATA } as EstProfit, untied: 0 };
  const totalDays = daysOf(window.from, window.to).length;
  const coveredDays = totalDays - (await notFinalDays(tx, brandId, acct, window, s.conversionLagHours, now)).length;

  // tonight, live from the stored plan (the one function every surface calls), never the noon snapshot
  const tn = await tonightOf(tx, brandId, adAccountId, now);
  const room = currency ? await roomLeftWhy(tx, brandId, adAccountId, currency) : { minor: null, reason: NO_DATA };
  return {
    accountId: adAccountId, currency, window, event, days: t.days, noData: has ? null : NO_DATA,
    coveredDays, totalDays, partial: coveredDays < totalDays ? partialLine(coveredDays, totalDays) : null,
    spendMinor: has ? t.spendMinor : null, purchases: has ? t.purchases : null, valueMinor: has ? g.valueMinor : null,
    cppMinor: has && t.purchases > 0 ? t.spendMinor / BigInt(t.purchases) : null,
    // the exact ratio, of the goal event's value (I-3); screens and the summary round it when they print it
    roas: has && g.spendMinor > 0n ? Number(g.valueMinor) / Number(g.spendMinor) : null,
    est, estFrom: has && g !== t ? estFromLine(g.purchases, s.goalEvent) : null, untiedPurchases: untied, offers: m.offers.length,
    lastChange: currency ? await lastChange(tx, brandId, adAccountId, currency, now) : null,
    roomLeftMinor: room.minor, roomLeftReason: room.reason,
    tonight: tn.planId ? { deltaMinor: tn.deltaMinor, actions: tn.actions, vetoUntil: tn.vetoUntil, heldMinor: tn.heldMinor } : null,
    source: await sourceLine(tx, brandId, [adAccountId], now),
  };
}

/**
 * Verified net profit, once per currency for the brand (never per account or campaign; unmatched orders are not spread over
 * campaigns): order revenue - refunds - payment fees - cost per sale - ad spend, from the signed order import (`reconcile`).
 * A figure exists only when every check passes; otherwise `needs` names, in order, the first thing missing:
 *  - the brand has more than one offer (orders carry no offer, so they cannot be told apart), or an account sells several: MULTI_OFFER;
 *  - no offer: NO_OFFER; the currency's accounts keep different time zones: NEEDS_ONE_TZ;
 *  - an account in another currency spent in the covered days, or has days in them that are not final: `oneCurrency` (I3);
 *  - no order records in the window: NEEDS_ORDERS;
 *  - no day of the window has final ad spend (coverage rule; today or later never is): `needsSpend(dates)`. Otherwise the figure is
 *    for the final part of the window only (the longest run of final days from its start, `covered`), never mixing final and
 *    non-final days; orders are cut to the same days, and `notFinal` names the rest;
 *  - Setup's "costs are real" not ticked: `needsRealCosts`; Settings' fees and cost per sale missing: `needsCostEntries`;
 *  - payment tracking not healthy: NEEDS_TRACKING; order records without a currency: ORDERS_NO_CURRENCY.
 * Orders are cut at the accounts' own midnights (the same days as the spend), as instants, never the database's time zone.
 */
export async function verifiedProfit(tx: Db, brandId: string, window: Window, now: Date): Promise<VerifiedProfit[]> {
  const s = await getSettings(tx, brandId);
  const accounts = (await accountsOf(tx, brandId, null)).filter((a): a is Account & { currency: string } => !!a.currency);
  const currencies = [...new Set(accounts.map((a) => a.currency))].sort();
  // an offer archived inside the window is still on record for it (its orders may be in it). The window's first day starts no
  // earlier anywhere than 14 hours before its UTC midnight: counting from there can only find more offers, never fewer
  const windowStart = new Date(Date.parse(`${window.from}T00:00:00Z`) - 14 * 3_600_000);
  const [brandOffers] = await tx<{ n: number }[]>`select count(*)::int as n from offers where brand_id = ${brandId} and (archived_at is null or archived_at >= ${windowStart})`;
  const days = daysOf(window.from, window.to);
  const out: VerifiedProfit[] = [];
  const none = (currency: string, needs: string, matched: VerifiedProfit["matched"] = null): VerifiedProfit =>
    ({ currency, minor: null, matched, needs, covered: null, label: VERIFIED_LABEL, notFinal: null });
  for (const currency of currencies) {
    const inCurrency = accounts.filter((a) => a.currency === currency);
    let multi = brandOffers.n > 1;
    const offers = new Set<string>();
    const missingDays: string[] = [];
    for (const a of inCurrency) {
      const m = await offerMap(tx, brandId, a.id);
      if (m.offers.length > 1) multi = true;
      for (const o of m.offers) offers.add(o);
      missingDays.push(...(await notFinalDays(tx, brandId, a, window, s.conversionLagHours, now)));
    }
    if (multi || offers.size > 1) { out.push(none(currency, MULTI_OFFER)); continue; }
    const offerId = [...offers][0] ?? null;
    if (!offerId) { out.push(none(currency, NO_OFFER)); continue; }
    if (inCurrency.some((a) => !a.tz)) { out.push(none(currency, NEEDS_TZ)); continue; }
    const zones = new Set(inCurrency.map((a) => a.tz));
    const tz = zones.size === 1 ? [...zones][0] : null;
    if (!tz) { out.push(none(currency, NEEDS_ONE_TZ)); continue; }
    // the final part of the window: the days from its start up to the first day not final in any account of this currency
    const firstGap = days.findIndex((d) => missingDays.includes(d));
    const covered: Window | null = firstGap === 0 ? null : { from: window.from, to: firstGap === -1 ? window.to : days[firstGap - 1] };
    // spend and orders over the same days (orders cut at the accounts' own midnights, as instants); with no final day, the whole
    // window is read only to tell "no order records" from "spend not final"
    const span = covered ?? window;
    const orders = { from: localMidnight(tz, span.from), to: localMidnight(tz, addDaysLocal(span.to, 1)) };
    const r = (await reconcile(tx, brandId, offerId, span.from, span.to, 7, orders)).find((x) => x.currency === currency);
    const matched = r && r.crmSales > 0 ? { matched: r.matchedToAd, total: r.crmSales } : null;
    // I3: an account in another currency that spent in these days, or whose days are not final yet, may have earned these orders
    let otherCurrency = false;
    for (const a of accounts.filter((x) => x.currency !== currency)) {
      if ((await windowTotals(tx, brandId, a.id, s.goalEvent, span)).spendMinor > 0n || (await notFinalDays(tx, brandId, a, span, s.conversionLagHours, now)).length > 0) otherCurrency = true;
    }
    const need = async (): Promise<string | null> => {
      if (otherCurrency) return oneCurrency(currencies);
      if (!r || r.crmSales === 0) return NEEDS_ORDERS;
      if (!covered) return needsSpend(missingDays);
      const econ = await currentEconomics(tx, offerId);
      if (!econ?.costsKnown || r.feesMinor === null || r.variableCostMinor === null) {
        const [o] = await tx<{ name: string }[]>`select name from offers where id = ${offerId} and brand_id = ${brandId}`;
        return !econ?.costsKnown ? needsRealCosts(o?.name ?? "this offer") : needsCostEntries(o?.name ?? "this offer");
      }
      if (r.tracking !== "healthy") return NEEDS_TRACKING;
      if (r.missing.length > 0) return ORDERS_NO_CURRENCY;
      return null;
    };
    const needs = await need();
    if (needs !== null || !covered || !r) { out.push(none(currency, needs ?? NEEDS_ORDERS, matched)); continue; }
    // the ad spend is the reader's own (account rows, else the ad sets), over the covered days only, so it matches every surface
    let spend = 0n;
    for (const a of inCurrency) spend += (await windowTotals(tx, brandId, a.id, s.goalEvent, covered)).spendMinor;
    const minor = r.crmRevenueMinor - r.refundsMinor - r.feesMinor! - r.variableCostMinor! - spend;
    const rest = covered.to === window.to ? null : { from: addDaysLocal(covered.to, 1), to: window.to };
    out.push({ currency, minor, matched, needs: null, covered, label: verifiedLabel(covered), notFinal: rest ? notFinalLine(rest, missingDays) : null });
  }
  return out;
}
