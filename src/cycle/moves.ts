import { BASELINE_DAYS, performance, pooledChecks, type AssessWindow, type FailedCheck, type IncreaseAssessment, type Thresholds, type Window } from "@/autopilot/economics";
import type { TestEvidence, Verdict } from "@/autopilot/discovery";
import { editsLabel, waitingGap, type EditsChecked, type IncreaseStatus } from "./increases";
import { manualHold, OVERRIDE_DAYS } from "./outside-edits";
import { formatMoney } from "@/lib/money";
import { bpOf, cashCeilingReason, overdelivered, testWindowDays } from "@/domain/budget";
import type { CycleAction } from "./authorization";
import { manilaDate } from "./clock";
import { calendarFrom, earliestStart, launchReason, START_REASON } from "./calendar";
import { addDaysLocal, localDate } from "@/domain/slots";
import { exploreSlots } from "@/autopilot/organic-rank";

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
 *     (pauses pay down any over-commitment before funding); qualifying steps go by the lowest marginal cost
 *     per purchase of their passed review, then the larger extra contribution, then the ad set id;
 *   - every line is judged on its own offer's economics (resolved per offer, in the account currency); an
 *     offer without verified per-order costs is held "Profit unverified" before any record or profit rule;
 *   - every hold has a category (economics, evidence, capacity, authority), and scaling room left over is
 *     explained in one "Scaling budget" hold;
 *   - promote a ready test into the scaling envelope under the same envelope rule, charged once; a
 *     winner that is already paused gets only a resume that night (carrying its end date, at its test budget), never
 *     a pause; its first increase comes later, as for any ad set never raised;
 *   - launch the top-ranked candidates into fully funded test slots only, each with its calendar (calendar.ts): the earliest
 *     slot after tonight's run, its end (capped at the authorization's last day), the most it can spend and its next check;
 *     the ranked candidates beyond today's slots are listed as "next up" for tomorrow's slot, never as moves. One open
 *     slot in three goes to the exploration route (posts with no organic numbers yet, too little reach or too few
 *     comparable posts), so popularity never starves them; organic signal changes the order only, never a test's amount,
 *     and nothing in scaling, promotion or increase review reads it;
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
  /** The exact candidate a launch_test move tests (discovery_candidates.key); null for every other kind. */
  candidateKey: string | null;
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
  /** How the review checked for edits outside Ads Pilot (D11); null or absent when it does not say. */
  editsChecked?: EditsChecked | null;
  /** Unresolved and due: the dates the activity log could not be checked for, which the review waits on; null or absent otherwise. */
  waitingFor?: string[] | null;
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
  /** This ad set's own offer economics, in the account currency (evidence.ts resolves them per offer). */
  thresholds: Thresholds;
  /** The 7-day manual override (meta_objects.manual_override_until): while it is later than now nothing is offered (D13). */
  overrideUntil?: Date | null;
  /** When the edit that set the override was made, from the activity-log entry that set it; null when a snapshot difference set it. */
  overrideChangedAt?: Date | null;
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
  /** A second audience's test: its approved audience's name (cleaned when copied), so a promotion says which test it is. Null or absent: broad. */
  audienceName?: string | null;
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
  /** The test's own offer economics, in the account currency: a promotion is judged on these. */
  thresholds: Thresholds;
  /** The last 3 full matured, covered days since its start (or last change): a promotion's frozen baseline. Null: not yet. */
  baseline: BaselineWindow | null;
  /**
   * When its ad set last had an executed budget change, activation or resume: the changes the executor's cooldown guard counts
   * (domain/guards.ts). A promotion inside the cooldown is held at noon, so the plan never offers one the 10 PM run refuses.
   * Absent or null: none.
   */
  lastSpendChangeAt?: Date | null;
  /** As on ScalingLine: the ad set's 7-day manual override and when the edit was made. */
  overrideUntil?: Date | null;
  overrideChangedAt?: Date | null;
}

/** The most characters a move id may have (the plan submission's limit): a longer one is held, never truncated. */
export const MOVE_ID_MAX = 240;

/**
 * The move id of a launch of this exact candidate (its discovery_candidates key) to this audience: launch_test:<key> for the
 * broad audience (as every launch before audiences), launch_test:<key>@<audience ref> for an approved one.
 */
export function launchMoveId(key: string, audienceRef = "broad"): string {
  return audienceRef === "broad" ? `launch_test:${key}` : `launch_test:${key}@${audienceRef}`;
}

/** A ranked candidate from the queue (approved Drive creative or reusable post). */
export interface CandidateLine {
  /** Its immutable candidate key (discovery_candidates.key): one per creative version and offer, the launch move's id. */
  key: string;
  sourceType: "drive" | "post" | "instagram";
  /** The video id (Drive) or the Page post id (post). */
  sourceRef: string;
  /** The version of the creative it stands for (candidateVersion). */
  assetVersion: string;
  offerId: string | null;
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
  /** What the test would show, built by the server from the candidate's own fields (hypothesisFor); shown as text only. */
  hypothesis: string;
  /**
   * Instagram only (Part 2 final I5): the offer the post is paired with (by its account alone) and its landing page's host,
   * named in the launch's reason. Server values: never from a caption.
   */
  destination?: { offerName: string; host: string } | null;
  /** The audience the test runs to: "broad", or "<strategy>:<key>" of an approved audience (cycle/audiences.ts). One variable per test. */
  audienceRef: string;
  /** The audience's name, cleaned and bounded (untrusted text, shown only). */
  audienceName: string;
  /** Prospecting or retargeting, never counted as one. */
  funnel: "prospecting" | "retargeting";
  /**
   * How it competes for a test slot: "ranked" by its rank, or "explore" (a post with no organic numbers yet, too little reach
   * or too few comparable posts), which keeps one slot in three (exploreSlots). Drive creatives are ranked. An input read
   * from JSON without it is ranked.
   */
  route: "ranked" | "explore";
  /**
   * A post's organic standing as the planner may read it: its score among comparable posts (null on the exploration route),
   * its reach (null when it was not fetched, never 0) and one sentence. Never a caption, link or address. Null for Drive.
   * Organic signal changes the order and the route only, never the amount of a test.
   */
  organic: { score: number | null; reach: string | null; summary: string } | null;
  /**
   * When the post was published (ISO), for the exploration route's order: newest first, then key. Never the paid rank terms.
   * Null or absent: unknown, tried last.
   */
  publishedAt?: string | null;
  /**
   * Revalidation only: the start the stored action holds (an owner may have moved it), so the action is re-derived on its own
   * calendar. Never set from evidence: a noon move always starts at the earliest slot.
   */
  startAt?: Date;
}

