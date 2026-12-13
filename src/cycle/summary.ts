import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { formatMoney } from "@/lib/money";
import { effectivePolicy } from "@/domain/policy";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { addDaysLocal, localDate } from "@/domain/slots";
import { CurrencyError, currentEconomics, performance, thresholds, verdictWords, type BusinessVerdict, type Thresholds, type Window as EconWindow } from "@/autopilot/economics";
import { queueNotion } from "@/autopilot/notion-outbox";
import { getSettings } from "@/autopilot/settings";
import { manilaAt, manilaDate, type Routine } from "./clock";
import { missedSlots } from "./runs";
import { finishedOutcome } from "./outcome";
import { recentIncreases, type IncreaseStatus } from "./increases";
import { MEASURED } from "./moves";
import { keys as recordKeys, readDaySheet, recordNoPlanDay, safely, writeDaySheet } from "./records";

/**
 * The 8 AM summary. It tells RD what happened since yesterday: whether the data is fresh, what each account
 * spent and earned yesterday, what last night's plan did, and what went wrong. Database only: it never reads
 * or writes Meta and makes no model call. Aggregates only; nothing here is customer-level.
 *
 * Money is a decimal string next to a formatted amount ("PHP 1,000.00"), so the result survives JSON.stringify.
 * "Revenue" is what Meta attributed to the ads. "Contribution" is purchases x contribution per order before
 * ads, minus ad spend: it is labelled contribution everywhere and is never presented as profit.
 */

export const CONTRIBUTION_NOTE = "Contribution is purchases times contribution per order before ads, minus ad spend. Revenue is what Meta attributed to the ads, so neither figure is a final accounting number.";
const UNVERIFIED_NOTE = "Costs per order are not set for this offer, so contribution cannot be verified.";

export interface AccountFacts { id: string; name: string; currency: string | null; timezone: string | null }

export interface WindowFigures {
  from: string;
  to: string;
  days: number;
  spendMinor: string;
  spend: string;
  purchases: number;
  cppMinor: string | null;
  cpp: string | null;
  revenueMinor: string;
  revenue: string;
  roas: number | null;
  contributionMinor: string | null;
  contribution: string | null;
}

export interface MorningSummary {
  date: string;
  generatedAt: string;
  coverage: Array<{ accountId: string; name: string; synced: boolean; dataAgeMinutes: number | null; lastSyncAt: string | null }>;
  yesterday: Array<{ accountId: string; name: string; currency: string; date: string } & Omit<WindowFigures, "from" | "to" | "days"> & { note: string }>;
  receipts: Array<{ planId: string; account: string; version: number; result: string; summary: string | null; actions: Array<{ kind: string; status: string; reason: string | null; outcome: string | null }> }>;
  missedSlots: Array<{ routine: string; slot: string; account?: string }>;
  exceptions: string[];
  researchCount: number;
  /**
   * Budget increases that took effect in the last 14 days, with the one stored verdict. Only a measured review (passed, held,
   * reversed) shows a verdict and figures; an unresolved or expired one shows none, and `reason` says why.
   */
  increases: Array<{ adsetMetaId: string; name: string; status: IncreaseStatus; verdict: BusinessVerdict | null; marginalCpp: string | null; extraContribution: string | null; reviewDueAt: string; reason: string | null; text: string }>;
  text: string;
}

const INCREASE_DAYS = 14;
const STATUS_WORDS: Record<IncreaseStatus, string> = { unresolved: "Being measured", passed: "Passed", held: "Held", reversed: "Reversed", expired: "Expired" };

const ROUTINE_WORD: Record<Routine, string> = { refresh: "data refresh", morning_summary: "morning summary", plan: "noon plan", publish: "evening publish", cutoff: "10 PM cutoff", learning: "learning pass" };
const PLAN_RESULT: Record<string, string> = { done: "Ran", expired: "Expired", no_authority: "Skipped", draft: "Not published", superseded: "Replaced", published: "Waiting for cutoff", review_closed: "Locked", executing: "Locked" };
const ACTION_STATUS: Record<string, string> = {
  executed: "Ran", skipped: "Skipped", cancelled: "Skipped", expired: "Expired", failed: "Failed", ambiguous: "Not confirmed", deferred: "Waiting for cutoff", not_dispatched: "Waiting for cutoff", dispatched: "Locked",
};

