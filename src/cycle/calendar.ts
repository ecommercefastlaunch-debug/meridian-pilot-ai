import { formatMoney } from "@/lib/money";
import { manilaAt, manilaStamp } from "./clock";

/**
 * A launch's calendar, set by the noon plan (decisions 10 and 11) and shown on the review card (decision 12). Pure: no
 * database, no clock. Every amount here is derived from the account's authorization and the brand's settings; the planner
 * only picks move ids and never sends a start, an end or an amount.
 */

/** A test starts this long after the 10:00 PM run of the plan's day. */
export const START_AFTER_CUTOFF_MINUTES = 30;
/** The least time between sending a test and its start (the 10 PM run's rule). */
export const MIN_START_LEAD_MINUTES = 15;
/** The fewest days a test must be able to run before the authorization's last day. */
export const MIN_TEST_DAYS = 3;

export const TOO_CLOSE = "Too close to the last day of your authorization to finish a test";
/** A stored "Days per test" under MIN_TEST_DAYS (Setup's minimum is 3): no test can be offered, and this says why (P2-R39). */
export const DAYS_TOO_FEW = "Days per test is under 3; set it in Limits";
export const NO_LAST_DAY = "A new test needs the last day of your authorization, so it ends on time. Set one in Setup";
export const START_PASSED = "Its start time passed before it could be sent";
export const START_REASON = "Earliest slot: 30 minutes after tonight's 10:00 PM run. Results are daily, so there is no timing evidence yet.";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The earliest start of a test planned on `cycleDate`: 30 minutes after that day's 10:00 PM run (Manila). */
export function earliestStart(cycleDate: string): Date {
  return new Date(manilaAt(cycleDate, "22:00").getTime() + START_AFTER_CUTOFF_MINUTES * 60_000);
}

export interface LaunchCalendar { startAt: Date; endAt: Date; days: number; maxCommitmentMinor: bigint; nextCheckAt: Date }

/**
 * A test's stored commitment: its daily amount times its days, lowered to the brand's per-test maximum when that is smaller.
 * The lower figure is a pause point the nightly run acts on, not a bound Meta enforces (plannedSpend). A maximum of 0 (or none)
 * means "not set", as createTest treats it: it never makes a commitment of 0.
 */
export function maxCommitment(dailyMinor: bigint, days: number, capMinor: bigint | null): bigint {
  const all = dailyMinor * BigInt(days);
  return capMinor !== null && capMinor > 0n && capMinor < all ? capMinor : all;
}

/** A launch's calendar as the review card and its reason state it. */
export interface CalendarText { startAt: Date; endAt: Date; dailyMinor: bigint; maxCommitmentMinor: bigint }

/**
 * What a test is planned to spend (Part 2 final I1): its daily amount, its days and their product, and its pause point only
 * when the brand's "Most one test spends" is lower than that product. Meta does not enforce the pause point: the nightly run
 * pauses the test once its spend has reached it, so the planned spend is what the owner agrees to, never "at most".
 */
export function plannedSpend(c: Omit<CalendarText, "maxCommitmentMinor"> & { maxCommitmentMinor: bigint | null }): { days: number; plannedMinor: bigint; pauseAtMinor: bigint | null } {
  const days = Math.ceil((c.endAt.getTime() - c.startAt.getTime()) / DAY);
  const plannedMinor = c.dailyMinor * BigInt(days);
  return { days, plannedMinor, pauseAtMinor: c.maxCommitmentMinor !== null && c.maxCommitmentMinor < plannedMinor ? c.maxCommitmentMinor : null };
}

const dayWord = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/**
 * The calendar sentences a launch's reason ends with; the noon move and an owner's edit both build them here, so they never
 * differ: "Starts …, ends … (Manila). PHP 300.00 a day for 5 days is PHP 1,500.00." and, only when the per-test maximum is
 * lower, "It is paused once PHP 1,200.00 is spent, checked at the nightly run."
 */