/** Exploration-route order: published newest first (never the paid rank terms), then key; unknown publish times last. */
export function exploreOrder(a: { publishedAt?: string | null; key: string }, b: { publishedAt?: string | null; key: string }): number {
  const x = a.publishedAt ? Date.parse(a.publishedAt) : Number.NEGATIVE_INFINITY;
  const y = b.publishedAt ? Date.parse(b.publishedAt) : Number.NEGATIVE_INFINITY;
  return x !== y ? (y > x ? 1 : -1) : a.key.localeCompare(b.key);
}

/** A ranked candidate beyond today's open test slots: information for the owner and the planner, never a move. */
export interface NextUp { candidateKey: string; name: string; rank: number; earliestStartAt: string }
/** How many "next up" candidates are listed. */
export const NEXT_UP_MAX = 5;

export interface MovesInput {
  currency: string;
  authorized: CycleAction[];
  /** The standing authorization's daily budget (everything managed in this account). */
  dailyBudgetMinor: bigint;
  /** The authorization's reserve, never assigned. Null: not confirmed, so no budget increase, promotion or resume. */
  reserveMinor: bigint | null;
  /** The authorization's per-test daily budget. Null: not confirmed, so no new test. */
  testDailyMinor: bigint | null;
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
  /**
   * The brand policy's Largest single increase (%), in basis points (max_increase_pct_bp). The 10 PM run refuses any one change
   * above it (budgetHeadroom), so no step is offered above it. Null: not set.
   */
  maxIncreasePctBp: number | null;
  /** The brand policy's Largest single increase (amount, max_increase_minor), the same way. Null: not set. Both null: no increase can be sent. */
  maxIncreaseMinor: bigint | null;
  /** autopilot_settings.scale_cooldown_hours ("Between increases"): minimum time between budget changes on one ad set. */
  scaleCooldownHours: number;
  /**
   * The brand policy's cooldown_hours ("Cooldown between changes"), which the 10 PM run enforces (preflight). Null: no policy
   * row. Noon waits for the longer of the two (effectiveCooldownHours), so it never offers what 10 PM would refuse (D24).
   */
  policyCooldownHours: number | null;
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
  /** Days a new test runs (autopilot_settings.test_max_days); its window touches one more account day. */
  testMaxDays: number;
  /** autopilot_settings.conversion_lag_hours: a test's first verdict can be made this long after its start. */
  conversionLagHours: number;
  /** The brand's most one test may spend (testMaxSpendMinor), only when its settings are in this account's currency; else null. */
  testMaxSpendCapMinor: bigint | null;
  /** The standing authorization's last moment (expires_at). A promotion sets the ad set's end date to it; null: no promotion is offered. */
  authorizationExpiresAt: Date | null;
  /** The account's time zone, for dates in reasons (default Asia/Manila). */
  timezone?: string;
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

/**
 * Why something is not offered. `economics`: the profit rule rejected it (or profit cannot be verified); `evidence`: the data
 * does not yet say (maturing, missing, unmeasured); `capacity`: it qualifies but waits for room, cooldown or the cash ceiling;
 * `authority`: the owner's authorization does not allow it.
 */
export type HoldCategory = "economics" | "evidence" | "capacity" | "authority";
/**
 * A move the rules did not offer today, and why. Its sentence is the owner's; the optional ids say what it is about (an ad set or
 * campaign, a test, a candidate), `failedChecks` names the checks that failed in plain words ("cost per extra purchase") and
 * `amountMinor` is the daily increase it blocks. A hold is a record, never an action: nothing reads it to decide what runs.
 */
export interface Hold {
  subject: string; reason: string; category: HoldCategory; metrics?: Record<string, unknown>;
  metaId?: string; testId?: string; candidateKey?: string; failedChecks?: string[]; amountMinor?: bigint;
  /** The account's testing as a whole is held (no new test tonight), not one candidate or ad set. */
  testing?: true;
}
type HoldIds = Pick<Hold, "metaId" | "testId" | "candidateKey" | "failedChecks" | "amountMinor" | "testing">;
/** The subject a whole-testing hold is shown under. */
export const TESTING_HOLD = "Testing";

/** The plain words for a failed check, as a hold record names it. Checks with no owner-facing name are left out. */
const CHECK_LABEL: Partial<Record<FailedCheck, string>> = {
  marginal_cpp: "cost per extra purchase", contribution: "cost per extra purchase", no_lift: "cost per extra purchase",
  pooled_cpp: "cost per purchase", roas_floor: "ROAS floor", min_purchases: "minimum purchases", min_evidence: "minimum purchases",
  immature: "matured days", coverage: "matured days", window: "matured days", no_spend_delta: "matured days",
};
export function checkLabels(failed: readonly string[]): string[] {
  return [...new Set(failed.map((f) => CHECK_LABEL[f as FailedCheck]).filter((x): x is string => !!x))];
}
/** Only the ids that are set, so a hold without them stays exactly as it was. */
function holdIds(ids: HoldIds | undefined): HoldIds {
  const out: HoldIds = {};
  if (!ids) return out;
  if (ids.metaId) out.metaId = ids.metaId;
  if (ids.testId) out.testId = ids.testId;
  if (ids.candidateKey) out.candidateKey = ids.candidateKey;
  if (ids.testing) out.testing = true;
  if (ids.failedChecks?.length) out.failedChecks = ids.failedChecks;
  if (ids.amountMinor !== undefined && ids.amountMinor > 0n) out.amountMinor = ids.amountMinor;
  return out;
}

/** One step on a budget, and the brand policy limit that capped it (null: Increase per step itself). */
interface Step { inc: bigint; cappedBy: "policy_pct" | "policy_abs" | null }

export const TEST_ALLOCATION_PCT = 20n;
/** Hold reasons when the account's standing authorization has no confirmed amount. */
export const CONFIRM_TEST_AMOUNT = "Confirm the test amount for this account";
export const CONFIRM_RESERVE = "Confirm the reserve for this account";
/** Record statuses whose stored assessment is a measured result; unresolved and expired ones show no verdict. */
export const MEASURED: IncreaseStatus[] = ["passed", "held", "reversed"];
const PRIORITY: Record<PlanActionKind, number> = { pause: 10, resume: 25, budget_decrease: 20, budget_increase: 30, launch_test: 40 };
/** The hold for an offer whose per-order costs are not verified: new tests only, never scaling. */
export const profitUnverified = (name: string, th: Thresholds) =>
  `Profit unverified: per-order costs for this offer are not verified, so ${name} is not scaled; only new tests are offered. ${th.note}`;
export const EXPOSURE_UNKNOWN = "Spending on some managed ad sets is unknown; sync first.";
/** Hold reason for every increase and promotion when the brand policy has no per-change limit: the 10 PM run refuses them all. */
export const NO_INCREASE_LIMIT = "No Largest single increase is set in Settings, Automation, so no increase can be sent";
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

/** The cooldown noon applies: the longer of "Between increases" and the brand policy's "Cooldown between changes" (D24). */
export function effectiveCooldownHours(i: Pick<MovesInput, "scaleCooldownHours" | "policyCooldownHours">): number {
  return Math.max(i.scaleCooldownHours, i.policyCooldownHours ?? 0);
}

/** Why a line waits for its cooldown, naming both settings (or "Between increases" alone when there is no policy). */
export function cooldownHold(i: Pick<MovesInput, "scaleCooldownHours" | "policyCooldownHours">, hoursAgo: number): string {
  const a = i.scaleCooldownHours;
  if (i.policyCooldownHours === null) return `Its budget changed ${hoursAgo} h ago; the next change waits for the ${a}-hour cooldown (Between increases: ${a} h).`;
  return `Its budget changed ${hoursAgo} h ago; the next change waits for the ${effectiveCooldownHours(i)}-hour cooldown (Between increases: ${a} h; Cooldown between changes: ${i.policyCooldownHours} h).`;
}

export function allowedMoves(i: MovesInput): { moves: AllowedMove[]; holds: Hold[]; nextUp: NextUp[] } {
  const c = i.currency;
  const fmt = (v: bigint) => formatMoney(v, c);
  const moves: AllowedMove[] = [];
  const holds: Hold[] = [];
  const nextUp: NextUp[] = [];
  const authorized = new Set<string>(i.authorized);

  /** Adds the move if its kind is authorized; otherwise records why it is held. */
  const offer = (mv: Omit<AllowedMove, "moveId" | "priority" | "candidateKey"> & { priority?: number; candidateKey?: string | null; audienceRef?: string }, subject: string): AllowedMove | null => {
    const { audienceRef, ...rest } = mv;
    mv = rest;
    const moveId = mv.kind === "launch_test" && mv.candidateKey ? launchMoveId(mv.candidateKey, audienceRef) : `${mv.kind}:${mv.metaId ?? mv.assetId ?? mv.postId}`;
    if (moves.some((x) => x.moveId === moveId)) return null; // one move per kind and object (a launch: per candidate)
    if (!authorized.has(mv.kind)) {
      holds.push({ subject, category: "authority", reason: `Not in your standing authorization: ${KIND_WORDS[mv.kind]} is not allowed. ${mv.reason}`, ...(Object.keys(mv.metrics).length ? { metrics: mv.metrics } : {}) });
      return null;
    }
    const move: AllowedMove = { ...mv, moveId, candidateKey: mv.kind === "launch_test" ? mv.candidateKey ?? null : null, priority: mv.priority ?? PRIORITY[mv.kind] };
    moves.push(move);
    return move;
  };

  // ---------------------------------------------------------------- 0. the owner's stop conditions (I5)
  // On a breach nothing that adds spend is offered (no increase, resume or launch); the spend that is running is
  // offered for a pause instead, and every move and the hold give the reason.
  const breach = stopBreach(i.stop, c);
  if (breach) {
    holds.push({ subject: "Stopped", category: "authority", reason: `${breach}. No budget increase, resume or new test is offered for this account until results recover or you change the authorization.` });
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
    return { moves, holds, nextUp };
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

  const cashCategory: HoldCategory = cash !== null && "blocked" in cash ? "authority" : "capacity";
  const hold = (subject: string, category: HoldCategory, reason: string, metrics?: Record<string, unknown>, ids?: HoldIds) => {
    holds.push({ subject, category, reason, ...(metrics ? { metrics } : {}), ...holdIds(ids) });
  };
  /**
   * Why an offer's economics cannot judge scaling, or null when they can. Checked before any profit rule or increase record:
   * without verified per-order costs (targets only, or nothing) nothing is scaled or promoted ("Profit unverified").
   */
  const econProblem = (th: Thresholds, name: string): string | null =>
    th.currency !== c ? `The offer's economics are in ${th.currency}; this account reports in ${c}. No conversion is assumed, so nothing is scaled.`
      : th.basis !== "verified" || th.maxCppMinor === null || th.contributionBeforeAdsMinor === null ? profitUnverified(name, th) : null;
  /**
   * One step on `budget`: the smallest of Increase per step and the brand policy's per-change limits that are set (percent and
   * amount), because the 10 PM run refuses any change above those limits (budgetHeadroom). `cappedBy` names the limit that bound.
   */
  const noIncreaseLimit = i.maxIncreasePctBp === null && i.maxIncreaseMinor === null;
  const step = (budget: bigint): Step => {
    let inc = (budget * BigInt(Math.floor(i.scaleStepPct))) / 100n;
    let cappedBy: Step["cappedBy"] = null;
    if (i.maxIncreasePctBp !== null && bpOf(budget, i.maxIncreasePctBp) < inc) { inc = bpOf(budget, i.maxIncreasePctBp); cappedBy = "policy_pct"; }
    if (i.maxIncreaseMinor !== null && i.maxIncreaseMinor < inc) { inc = i.maxIncreaseMinor; cappedBy = "policy_abs"; }
    return { inc, cappedBy };
  };
  /** "Increase per step is 50%, but Largest single increase in Settings, Automation is 20%", for a capped step. */
  const capNote = (st: Step) =>
    `Increase per step is ${i.scaleStepPct}%, but Largest single increase in Settings, Automation is ${st.cappedBy === "policy_abs" ? fmt(i.maxIncreaseMinor!) : `${i.maxIncreasePctBp! / 100}%`}`;
  /** The step as a move's reason shows it: "+20%", or the amount and the limit that capped it. */
  const stepLabel = (st: Step) => (st.cappedBy ? `+${fmt(st.inc)}; ${capNote(st)}` : `+${i.scaleStepPct}%`);
  const stepName = (st: Step) => (st.cappedBy ? `the ${fmt(st.inc)} step` : `the ${i.scaleStepPct}% step`);
  const tooSmallToMake = (budget: bigint, st: Step) =>
    st.cappedBy ? `${capNote(st)}, so the step on ${fmt(budget)} is too small to make.` : `A ${i.scaleStepPct}% step on ${fmt(budget)} is too small to make.`;
  /**
   * Why a step `st` on `budget` can never be measured, or null: its review needs at least one max cost per purchase of extra
   * spend over the review days (assessIncrease), and a fixed past window does not grow by waiting. The owner's step is not changed.
   */
  const unmeasurable = (budget: bigint, st: Step, maxCpp: bigint): string | null => {
    const extra = st.inc * BigInt(BASELINE_DAYS);
    if (extra >= maxCpp) return null;
    const adds = `adds ${fmt(extra)} over the ${BASELINE_DAYS} review days, less than the ${fmt(maxCpp)} needed to judge it.`;
    return st.cappedBy
      ? `${capNote(st)}, so the step on ${fmt(budget)} ${adds} Raise both, or use a larger test amount.`
      : `A ${i.scaleStepPct}% step on ${fmt(budget)} ${adds} Raise Increase per step and Largest single increase in Settings, Automation together, or use a larger test amount.`;
  };
  /**
   * The one stored verdict on a scaling line's last increase, for its move or hold. Only a measured review (passed, held,
   * reversed) shows the assessment's verdict and figures; unresolved and expired records show none (an expired record's
   * assessment may rest on unconfirmed days).
   */
  const lineMetrics = (l: ScalingLine): Record<string, unknown> => {
    const rec = l.record;
    const a = rec && MEASURED.includes(rec.status) ? rec.assessment : null;
    return {
      increaseRecordId: rec?.id ?? null, increaseStatus: rec?.status ?? null, verdict: a?.verdict ?? null, assessmentVersion: a?.version ?? null, failed: a?.failed ?? [],
      extraSpendMinor: s(a?.extraSpendMinor), extraPurchases: a?.extraPurchases ?? null,
      ...(a?.marginalCppDisplayMinor != null ? { incrementalCppMinor: a.marginalCppDisplayMinor.toString() } : {}),
      incrementalContributionMinor: s(a?.extraContributionMinor), maxCppMinor: l.thresholds.currency === c ? s(l.thresholds.maxCppMinor) : null,
      // how the stored review checked for edits outside Ads Pilot, beside its result (D11)
      ...(a && rec?.editsChecked ? { editsChecked: editsLabel(rec.editsChecked) } : {}),
    };
  };
  /**
   * The noon hold of an ad set under the 7-day manual override (D13): the 10 PM run refuses any change to it, so nothing is
   * offered; null when there is no override in force.
   */
  const overrideHold = (x: { overrideUntil?: Date | null; overrideChangedAt?: Date | null }): string | null => {
    if (!x.overrideUntil || x.overrideUntil <= i.now) return null;
    const tz = i.timezone ?? "Asia/Manila";
    // the edit's own time when an activity entry set it ("changed on"); else when the refresh noticed it (the hold's start)
    if (x.overrideChangedAt) return manualHold(localDate(tz, x.overrideChangedAt), localDate(tz, x.overrideUntil));
    return manualHold(localDate(tz, new Date(x.overrideUntil.getTime() - OVERRIDE_DAYS * 86_400_000)), localDate(tz, x.overrideUntil), "noticed");
  };

  // ---------------------------------------------------------------- 1. protective pauses on scaling ad sets (loop.ts scaling_loss)
  const lossPaused = new Set<string>();
  for (const l of i.scaling) {
    if (overrideHold(l)) continue; // held below: the 10 PM run would refuse the pause
    const lth = l.thresholds;
    const maxCpp = lth.currency === c ? lth.maxCppMinor : null;
    if (maxCpp === null) continue;
    const r = l.recent;
    const perf = performance(r, lth);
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

  // ---------------------------------------------------------------- 2. tests: exposure limits and judge() pauses
  const promotions: TestLine[] = [];
  for (const t of i.tests) {
    if (t.state === "scaling") continue; // scaling tests arrive as ScalingLines
    const manual = overrideHold(t);
    if (manual) { hold(t.name, "authority", manual, undefined, { metaId: t.adsetMetaId ?? undefined, testId: t.testId }); continue; }
    const effective = t.verdict?.state ?? t.state;
    const spent = t.spendMinor > t.evidence.spendMinor ? t.spendMinor : t.evidence.spendMinor;
    const hours = t.startedAt ? hoursBetween(t.startedAt, i.now) : 0;
    const atLimit = t.startedAt !== null && (spent >= t.maxSpendMinor || hours >= t.maxDays * 24);
    if (effective === "ready_to_scale" && t.adsetMetaId) { promotions.push(t); continue; }
    if (t.state !== "testing" && t.state !== "ready_to_scale") continue; // launching has nothing on Meta; awaiting_attribution is already paused
    if (t.adsetStatus === "PAUSED") continue; // never pause an ad set that is already paused
    const judgedPause = t.verdict?.pause === true;
    if (!atLimit && !judgedPause) continue;
    if (!t.adsetMetaId) { hold(t.name, "evidence", `Should be paused, but its ad set id is not known yet.`, undefined, { testId: t.testId }); continue; }
    offer(testPause(t, atLimit, spent, hours, fmt), t.name);
  }

  // ---------------------------------------------------------------- 3. scaling ad sets: from the record of the last increase
  const increases: Array<{ l: ScalingLine; b: BaselineWindow; st: Step; lm: Record<string, unknown> }> = [];
  /** What happened to the steps that qualified, so room left over is explained by what actually happened. */
  let passedRule = 0;
  let deferredForCapacity = 0;
  /** Lines (and promotions) held only because their step is too small to measure. */
  let tooSmall = 0;
  const cooldown = effectiveCooldownHours(i);
  const inCooldown = (l: ScalingLine) => l.lastChangeAt !== null && hoursBetween(l.lastChangeAt, i.now) < cooldown;
  /** The reverse of a held increase whose stored review said "reverse" (judged then on its stored economics), while the budget is still what it set. */
  const offerReverse = (l: ScalingLine, rec: ScalingRecord, lm: Record<string, unknown>) => offer({
    kind: "budget_decrease", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null,
    previous: { dailyBudgetMinor: l.dailyBudgetMinor.toString() }, proposed: { dailyBudgetMinor: rec.previousBudgetMinor.toString() },
    spendImpactMinor: rec.previousBudgetMinor - l.dailyBudgetMinor, fundedBy: [],
    reason: `Reverse the last increase on ${l.name}, ${fmt(l.dailyBudgetMinor)} back to ${fmt(rec.previousBudgetMinor)} a day: ${rec.assessment!.explanation}`,
    metrics: { rule: "reverse", ...lm },
  }, l.name);
  const reversible = (rec: ScalingRecord | null): boolean => rec?.status === "held" && rec.assessment?.verdict === "reverse" && i.allowReverse;
  for (const l of i.scaling) {
    if (lossPaused.has(l.adsetMetaId)) continue;
    const th = l.thresholds;
    const lm = lineMetrics(l);
    /** A hold on this line: its ad set, the increase it blocks and the checks that failed (from its stored review, plus `more`). */
    const lineHold = (category: HoldCategory, reason: string, m: Record<string, unknown>, more: string[] = []) =>
      hold(l.name, category, reason, m, { metaId: l.adsetMetaId, amountMinor: step(l.dailyBudgetMinor).inc, failedChecks: [...checkLabels((m.failed as string[] | undefined) ?? []), ...more] });
    const rec = l.record;
    // a person changed it in Ads Manager: left alone until the 7-day override ends (D13), before any other rule
    const manual = overrideHold(l);
    if (manual) { lineHold("authority", manual, lm); continue; }
    // this offer's own economics first: without verified costs no record or profit rule can make it scalable. Only increases and
    // promotions are blocked: a reverse its review already called for still reduces spend.
    const econ = econProblem(th, l.name);
    if (econ) {
      if (rec && reversible(rec) && !inCooldown(l) && l.dailyBudgetMinor === rec.newBudgetMinor) { offerReverse(l, rec, lm); continue; }
      lineHold("economics", econ, lm);
      continue;
    }
    // one unresolved increase per budget owner: nothing moves this budget until its review (it outlasts the cooldown)
    if (rec?.status === "unresolved") {
      // due, but waiting because edits outside Ads Pilot could not be checked: say so, never a review date already past
      lineHold("evidence", rec.waitingFor?.length ? waitingGap(rec.waitingFor) : measuring(l.name, rec.reviewDueAt, rec.timezone), lm);
      continue;
    }
    if (inCooldown(l) && l.lastChangeAt) {
      // waiting only if it can be raised once the cooldown ends: never raised, or its last increase passed
      if (rec === null ? l.neverRaised : rec.status === "passed") deferredForCapacity++;
      lineHold("capacity", cooldownHold(i, Math.floor(hoursBetween(l.lastChangeAt, i.now))), lm);
      continue;
    }
    if (rec === null && !l.neverRaised) { lineHold("evidence", noRecord(l.name), lm); continue; }
    if (rec !== null && rec.status !== "passed") {
      // held, reversed or expired: automatic scaling of this ad set ends; only a verified reverse is offered
      if (reversible(rec)) {
        // never let an old rollback overwrite a person's change: the budget must still be what the increase set
        if (l.dailyBudgetMinor !== rec.newBudgetMinor) { lineHold("evidence", NOT_RESTORED, lm, ["budget restored"]); continue; }
        offerReverse(l, rec, lm);
        continue;
      }
      // the record's own reason first (an outside edit, an expired horizon, a changed purchase event), then its review
      const stored = rec.statusReason ?? rec.assessment?.explanation ?? null;
      // a measured review that failed rejects on economics; an expired or unmeasured record lacks the evidence
      const category: HoldCategory = rec.status !== "expired" && rec.assessment ? "economics" : "evidence";
      lineHold(category, stored ?? (l.dailyBudgetMinor !== rec.newBudgetMinor ? NOT_RESTORED : `The last increase on ${l.name} was not measured, so it is not raised again automatically.`), lm,
        !stored && l.dailyBudgetMinor !== rec.newBudgetMinor ? ["budget restored"] : []);
      continue;
    }
    // passed, or never raised (its first increase): the last 3 full days at this budget must meet the thresholds
    const b = l.baseline;
    if (b === null) { lineHold("evidence", NEEDS_BASELINE, lm, ["matured days"]); continue; }
    const failed = pooledChecks(b, th, i.minPurchases);
    if (failed.length) { lineHold("economics", baselineHold(l, b, failed, th, i.minPurchases, fmt), { ...lm, failed: [...(lm.failed as FailedCheck[]), ...failed] }); continue; }
    if (noIncreaseLimit) { lineHold("authority", NO_INCREASE_LIMIT, lm); continue; }
    const st = step(l.dailyBudgetMinor);
    if (st.inc <= 0n) { lineHold("capacity", tooSmallToMake(l.dailyBudgetMinor, st), lm); continue; }
    const small = unmeasurable(l.dailyBudgetMinor, st, th.maxCppMinor!);
    if (small) { tooSmall++; lineHold("capacity", small, lm); continue; }
    passedRule++;
    increases.push({ l, b, st, lm });
  }

  // Qualifying steps by the lowest defensible marginal cost per purchase of their passed review (exact, cross-multiplied),
  // then the larger extra contribution, then the ad set id. A first increase (never raised) has no marginal figure and goes last.
  const passed = (l: ScalingLine) => (l.record?.status === "passed" ? l.record.assessment : null);
  increases.sort((x, y) => {
    const ax = passed(x.l), ay = passed(y.l);
    const mx = ax?.marginalCpp ?? null, my = ay?.marginalCpp ?? null;
    if (mx && my) {
      const a = mx.spendMinor * BigInt(my.purchases);
      const b = my.spendMinor * BigInt(mx.purchases);
      if (a !== b) return a < b ? -1 : 1;
    } else if (mx || my) return mx ? -1 : 1;
    const cx = ax?.extraContributionMinor ?? null, cy = ay?.extraContributionMinor ?? null;
    if (cx !== null && cy !== null && cx !== cy) return cx > cy ? -1 : 1;
    if ((cx === null) !== (cy === null)) return cx !== null ? -1 : 1;
    return x.l.adsetMetaId.localeCompare(y.l.adsetMetaId);
  });
  for (const { l, b, st, lm } of increases) {
    const inc = st.inc;
    const incHold = (category: HoldCategory, reason: string) => hold(l.name, category, reason, lm, { metaId: l.adsetMetaId, amountMinor: inc, failedChecks: checkLabels((lm.failed as string[] | undefined) ?? []) });
    const th = l.thresholds;
    const maxCpp = th.maxCppMinor!;
    const next = l.dailyBudgetMinor + inc;
    const cpp = b.purchases > 0 ? fmt(b.spendMinor / BigInt(b.purchases)) : "none";
    const a = passed(l);
    const review = a?.marginalCppDisplayMinor != null && a.extraContributionMinor !== null
      ? `its last increase passed review (marginal cost per purchase ${fmt(a.marginalCppDisplayMinor)}, extra contribution ${fmt(a.extraContributionMinor)})`
      : l.record ? "its last increase passed review" : "it has not been raised since it became a scaling ad set";
    const why = `${review}, and from ${b.from} to ${b.to} it spent ${fmt(b.spendMinor)} for ${b.purchases} purchase(s) (cost per purchase ${cpp}, limit ${fmt(maxCpp)}).`;
    const reason = `Raise ${l.name} from ${fmt(l.dailyBudgetMinor)} to ${fmt(next)} a day (${stepLabel(st)}): ${why}`;
    if (i.reserveMinor === null) { incHold("authority", CONFIRM_RESERVE); continue; }
    if (i.scalingExposureUnknown) { incHold("evidence", `${EXPOSURE_UNKNOWN} It would scale otherwise (${why})`); continue; }
    if (!authorized.has("budget_increase")) { offer({ kind: "budget_increase", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null, previous: {}, proposed: {}, spendImpactMinor: inc, fundedBy: [], reason, metrics: lm }, l.name); continue; }
    // it passed the profit rule; what follows only defers it for room
    const overCash = cashProblem(inc, null);
    if (overCash) { deferredForCapacity++; incHold(cashCategory, `${overCash}. ${reason}`); continue; }
    const envBefore = envelopeMetrics();
    const fundedBy = fund(inc);
    if (fundedBy === null) {
      deferredForCapacity++;
      incHold("capacity", `It would scale (${why}), but ${noRoom(inc, stepName(st))}`);
      continue;
    }
    chargeCash(inc, null);
    offer({
      kind: "budget_increase", level: "adset", metaId: l.adsetMetaId, assetId: null, postId: null,
      previous: { dailyBudgetMinor: l.dailyBudgetMinor.toString() }, proposed: { dailyBudgetMinor: next.toString() }, spendImpactMinor: inc, fundedBy,
      reason: fundedBy.length ? `${reason} Funded by pausing ${fundedBy.join(", ")}.` : reason,
      metrics: {
        rule: "increase", increaseKind: l.record ? "increase" : "promotion", lastIncreaseRecordId: l.record?.id ?? null, baseline: baselineMetrics(b),
        ...lm, minRoas: th.minRoas, stepPct: i.scaleStepPct, stepMinor: inc.toString(), cappedBy: st.cappedBy, ...envBefore,
      },
    }, l.name);
  }

  // ---------------------------------------------------------------- 4. promote ready tests into the scaling envelope (loop.ts promote)
  for (const t of promotions) {
    const subject = t.name;
    const ph = (category: HoldCategory, reason: string) => hold(subject, category, reason, undefined, { metaId: t.adsetMetaId ?? undefined, testId: t.testId });
    const th = t.thresholds;
    const verdictText = t.verdict?.reason ?? "Ready to scale.";
    const paused = t.adsetStatus === "PAUSED";
    const spent = t.spendMinor > t.evidence.spendMinor ? t.spendMinor : t.evidence.spendMinor;
    const hours = t.startedAt ? hoursBetween(t.startedAt, i.now) : 0;
    const atLimit = t.startedAt !== null && (spent >= t.maxSpendMinor || hours >= t.maxDays * 24);
    // a winner that cannot be promoted stops at its approved exposure, unless it is already paused
    const pauseInstead = () => { if (atLimit && !paused) offer(testPause(t, true, spent, hours, fmt), subject); };
    const waiting = paused ? "It stays paused until there is room." : atLimit ? "It reached its approved test limit, so it waits until there is room." : `It keeps running at ${fmt(t.dailyBudgetMinor)} as a test.`;
    // its own offer's economics first: an offer without verified costs is never promoted
    const econ = econProblem(th, t.name);
    if (econ) { ph("economics", econ); pauseInstead(); continue; }
    if (i.reserveMinor === null) { ph("authority", CONFIRM_RESERVE); pauseInstead(); continue; }
    // the ad set keeps the test's end date on Meta unless the promotion moves it, so without a last day there is no promotion
    const expires = i.authorizationExpiresAt;
    if (expires === null) { ph("authority", NO_END_DATE); pauseInstead(); continue; }
    if (i.scalingExposureUnknown) { ph("evidence", `${EXPOSURE_UNKNOWN} ${t.name} is ready to scale. ${waiting}`); pauseInstead(); continue; }
    if (noIncreaseLimit) { ph("authority", NO_INCREASE_LIMIT); pauseInstead(); continue; }
    // the executor refuses a raise or resume inside the cooldown of the ad set's last budget change, activation or resume
    // (guards.ts); held here with the same sentence a scaling line gets, so the plan never offers one the 10 PM run refuses
    if (t.lastSpendChangeAt && hoursBetween(t.lastSpendChangeAt, i.now) < cooldown) {
      deferredForCapacity++;
      ph("capacity", `${cooldownHold(i, Math.floor(hoursBetween(t.lastSpendChangeAt, i.now)))} ${waiting}`);
      pauseInstead();
      continue;
    }
    const st = step(t.dailyBudgetMinor);
    const inc = st.inc;
    // a paused winner is only resumed tonight (with its end date, at its test budget): an increase on the same ad set the
    // same night would always meet the cooldown its own resume starts. Its first increase comes later (neverRaised).
    const raise = !paused && inc > 0n;
    const next = t.dailyBudgetMinor + inc;
    if (!raise && !paused) { ph("capacity", tooSmallToMake(t.dailyBudgetMinor, st)); pauseInstead(); continue; }
    const small = raise ? unmeasurable(t.dailyBudgetMinor, st, th.maxCppMinor!) : null;
    if (small) { tooSmall++; ph("capacity", small); pauseInstead(); continue; }
    // the increase is recorded with a frozen baseline, so a promotion that raises needs one
    if (raise && t.baseline === null) { ph("evidence", `${NEEDS_BASELINE} ${t.name} is ready to scale. ${waiting}`); pauseInstead(); continue; }
    // a second audience's winner names its audience, so it is never read as the creative's broad test
    const who = t.audienceName ? `${t.name} (its test to ${t.audienceName})` : t.name;
    const resumeReason = `Turn ${who} back on as a scaling ad set at ${fmt(t.dailyBudgetMinor)} a day: ${verdictText}`;
    const raiseReason = `Promote ${who} to scaling and raise it from ${fmt(t.dailyBudgetMinor)} to ${fmt(next)} a day (${stepLabel(st)}): ${verdictText}`;
    // authorization before money, so a refused move never reserves part of the envelope
    const refused: Array<[PlanActionKind, string]> = [];
    if (paused && !authorized.has("resume")) refused.push(["resume", resumeReason]);
    if (raise && !authorized.has("budget_increase")) refused.push(["budget_increase", raiseReason]);
    if (refused.length) {
      for (const [k, why] of refused) ph("authority", `Not in your standing authorization: ${KIND_WORDS[k]} is not allowed. ${why}`);
      pauseInstead();
      continue;
    }
    passedRule++;
    const envBefore = envelopeMetrics();
    // moving into the scaling envelope: the whole new budget must fit there (its test slot frees from tomorrow).
    // Charged once: a running winner is raised, a paused one is resumed at its test budget.
    const need = raise ? next : t.dailyBudgetMinor;
    // the cash ceiling: its whole new budget, to the authorization's last day
    const overCash = cashProblem(need, null);
    if (overCash) { deferredForCapacity++; ph(cashCategory, `${overCash}. ${t.name} is ready to scale. ${waiting}`); pauseInstead(); continue; }
    const pauseIds = fund(need);
    if (pauseIds === null) {
      deferredForCapacity++;
      ph("capacity", `Ready to scale, but ${noRoom(need, "moving it onto the scaling budget")} ${waiting}`);
      pauseInstead();
      continue;
    }
    chargeCash(need, null);
    const funded = pauseIds.length ? ` Funded by pausing ${pauseIds.join(", ")}.` : "";
    // the completing move (the increase, or the resume when there is no raise) moves the end date to the authorization's last day
    const endDate = { previous: { endTime: t.endTime ? t.endTime.toISOString() : null }, proposed: { endTime: expires.toISOString() } };
    const endText = ` Its end date moves to ${manilaDate(expires)}, the last day of your authorization.`;
    const metrics = {
      rule: "promote", increaseKind: "promotion", testId: t.testId, spendMinor: spent.toString(), purchases: t.evidence.purchases, maxCppMinor: s(th.maxCppMinor), minRoas: th.minRoas, stepPct: i.scaleStepPct,
      stepMinor: raise ? inc.toString() : null, cappedBy: raise ? st.cappedBy : null, envelopeChargeMinor: need.toString(), ...(t.baseline ? { baseline: baselineMetrics(t.baseline) } : {}), ...envBefore,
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

  // ---------------------------------------------------------------- unused scaling room, explained
  // only when the room could be used at all: increases authorized and sendable, the reserve confirmed and every managed ad set's spend known
  if (i.reserveMinor !== null && authorized.has("budget_increase") && !i.scalingExposureUnknown && !noIncreaseLimit && freeNow() > 0n) {
    const why = deferredForCapacity > 0 ? "the rest is waiting for room or cooldown"
      : tooSmall > 0 ? `the step on ${tooSmall} ad set(s) is too small to measure`
      : passedRule > 0 ? "every ad set that passed took its one step today; the next step waits for its review"
      : "no ad set passed the profit rule today";
    hold("Scaling budget", "capacity", `${fmt(freeNow())} of the scaling budget is unused: ${why}.`);
  }

  // ---------------------------------------------------------------- 5. launch tests into fully funded slots (slotView)
  const testDaily = i.testDailyMinor;
  if (testDaily === null || testDaily <= 0n) {
    // only when launching is authorized: without authority (none, a currency mismatch, automation stopped) that hold already says why
    if (i.candidates.length && authorized.has("launch_test")) hold(TESTING_HOLD, "authority", CONFIRM_TEST_AMOUNT, undefined, { testing: true });
  } else {
    const free = allocation - i.committedTestMinor;
    const open = free > 0n ? free / testDaily : 0n;
    const unassigned = free - open * testDaily > 0n ? free - open * testDaily : 0n;
    const ranked = [...i.candidates].filter((x) => x.assetId || x.postId).sort((a, b) => a.rank - b.rank);
    // one slot in three is kept for the exploration route (new or unmeasured published posts), ranked lines by rank and
    // exploration lines newest first (exploreOrder); a slot one route cannot fill goes to the other. The route decides who is tried, never how much: every test is at the test amount.
    const explore = ranked.filter((x) => (x.route ?? "ranked") === "explore").sort(exploreOrder);
    const byRank = ranked.filter((x) => (x.route ?? "ranked") !== "explore");
    const slots = Number(open);
    const rankedTake = Math.min(byRank.length, slots - Math.min(exploreSlots(slots), explore.length));
    const exploreTake = Math.min(explore.length, slots - rankedTake);
    const chosen = new Set([...byRank.slice(0, rankedTake), ...explore.slice(0, exploreTake)]);
    const picked = ranked.filter((x) => chosen.has(x));
    const ledger = { allocationMinor: allocation.toString(), committedMinor: i.committedTestMinor.toString(), testDailyMinor: testDaily.toString(), openSlots: Number(open), unassignedMinor: unassigned.toString() };
    // the days its schedule window touches, as the cutoff's reservation will charge them
    const testDays = cash !== null && !("blocked" in cash) ? testWindowDays(i.testMaxDays, cash.daysToExpiry) : null;
    // with no timing evidence (results are daily) every test starts at the earliest slot after tonight's run
    const cycleDate = manilaDate(i.now);
    const calendarHeld = new Set<string>();
    // an input read from JSON without a last day (the skill's decision scenarios) has none: no launch, never an assumed one
    const calendarAt = (start: Date) => calendarFrom(start, {
      dailyMinor: testDaily, testMaxDays: i.testMaxDays, maxSpendCapMinor: i.testMaxSpendCapMinor, authorizationExpiresAt: i.authorizationExpiresAt ?? null, conversionLagHours: i.conversionLagHours,
    });
    // decided before any slot is looked at: a calendar the authorization blocks today blocks tomorrow's slot too, so nothing is
    // listed as next up, even when no slot is open today
    const todays = calendarAt(earliestStart(cycleDate));
    const blocked = "blocked" in todays ? todays.blocked : null;
    if (blocked && ranked.length && authorized.has("launch_test")) { calendarHeld.add(blocked); hold(TESTING_HOLD, "authority", blocked, undefined, { testing: true }); }
    let offered = 0;
    for (const cd of picked) {
      const cal = calendarAt(cd.startAt ?? earliestStart(cycleDate));
      if ("blocked" in cal) {
        // the authorization cannot bound or finish a test: no launch is offered (once per reason)
        if (authorized.has("launch_test") && !calendarHeld.has(cal.blocked)) { calendarHeld.add(cal.blocked); hold(TESTING_HOLD, "authority", cal.blocked, undefined, { testing: true }); }
        continue;
      }
      // an input read from JSON (the skill's decision scenarios) has no audience: the broad one, as every launch before audiences
      const audienceRef = cd.audienceRef ?? "broad";
      const broad = audienceRef === "broad";
      // an approved audience's move id must read as exactly one (candidate, audience) pair and fit the plan's limit: otherwise held, never cut
      if (!broad && (/[@\s]/.test(cd.key) || !/^[a-z]+:[A-Za-z0-9_-]+$/.test(audienceRef) || launchMoveId(cd.key, audienceRef).length > MOVE_ID_MAX)) {
        if (authorized.has("launch_test")) hold(cd.name, "authority", `Test ${cd.name} to ${cd.audienceName} is not offered: its identifier cannot be used safely.`, undefined, { candidateKey: cd.key });
        continue;
      }
      const overCash = authorized.has("launch_test") ? cashProblem(testDaily, testDays) : null;
      if (overCash) { hold(cd.name, cashCategory, `${overCash}. Test ${cd.name} at ${fmt(testDaily)} a day waits.`, undefined, { candidateKey: cd.key }); continue; }
      const launched = offer({
        kind: "launch_test", level: null, metaId: null, assetId: cd.assetId, postId: cd.postId, candidateKey: cd.key, audienceRef,
        previous: {},
        proposed: {
          dailyBudgetMinor: testDaily.toString(), assetId: cd.assetId, postId: cd.postId, name: cd.name, candidateKey: cd.key, sourceType: cd.sourceType, sourceRef: cd.sourceRef, assetVersion: cd.assetVersion, offerId: cd.offerId,
          startAt: cal.startAt.toISOString(), endAt: cal.endAt.toISOString(), nextCheckAt: cal.nextCheckAt.toISOString(), maxCommitmentMinor: cal.maxCommitmentMinor.toString(),
          hypothesis: cd.hypothesis, audienceRef, ...(broad ? {} : { audienceName: cd.audienceName, funnel: cd.funnel }),
        },
        spendImpactMinor: testDaily, fundedBy: [],
        priority: PRIORITY.launch_test + cd.rank,
        reason: launchReason({ name: cd.name, dailyMinor: testDaily, rank: cd.rank, why: cd.why, audienceName: broad ? null : cd.audienceName, destination: cd.destination ?? null }, cal, c),
        // name, rank, why and the audience are kept so an owner's edit rebuilds the whole reason with the same builder
        metrics: { rule: "test_slots", rank: cd.rank, why: cd.why, ...(broad ? {} : { audienceName: cd.audienceName, funnel: cd.funnel }), ...(cd.destination ? { destination: cd.destination } : {}), ...ledger, days: cal.days, startReason: START_REASON,
          route: cd.route ?? "ranked", organic: cd.organic ?? null },
      }, cd.name);
      if (launched) { chargeCash(testDaily, testDays); offered++; }
    }
    // the next ranked candidates, for tomorrow's earliest slot: listed only, no action and no reservation (decision 16). A
    // calendar blocked by the authorization (today's slot, or a picked candidate's own start) blocks tomorrow's the same way
    const tomorrow = earliestStart(addDaysLocal(cycleDate, 1)).toISOString();
    if (!blocked && calendarHeld.size === 0) for (const cd of ranked.filter((x) => !chosen.has(x) && (x.audienceRef ?? "broad") === "broad").slice(0, NEXT_UP_MAX)) nextUp.push({ candidateKey: cd.key, name: cd.name, rank: cd.rank, earliestStartAt: tomorrow });
    if (ranked.length > picked.length) {
      hold(TESTING_HOLD, "capacity", `${ranked.length - picked.length} more candidate(s) wait for a funded test slot: ${fmt(i.committedTestMinor)} of the ${fmt(allocation)} testing budget is committed${offered ? ` and ${offered} new test(s) are offered` : ""}; ${fmt(unassigned)} is left, less than one ${fmt(testDaily)} test.`, undefined, { testing: true });
    }
  }

  return { moves, holds, nextUp };
}

function testPause(t: TestLine, atLimit: boolean, spent: bigint, hours: number, fmt: (v: bigint) => string): Omit<AllowedMove, "moveId" | "priority" | "candidateKey"> {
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
