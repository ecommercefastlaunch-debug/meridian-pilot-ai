import { formatMoney } from "@/lib/money";
import { manilaAt, manilaDate, manilaStamp, MANILA } from "@/cycle/clock";
import { plannedSpend } from "@/cycle/calendar";
import type { PlanActionRow, PlanRow } from "@/cycle/plans";
import type { CutoffReport } from "@/cycle/cutoff";
import { finishedOutcome, NOT_CONFIRMED, NOTHING_SENT } from "@/cycle/outcome";

/** Shared wording for the daily cycle on the Autopilot page. Every time shown is Manila time. */

type Tone = "ok" | "warn" | "stop" | "neutral";

/** "10:00 PM", Manila. */
export const clock = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: MANILA, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

/** "Fri, Dec 12", Manila. */
export const dayLabel = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));

/** "6:00 PM" today, "yesterday 6:00 PM", or "Dec 10, 6:00 PM". */
export function when(d: Date, today: string): string {
  const day = manilaDate(d);
  if (day === today) return clock(d);
  const y = manilaDate(new Date(manilaAt(today, "12:00").getTime() - 86_400_000));
  if (day === y) return `yesterday ${clock(d)}`;
  return `${dayLabel(day).replace(/^\w+, /, "")}, ${clock(d)}`;
}

/** "PHP 5,000" for whole amounts, "PHP 5,000.50" otherwise. */
export const amount = (minor: bigint | number | string, currency: string | null) => formatMoney(BigInt(minor), currency ?? "PHP").replace(/\.0+$/, "");

export const perDay = (minor: bigint | number | string, currency: string | null) => `${amount(minor, currency)}/day`;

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

/** A plan of an earlier day that never finished is shown as expired (the page itself changes nothing). */
export function planState(p: PlanRow, now: Date, today: string, live: boolean): string {
  if (p.status === "done" || p.status === "expired" || p.status === "no_authority" || p.status === "superseded") return p.status;
  if (p.cycleDate < today) return "expired";
  if (p.status === "draft") return "draft";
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
  if (isReviewState(state) || state === "draft") return a.reviewStatus === "approved" ? { label: "Approved", tone: "ok" } : { label: "Pending review", tone: "warn" };
  return { label: "Locked", tone: "neutral" };
}

export const PLAN_STATE_LABEL: Record<string, string> = {
  done: "Ran", expired: "Expired", no_authority: "Skipped: no standing authorization", draft: "Not published yet", review: "Pending review", locked: "Locked", superseded: "Replaced",
  not_live_review: "Pending review", not_live: "Not live",
};
export const PLAN_STATE_TONE: Record<string, Tone> = { done: "ok", expired: "neutral", no_authority: "warn", draft: "neutral", review: "warn", locked: "neutral", superseded: "neutral", not_live_review: "warn", not_live: "warn" };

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