const manilaClock = (d: Date) => {
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", hour12: false }).format(d)) % 24;
  const m = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", minute: "2-digit" }).format(d).padStart(2, "0");
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "AM" : "PM"}`;
};

/** The brand's connected ad accounts with the currency and time zone each reports in. */
export async function accountFacts(tx: Db, brandId: string): Promise<AccountFacts[]> {
  return (await tx<{ meta_id: string; name: string | null; currency: string | null; timezone_name: string | null }[]>`
    select g.meta_id, ma.name, ma.currency, ma.timezone_name from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' order by g.meta_id`).map((r) => ({ id: r.meta_id, name: r.name ?? r.meta_id, currency: r.currency, timezone: r.timezone_name }));
}

/** Thresholds of the first offer in scope, or null when there are none or they are in another currency. */
export async function offerThresholds(tx: Db, brandId: string, currency: string): Promise<Thresholds | null> {
  const s = await getSettings(tx, brandId);
  const offerId = s.offerIds[0];
  if (!offerId) return null;
  const econ = await currentEconomics(tx, offerId);
  try { return thresholds(econ, currency); } catch (e) {
    if (e instanceof CurrencyError) return null;
    throw e;
  }
}

/** A window as owner-facing figures: spend, purchases, CPP, attributed revenue, ROAS and contribution (null when costs are unknown). */
export function windowFigures(w: { from: string; to: string; days: number; spendMinor: bigint; purchases: number; valueMinor: bigint }, th: Thresholds | null, currency: string): WindowFigures {
  const econ: EconWindow = { spendMinor: w.spendMinor, purchases: w.purchases, valueMinor: w.valueMinor, matured: true };
  const p = th ? performance(econ, th) : { cppMinor: w.purchases > 0 ? w.spendMinor / BigInt(w.purchases) : null, roas: w.spendMinor > 0n ? Math.round((Number(w.valueMinor) / Number(w.spendMinor)) * 100) / 100 : null, contributionMinor: null };
  const f = (v: bigint | null) => (v === null ? null : formatMoney(v, currency));
  return {
    from: w.from, to: w.to, days: w.days, spendMinor: w.spendMinor.toString(), spend: formatMoney(w.spendMinor, currency), purchases: w.purchases,
    cppMinor: p.cppMinor?.toString() ?? null, cpp: f(p.cppMinor), revenueMinor: w.valueMinor.toString(), revenue: formatMoney(w.valueMinor, currency), roas: p.roas,
    contributionMinor: p.contributionMinor?.toString() ?? null, contribution: f(p.contributionMinor),
  };
}

/** One account-local day: the account-level row when Meta gave one, else the ad sets added up. */
async function accountDay(tx: Db, acct: string, goalEvent: string, date: string) {
  const action = EVENT_ACTION_TYPE[goalEvent.toLowerCase()] ?? "purchase";
  for (const level of ["account", "adset"]) {
    const [r] = await tx<{ spend: bigint | null; purchases: string | null; value: string | null; days: number }[]>`
      select sum(spend_minor)::bigint as spend, sum(coalesce((actions->>${action})::numeric, 0))::text as purchases, sum(coalesce((action_values->>${action})::numeric, 0))::text as value, count(distinct date)::int as days
      from insights_daily where ad_account_meta_id = ${acct} and level = ${level} and date = ${date}::date`;
    if (r.days > 0) return { from: date, to: date, days: 1, spendMinor: BigInt(r.spend ?? 0), purchases: Number(r.purchases ?? 0), valueMinor: BigInt(Math.round(Number(r.value ?? 0))) };
  }
  return { from: date, to: date, days: 0, spendMinor: 0n, purchases: 0, valueMinor: 0n };
}

/**
 * Builds and stores the morning summary for this Manila date (kind "morning"; a repeat replaces it) and queues it
 * for the Notion Brain under the stable key `morning:<date>`. Safe to call again.
 */
