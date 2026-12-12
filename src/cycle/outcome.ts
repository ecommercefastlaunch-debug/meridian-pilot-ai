/**
 * What a finished plan did, from its actions' states. Pure, and safe for the browser bundle. A change that may have
 * reached Meta (sent, but its outcome unknown or not read back) is never called "nothing sent".
 */
export interface FinishedOutcome {
  label: string;
  title: string;
  tone: "ok" | "warn" | "neutral";
}

export const RAN = "Ran";
export const NOTHING_SENT = "Finished, nothing sent";
export const NOT_CONFIRMED = "Finished, not confirmed";

export function finishedOutcome(statuses: string[]): FinishedOutcome {
  if (statuses.includes("executed")) return { label: RAN, title: "Tonight's plan ran", tone: "ok" };
  if (statuses.some((s) => s === "ambiguous" || s === "dispatched")) {
    return { label: NOT_CONFIRMED, title: "Tonight's plan finished. Some changes are not confirmed.", tone: "warn" };
  }
  return { label: NOTHING_SENT, title: "Tonight's plan finished. Nothing was sent.", tone: "neutral" };
}

/** The tone of a stored outcome label (finishedOutcome's label, as the morning summary keeps it); anything else is neutral. */
export function outcomeTone(label: string): FinishedOutcome["tone"] {
  return label === RAN ? "ok" : label === NOT_CONFIRMED ? "warn" : "neutral";
}
