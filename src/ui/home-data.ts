import type { Db } from "@/lib/db";
import { addDaysLocal } from "@/domain/slots";
import { manilaAt, manilaDate } from "@/cycle/clock";
import { shortDate } from "@/cycle/format";
import { currentPlans } from "@/cycle/plans";
import { LAST_CHANGE_YOU, ownerNumbers, verifiedProfit, type LastChange, type OwnerNumbers, type VerifiedProfit, type Window } from "@/cycle/numbers";

/**
 * Home's answer first (D18): one block per selected account with the owner-numbers reader's own figures, and one button that
 * follows the day. Read-only, brand-scoped, limited to the accounts asked for; runs in the pages' role. Nothing here computes a
 * figure: every number is `ownerNumbers`' or `verifiedProfit`'s.
 */

export const HOME_BUTTON = { see: "See today's plan", review: "Review today's plan", ran: "See what ran" } as const;
export const LAST_CHANGE_LABEL = "Last change";
export const ROOM_LEFT_LABEL = "Room left today";
/** No change has run or been seen yet (chosen here). */
export const NO_CHANGE_YET = "No change yet";

/**
 * The one button: "See what ran" once the 10 PM run finished (or the plan is done); "Review today's plan" while a published
 * plan's review is open; otherwise (no plan, not published yet, review closed and the run not finished) "See today's plan".
 * Always a link to the plan on Autopilot; it changes nothing.
 */
export function homeButton(plan: { status: string; reviewClosesAt: Date | null; cutoffFinishedAt: Date | null } | null, now: Date, brandId = ""): { label: string; href: string } {
  const href = `/b/${brandId}/autopilot#plan`;
  if (plan && (plan.cutoffFinishedAt || plan.status === "done")) return { label: HOME_BUTTON.ran, href };
  if (plan && plan.status === "published" && plan.reviewClosesAt && now < plan.reviewClosesAt) return { label: HOME_BUTTON.review, href };
  return { label: HOME_BUTTON.see, href };
}

/** "PHP 1,200/day by Ads Pilot, Dec 6"; "Paused by you, Dec 8"; NO_CHANGE_YET. */
export function lastChangeText(c: LastChange | null): string {
  if (!c) return NO_CHANGE_YET;
  return `${c.text} by ${c.by === LAST_CHANGE_YOU ? "you" : c.by}, ${shortDate(manilaDate(c.at))}`;
}

/** The last 7 complete Manila days before `now`. */
export function lastSevenDays(now: Date): Window {
  const to = addDaysLocal(manilaDate(now), -1);
  return { from: addDaysLocal(to, -6), to };
}

export interface HomeBlock { accountName: string; numbers: OwnerNumbers; button: { label: string; href: string } }

/**
 * One block per account (in the order given) for `window` (default: the last 7 complete days), and verified net profit once per
 * currency of those accounts (the brand's figure for that currency, never per account). Throws for an account that is not the
 * brand's (the reader's own check).
 */
export async function homeBlocks(tx: Db, brandId: string, accountIds: string[], now: Date, window: Window = lastSevenDays(now)): Promise<{ blocks: HomeBlock[]; verified: VerifiedProfit[] }> {
  const today = manilaDate(now);
  const plans = await currentPlans(tx, brandId, today);
  const [cut] = await tx<{ finished_at: Date | null }[]>`
    select finished_at from cycle_runs where brand_id = ${brandId} and routine = 'cutoff' and slot >= ${manilaAt(today, "00:00")} and slot < ${manilaAt(today, "24:00")}
    order by started_at desc limit 1`;
  const names = accountIds.length ? await tx<{ meta_id: string; name: string | null }[]>`
    select g.meta_id, ma.name from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = any(${accountIds})` : [];
  const blocks: HomeBlock[] = [];
  for (const id of accountIds) {
    const numbers = await ownerNumbers(tx, brandId, id, window, now);
    const p = plans.find((x) => x.adAccountMetaId === id) ?? null;
    const button = homeButton(p ? { status: p.status, reviewClosesAt: p.reviewClosesAt, cutoffFinishedAt: cut?.finished_at ? new Date(cut.finished_at) : null } : null, now, brandId);
    blocks.push({ accountName: names.find((n) => n.meta_id === id)?.name || "Ad account", numbers, button });
  }
  const currencies = new Set(blocks.map((b) => b.numbers.currency).filter(Boolean));
  const verified = blocks.length ? (await verifiedProfit(tx, brandId, window, now)).filter((v) => currencies.has(v.currency)) : [];
  return { blocks, verified };
}
