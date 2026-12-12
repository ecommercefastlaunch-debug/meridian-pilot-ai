import { formatMoney } from "@/lib/money";
import { manilaAt, manilaDate, MANILA } from "@/cycle/clock";
import type { PlanActionRow, PlanRow } from "@/cycle/plans";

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

/** True while RD can still approve, disapprove or edit this plan version. */
export const reviewOpen = (p: PlanRow, now: Date) => p.status === "published" && !!p.reviewClosesAt && now < p.reviewClosesAt;

const UNDISPATCHED = ["not_dispatched", "deferred"];
export const undispatched = (a: PlanActionRow) => UNDISPATCHED.includes(a.execStatus);

/** A plan of an earlier day that never finished is shown as expired (the page itself changes nothing). */
export function planState(p: PlanRow, now: Date, today: string): string {
  if (p.status === "done" || p.status === "expired" || p.status === "no_authority" || p.status === "superseded") return p.status;
  if (p.cycleDate < today) return "expired";
  if (p.status === "draft") return "draft";
  return reviewOpen(p, now) ? "review" : "locked";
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
  if (state === "review" || state === "draft") return a.reviewStatus === "approved" ? { label: "Approved", tone: "ok" } : { label: "Pending review", tone: "warn" };
  return { label: "Locked", tone: "neutral" };
}

export const PLAN_STATE_LABEL: Record<string, string> = {
  done: "Ran", expired: "Expired", no_authority: "Skipped: no standing authorization", draft: "Not published yet", review: "Pending review", locked: "Locked", superseded: "Replaced",
};
export const PLAN_STATE_TONE: Record<string, Tone> = { done: "ok", expired: "neutral", no_authority: "warn", draft: "neutral", review: "warn", locked: "neutral", superseded: "neutral" };

export const ROUTINE_LABEL: Record<string, string> = {
  refresh: "data refresh", morning_summary: "morning summary", plan: "noon plan", publish: "evening publish", cutoff: "10 PM cutoff", learning: "learning pass",
};
export const CALLER_LABEL: Record<string, string> = { duet: "Duet", owner_manual: "you, by hand", test: "a test" };

export const notionUrl = (pageId: string) => `https://www.notion.so/${pageId.replace(/-/g, "")}`;
