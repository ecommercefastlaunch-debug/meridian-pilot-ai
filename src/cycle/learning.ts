import { withSystem, type Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { log } from "@/lib/log";
import { audit } from "@/domain/audit";
import { addDaysLocal, localDate } from "@/domain/slots";
import { adsetWindow, type Window } from "@/autopilot/loop";
import { recordOutcome, type DecisionRow } from "@/autopilot/decisions";
import { queueNotion } from "@/autopilot/notion-outbox";
import { getSettings, type AutopilotSettings } from "@/autopilot/settings";
import { loadPromotedMediaBuyerSkill } from "@/audience/skill";
import { queueResearchSplit } from "@/research/daily";
import { manilaAt, slotFor } from "./clock";
import { cycleLock } from "./invalidate";
import { beginRun, finishRun, type Caller } from "./runs";
import { increaseByProposal, recordThresholds, reviewIncreases, type IncreaseRecord, type IncreaseStatus } from "./increases";
import { MEASURED } from "./moves";
import { OBSERVED_LABEL, safely, writeDaySheet } from "./records";
import { adsetThresholds } from "./numbers";
import { accountFacts, windowFigures, CONTRIBUTION_NOTE, type AccountFacts, type WindowFigures } from "./summary";

/**
 * The 23:00 learning pass. Decisions the daily cycle made are looked at again after the conversion lag: the days
 * before the change are compared with the matured days after it, the comparison is written to the decision, and
 * the lesson reaches later plans as priorLessons and the owner's Notion Brain.
 *
 * It reads and writes this database and nothing else: it never calls Meta, makes no model call and never changes
 * spend. Notion is written only through the outbox (stable keys, retried by the worker), so an outage cannot fail
 * the run, and nothing is read back from Notion. Aggregates only.
 *
 * Every comparison is observational: one change, no control group. It says so in an uncertainty note and never
 * calls contribution profit. A revisit whose window is still inside the lag is not labelled; it is queued again
 * for the next night's 11 PM learning slot, until the review horizon, when it is closed as inconclusive.
 */

export interface LearningResult { revisited: number; summary: string; researchQueued: number }

const DAY_MS = 24 * 3_600_000;
const BEFORE_DAYS = 3;
/** Decisions that spent more: their label is the verdict stored on their increase record (increases.ts), never recomputed here. */
const SCALING_KINDS = new Set(["increase", "promote"]);
/** The record's status decides the label; only passed, held and reversed records carry a measured verdict (a held record without one is inconclusive). */
const RECORD_LABEL: Record<IncreaseStatus, Label> = { unresolved: "pending", passed: "supported", held: "contradicted", reversed: "contradicted", expired: "inconclusive" };
export const UNCERTAINTY = "Observational comparison of the days before and after one change, with no control group. Other changes, seasonality and late conversions can move these numbers, so treat it as evidence, not proof.";

/**
 * The daily research batch: queues up to 10 YouTube videos for the study pipeline (see src/research/daily.ts) and
 * returns how many were queued. It runs after the learning transaction has committed, in its own short transactions
 * and without the cycle lock, because it searches YouTube over the network. Research is learning material only, and
 * a failure here is logged and never fails the learning run.
 */
export async function queueDailyResearch(brandId: string, now: Date, opts: { fetch?: typeof fetch } = {}): Promise<number> {
  try {
    return (await queueResearchSplit(brandId, "daily", now, opts)).queued;
  } catch (e) {
    log.warn("learning: daily research could not be queued", { brandId, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    return 0;
  }
}

type Label = "supported" | "contradicted" | "inconclusive" | "observational" | "pending";

interface Revisit {
  label: Label;
  outcome: Record<string, unknown>;
  /** Cost and return of the after window, for the day's summary. */
  after: WindowFigures | null;
}

export async function runDailyLearning(brandId: string, now: Date, opts: { caller: Caller; fetch?: typeof fetch }): Promise<LearningResult> {
  const s = slotFor("learning", now);
  if ("refused" in s) throw new UserError(s.refused);
  const begun = await withSystem((tx) => beginRun(tx, brandId, "learning", s.slot, opts.caller));
  if (begun.finished && begun.run.result) return begun.run.result as unknown as LearningResult;

  try {
    const result = await withSystem(async (tx) => {
      await cycleLock(tx, brandId);
      // first: increases whose review days have matured are judged against their frozen baselines (decision 5)
      await reviewIncreases(tx, brandId, now);
      const r = await learn(tx, brandId, s.cycleDate, now);
      // the day sheet's final state for the cycle date (a record only; a failure raises an alert and learning goes on)
      await safely(tx, brandId, `sheet:${s.cycleDate}`, async (sp) => { await writeDaySheet(sp, brandId, s.cycleDate, now); });
      await audit(tx, { brandId, actor: `system:cycle:${opts.caller}`, action: "cycle.learning", detail: { slot: s.slot.toISOString(), caller: opts.caller, revisited: r.revisited } });
      return r;
    });
    // after the commit: the search is network work and must not hold the cycle lock
    result.researchQueued = await queueDailyResearch(brandId, now, { fetch: opts.fetch });
    await withSystem((tx) => finishRun(tx, begun.run.id, "done", result as unknown as Record<string, unknown>));
    return result;
  } catch (e) {
    await withSystem((tx) => finishRun(tx, begun.run.id, "failed", {}, e instanceof Error ? e.message : String(e)));
    throw e;
  }
}

async function learn(tx: Db, brandId: string, cycleDate: string, now: Date): Promise<LearningResult> {
  const settings = await getSettings(tx, brandId);
  const accounts = new Map((await accountFacts(tx, brandId)).map((a) => [a.id, a]));
  const skillVersion = (await loadPromotedMediaBuyerSkill(tx)).version;

  const due = await tx<DecisionRow[]>`
    select * from autopilot_decisions
    where brand_id = ${brandId} and key like 'cycle:%' and next_evaluation_at <= ${now} and (outcome_label is null or outcome_label = 'pending')
    order by next_evaluation_at, id`;

  const labelled: Array<{ d: DecisionRow; r: Revisit }> = [];
  let waiting = 0;
  let unreadable = 0;
  for (const d of due) {
    try {
      const r = await revisit(tx, d, settings, accounts, now, skillVersion);
      if (r.label === "pending") {
        waiting++;
        // looked at again at the next night's 11 PM slot, not 24 hours after this call: a call that lands a little earlier
        // in the minute tomorrow must still find it due
        await recordOutcome(tx, brandId, d.id, r.outcome, "pending", manilaAt(addDaysLocal(cycleDate, 1), "23:00"));
      } else {
        await recordOutcome(tx, brandId, d.id, r.outcome, r.label, null);
        labelled.push({ d, r });
      }
    } catch (e) {
      // one decision that cannot be compared (a missing account, a currency mismatch) must not stop the rest
      unreadable++;
      log.warn("learning: a decision could not be compared", { decisionId: d.id, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    }
  }

  const summary = await dailySummary(tx, brandId, cycleDate, now, labelled, waiting, unreadable);
  return { revisited: labelled.length, summary, researchQueued: 0 };
}

async function revisit(tx: Db, d: DecisionRow, s: AutopilotSettings, accounts: Map<string, AccountFacts>, now: Date, skillVersion: string): Promise<Revisit> {
  const accountId = d.ad_account_meta_id;
  const acct = accountId ? accounts.get(accountId) : undefined;
  const base = { kind: "observational", uncertainty: UNCERTAINTY, skill_version: skillVersion, conversion_lag_hours: s.conversionLagHours, evaluated_for: now.toISOString() };
  const scaling = SCALING_KINDS.has(d.kind);
  const horizonEnds = new Date(d.created_at.getTime() + s.reviewHorizonDays * DAY_MS);
  const pastHorizon = now >= horizonEnds;

  if (scaling) {
    const rec = d.proposal_id ? await increaseByProposal(tx, d.proposal_id) : null;
    if (rec) return fromRecord(tx, rec, s, base);
  }

  let adset = d.adset_meta_id;
  if (!adset && d.test_id) adset = (await tx<{ adset_meta_id: string | null }[]>`select adset_meta_id from discovery_tests where id = ${d.test_id}`)[0]?.adset_meta_id ?? null;
  if (!acct || !acct.currency || !acct.timezone || !adset) {
    return { label: "observational", after: null, outcome: { ...base, explanation: "There is no ad set in a synced account to compare before and after this change.", note: "Nothing to compare" } };
  }
  const currency = acct.currency;
  // the offer this ad set sells (numbers.ts), never the first offer of the brand's settings
  const th = await adsetThresholds(tx, d.brand_id, accountId!, adset, currency);

  // days are account-local; conversions are counted through the last day the lag has passed
  const today = localDate(acct.timezone, now);
  const maturedBy = addDaysLocal(today, -Math.ceil(s.conversionLagHours / 24));
  const changeDay = localDate(acct.timezone, d.created_at);
  const bl = d.baseline as { from?: string; to?: string } | null;
  const changeAt = bl?.to && addDaysLocal(bl.to, 1) > changeDay ? addDaysLocal(bl.to, 1) : changeDay;
  const beforeFrom = bl?.from ?? addDaysLocal(changeAt, -BEFORE_DAYS);
  const beforeTo = bl?.to ?? addDaysLocal(changeAt, -1);
  const before = await adsetWindow(tx, accountId!, adset, s.goalEvent, beforeFrom, beforeTo, maturedBy);
  const after = await adsetWindow(tx, accountId!, adset, s.goalEvent, addDaysLocal(changeAt, 1), maturedBy, maturedBy);

  const figures = (w: Window) => windowFigures(w, th, currency);
  const windows = { changed_on: changeAt, before: figures(before), after: figures(after), contribution_note: CONTRIBUTION_NOTE };

  if (after.days <= 0 || !before.matured) {
    if (pastHorizon) {
      return { label: "observational", after: null, outcome: { ...base, ...windows, explanation: "No matured days after the change were reported by the review horizon, so there is nothing to compare." } };
    }
    return { label: "pending", after: null, outcome: { ...base, ...windows, explanation: "Still inside the conversion lag: late purchases can still arrive. Looking again at tomorrow's 11 PM learning." } };
  }

  if (!scaling) {
    return { label: "observational", after: windows.after, outcome: { ...base, ...windows, explanation: `Compared ${after.days} matured day(s) after the change with ${before.days} before it. No verdict: this kind of change is not judged on extra spend.` } };
  }

  // a spend increase with no increase record: no verdict is made up here (the planner would hold it as unrecorded)
  return { label: "observational", after: windows.after, outcome: { ...base, ...windows, verdict: null,
    explanation: `Compared ${after.days} matured day(s) after the change with ${before.days} before it. There is no increase record for this change, so no verdict is given.` } };
}

/**
 * A spend increase labelled from its increase record: the same stored verdict the planner reads. The record's status decides
 * first; an unresolved or expired record shows no verdict or figures (an expired record's review may rest on unconfirmed days),
 * only its reason. The before window is the record's frozen baseline and the after window its review days, for display.
 */
async function fromRecord(tx: Db, r: IncreaseRecord, s: AutopilotSettings, base: Record<string, unknown>): Promise<Revisit> {
  const c = r.currency;
  const fmt = (v: bigint | null) => (v === null ? null : formatMoney(v, c));
  const th = await recordThresholds(tx, r);
  // held without an assessment (an outside edit, a missing baseline, a changed purchase event): nothing was measured
  const label: Label = r.status === "held" && !r.assessment ? "inconclusive" : RECORD_LABEL[r.status];
  const windows: Record<string, unknown> = { changed_on: localDate(r.accountTimezone, r.effectiveAt), contribution_note: CONTRIBUTION_NOTE };
  let after: WindowFigures | null = null;
  if (r.baselineFrom && r.baselineTo && r.baselineSpendMinor !== null && r.baselinePurchases !== null) {
    windows.before = windowFigures({ from: r.baselineFrom, to: r.baselineTo, days: r.baselineDays ?? 0, spendMinor: r.baselineSpendMinor, purchases: r.baselinePurchases, valueMinor: r.baselineValueMinor ?? 0n }, th, c);
  }
  if (r.status !== "unresolved") {
    // the review days, as the review read them (display only: the verdict is the stored one)
    const w = await adsetWindow(tx, r.adAccountMetaId, r.budgetOwnerMetaId, s.goalEvent, r.reviewFrom, r.reviewTo, r.reviewTo);
    after = windowFigures(w, th, c);
    windows.after = after;
  }
  const stored = { increase_record_id: r.id, increase_status: r.status, verdict: null as string | null, assessment_version: null as number | null, failed: [] as string[] };
  if (r.status === "unresolved") {
    return { label, after: null, outcome: { ...base, ...windows, ...stored, explanation: `The increase is still being measured; its review is due ${localDate(r.accountTimezone, r.reviewDueAt)}. Looking again at tomorrow's 11 PM learning.` } };
  }
  const a = MEASURED.includes(r.status) ? r.assessment : null;
  if (!a) {
    return { label, after, outcome: { ...base, ...windows, ...stored, explanation: r.statusReason ?? "The increase was not measured, so no verdict is given." } };
  }
  // the review window's days (the extra spend was measured over these), not the baseline's
  const days = Math.round((Date.parse(`${r.reviewTo}T00:00:00Z`) - Date.parse(`${r.reviewFrom}T00:00:00Z`)) / 86_400_000) + 1;
  return {
    label, after, outcome: {
      ...base, ...windows, ...stored, verdict: a.verdict, assessment_version: a.version, failed: a.failed,
      explanation: `The increase review judged the extra ${fmt(a.extraSpendMinor) ?? "spend"} of spend over ${days} day(s). ${r.status === "reversed" ? `${r.statusReason ?? "Reversed"}. ` : ""}${a.explanation}`,
      extra_spend: fmt(a.extraSpendMinor), extra_purchases: a.extraPurchases, incremental_cpp: fmt(a.marginalCppDisplayMinor), incremental_contribution: fmt(a.extraContributionMinor),
    },
  };
}

/** The day's entry for the Notion Brain, under the stable key `day:<date>`. Returns the same text for the run result. */
async function dailySummary(tx: Db, brandId: string, cycleDate: string, now: Date, labelled: Array<{ d: DecisionRow; r: Revisit }>, waiting: number, unreadable: number): Promise<string> {
  const start = manilaAt(cycleDate, "00:00");
  const end = manilaAt(cycleDate, "24:00");
  const made = await tx<{ kind: string; n: number }[]>`
    select kind, count(*)::int as n from autopilot_decisions where brand_id = ${brandId} and key like 'cycle:%' and created_at >= ${start} and created_at < ${end} group by kind order by kind`;
  const changed = made.length ? made.map((m) => `${m.n} ${m.kind.replace(/_/g, " ")}`).join(", ") : "No changes made today";

  // what the revisited changes cost and earned in their after windows, per currency
  const byCurrency = new Map<string, { spend: bigint; revenue: bigint; contribution: bigint | null }>();
  for (const { d, r } of labelled) {
    if (!r.after || !d.currency) continue;
    const t = byCurrency.get(d.currency) ?? { spend: 0n, revenue: 0n, contribution: 0n as bigint | null };
    t.spend += BigInt(r.after.spendMinor);
    t.revenue += BigInt(r.after.revenueMinor);
    t.contribution = t.contribution !== null && r.after.contributionMinor !== null ? t.contribution + BigInt(r.after.contributionMinor) : null;
    byCurrency.set(d.currency, t);
  }
  // measured results are labelled for what they are (D17): no controlled study, so "Observed before and after"
  const observed = (x: string) => (x ? `${x}. ${OBSERVED_LABEL}` : "Nothing revisited");
  const cost = observed([...byCurrency].map(([c, t]) => `${formatMoney(t.spend, c)} spend in the compared days`).join("; "));
  const earned = observed([...byCurrency].map(([c, t]) => `${formatMoney(t.revenue, c)} attributed revenue${t.contribution !== null ? `, contribution ${formatMoney(t.contribution, c)}` : ", contribution unverified"}`).join("; "));

  const counts = (l: Label) => labelled.filter((x) => x.r.label === l).length;
  const needs = [waiting ? `${waiting} decision(s) still inside the conversion lag` : "", counts("inconclusive") ? `${counts("inconclusive")} inconclusive` : "", unreadable ? `${unreadable} could not be compared` : ""].filter(Boolean).join("; ") || "Nothing waiting";
  const [later] = await tx<{ n: number }[]>`select count(*)::int as n from autopilot_decisions where brand_id = ${brandId} and key like 'cycle:%' and next_evaluation_at > ${now} and (outcome_label is null or outcome_label = 'pending')`;
  const next = `${waiting + later.n} decision(s) to look at again; the next noon plan sees these lessons`;

  const line = labelled.length === 0
    ? `Revisited 0 decisions. ${waiting ? `${waiting} still inside the conversion lag.` : "None were due."}`
    : `Revisited ${labelled.length} decision${labelled.length === 1 ? "" : "s"}: ${counts("supported")} supported, ${counts("contradicted")} contradicted, ${counts("inconclusive")} inconclusive, ${counts("observational")} observational. ${OBSERVED_LABEL}.${waiting ? ` ${waiting} still inside the conversion lag.` : ""}`;

  // records that did not run are not queued one by one (D4): the day entry carries their counts
  const [notRun] = await tx<{ held: number; omitted: number }[]>`
    select count(*) filter (where key like ${`cycle-hold:%:${cycleDate}:%`})::int as held,
      count(*) filter (where key like ${`cycle-omit:%:${cycleDate}:%`} and status = 'held')::int as omitted
    from autopilot_decisions where brand_id = ${brandId} and (key like ${`cycle-hold:%:${cycleDate}:%`} or key like ${`cycle-omit:%:${cycleDate}:%`})`;
  await queueNotion(tx, brandId, "daily_summary", `day:${cycleDate}`, {
    title: `Ads Pilot learning: ${cycleDate}`, date: cycleDate, status: "Learned", changed, cost, earned, needs_evidence: needs, next, held: notRun?.held ?? 0, omitted: notRun?.omitted ?? 0,
  });
  return line;
}
