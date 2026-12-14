import { lastFullReviewPublish, manilaAt, manilaDate, manilaStamp, MANILA } from "@/cycle/clock";
import { plannedSpend } from "@/cycle/calendar";
import type { PlanActionRow, PlanRow } from "@/cycle/plans";
import type { CutoffReport } from "@/cycle/cutoff";
import { finishedOutcome, NOT_CONFIRMED, NOTHING_SENT } from "@/cycle/outcome";
import { OBSERVED_LABEL } from "@/cycle/records";
import type { HoldCategory } from "@/cycle/moves";

/** Shared wording for the daily cycle on the Autopilot page. Every time shown is Manila time. */

type Tone = "ok" | "warn" | "stop" | "neutral";

export { amount, clock, dayLabel, perDay, shortDate, when } from "@/cycle/format";
import { amount, clock, perDay } from "@/cycle/format";

/** "+PHP 120/day", "−PHP 500/day", "No change". */
export function effect(minor: bigint, currency: string | null): string {
  if (minor === 0n) return "No change";
  return `${minor > 0n ? "+" : "−"}${perDay(minor > 0n ? minor : -minor, currency)}`;
}

const minor = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v)) || (typeof v === "number" && Number.isInteger(v)) ? BigInt(v) : null;

/** The card title: what happens to what. */
export function headline(a: PlanActionRow, target: string | null): string {
  const t = target ?? "this ad set";
  switch (a.kind) {
    case "pause": return `Pause ${t}`;
    case "resume": return `Resume ${t}`;
    case "budget_increase": return `Raise the daily budget of ${t}`;
    case "budget_decrease": return `Lower the daily budget of ${t}`;
    case "launch_test": return a.startAt ? `Schedule a test of ${t}` : `Launch a test of ${t}`;
    default: return `${a.kind.replace(/_/g, " ")}: ${t}`;
  }
}

/** Before → after: "PHP 600/day → PHP 720/day", "Active → Paused", "New test at PHP 300/day". */
export function change(a: PlanActionRow, currency: string | null): string {
  const prev = a.previous ?? {};
  const next = a.proposed ?? {};
  const before = minor(prev.dailyBudgetMinor);
  const after = minor(next.dailyBudgetMinor);
  if (a.kind === "launch_test") return `New test at ${after !== null ? perDay(after, currency) : "its test budget"}`;
  if (a.kind === "pause" || a.kind === "resume") return `${a.kind === "pause" ? "Active → Paused" : "Paused → Active"}${before !== null ? ` (${perDay(before, currency)})` : ""}`;
  if (before !== null && after !== null) return `${perDay(before, currency)} → ${perDay(after, currency)}`;
  return "";
}

/** "Jan 12", Manila. */
const shortDay = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: MANILA, month: "short", day: "numeric" }).format(d);

/** A promotion's end date: "End date: none → Jan 12" or "End date: Dec 17 → Jan 12" (Manila); null when the move sets none. */
export function endDateLine(previous: Record<string, unknown> | null, proposed: Record<string, unknown> | null): string | null {
  const next = proposed?.endTime;
  if (typeof next !== "string" || Number.isNaN(Date.parse(next))) return null;
  const prev = previous?.endTime;
  const from = typeof prev === "string" && !Number.isNaN(Date.parse(prev)) ? shortDay(new Date(prev)) : "none";
  return `End date: ${from} → ${shortDay(new Date(next))}`;
}

/**
 * A launch's calendar on its card: "Dec 12, 10:30 PM to Dec 17, 10:30 PM Manila time · PHP 300/day for 5 days (PHP 1,500) ·
 * paused once PHP 1,200 is spent"; the last part only when the brand's "Most one test spends" is lower than the planned spend
 * (plannedSpend: Meta does not enforce it, the nightly run pauses the test). Null for other kinds and for a launch stored
 * before the plan set its calendar.
 */