export async function publishMorningSummary(tx: Db, brandId: string, now: Date): Promise<MorningSummary> {
  const date = manilaDate(now);
  const yesterdayManila = addDaysLocal(date, -1);
  const s = await getSettings(tx, brandId);
  const accounts = await accountFacts(tx, brandId);
  const exceptions: string[] = [];

  // coverage: both syncs the numbers depend on, judged against the data age limit
  const coverage: MorningSummary["coverage"] = [];
  const yesterday: MorningSummary["yesterday"] = [];
  for (const a of accounts) {
    const syncs = await tx<{ kind: string; last_success_at: Date | null }[]>`
      select kind, last_success_at from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${a.id} and kind in ('structure', 'insights')`;
    const times = ["structure", "insights"].map((k) => syncs.find((x) => x.kind === k)?.last_success_at ?? null);
    const oldest = times.some((t) => t === null) ? null : new Date(Math.min(...times.map((t) => t!.getTime())));
    const age = oldest ? Math.max(0, Math.round((now.getTime() - oldest.getTime()) / 60_000)) : null;
    const maxAge = (await effectivePolicy(tx, brandId, a.id, null, now)).brand?.max_data_age_minutes ?? 180;
    const synced = age !== null && age <= maxAge;
    coverage.push({ accountId: a.id, name: a.name, synced, dataAgeMinutes: age, lastSyncAt: oldest ? oldest.toISOString() : null });
    if (age === null) exceptions.push(`${a.name} has not finished a data sync yet`);
    else if (!synced) exceptions.push(`${a.name} data is ${Math.round(age / 60)} hour(s) old`);

    if (!a.currency || !a.timezone) {
      exceptions.push(`${a.name} needs a sync before its numbers can be shown (currency or time zone unknown)`);
      continue;
    }
    const day = addDaysLocal(localDate(a.timezone, now), -1);
    const w = await accountDay(tx, a.id, s.goalEvent, day);
    const th = await offerThresholds(tx, brandId, a.currency);
    const { from: _f, to: _t, days: _d, ...figures } = windowFigures(w, th, a.currency);
    yesterday.push({ accountId: a.id, name: a.name, currency: a.currency, date: day, ...figures, note: th?.contributionBeforeAdsMinor != null ? CONTRIBUTION_NOTE : UNVERIFIED_NOTE });
    if (w.days === 0) exceptions.push(`${a.name} reported no spend data for ${day}`);
  }

  // last night's plan and what the 10 PM cutoff did with it
  const plans = await tx<{ id: string; ad_account_meta_id: string; version: number; status: string; summary: string | null }[]>`
    select id, ad_account_meta_id, version, status, summary from daily_plans
    where brand_id = ${brandId} and cycle_date = ${yesterdayManila}::date and status <> 'superseded' order by ad_account_meta_id, version`;
  const receipts: MorningSummary["receipts"] = [];
  for (const p of plans) {
    const rows = await tx<{ kind: string; exec_status: string; skip_reason: string | null; receipt: { outcome?: string } | null }[]>`
      select kind, exec_status, skip_reason, receipt from plan_actions where plan_id = ${p.id} order by priority, created_at, id`;
    receipts.push({
      planId: p.id, account: p.ad_account_meta_id, version: p.version, summary: p.summary,
      result: p.status === "done" ? finishedOutcome(rows.map((r) => r.exec_status)).label : PLAN_RESULT[p.status] ?? p.status,
      actions: rows.map((r) => ({ kind: r.kind.replace(/_/g, " "), status: ACTION_STATUS[r.exec_status] ?? r.exec_status, reason: r.skip_reason, outcome: r.receipt?.outcome ?? null })),
    });
    const failed = rows.filter((r) => r.exec_status === "failed" || r.exec_status === "ambiguous").length;
    if (failed > 0) exceptions.push(`${failed} action(s) in last night's plan for ${p.ad_account_meta_id} did not finish cleanly`);
    if (p.status === "expired") {
      const ran = rows.filter((r) => r.exec_status === "executed").length;
      const unrun = rows.filter((r) => r.exec_status === "expired").length;
      exceptions.push(ran > 0 ? `Last night's plan for ${p.ad_account_meta_id}: ${ran} ran, ${unrun} expired without running` : `Last night's plan for ${p.ad_account_meta_id} expired without running`);
    }
  }
  const [cs] = await tx<{ enabled: boolean; enabled_at: Date | null }[]>`select enabled, enabled_at from cycle_settings where brand_id = ${brandId}`;
  if (cs?.enabled && cs.enabled_at && cs.enabled_at <= manilaAt(yesterdayManila, "12:00") && plans.length === 0) exceptions.unshift("No plan was made yesterday");
  // a day on which the noon call never came gets one record per account and yesterday's day sheet (D3); records only
  if (cs?.enabled) {
    const missing = s.accountIds.filter((acct) => !plans.some((p) => p.ad_account_meta_id === acct));
    for (const acct of missing) await safely(tx, brandId, recordKeys.day(acct, yesterdayManila), (sp) => recordNoPlanDay(sp, brandId, acct, yesterdayManila, now));
    if (missing.length || !(await readDaySheet(tx, brandId, yesterdayManila))) {
      await safely(tx, brandId, `sheet:${yesterdayManila}`, async (sp) => { await writeDaySheet(sp, brandId, yesterdayManila, now); });
    }
  }

  // slots that closed with no run
  const missed = await missedSlots(tx, brandId, now);
  for (const m of missed) exceptions.push(m.note ? `${m.note} on ${manilaDate(m.slot)}` : `Missed the ${ROUTINE_WORD[m.routine]} at ${manilaClock(m.slot)} Manila time on ${manilaDate(m.slot)}`);

  const [r] = await tx<{ n: number }[]>`select count(*)::int as n from study_videos where brand_id = ${brandId} and status = 'reviewed' and reviewed_at >= ${new Date(now.getTime() - 24 * 3_600_000)} and reviewed_at <= ${now}`;

  // increases being measured or reviewed: the stored record, never a recomputed verdict
  const increases: MorningSummary["increases"] = [];
  for (const x of await recentIncreases(tx, brandId, new Date(now.getTime() - INCREASE_DAYS * 86_400_000), now)) {
    const a = MEASURED.includes(x.status) ? x.assessment : null;
    const f = (v: bigint | null | undefined) => (v === null || v === undefined ? null : formatMoney(v, x.currency));
    const verdict = a?.verdict ?? null;
    const marginalCpp = f(a?.marginalCppDisplayMinor);
    const extraContribution = f(a?.extraContributionMinor);
    const change = `${f(x.previousBudgetMinor)} to ${f(x.newBudgetMinor)} a day`;
    const text = x.status === "unresolved"
      ? `${x.name}: raised ${change}, being measured; review due ${localDate(x.accountTimezone, x.reviewDueAt)}`
      : verdict
        ? `${x.name}: raised ${change}. ${STATUS_WORDS[x.status]}: ${verdictWords(verdict)}, marginal cost per purchase ${marginalCpp ?? "none (no extra purchases)"}, extra contribution ${extraContribution ?? "unverified"}`
        : `${x.name}: raised ${change}. ${STATUS_WORDS[x.status]}: ${x.statusReason ?? "not measured"}`;
    increases.push({ adsetMetaId: x.budgetOwnerMetaId, name: x.name, status: x.status, verdict, marginalCpp, extraContribution, reviewDueAt: x.reviewDueAt.toISOString(),
      reason: x.status === "unresolved" ? null : x.statusReason, text });
  }

  const text = summaryText(date, yesterday, receipts, exceptions, increases);
  const summary: MorningSummary = {
    date, generatedAt: now.toISOString(), coverage, yesterday, receipts, missedSlots: missed.map((m) => ({ routine: m.routine, slot: m.slot.toISOString(), ...(m.account ? { account: m.account } : {}) })), exceptions, researchCount: r.n, increases, text,
  };
  const body = jsonSafe(summary) as Record<string, unknown>;
  await tx`insert into cycle_summaries (brand_id, kind, cycle_date, body) values (${brandId}, 'morning', ${date}::date, ${tx.json(body as never)})
    on conflict (brand_id, kind, cycle_date) do update set body = excluded.body`;

  const spend = yesterday.map((y) => `${y.name}: ${y.spend} for ${y.purchases} purchase(s)`).join("; ");
  const earned = yesterday.map((y) => `${y.name}: ${y.revenue} attributed revenue${y.contribution ? `, contribution ${y.contribution}` : ", contribution unverified"}`).join("; ");
  await queueNotion(tx, brandId, "daily_summary", `morning:${date}`, {
    title: `Ads Pilot morning summary: ${date}`, date, status: exceptions.length ? "Needs attention" : "On track",
    changed: receipts.length ? receipts.map((p) => `${p.account}: ${p.result.toLowerCase()}, ${p.actions.length} action(s)`).join("; ") : "Nothing ran last night",
    cost: spend || "No spend data", earned: earned || "No data", needs_evidence: exceptions.length ? exceptions.join("; ") : "Nothing flagged",
    next: "Noon plan, then review until the 10 PM cutoff",
  });
  return summary;
}

function summaryText(date: string, yesterday: MorningSummary["yesterday"], receipts: MorningSummary["receipts"], exceptions: string[], increases: MorningSummary["increases"]): string {
  const lines = [`Morning summary for ${date}`];
  for (const y of yesterday) {
    lines.push(`${y.name}, ${y.date}: spend ${y.spend}, ${y.purchases} purchase(s), CPP ${y.cpp ?? "n/a"}, ROAS ${y.roas ?? "n/a"}, contribution ${y.contribution ?? "unverified"}`);
  }
  if (receipts.length === 0) lines.push("Last night: no plan ran.");
  for (const p of receipts) lines.push(`Last night, ${p.account}: ${p.result}. ${p.actions.map((a) => `${a.kind} ${a.status.toLowerCase()}`).join(", ") || "No actions"}`);
  for (const x of increases) lines.push(`Increase: ${x.text}`);
  if (exceptions.length) lines.push(`Needs attention: ${exceptions.join("; ")}`);
  return lines.join("\n");
}
