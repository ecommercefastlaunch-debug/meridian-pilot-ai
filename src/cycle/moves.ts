import { performance, pooledChecks, type AssessWindow, type FailedCheck, type IncreaseAssessment, type Thresholds, type Window } from "@/autopilot/economics";
import type { TestEvidence, Verdict } from "@/autopilot/discovery";
import type { IncreaseStatus } from "./increases";
import { formatMoney } from "@/lib/money";
import { cashCeilingReason, overdelivered, testWindowDays } from "@/domain/budget";
import type { CycleAction } from "./authorization";
import { manilaDate } from "./clock";
import { localDate } from "@/domain/slots";

/**
 * What the noon plan may pick from. Pure and deterministic: the same evidence always gives the same
 * moves, and the AI can only choose among them (submitPlan re-derives every move from here). Nothing in
 * this file reads the database or Meta; evidence.ts (Task 7) builds the lines below.
 *
 * Money envelopes, all from the owner's standing authorization:
 *   daily budget = reserve (never assigned) + testing allocation (20%) + scaling (the rest)
 *
 * The rules are the ones the retired Autopilot loop used (src/autopilot/loop.ts runCycle and
 * src/autopilot/discovery.ts slotView/judge), restated without side effects:
 *   - pause a test at its approved exposure limit (max days or max spend), or when judge() says pause;
 *   - pause a scaling ad set whose last matured days clearly lose money;
 *   - work from the record of the last confirmed increase (increases.ts), never from a recomputed window:
 *     while it is being measured nothing moves; when its review held it with a "reverse" verdict, reversing is
 *     allowed and the budget is still what the increase set, offer a decrease back to the verified amount;
 *     held, reversed or expired ends automatic scaling; passed (or never raised, promoted by a resume alone)
 *     may be raised once the last 3 full matured days at the current budget meet the thresholds, the
 *     cooldown has passed, the step is at most scale_step_pct and the scaling envelope has the money
 *     (pauses pay down any over-commitment before funding);
 *   - promote a ready test into the scaling envelope under the same envelope rule, charged once; a
 *     winner that is already paused gets a resume (and the increase depends on it), never a pause;
 *   - launch the top-ranked candidates into fully funded test slots only.
 *
 * Conventions: `previous`, `proposed` and `metrics` hold bigint amounts as decimal strings (minor units)
 * so they can be stored as jsonb and sent over MCP as-is; `spendImpactMinor` stays a bigint and is the
 * signed change in daily spend if the move runs (negative for pauses and decreases).
 */

export type PlanActionKind = "pause" | "resume" | "budget_decrease" | "budget_increase" | "launch_test";

export interface AllowedMove {
  moveId: string;
  kind: PlanActionKind;
  level: "campaign" | "adset" | "ad" | null;
  metaId: string | null;
  assetId: string | null;
  postId: string | null;
  previous: Record<string, unknown>;
  proposed: Record<string, unknown>;
  spendImpactMinor: bigint;
  fundedBy: string[];
  priority: number;
  reason: string;
  metrics: Record<string, unknown>;
}

/** The frozen comparison window: the last 3 complete, matured, covered account-local days at the current budget. */
export type BaselineWindow = AssessWindow & { from: string; to: string };

/** The record of the last confirmed increase on a scaling ad set, as the planner reads it (increases.ts). */
export interface ScalingRecord {
  id: string;
  status: IncreaseStatus;
  /** The verified budget before the increase: what a reverse goes back to. */
  previousBudgetMinor: bigint;
  /** What the increase set: a reverse runs only while the budget is still this. */
  newBudgetMinor: bigint;
  effectiveAt: Date;
  reviewDueAt: Date;
  /** The account's time zone: review dates are shown in it. */
  timezone: string;
  /** Why the record was settled (held, reversed, expired), as stored; null while unresolved. */
  statusReason: string | null;
  /** The stored review; null until reviewed (or when held without one, e.g. after an outside edit). */
  assessment: IncreaseAssessment | null;
}

/** An ad set funded from the scaling envelope (a promoted test, or a managed ad set being scaled). */
export interface ScalingLine {
  /** Meta id of the ad set whose daily budget is managed. */
  adsetMetaId: string;
  /** Meta id of its campaign (for scope checks and display). */
  campaignMetaId: string;
  /** Ad set name, for reasons and hold subjects. */
  name: string;
  /** Current daily budget on Meta, minor units; counts against the scaling envelope. */
  dailyBudgetMinor: bigint;
  /** No executed raising budget change exists for this ad set (it was promoted by a resume alone): its first increase is allowed. */
  neverRaised: boolean;
  /** The last confirmed increase; null when there is none, or when a later raise has no verified record. */
  record: ScalingRecord | null;
  /** The baseline an increase today would be judged against; null when 3 full matured, covered days since the last change do not exist yet. */
  baseline: BaselineWindow | null;
  /** When the last budget change reached Meta; null if never changed by Ads Pilot. Drives the cooldown. */
  lastChangeAt: Date | null;
  /** The last 3 matured account-local days, for the protective loss check. */
  recent: Window & { days: number };
}