export function calendarSentence(c: CalendarText, currency: string): string {
  const p = plannedSpend(c);
  const plan = `${formatMoney(c.dailyMinor, currency)} a day for ${dayWord(p.days)} is ${formatMoney(p.plannedMinor, currency)}.`;
  const pause = p.pauseAtMinor !== null ? ` It is paused once ${formatMoney(p.pauseAtMinor, currency)} is spent, checked at the nightly run.` : "";
  return `Starts ${manilaStamp(c.startAt)}, ends ${manilaStamp(c.endAt)} (Manila). ${plan}${pause}`;
}

/**
 * The whole reason of a launch: the creative, its daily amount, its rank and why, then the calendar sentence. The noon move
 * and an owner's edit both build it here from the action's own values, so no amount in it can go stale after an edit.
 */
export function launchReason(r: { name: string; dailyMinor: bigint; rank: number; why: string; audienceName?: string | null; destination?: { offerName: string; host: string } | null }, c: { startAt: Date; endAt: Date; maxCommitmentMinor: bigint }, currency: string): string {
  const why = r.why.trim();
  // an Instagram post is paired with its offer by account alone: the offer and its landing page's host are named
  const dest = r.destination ? ` It is for ${r.destination.offerName}; its button sends people to ${r.destination.host}.` : "";
  // an approved audience is named (the one variable this test changes); the broad audience is every test's default
  return `Test ${r.name}${r.audienceName ? ` to ${r.audienceName}` : ""} at ${formatMoney(r.dailyMinor, currency)} a day (rank ${r.rank}): ${why}${/[.!?]$/.test(why) ? "" : "."}${dest} ${calendarSentence({ ...c, dailyMinor: r.dailyMinor }, currency)}`;
}

/** A launch's reason with its trailing calendar sentences rewritten from `c` (added when it has none; the older "At most" form too). */
export function withCalendarSentence(reason: string | null, c: CalendarText, currency: string): string {
  const stamp = "[A-Z][a-z]{2} \\d{1,2}, \\d{1,2}:\\d{2} [AP]M";
  const base = (reason ?? "").replace(new RegExp(`\\s*Starts ${stamp}, ends ${stamp} \\(Manila\\)\\.[^\\n]{0,240}$`), "");
  return `${base}${base ? " " : ""}${calendarSentence(c, currency)}`;
}

/**
 * The calendar of a test starting at `startAt`: it ends after the test's days, or on the authorization's last day (floored to
 * the minute) when that comes first. An authorization with no last day cannot bound a test, and one that leaves fewer than MIN_TEST_DAYS cannot
 * finish one: both are blocked with the reason. `maxSpendCapMinor` is the brand's per-test maximum, only when it is in the
 * account's currency (null otherwise; 0 is "not set").
 */
export function calendarFrom(startAt: Date, i: { dailyMinor: bigint; testMaxDays: number; maxSpendCapMinor: bigint | null; authorizationExpiresAt: Date | null; conversionLagHours: number }): LaunchCalendar | { blocked: string } {
  if (i.testMaxDays < MIN_TEST_DAYS) return { blocked: DAYS_TOO_FEW };
  if (i.authorizationExpiresAt === null) return { blocked: NO_LAST_DAY };
  const full = startAt.getTime() + i.testMaxDays * DAY;
  // an end capped by the last day is floored to the whole minute (still inside the authorization; Setup saves 23:59:59), so
  // the reviewed end is one the account's settings hold exactly, and what the owner reviews is what is sent
  const last = i.authorizationExpiresAt.getTime();
  const end = last < full ? Math.floor(last / 60_000) * 60_000 : full;
  if (end - startAt.getTime() < MIN_TEST_DAYS * DAY) return { blocked: TOO_CLOSE };
  const days = Math.ceil((end - startAt.getTime()) / DAY);
  return {
    startAt, endAt: new Date(end), days, maxCommitmentMinor: maxCommitment(i.dailyMinor, days, i.maxSpendCapMinor),
    nextCheckAt: new Date(startAt.getTime() + i.conversionLagHours * HOUR),
  };
}