export function calendarLine(a: Pick<PlanActionRow, "kind" | "startAt" | "endAt" | "proposed" | "maxCommitmentMinor">, currency: string | null): string | null {
  if (a.kind !== "launch_test" || !a.startAt || !a.endAt) return null;
  const daily = minor((a.proposed ?? {}).dailyBudgetMinor);
  const parts = [`${manilaStamp(a.startAt)} to ${manilaStamp(a.endAt)} Manila time`];
  if (daily !== null) {
    const p = plannedSpend({ startAt: a.startAt, endAt: a.endAt, dailyMinor: daily, maxCommitmentMinor: a.maxCommitmentMinor });
    parts.push(`${perDay(daily, currency)} for ${p.days} day${p.days === 1 ? "" : "s"} (${amount(p.plannedMinor, currency)})`);
    if (p.pauseAtMinor !== null) parts.push(`paused once ${amount(p.pauseAtMinor, currency)} is spent`);
  }
  return parts.join(" · ");
}

/** True while RD can still approve, disapprove or edit this plan version. */
export const reviewOpen = (p: PlanRow, now: Date) => p.status === "published" && !!p.reviewClosesAt && now < p.reviewClosesAt;

const UNDISPATCHED = ["not_dispatched", "deferred"];
export const undispatched = (a: PlanActionRow) => UNDISPATCHED.includes(a.execStatus);

/** The time a day's draft plan is published for review (the 8 PM slot), Manila time. */
const publishAt = (cycleDate: string) => manilaAt(cycleDate, "20:00");

/**
 * A plan's state on the page and the strip. A plan of an earlier day that never finished is shown as expired (the page itself
 * changes nothing). The 10 PM run never sends a draft (cutoff.ts: a draft is a finished plan, "Not published"), so a draft whose
 * cycle is not live reads "not_live" (nothing runs). A draft still unpublished after 8 PM can still be published and then runs
 * once its full two-hour review closes, as long as that review ends before midnight: until then it reads "awaiting_publish"
 * (nothing promised, no countdown); from `lastFullReviewPublish` (10:00 PM) it reads "unpublished" (nothing from it runs
 * tonight). `live` is `tonight().live`, the cutoff's own rule (see records.ts).
 */
export function planState(p: PlanRow, now: Date, today: string, live: boolean): string {
  if (p.status === "done" || p.status === "expired" || p.status === "no_authority" || p.status === "superseded") return p.status;
  if (p.cycleDate < today) return "expired";
  if (p.status === "draft") {
    if (!live) return "not_live";
    if (now < publishAt(p.cycleDate)) return "draft";
    return now < lastFullReviewPublish(p.cycleDate) ? "awaiting_publish" : "unpublished";
  }
  // paused, stopped or not authorized: nothing runs at the cutoff, so never say it will (review stays open while it is)
  if (!live && p.status === "published") return reviewOpen(p, now) ? "not_live_review" : "not_live";
  return reviewOpen(p, now) ? "review" : "locked";
}

/** States in which RD can still approve, disapprove or edit. */
export const isReviewState = (state: string) => state === "review" || state === "not_live_review";

/**
 * What a finished cutoff did, from finishedOutcome (receipts are stored on skipped and failed actions too, so a
 * receipt alone never means something ran). The time is the latest receipt of what was actually sent (else the
 * cutoff run's finish): "Ran at 10:02 PM"; only changes not confirmed: "Sent at 10:03 PM, not confirmed";
 * nothing sent: when review closed and that nothing was sent.
 */
export function ranNotice(p: PlanRow & { actions: PlanActionRow[]; cutoffFinishedAt?: Date | null }): string {
  const o = finishedOutcome(p.actions.map((a) => a.execStatus));
  if (o.label === NOTHING_SENT) return `Review closed at ${p.reviewClosesAt ? clock(p.reviewClosesAt) : "10:00 PM"}. Nothing was sent.`;
  const ran = o.label !== NOT_CONFIRMED;
  const counted = ran ? ["executed"] : ["ambiguous", "dispatched"];
  const times = p.actions.filter((a) => counted.includes(a.execStatus)).map((a) => (a.receipt as Record<string, unknown> | null)?.at)
    .filter((x): x is string => typeof x === "string").map((x) => new Date(x)).filter((d) => !Number.isNaN(d.getTime()));
  const at = times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : p.cutoffFinishedAt ?? null;
  if (!ran) return at ? `Sent at ${clock(at)}, not confirmed` : "Sent, not confirmed";
  return at ? `Ran at ${clock(at)}` : "Ran";
}

/** An edited action the 10 PM run will not send until the owner approves the edit (silence does not cover an edit). */
export const EDIT_WAITING = "Waiting for your approval of the edit";