/** One discovery test (discovery_tests row plus its evidence). */
export interface TestLine {
  /** discovery_tests.id */
  testId: string;
  /** Meta ad set id once on Meta; null while launching. */
  adsetMetaId: string | null;
  /** Meta campaign id once on Meta; null while launching. */
  campaignMetaId: string | null;
  /** Display name (hypothesis or creative name). */
  name: string;
  /** discovery_tests.state: launching, scheduled, unknown, testing, awaiting_attribution, ready_to_scale, scaling, ... */
  state: string;
  /** discovery_tests.started_at; null until delivery starts. */
  startedAt: Date | null;
  /** discovery_tests.paused_at: when its ad set was last recorded paused. Display only; whether it is paused now is `adsetStatus`. */
  pausedAt: Date | null;
  /** The ad set's status in the mirror (meta_objects.status); "PAUSED" is what "paused" means here. Null when not synced. */
  adsetStatus: string | null;
  /** The ad set's end time in the mirror (meta_objects.end_time); null when it has none or is not synced. */
  endTime: Date | null;
  /** discovery_tests.spend_minor (lifetime spend recorded on the test). */
  spendMinor: bigint;
  /** discovery_tests.daily_budget_minor */
  dailyBudgetMinor: bigint;
  /** discovery_tests.max_spend_minor: the approved exposure limit. */
  maxSpendMinor: bigint;
  /** discovery_tests.max_days: the approved exposure limit. */
  maxDays: number;
  /** testEvidence() for the ad set. */
  evidence: TestEvidence;
  /** judge() for this test with the brand's settings and data-age limit; null when no change is due. */
  verdict: Verdict | null;
  /**
   * True when the test's offer is not the offer whose economics this plan uses. Such a test can still be paused
   * (exposure limit, judge), but is never promoted: as a scaling line it would be judged on the wrong thresholds.
   */
  otherOffer: boolean;
  /** The last 3 full matured, covered days since its start (or last change): a promotion's frozen baseline. Null: not yet. */
  baseline: BaselineWindow | null;
}

/** A ranked candidate from the queue (approved Drive creative or reusable post). */
export interface CandidateLine {
  /** creative_assets id for Drive creatives; null for posts. */
  assetId: string | null;
  /** Page post id for reused posts; null for Drive creatives. */
  postId: string | null;
  /** Display name. */
  name: string;
  /** Queue rank, 1 = best. Lower ranks launch first. */
  rank: number;
  /** Why it earned its place, in plain words. */
  why: string;
}

export interface MovesInput {
  currency: string;
  authorized: CycleAction[];
  /** The standing authorization's daily budget (everything managed in this account). */
  dailyBudgetMinor: bigint;
  /** The authorization's reserve, never assigned. Null: not confirmed, so no budget increase, promotion or resume. */
  reserveMinor: bigint | null;
  /** The authorization's per-test daily budget. Null: not confirmed, so no new test. */
  testDailyMinor: bigint | null;
  thresholds: Thresholds;
  scaling: ScalingLine[];
  tests: TestLine[];
  candidates: CandidateLine[];
  /** Daily budget of this account's funded tests (FUNDED_STATES: launching, scheduled, unknown, testing, ready_to_scale) in its currency; per account, never brand-wide. */
  committedTestMinor: bigint;
  /**
   * Daily budgets of managed scaling ad sets that still spend but are not lines here (outside the authorized
   * campaigns, a different offer, budget set on the campaign): counted as committed in the scaling envelope,
   * so nothing offered here can eat into the testing allocation. Paused ones count 0.
   */
  otherScalingCommittedMinor: bigint;
  /** True when what some managed ad set spends is unknown (not synced, no known budget): every increase and promotion is held. */
  scalingExposureUnknown: boolean;
  /** autopilot_settings.scale_step_pct */
  scaleStepPct: number;
  /** autopilot_settings.scale_cooldown_hours: minimum time between budget changes on one ad set. */
  scaleCooldownHours: number;
  /** autopilot_settings.allow_reverse */
  allowReverse: boolean;
  /** autopilot_settings.min_purchases: purchase volume needed since the last change before another increase. */
  minPurchases: number;
  now: Date;
  /** The standing authorization's stop conditions with this account's managed results; null or absent when none are set. */
  stop?: StopInput | null;
  /**
   * The authorization's hard cash ceiling (cashCeiling in domain/budget): the room left under the worst case, and the account days
   * to its last day; or why no new spend can be guaranteed. Null or absent: no total limit was authorized.
   */
  cash?: { roomMinor: bigint; daysToExpiry: number; ceilingMinor?: bigint } | { blocked: string } | null;
  /** Days a new test runs (autopilot_settings.test_max_days); its window touches one more account day. Absent: charged to the authorization's last day. */
  testMaxDays?: number;
  /** The standing authorization's last moment (expires_at). A promotion sets the ad set's end date to it; null: no promotion is offered. */
  authorizationExpiresAt: Date | null;
}

/**
 * Stop conditions the owner set on the standing authorization (Ruling R31, I5), with the results they are judged on.
 * Results are this account's managed ad sets (its discovery tests and scaling ad sets) combined, matured days only.
 */
export interface StopInput {
  /** Stop when cost per purchase is above this, in the account currency; null = no cost per purchase stop. */
  cppMinor: bigint | null;
  /** ...on each of this many consecutive matured days (at least 1). */
  cppDays: number;
  /** Stop when ROAS over the authorization window is below this (basis points: 15000 = 1.5); null = no ROAS stop. */
  roasBp: number | null;
  /** The last cppDays matured account-local days, oldest first; a day without data has zero spend. */
  days: Array<{ date: string; spendMinor: bigint; purchases: number }>;
  /** From the authorization's first day through the last matured day; null when no day of it has matured. */
  window: { from: string; to: string; spendMinor: bigint; valueMinor: bigint } | null;
}

