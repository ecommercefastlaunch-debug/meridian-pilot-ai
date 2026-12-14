import { addDaysLocal, localDate, localTime, resolveLocal } from "@/domain/slots";

/** Owner times for the daily cycle. Manila has no daylight saving, so every wall-clock time resolves to one instant. */
export const MANILA = "Asia/Manila";

export type Routine = "refresh" | "morning_summary" | "plan" | "publish" | "cutoff" | "learning";

export const ROUTINES: Routine[] = ["refresh", "morning_summary", "plan", "publish", "cutoff", "learning"];

export function manilaDate(now: Date): string {
  return localDate(MANILA, now);
}

/** A Manila wall-clock time as a UTC instant. "24:00" is the next Manila midnight. */
export function manilaAt(date: string, hhmm: string): Date {
  const [d, t] = hhmm === "24:00" ? [addDaysLocal(date, 1), "00:00"] : [date, hhmm];
  const r = resolveLocal(d, t, MANILA);
  if (r.kind !== "exact") throw new Error(`Cannot resolve ${date} ${hhmm} in ${MANILA}`);
  return r.utc;
}

const label = (hhmm: string) => {
  const h = Number(hhmm.slice(0, 2)) % 24;
  return `${h % 12 === 0 ? 12 : h % 12}:${hhmm.slice(3)} ${h < 12 ? "AM" : "PM"}`;
};

interface Window { start: string; end: string; name: string }

/** Windows are [start, end) in Manila time. The learning window runs past midnight and is handled separately. */
const WINDOWS: Record<Exclude<Routine, "refresh" | "learning">, Window> = {
  morning_summary: { start: "08:00", end: "12:00", name: "morning summary" },
  plan: { start: "12:00", end: "20:00", name: "noon plan" },
  publish: { start: "20:00", end: "24:00", name: "evening publish" },
  cutoff: { start: "22:00", end: "24:00", name: "cutoff" },
};

const LEARNING = { start: "23:00", end: "08:00" };

export function slotFor(routine: Routine, now: Date): { slot: Date; cycleDate: string } | { refused: string } {
  const date = manilaDate(now);
  const hm = localTime(MANILA, now);

  if (routine === "refresh") {
    const hour = Math.floor(Number(hm.slice(0, 2)) / 6) * 6;
    return { slot: manilaAt(date, `${String(hour).padStart(2, "0")}:00`), cycleDate: date };
  }

  if (routine === "learning") {
    if (hm >= LEARNING.start) return { slot: manilaAt(date, LEARNING.start), cycleDate: date };
    if (hm < LEARNING.end) {
      const prev = addDaysLocal(date, -1);
      return { slot: manilaAt(prev, LEARNING.start), cycleDate: prev };
    }
    return { refused: `The learning pass opens at ${label(LEARNING.start)} Manila time.` };
  }

  const w = WINDOWS[routine];
  if (hm < w.start) return { refused: `The ${w.name} opens at ${label(w.start)} Manila time.` };
  if (w.end !== "24:00" && hm >= w.end) return { refused: `The ${w.name} window closed at ${label(w.end)} Manila time.` };
  return { slot: manilaAt(date, w.start), cycleDate: date };
}

/** When a window closes, as an instant, for the slot of a given cycle date. Used by the missed-slot check. */
export function windowClose(routine: Routine, slot: Date): Date {
  const date = manilaDate(slot);
  if (routine === "refresh") return new Date(slot.getTime() + 6 * 3_600_000);
  if (routine === "learning") return manilaAt(addDaysLocal(date, 1), LEARNING.end);
  return manilaAt(date, WINDOWS[routine].end);
}

/** How long the owner has to review a published plan. */
export const REVIEW_MS = 2 * 3_600_000;

/** Review ends at max(22:00 Manila, published + 2h) on the cycle date, so a late publication keeps its full two hours. */
export function reviewClose(publishedAt: Date, cycleDate: string): Date {
  const floor = manilaAt(cycleDate, "22:00");
  const full = new Date(publishedAt.getTime() + REVIEW_MS);
  return full > floor ? full : floor;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An instant as Manila shows it: "Dec 12, 10:30 PM". */
export function manilaStamp(d: Date): string {
  const [, m, day] = manilaDate(d).split("-").map(Number);
  return `${MONTHS[m - 1]} ${day}, ${label(localTime(MANILA, d))}`;
}

/** When the next noon plan is made: "12:00 PM on <the next Manila date>". */
export function nextPlanLabel(now: Date): string {
  return `${label(WINDOWS.plan.start)} on ${addDaysLocal(manilaDate(now), 1)}`;
}

/**
 * The last moment a draft can be published and still finish its full review before the cycle day ends (the cutoff window closes
 * at midnight): midnight less the review length, 10:00 PM. After it, nothing from an unpublished draft runs that night.
 */
export function lastFullReviewPublish(cycleDate: string): Date {
  // the day ends where the cutoff window closes (the window rule itself, never a second literal)
  return new Date(windowClose("cutoff", manilaAt(cycleDate, WINDOWS.cutoff.start)).getTime() - REVIEW_MS);
}