/** The status chip of one action. */
export function chip(a: PlanActionRow, state: string): { label: string; tone: Tone } {
  switch (a.execStatus) {
    case "executed": return { label: "Ran", tone: "ok" };
    case "skipped":
    case "cancelled": return { label: "Skipped", tone: "neutral" };
    case "expired": return { label: "Expired", tone: "neutral" };
    case "failed": return { label: "Failed", tone: "stop" };
    case "ambiguous": return { label: "Not confirmed", tone: "warn" };
    case "dispatched": return { label: "Locked", tone: "neutral" };
  }
  if (a.reviewStatus === "invalidated") return { label: "Skipped", tone: "neutral" };
  if (a.reviewStatus === "disapproved") return { label: "Disapproved", tone: "stop" };
  if (state === "expired") return { label: "Expired", tone: "neutral" };
  if (a.execStatus === "deferred") return { label: "Waiting for cutoff", tone: "warn" };
  if (a.materialEdit && a.reviewStatus === "pending") return { label: EDIT_WAITING, tone: "warn" };
  // a plan in which nothing runs tonight (not live, not published in time, no authority): its waiting actions say so
  if (NOTHING_RUNS_STATES.includes(state) && state !== "not_live_review" && undispatched(a)) return { label: DOES_NOT_RUN, tone: "neutral" };
  if (isReviewState(state) || state === "draft" || state === "awaiting_publish") return a.reviewStatus === "approved" ? { label: "Approved", tone: "ok" } : { label: "Pending review", tone: "warn" };
  return { label: "Locked", tone: "neutral" };
}

/** The chip of a waiting action in a plan from which nothing runs tonight. */
export const DOES_NOT_RUN = "Does not run tonight";
/** A draft still unpublished from 10 PM: it can no longer finish its review before midnight, so the run never sends it. */
export const UNPUBLISHED = "The plan was not published for review, so nothing from it runs tonight";
/**
 * A draft not yet published between 8 and 10 PM: it can still be published and then gets its full review, which closes after
 * the 10 PM call, so it runs only when the owner presses the control before the day ends (P3-R19; docs/daily-cycle.md section 2).
 */
export const notPublishedYet = (by: Date) =>
  `Not published for review yet. If it is published before ${clock(by)} it gets its full two-hour review; it then runs only when you press ${RUN_NOW}, before 11:59 PM.`;

export const PLAN_STATE_LABEL: Record<string, string> = {
  done: "Ran", expired: "Expired", no_authority: "Skipped: no standing authorization", draft: "Not published yet", review: "Pending review", locked: "Locked", superseded: "Replaced",
  not_live_review: "Pending review", not_live: "Not live", unpublished: UNPUBLISHED, awaiting_publish: "Not published for review yet",
};
export const PLAN_STATE_TONE: Record<string, Tone> = { done: "ok", expired: "neutral", no_authority: "warn", draft: "neutral", review: "warn", locked: "neutral", superseded: "neutral", not_live_review: "warn", not_live: "warn", unpublished: "warn", awaiting_publish: "warn" };

/** A plan's badge. A finished plan is "Ran" only if something ran; a change that may have reached Meta is never "nothing sent". */
export function planBadge(state: string, actions: Array<{ execStatus: string }>): { label: string; tone: Tone } {
  if (state === "done") {
    const o = finishedOutcome(actions.map((a) => a.execStatus));
    return { label: o.label, tone: o.tone };
  }
  return { label: PLAN_STATE_LABEL[state] ?? state, tone: PLAN_STATE_TONE[state] ?? "neutral" };
}

/** An action's detail line: the parts that have text, each shown once, joined with a dot. */
export function detailLine(parts: Array<string | null | undefined>): string {
  return [...new Set(parts.filter((x): x is string => !!x))].join(" · ");
}

export const ROUTINE_LABEL: Record<string, string> = {
  refresh: "data refresh", morning_summary: "morning summary", plan: "noon plan", publish: "evening publish", cutoff: "10 PM cutoff", learning: "learning pass",
};
export const CALLER_LABEL: Record<string, string> = { duet: "Duet", owner_manual: "you, by hand", test: "a test" };