export interface Hold { subject: string; reason: string }

export const TEST_ALLOCATION_PCT = 20n;
/** Hold reasons when the account's standing authorization has no confirmed amount. */
export const CONFIRM_TEST_AMOUNT = "Confirm the test amount for this account";
export const CONFIRM_RESERVE = "Confirm the reserve for this account";
const PRIORITY: Record<PlanActionKind, number> = { pause: 10, resume: 25, budget_decrease: 20, budget_increase: 30, launch_test: 40 };
export const OTHER_OFFER = "Economics for this offer differ from the plan's offer; set them per offer first.";
export const EXPOSURE_UNKNOWN = "Spending on some managed ad sets is unknown; sync first.";
export const NO_END_DATE = "Promotion needs the last day of your authorization, to set the ad set's end date";
export const NEEDS_BASELINE = "Needs 3 full matured days at the current budget before an increase.";
export const NOT_RESTORED = "Its budget is no longer what the increase set, so the old amount is not restored.";
export const noRecord = (name: string) => `No verified record of the last increase on ${name}, so it is not raised or reversed automatically.`;
export const measuring = (name: string, due: Date, tz: string) => `The last increase on ${name} is still being measured; review due ${localDate(tz, due)}.`;
const KIND_WORDS: Record<PlanActionKind, string> = { pause: "pause", resume: "resume", budget_decrease: "budget decrease", budget_increase: "budget increase", launch_test: "launch a test" };

const s = (v: bigint | null | undefined) => (v === null || v === undefined ? null : v.toString());
const win = (w: Window & { days: number }) => ({ days: w.days, spendMinor: w.spendMinor.toString(), purchases: w.purchases, valueMinor: w.valueMinor.toString(), matured: w.matured });
/** The frozen baseline as the reviewed action carries it (strings and numbers), for recordIncrease at the cutoff. */
const baselineMetrics = (b: BaselineWindow) => ({ from: b.from, to: b.to, days: b.days, spendMinor: b.spendMinor.toString(), purchases: b.purchases, valueMinor: b.valueMinor.toString() });
const hoursBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 3_600_000;

/** Plain reason when a stop condition is breached, e.g. "Stopped: cost per purchase above PHP 400.00 for 2 days"; null otherwise. */
export function stopBreach(stop: StopInput | null | undefined, currency: string): string | null {
  if (!stop) return null;
  if (stop.cppMinor !== null && stop.cppDays >= 1 && stop.days.length >= stop.cppDays) {
    const last = stop.days.slice(-stop.cppDays);
    // each day spent money and each purchase cost more than the stop (no purchase at all counts once spend passes it)
    const over = last.every((d) => d.spendMinor > 0n && d.spendMinor > stop.cppMinor! * BigInt(Math.max(d.purchases, 1)));
    if (over) return `Stopped: cost per purchase above ${formatMoney(stop.cppMinor, currency)} for ${stop.cppDays} ${stop.cppDays === 1 ? "day" : "days"}`;
  }
  if (stop.roasBp !== null && stop.window && stop.window.spendMinor > 0n && stop.window.valueMinor * 10_000n < BigInt(stop.roasBp) * stop.window.spendMinor) {
    const roas = Math.floor(Number((stop.window.valueMinor * 100n) / stop.window.spendMinor)) / 100;
    return `Stopped: ROAS ${roas} since ${stop.window.from} is below ${stop.roasBp / 10_000}`;
  }
  return null;
}

/**
 * One account's money envelopes under its standing authorization: the testing allocation (20% of the daily budget) and
 * the scaling envelope (what is left after the reserve), with what the scaling ad sets already use. An unconfirmed
 * reserve counts as 0 here; allowedMoves then holds every increase, promotion and resume, so it funds nothing.
 */
export function envelopes(i: Pick<MovesInput, "dailyBudgetMinor" | "reserveMinor" | "scaling" | "otherScalingCommittedMinor">): { allocationMinor: bigint; scalingMinor: bigint; scalingCommittedMinor: bigint } {
  const allocationMinor = (i.dailyBudgetMinor * TEST_ALLOCATION_PCT) / 100n;
  const raw = i.dailyBudgetMinor - (i.reserveMinor ?? 0n) - allocationMinor;
  return { allocationMinor, scalingMinor: raw > 0n ? raw : 0n, scalingCommittedMinor: i.scaling.reduce((a, l) => a + l.dailyBudgetMinor, i.otherScalingCommittedMinor) };
}

export function allowedMoves(i: MovesInput): { moves: AllowedMove[]; holds: Hold[] } {
  const c = i.currency;
  const fmt = (v: bigint) => formatMoney(v, c);
  const moves: AllowedMove[] = [];
  const holds: Hold[] = [];
  const authorized = new Set<string>(i.authorized);

  /** Adds the move if its kind is authorized; otherwise records why it is held. */
  const offer = (mv: Omit<AllowedMove, "moveId" | "priority"> & { priority?: number }, subject: string): AllowedMove | null => {
    const moveId = `${mv.kind}:${mv.metaId ?? mv.assetId ?? mv.postId}`;
    if (moves.some((x) => x.moveId === moveId)) return null; // one move per kind and object
    if (!authorized.has(mv.kind)) {
      holds.push({ subject, reason: `Not in your standing authorization: ${KIND_WORDS[mv.kind]} is not allowed. ${mv.reason}` });
      return null;
    }
    const move: AllowedMove = { ...mv, moveId, priority: mv.priority ?? PRIORITY[mv.kind] };
    moves.push(move);
    return move;
  };

  // ---------------------------------------------------------------- 0. the owner's stop conditions (I5)
  // On a breach nothing that adds spend is offered (no increase, resume or launch); the spend that is running is
  // offered for a pause instead, and every move and the hold give the reason.
  const breach = stopBreach(i.stop, c);
  if (breach) {
    holds.push({ subject: "Stopped", reason: `${breach}. No budget increase, resume or new test is offered for this account until results recover or you change the authorization.` });
    const pause = (metaId: string, name: string, budget: bigint) => offer({
      kind: "pause", level: "adset", metaId, assetId: null, postId: null,
      previous: { status: "ACTIVE", dailyBudgetMinor: budget.toString() }, proposed: { status: "PAUSED" }, spendImpactMinor: -budget, fundedBy: [],
      reason: `${breach}. Pause ${name}.`, metrics: { rule: "stop_condition", stop: breach },
    }, name);
    for (const l of i.scaling) pause(l.adsetMetaId, l.name, l.dailyBudgetMinor);
    // a scheduled test is already on Meta and switches itself on at its start: it is paused too, once its ad set id is known
    for (const t of i.tests) {
      if (!["scheduled", "testing", "ready_to_scale"].includes(t.state) || t.adsetStatus === "PAUSED" || !t.adsetMetaId) continue;
      pause(t.adsetMetaId, t.name, t.dailyBudgetMinor);
    }
    return { moves, holds };
  }

  // ---------------------------------------------------------------- envelopes (copied from slotView / scalingEnvelope)
  // an unconfirmed reserve funds nothing (every increase, promotion and resume is held below); 0 only keeps the metrics defined
  const reserveMinor = i.reserveMinor ?? 0n;
  const { allocationMinor: allocation, scalingMinor: scalingTotal, scalingCommittedMinor: scalingCommitted } = envelopes(i);
  /** Budgets freed by pause moves on scaling ad sets; an increase drawing on one lists it in fundedBy. */
  const freedByPauses: Array<{ moveId: string; leftMinor: bigint }> = [];
  /** Money taken from pauses so far, and money reserved by funded moves so far. */
  let consumedFromPauses = 0n;
  let reserved = 0n;
  /**
   * Room in the scaling envelope without drawing on any more pauses. Negative when the ad sets already
   * use more than the envelope (e.g. the owner lowered the daily budget): pauses pay that overage down
   * first, so pause + increase never ends above daily - reserve - testing allocation.
   */
  const base = () => scalingTotal - scalingCommitted + consumedFromPauses - reserved;
  const freeNow = () => (base() > 0n ? base() : 0n);
  const envelopeMetrics = () => ({ scalingMinor: scalingTotal.toString(), scalingCommittedMinor: scalingCommitted.toString(), scalingFreeMinor: freeNow().toString(), reserveMinor: reserveMinor.toString(), testAllocationMinor: allocation.toString() });

  /** Reserve `need` from the free scaling envelope, then from pauses. Returns the funding pause ids, or null (nothing reserved). */
  const fund = (need: bigint): string[] | null => {
    const b = base();
    if (b >= need) { reserved += need; return []; }
    const shortfall = need - b; // includes paying down any overage
    let have = 0n;
    const used: typeof freedByPauses = [];
    for (const p of freedByPauses) {
      if (have >= shortfall) break;
      if (p.leftMinor <= 0n) continue;
      used.push(p);
      have += p.leftMinor;
    }
    if (have < shortfall) return null;
    let rest = shortfall;
    for (const p of used) {
      const take = p.leftMinor < rest ? p.leftMinor : rest;
      p.leftMinor -= take;
      rest -= take;
    }
    consumedFromPauses += shortfall;
    reserved += need;
    return used.map((p) => p.moveId);
  };
  /** Plain reason when `need` cannot be funded. */
  const noRoom = (need: bigint, what: string) => {
    const pending = freedByPauses.some((p) => p.leftMinor > 0n) ? ", even counting the pauses offered today" : "";
    return base() < 0n
      ? `the ad sets on the scaling budget already use ${fmt(scalingCommitted)} of its ${fmt(scalingTotal)}${pending}, so there is no room for ${what} of ${fmt(need)}.`
      : `the scaling budget has ${fmt(freeNow())} free (${fmt(scalingCommitted)} of ${fmt(scalingTotal)} committed${pending}) and ${what} needs ${fmt(need)}.`;
  };

  // ---------------------------------------------------------------- the hard cash ceiling
  // Each spend-adding move is charged at the overdelivery allowance for the days it can run, in the order moves are offered;
  // what does not fit in the room left is held. When the ceiling cannot be guaranteed, nothing that adds spend is offered.
  const cash = i.cash ?? null;
  let cashUsed = 0n;
  /** The hold reason when `dailyMinor` for `days` would not fit (null: fits, or no ceiling). Reserves nothing. */
  const cashProblem = (dailyMinor: bigint, days: number | null): string | null => {
    if (cash === null) return null;
    if ("blocked" in cash) return cash.blocked;
    const need = overdelivered(dailyMinor, days ?? cash.daysToExpiry);
    const room = cash.roomMinor - cashUsed;
    return need > room ? cashCeilingReason(need, room, cash.ceilingMinor ?? null, c) : null;
  };
  const chargeCash = (dailyMinor: bigint, days: number | null) => {
    if (cash !== null && !("blocked" in cash)) cashUsed += overdelivered(dailyMinor, days ?? cash.daysToExpiry);
  };

  const th = i.thresholds;
  const thProblem = th.currency !== c
    ? `The offer's economics are in ${th.currency}; this account reports in ${c}. No conversion is assumed, so nothing is scaled.`
    : th.maxCppMinor === null ? `No cost per purchase limit is set, so nothing is scaled. ${th.note}` : null;
  const maxCpp = th.currency === c ? th.maxCppMinor : null;
  const step = (budget: bigint) => (budget * BigInt(Math.floor(i.scaleStepPct))) / 100n;

  // ---------------------------------------------------------------- 1. protective pauses on scaling ad sets (loop.ts scaling_loss)
  const lossPaused = new Set<string>();
  if (maxCpp !== null) {
    for (const l of i.scaling) {
      const r = l.recent;
      const perf = performance(r, th);
      if (r.days >= 2 && r.spendMinor >= maxCpp * 3n && (r.purchases === 0 || (perf.cppMinor !== null && perf.cppMinor > maxCpp * 2n))) {
        const mv = offer({
          kind: "pause", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null,
          previous: { status: "ACTIVE", dailyBudgetMinor: l.dailyBudgetMinor.toString() }, proposed: { status: "PAUSED" }, spendImpactMinor: -l.dailyBudgetMinor, fundedBy: [],
          reason: `Pause ${l.name}: it is losing money, ${fmt(r.spendMinor)} for ${r.purchases} purchase(s) over the last ${r.days} matured day(s), against a ${fmt(maxCpp)} cost per purchase limit.`,
          metrics: { rule: "scaling_loss", recent: win(r), cppMinor: s(perf.cppMinor), maxCppMinor: maxCpp.toString() },
        }, l.name);
        lossPaused.add(l.adsetMetaId);
        if (mv) freedByPauses.push({ moveId: mv.moveId, leftMinor: l.dailyBudgetMinor });
      }
    }
  }

  // ---------------------------------------------------------------- 2. tests: exposure limits and judge() pauses
  const promotions: TestLine[] = [];
  for (const t of i.tests) {
    if (t.state === "scaling") continue; // scaling tests arrive as ScalingLines
    const effective = t.verdict?.state ?? t.state;
    const spent = t.spendMinor > t.evidence.spendMinor ? t.spendMinor : t.evidence.spendMinor;
    const hours = t.startedAt ? hoursBetween(t.startedAt, i.now) : 0;
    const atLimit = t.startedAt !== null && (spent >= t.maxSpendMinor || hours >= t.maxDays * 24);
    if (effective === "ready_to_scale" && t.adsetMetaId) { promotions.push(t); continue; }
    if (t.state !== "testing" && t.state !== "ready_to_scale") continue; // launching has nothing on Meta; awaiting_attribution is already paused
    if (t.adsetStatus === "PAUSED") continue; // never pause an ad set that is already paused
    const judgedPause = t.verdict?.pause === true;
    if (!atLimit && !judgedPause) continue;
    if (!t.adsetMetaId) { holds.push({ subject: t.name, reason: `Should be paused, but its ad set id is not known yet.` }); continue; }
    offer(testPause(t, atLimit, spent, hours, fmt), t.name);
  }

  // ---------------------------------------------------------------- 3. scaling ad sets: from the record of the last increase
  const increases: Array<{ l: ScalingLine; b: BaselineWindow; inc: bigint }> = [];
  for (const l of i.scaling) {
    if (lossPaused.has(l.adsetMetaId)) continue;
    if (thProblem) { holds.push({ subject: l.name, reason: thProblem }); continue; }
    const rec = l.record;
    // one unresolved increase per budget owner: nothing moves this budget until its review (it outlasts the cooldown)
    if (rec?.status === "unresolved") { holds.push({ subject: l.name, reason: measuring(l.name, rec.reviewDueAt, rec.timezone) }); continue; }
    if (l.lastChangeAt && hoursBetween(l.lastChangeAt, i.now) < i.scaleCooldownHours) {
      holds.push({ subject: l.name, reason: `Its budget changed ${Math.floor(hoursBetween(l.lastChangeAt, i.now))} h ago; the next change waits for the ${i.scaleCooldownHours}-hour cooldown.` });
      continue;
    }
    if (rec === null && !l.neverRaised) { holds.push({ subject: l.name, reason: noRecord(l.name) }); continue; }
    if (rec !== null && rec.status !== "passed") {
      // held, reversed or expired: automatic scaling of this ad set ends; only a verified reverse is offered
      if (rec.status === "held" && rec.assessment?.verdict === "reverse" && i.allowReverse) {
        // never let an old rollback overwrite a person's change: the budget must still be what the increase set
        if (l.dailyBudgetMinor !== rec.newBudgetMinor) { holds.push({ subject: l.name, reason: NOT_RESTORED }); continue; }
        offer({
          kind: "budget_decrease", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null,
          previous: { dailyBudgetMinor: l.dailyBudgetMinor.toString() }, proposed: { dailyBudgetMinor: rec.previousBudgetMinor.toString() },
          spendImpactMinor: rec.previousBudgetMinor - l.dailyBudgetMinor, fundedBy: [],
          reason: `Reverse the last increase on ${l.name}, ${fmt(l.dailyBudgetMinor)} back to ${fmt(rec.previousBudgetMinor)} a day: ${rec.assessment.explanation}`,
          metrics: { rule: "reverse", increaseRecordId: rec.id, verdict: rec.assessment.verdict, failed: rec.assessment.failed, assessmentVersion: rec.assessment.version },
        }, l.name);
        continue;
      }
      // the record's own reason first (an outside edit, an expired horizon, a changed purchase event), then its review
      const stored = rec.statusReason ?? rec.assessment?.explanation ?? null;
      holds.push({ subject: l.name, reason: stored ?? (l.dailyBudgetMinor !== rec.newBudgetMinor ? NOT_RESTORED : `The last increase on ${l.name} was not measured, so it is not raised again automatically.`) });
      continue;
    }
    // passed, or never raised (its first increase): the last 3 full days at this budget must meet the thresholds
    const b = l.baseline;
    if (b === null) { holds.push({ subject: l.name, reason: NEEDS_BASELINE }); continue; }
    const failed = pooledChecks(b, th, i.minPurchases);
    if (failed.length) { holds.push({ subject: l.name, reason: baselineHold(l, b, failed, th, i.minPurchases, fmt) }); continue; }
    const inc = step(l.dailyBudgetMinor);
    if (inc <= 0n) { holds.push({ subject: l.name, reason: `A ${i.scaleStepPct}% step on ${fmt(l.dailyBudgetMinor)} is too small to make.` }); continue; }
    increases.push({ l, b, inc });
  }

  // lowest cost per purchase over the baseline first (cross-multiplied), so the envelope goes to the strongest ad set
  increases.sort((x, y) => {
    const a = x.b.spendMinor * BigInt(y.b.purchases);
    const c = y.b.spendMinor * BigInt(x.b.purchases);
    return a < c ? -1 : a > c ? 1 : x.l.adsetMetaId.localeCompare(y.l.adsetMetaId);
  });
  for (const { l, b, inc } of increases) {
    const next = l.dailyBudgetMinor + inc;
    const cpp = b.purchases > 0 ? fmt(b.spendMinor / BigInt(b.purchases)) : "none";
    const why = `${l.record ? "its last increase passed review" : "it has not been raised since it became a scaling ad set"}, and from ${b.from} to ${b.to} it spent ${fmt(b.spendMinor)} for ${b.purchases} purchase(s) (cost per purchase ${cpp}, limit ${fmt(maxCpp!)}).`;
    const reason = `Raise ${l.name} from ${fmt(l.dailyBudgetMinor)} to ${fmt(next)} a day (+${i.scaleStepPct}%): ${why}`;
    if (i.reserveMinor === null) { holds.push({ subject: l.name, reason: CONFIRM_RESERVE }); continue; }
    if (i.scalingExposureUnknown) { holds.push({ subject: l.name, reason: `${EXPOSURE_UNKNOWN} It would scale otherwise (${why})` }); continue; }
    if (!authorized.has("budget_increase")) { offer({ kind: "budget_increase", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null, previous: {}, proposed: {}, spendImpactMinor: inc, fundedBy: [], reason, metrics: {} }, l.name); continue; }
    const overCash = cashProblem(inc, null);
    if (overCash) { holds.push({ subject: l.name, reason: `${overCash}. ${reason}` }); continue; }
    const envBefore = envelopeMetrics();
    const fundedBy = fund(inc);
    if (fundedBy === null) {
      holds.push({ subject: l.name, reason: `It would scale (${why}), but ${noRoom(inc, `the ${i.scaleStepPct}% step`)}` });
      continue;
    }
    chargeCash(inc, null);
    offer({
      kind: "budget_increase", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null,
      previous: { dailyBudgetMinor: l.dailyBudgetMinor.toString() }, proposed: { dailyBudgetMinor: next.toString() }, spendImpactMinor: inc, fundedBy,
      reason: fundedBy.length ? `${reason} Funded by pausing ${fundedBy.join(", ")}.` : reason,
      metrics: {
        rule: "increase", increaseKind: l.record ? "increase" : "promotion", lastIncreaseRecordId: l.record?.id ?? null, baseline: baselineMetrics(b),
        maxCppMinor: s(maxCpp), minRoas: th.minRoas, stepPct: i.scaleStepPct, ...envBefore,
      },
    }, l.name);
  }

  // ---------------------------------------------------------------- 4. promote ready tests into the scaling envelope (loop.ts promote)
  for (const t of promotions) {
    const subject = t.name;
    const verdictText = t.verdict?.reason ?? "Ready to scale.";
    const paused = t.adsetStatus === "PAUSED";
    const spent = t.spendMinor > t.evidence.spendMinor ? t.spendMinor : t.evidence.spendMinor;
    const hours = t.startedAt ? hoursBetween(t.startedAt, i.now) : 0;
    const atLimit = t.startedAt !== null && (spent >= t.maxSpendMinor || hours >= t.maxDays * 24);
    // a winner that cannot be promoted stops at its approved exposure, unless it is already paused
    const pauseInstead = () => { if (atLimit && !paused) offer(testPause(t, true, spent, hours, fmt), subject); };
    const waiting = paused ? "It stays paused until there is room." : atLimit ? "It reached its approved test limit, so it waits until there is room." : `It keeps running at ${fmt(t.dailyBudgetMinor)} as a test.`;
    if (i.reserveMinor === null) { holds.push({ subject, reason: CONFIRM_RESERVE }); pauseInstead(); continue; }
    // the ad set keeps the test's end date on Meta unless the promotion moves it, so without a last day there is no promotion
    const expires = i.authorizationExpiresAt;
    if (expires === null) { holds.push({ subject, reason: NO_END_DATE }); pauseInstead(); continue; }
    if (t.otherOffer) { holds.push({ subject, reason: OTHER_OFFER }); pauseInstead(); continue; }
    if (thProblem) { holds.push({ subject, reason: thProblem }); pauseInstead(); continue; }
    if (i.scalingExposureUnknown) { holds.push({ subject, reason: `${EXPOSURE_UNKNOWN} ${t.name} is ready to scale. ${waiting}` }); pauseInstead(); continue; }
    const inc = step(t.dailyBudgetMinor);
    const raise = inc > 0n;
    const next = t.dailyBudgetMinor + inc;
    if (!raise && !paused) { holds.push({ subject, reason: `A ${i.scaleStepPct}% step on ${fmt(t.dailyBudgetMinor)} is too small to make.` }); pauseInstead(); continue; }
    // the increase is recorded with a frozen baseline, so a promotion that raises needs one
    if (raise && t.baseline === null) { holds.push({ subject, reason: `${NEEDS_BASELINE} ${t.name} is ready to scale. ${waiting}` }); pauseInstead(); continue; }
    const resumeReason = `Turn ${t.name} back on as a scaling ad set at ${fmt(t.dailyBudgetMinor)} a day: ${verdictText}`;
    const raiseReason = `Promote ${t.name} to scaling and raise it from ${fmt(t.dailyBudgetMinor)} to ${fmt(next)} a day (+${i.scaleStepPct}%): ${verdictText}`;
    // authorization before money, so a refused move never reserves part of the envelope
    const refused: Array<[PlanActionKind, string]> = [];
    if (paused && !authorized.has("resume")) refused.push(["resume", resumeReason]);
    if (raise && !authorized.has("budget_increase")) refused.push(["budget_increase", raiseReason]);
    if (refused.length) {
      for (const [k, why] of refused) holds.push({ subject, reason: `Not in your standing authorization: ${KIND_WORDS[k]} is not allowed. ${why}` });
      pauseInstead();
      continue;
    }
    const envBefore = envelopeMetrics();
    // moving into the scaling envelope: the whole new budget must fit there (its test slot frees from tomorrow).
    // Charged once, even when the promotion is a resume plus an increase.
    const need = raise ? next : t.dailyBudgetMinor;
    // the cash ceiling: its whole new budget, to the authorization's last day
    const overCash = cashProblem(need, null);
    if (overCash) { holds.push({ subject, reason: `${overCash}. ${t.name} is ready to scale. ${waiting}` }); pauseInstead(); continue; }
    const pauseIds = fund(need);
    if (pauseIds === null) {
      holds.push({ subject, reason: `Ready to scale, but ${noRoom(need, "moving it onto the scaling budget")} ${waiting}` });
      pauseInstead();
      continue;
    }
    chargeCash(need, null);
    const funded = pauseIds.length ? ` Funded by pausing ${pauseIds.join(", ")}.` : "";
    // the completing move (the increase, or the resume when there is no raise) moves the end date to the authorization's last day
    const endDate = { previous: { endTime: t.endTime ? t.endTime.toISOString() : null }, proposed: { endTime: expires.toISOString() } };
    const endText = ` Its end date moves to ${manilaDate(expires)}, the last day of your authorization.`;
    const metrics = {
      rule: "promote", increaseKind: "promotion", testId: t.testId, spendMinor: spent.toString(), purchases: t.evidence.purchases, maxCppMinor: s(maxCpp), minRoas: th.minRoas, stepPct: i.scaleStepPct,
      envelopeChargeMinor: need.toString(), ...(t.baseline ? { baseline: baselineMetrics(t.baseline) } : {}), ...envBefore,
    };
    let resumeId: string | null = null;
    if (paused) {
      const r = offer({
        kind: "resume", level: "adset", metaId: t.adsetMetaId, assetId: null, postId: null,
        previous: { status: "PAUSED", dailyBudgetMinor: t.dailyBudgetMinor.toString(), ...(raise ? {} : endDate.previous) },
        proposed: { status: "ACTIVE", ...(raise ? {} : endDate.proposed) }, spendImpactMinor: t.dailyBudgetMinor, fundedBy: pauseIds,
        reason: `${resumeReason}${funded}${raise ? "" : endText}`, metrics,
      }, subject);
      if (!r) continue;
      resumeId = r.moveId;
    }
    if (raise) {
      offer({
        kind: "budget_increase", level: "adset", metaId: t.adsetMetaId, assetId: null, postId: null,
        previous: { dailyBudgetMinor: t.dailyBudgetMinor.toString(), ...endDate.previous }, proposed: { dailyBudgetMinor: next.toString(), ...endDate.proposed }, spendImpactMinor: inc,
        fundedBy: resumeId ? [resumeId, ...pauseIds] : pauseIds, reason: `${raiseReason}${funded}${endText}`, metrics,
      }, subject);
    }
  }

  // ---------------------------------------------------------------- 5. launch tests into fully funded slots (slotView)
  const testDaily = i.testDailyMinor;
  if (testDaily === null || testDaily <= 0n) {
    // only when launching is authorized: without authority (none, a currency mismatch, automation stopped) that hold already says why
    if (i.candidates.length && authorized.has("launch_test")) holds.push({ subject: "Testing", reason: CONFIRM_TEST_AMOUNT });
  } else {
    const free = allocation - i.committedTestMinor;
    const open = free > 0n ? free / testDaily : 0n;
    const unassigned = free - open * testDaily > 0n ? free - open * testDaily : 0n;
    const ranked = [...i.candidates].filter((x) => x.assetId || x.postId).sort((a, b) => a.rank - b.rank);
    const picked = ranked.slice(0, Number(open));
    const ledger = { allocationMinor: allocation.toString(), committedMinor: i.committedTestMinor.toString(), testDailyMinor: testDaily.toString(), openSlots: Number(open), unassignedMinor: unassigned.toString() };
    // the days its schedule window touches, as the cutoff's reservation will charge them
    const testDays = cash !== null && !("blocked" in cash) && i.testMaxDays !== undefined ? testWindowDays(i.testMaxDays, cash.daysToExpiry) : null;
    for (const cd of picked) {
      const overCash = authorized.has("launch_test") ? cashProblem(testDaily, testDays) : null;
      if (overCash) { holds.push({ subject: cd.name, reason: `${overCash}. Test ${cd.name} at ${fmt(testDaily)} a day waits.` }); continue; }
      const launched = offer({
        kind: "launch_test", level: null, metaId: null, assetId: cd.assetId, postId: cd.postId,
        previous: {}, proposed: { dailyBudgetMinor: testDaily.toString(), assetId: cd.assetId, postId: cd.postId, name: cd.name }, spendImpactMinor: testDaily, fundedBy: [],
        priority: PRIORITY.launch_test + cd.rank,
        reason: `Test ${cd.name} at ${fmt(testDaily)} a day (rank ${cd.rank}): ${cd.why}`,
        metrics: { rule: "test_slots", rank: cd.rank, ...ledger },
      }, cd.name);
      if (launched) chargeCash(testDaily, testDays);
    }
    if (ranked.length > picked.length) {
      holds.push({ subject: "Testing", reason: `${ranked.length - picked.length} more candidate(s) wait for a funded test slot: ${fmt(i.committedTestMinor)} of the ${fmt(allocation)} testing budget is committed${picked.length ? ` and ${picked.length} new test(s) are offered` : ""}; ${fmt(unassigned)} is left, less than one ${fmt(testDaily)} test.` });
    }
  }

  return { moves, holds };
}