export const notionUrl = (pageId: string) => `https://www.notion.so/${pageId.replace(/-/g, "")}`;

/**
 * What a cutoff run did, from its report: sent (read back), sent but awaiting read-back, not confirmed, skipped and
 * failed apart, with the reasons. "Not confirmed" is never counted as failed: Meta may have applied it.
 */
export function describeCutoff(r: CutoffReport): string {
  const all = r.plans.flatMap((p) => p.actions);
  const count = (s: string[]) => all.filter((a) => s.includes(a.exec_status));
  const reasons = (xs: typeof all) => [...new Set(xs.map((a) => a.reason).filter((x): x is string => !!x))].join("; ");
  const why = (xs: typeof all) => (xs.length && reasons(xs) ? ` (${reasons(xs)})` : "");
  const sent = count(["executed"]);
  const awaiting = count(["dispatched"]);
  const unconfirmed = count(["ambiguous"]);
  const skipped = count(["skipped", "cancelled", "expired"]);
  const failed = count(["failed"]);
  const waiting = count(["not_dispatched", "deferred"]);
  const parts = [`${sent.length} sent`];
  if (awaiting.length) parts.push(`${awaiting.length} sent, awaiting read-back`);
  if (unconfirmed.length) parts.push(`${unconfirmed.length} not confirmed${why(unconfirmed)}`);
  parts.push(`${skipped.length} skipped${why(skipped)}`);
  parts.push(`${failed.length} failed${why(failed)}`);
  if (waiting.length) parts.push(`${waiting.length} waiting to retry before 11:59 PM${why(waiting)}`);
  return `Tonight's plan: ${parts.join("; ")}.${r.stopped ? ` ${r.stopped}` : ""}`;
}

/**
 * An action's skip reason as shown once its day is over (or it expired): a promise to try again before 11:59 PM no
 * longer holds, so that sentence is dropped and only the cause stays.
 */
export function settledReason(reason: string | null, over: boolean): string | null {
  if (!reason || !over) return reason;
  const kept = reason.split(/(?<=\.)\s+/).filter((x) => !/\b(tried|try|retried|retry)\b[^.]*\bagain\b|\bbefore 11:59 PM\b/i.test(x)).join(" ").trim();
  return kept || null;
}

// ------------------------------------------------------------------------------------------ the strip and "Held today" (D21)

export const REVIEW_PLAN = "Review plan";
export const HELD_TODAY = "Held today";
/** Shown in the strip before the noon plan exists (chosen here: the brief gives no sentence for it). */
export const NO_PLAN_YET = "Tonight: no plan yet";
/** The plain group of each hold category, in the order "Held today" lists them. */
export const HOLD_GROUP: Record<HoldCategory | "other", string> = {
  economics: "Does not pass the profit rule", evidence: "Not enough data yet", capacity: "No room", authority: "Not allowed", other: "Other",
};

/** Time left until `until`, whole minutes rounded up: "1 h 12 min", "1 h", "12 min"; "closed" once it has passed. */
export function countdown(until: Date, now: Date): string {
  if (until.getTime() <= now.getTime()) return "closed";
  const mins = Math.ceil((until.getTime() - now.getTime()) / 60_000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const actionsWord = (n: number) => `${n} action${n === 1 ? "" : "s"}`;

/**
 * The strip's one line, from the day sheet's figures: "Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM
 * (1 h 12 min) · PHP 450/day held". No veto time: that part is left out; nothing held: the last part is left out.
 */
export function tonightStrip(s: { deltaMinor: bigint; actions: number; vetoUntil: Date | null; heldMinor: bigint }, currency: string, now: Date, opts: { liveCountdown?: boolean } = {}): string {
  const parts = [s.actions === 0 ? "Tonight: nothing to run"
    : s.deltaMinor === 0n ? `Tonight: ${actionsWord(s.actions)}, no change in daily spend`
    : `Tonight: ${effect(s.deltaMinor, currency)} in ${actionsWord(s.actions)}`];
  // a deadline already past never reads as open: the part says the review closed
  // where the page shows its one live countdown beside the line, the line keeps only the absolute time
  if (s.vetoUntil) parts.push(s.vetoUntil > now ? `you can veto until ${clock(s.vetoUntil)}${opts.liveCountdown ? "" : ` (${countdown(s.vetoUntil, now)})`}` : REVIEW_CLOSED);
  if (s.heldMinor > 0n) parts.push(`${perDay(s.heldMinor, currency)} held`);
  return parts.join(" · ");
}

/**
 * The strip once review has closed and a run finished while this plan still has actions waiting (a run stopped at the time limit,
 * deferred or not yet sent): how many, and the control that sends them before the day ends.
 */
export const waitingStrip = (n: number, heldMinor: bigint, currency: string) =>
  [`Tonight: ${n} waiting; press ${RUN_NOW} before 11:59 PM`, ...(heldMinor > 0n ? [`${perDay(heldMinor, currency)} held`] : [])].join(" · ");
/** The Autopilot page's control that runs the cutoff by hand, word for word as on screen. */
export const RUN_NOW = "Run approved actions now";

/** The strip's part once review has closed and the run has not finished (chosen here). */
export const REVIEW_CLOSED = "review closed";
/** Noon to 8 PM: the plan is made but not published (chosen here). */
export const reviewOpensAt = (at: Date) => `plan made, review opens at ${clock(at)}`;
/** Nothing will run tonight: the plan's state in the page's own words (`PLAN_STATE_LABEL`). */
export const NOTHING_RUNS = "Tonight: nothing runs";

/**
 * The strip's line for a plan's state (`planState`), so it never says something will run when it will not: a plan with no
 * authority, an expired plan or a cycle that is not live reads "Tonight: nothing runs · <the page's label for that state>";
 * a draft (noon to 8 PM, cycle live) says when review opens; a draft not published by 8 PM says nothing from it runs; review open
 * shows the veto deadline (`liveCountdown`: without the time left, which the page counts beside it); review closed says so.
 * `heldMinor` is 0 for a member (what is held is the owner's).
 */
export function stripForState(state: string, s: { deltaMinor: bigint; actions: number; vetoUntil: Date | null; heldMinor: bigint }, currency: string, now: Date, opensAt: Date, opts: { liveCountdown?: boolean } = {}): string {
  const held = s.heldMinor > 0n ? ` · ${perDay(s.heldMinor, currency)} held` : "";
  if (NOTHING_RUNS_STATES.includes(state)) {
    return `${NOTHING_RUNS} · ${PLAN_STATE_LABEL[state === "not_live_review" ? "not_live" : state]}${held}`;
  }
  // nothing is promised as running and no countdown: the plan may still be published (and then runs after its review)
  if (state === "awaiting_publish") return `Tonight: ${notPublishedYet(lastFullReviewPublish(manilaDate(opensAt)))}${held}`;
  if (state === "draft") return `${tonightStrip({ ...s, vetoUntil: null, heldMinor: 0n }, currency, now)} · ${reviewOpensAt(opensAt)}${held}`;
  if (state === "locked") return tonightStrip({ ...s, vetoUntil: s.vetoUntil ?? now }, currency, now);
  return tonightStrip(s, currency, now, opts);
}

/** Plan states in which nothing runs at 10 PM: the strip says so and lists nothing as running. */
export const NOTHING_RUNS_STATES = ["no_authority", "expired", "not_live", "not_live_review", "superseded", "unpublished"];
/** States in which nothing is promised as running (the chat card lists nothing as running): the above, and a draft not published yet. */
export const NOT_PROMISED_STATES = [...NOTHING_RUNS_STATES, "awaiting_publish"];

/**
 * The strip after the 10 PM run: what the run did (`ranNotice`'s words) and, from the stored records, how many changes ran and
 * how many did not; then what was held. Parts that are zero are left out.
 */
export function afterRunStrip(notice: string, s: { ran: number; notRun: number; heldMinor: bigint }, currency: string): string {
  const parts = [notice.replace(/\.$/, "")];
  if (s.ran) parts.push(`${s.ran} change${s.ran === 1 ? "" : "s"} ran`);
  if (s.notRun) parts.push(`${s.notRun} did not run`);
  if (s.heldMinor > 0n) parts.push(`${perDay(s.heldMinor, currency)} held`);
  return parts.join(" · ");
}

/** A measured verdict on its card: `${verdict} · Observed before and after` (D17). */
export const verdictLine = (verdict: string) => `${verdict} · ${OBSERVED_LABEL}`;