function testPause(t: TestLine, atLimit: boolean, spent: bigint, hours: number, fmt: (v: bigint) => string): Omit<AllowedMove, "moveId" | "priority"> {
  const days = Math.floor((hours / 24) * 10) / 10;
  const figures = `${fmt(spent)} of ${fmt(t.maxSpendMinor)} spent over ${days} of ${t.maxDays} day(s), ${t.evidence.purchases} purchase(s)`;
  return {
    kind: "pause", level: "adset", metaId: t.adsetMetaId, assetId: null, postId: null,
    previous: { status: "ACTIVE", dailyBudgetMinor: t.dailyBudgetMinor.toString() }, proposed: { status: "PAUSED" }, spendImpactMinor: -t.dailyBudgetMinor, fundedBy: [],
    reason: atLimit ? `Reached its approved test limit: ${figures}. Pause ${t.name} while late purchases are counted.` : `Pause ${t.name}: ${t.verdict!.reason}`,
    metrics: { rule: atLimit ? "test_limit" : "test_judge", testId: t.testId, spendMinor: spent.toString(), maxSpendMinor: t.maxSpendMinor.toString(), hours: Math.floor(hours), maxDays: t.maxDays, purchases: t.evidence.purchases, verdict: t.verdict?.state ?? null },
  };
}

const CHECK_TEXT: Partial<Record<FailedCheck, (th: Thresholds, minPurchases: number, fmt: (v: bigint) => string) => string>> = {
  pooled_cpp: (th, _m, fmt) => `the cost per purchase is over the ${fmt(th.maxCppMinor!)} limit`,
  roas_floor: (th) => `ROAS is under the ${th.minRoas} floor`,
  min_purchases: (_t, m) => `fewer than ${m} purchases`,
};

/** Why the baseline does not support an increase, e.g. "Holding X at PHP 1,200.00 a day: from ... it spent ..., so fewer than 3 purchases." */
function baselineHold(l: ScalingLine, b: BaselineWindow, failed: FailedCheck[], th: Thresholds, minPurchases: number, fmt: (v: bigint) => string): string {
  const words = failed.map((f) => CHECK_TEXT[f]?.(th, minPurchases, fmt) ?? f).join("; ");
  return `Holding ${l.name} at ${fmt(l.dailyBudgetMinor)} a day: from ${b.from} to ${b.to} it spent ${fmt(b.spendMinor)} for ${b.purchases} purchase(s), so ${words}.`;
}
