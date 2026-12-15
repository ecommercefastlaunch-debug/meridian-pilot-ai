import type { Db } from "@/lib/db";
import { addDaysLocal } from "@/domain/slots";
import { manilaAt, manilaDate } from "@/cycle/clock";
import { perDay, shortDate } from "@/cycle/format";
import { currentPlans } from "@/cycle/plans";
import { dateRange, LAST_CHANGE_YOU, ownerNumbers, VERIFIED_LABEL, verifiedProfit, type LastChange, type OwnerNumbers, type VerifiedProfit, type Window } from "@/cycle/numbers";
import { savepoint } from "@/cycle/records";
import { log } from "@/lib/log";
import { outcomeEvent } from "@/ui/kpis";
import { attributionInstalled, attributionSettings } from "@/attribution/settings";
import type { Preset } from "@/domain/measurement";

/**
 * Home's answer first (D18): one block per selected account with the owner-numbers reader's own figures, and one button that
 * follows the day. Read-only, brand-scoped, limited to the accounts asked for; runs in the pages' role. Nothing here computes a
 * figure: every number is `ownerNumbers`' or `verifiedProfit`'s.
 */

export const HOME_BUTTON = { see: "See today's plan", review: "Review today's plan", ran: "See what ran" } as const;
export const LAST_CHANGE_LABEL = "Last change";
export const ROOM_LEFT_LABEL = "Room left today";
/** Each account block's figures are that account's whole total (chosen here, plain words). */
export const ACCOUNT_TOTAL = "Account total (prospecting and retargeting)";
/** A Home block that could not be read (the rest of Home stands). */
export const HOME_UNREADABLE = "Could not be read";
/** No change has run or been seen yet (chosen here). */
export const NO_CHANGE_YET = "No change yet";

/**
 * The one button: "See what ran" once the plan is done (a finished cutoff run alone never counts: its review may still be open,
 * or actions may still be waiting); "Review today's plan" while a published plan's review is open; otherwise (no plan, not
 * published yet, review closed and the plan not done) "See today's plan". Always a link to the plan on Autopilot; it changes nothing.
 */
export function homeButton(plan: { status: string; reviewClosesAt: Date | null; cutoffFinishedAt?: Date | null } | null, now: Date, brandId = ""): { label: string; href: string } {
  const href = `/b/${brandId}/autopilot#plan`;
  if (plan && plan.status === "done") return { label: HOME_BUTTON.ran, href };
  if (plan && plan.status === "published" && plan.reviewClosesAt && now < plan.reviewClosesAt) return { label: HOME_BUTTON.review, href };
  return { label: HOME_BUTTON.see, href };
}

/**
 * "PHP 1,200/day by Ads Pilot, Dec 6"; "Paused by you, Dec 8"; a change found by comparing snapshots: "Changed by you, noticed
 * Dec 8"; NO_CHANGE_YET.
 */
export function lastChangeText(c: LastChange | null): string {
  if (!c) return NO_CHANGE_YET;
  return `${c.text} by ${c.by === LAST_CHANGE_YOU ? "you" : c.by}, ${c.noticed ? "noticed " : ""}${shortDate(manilaDate(c.at))}`;
}

/** The last 7 complete Manila days before `now`. */
export function lastSevenDays(now: Date): Window {
  const to = addDaysLocal(manilaDate(now), -1);
  return { from: addDaysLocal(to, -6), to };
}

export interface HomeBlock { accountId: string; accountName: string; scope: string; numbers: OwnerNumbers | null; error: string | null }

/**
 * The verified line's title: what it covers. Orders cannot be split by ad account, so the figure is the brand's for that currency:
 * "Verified net profit, all PHP accounts" when the brand has more accounts in that currency than are selected, then the final
 * dates it covers ("…, Dec 1 to Dec 11").
 */
export function verifiedTitle(v: VerifiedProfit, allAccounts: boolean): string {
  return [VERIFIED_LABEL, allAccounts ? `all ${v.currency} accounts` : null, v.covered ? dateRange(v.covered) : null].filter(Boolean).join(", ");
}

/**
 * The verified line's title for the accounts asked about (Home and the chat both call this): the brand's figure for that currency
 * is "all <currency> accounts" when the brand has more accounts in that currency (`granted`) than are asked about (`chosen`).
 */
export function verifiedScopeTitle(v: VerifiedProfit, granted: Array<{ meta_id: string; currency: string | null }>, chosen: string[]): string {
  const inCurrency = granted.filter((a) => a.currency === v.currency);
  return verifiedTitle(v, inCurrency.length > inCurrency.filter((a) => chosen.includes(a.meta_id)).length);
}

/** Room left today as Home prints it: the amount per day, else the reader's own reason. */
export const roomLeftShown = (n: Pick<OwnerNumbers, "roomLeftMinor" | "roomLeftReason" | "currency">) =>
  n.roomLeftMinor !== null ? perDay(n.roomLeftMinor, n.currency) : n.roomLeftReason ?? HOME_UNREADABLE;

export interface HomeVerified { row: VerifiedProfit; title: string }

/** Home's verified line when Pancake POS is the brand's source for sales and profit (sales attribution, R8). */
export const POS_SOURCE_SENTENCE = "Order records now come from Pancake POS";

/**
 * The brand's sales attribution switch as the screens read it (sales attribution, Task 15): `off` when migration 0019 is not
 * applied, the switch is off or the read fails; `no_shop` when it is on but the brand has no Pancake connection at all (ruling
 * T15-R2: a disconnected shop that still holds orders counts as one), in which case every screen is as with the switch off;
 * else `on` with the brand's source for purchases. Read in savepoints: a failure is "off" and only its class is logged.
 */
export async function posSwitch(tx: Db, brandId: string): Promise<{ state: "off" } | { state: "no_shop" } | { state: "on"; authority: "crm" | "pos" }> {
  try {
    return await savepoint(tx, async (sp) => {
      if (!(await attributionInstalled(sp))) return { state: "off" as const };
      const s = await attributionSettings(sp, brandId);
      if (!s.enabled) return { state: "off" as const };
      const [shop] = await sp<{ id: string }[]>`
        select c.id::text as id from pos_connections c
        where c.brand_id = ${brandId} and (c.status <> 'disconnected' or exists (select 1 from pos_orders o where o.connection_id = c.id and o.brand_id = c.brand_id))
        limit 1`;
      return shop ? { state: "on" as const, authority: s.purchaseAuthority } : { state: "no_shop" as const };
    });
  } catch (e) {
    log.warn("pos screens: the switch could not be read", { error: (e as Error)?.constructor?.name ?? "unknown" });
    return { state: "off" };
  }
}

/** Whether Pancake POS is the brand's source for sales and profit: switched on, with a shop, and the owner chose Pancake (R8). */
async function posIsSource(tx: Db, brandId: string): Promise<boolean> {
  const sw = await posSwitch(tx, brandId);
  return sw.state === "on" && sw.authority === "pos";
}

/**
 * One block per account (in the order given) for `window` (default: the last 7 complete days), named as the rest of Home names
 * the account (the brand's own label, else Meta's name); verified net profit once per currency of those accounts (the brand's
 * figure for that currency, never per account), titled for what it covers; and the ONE button, under all blocks. A block that
 * throws is contained: it says "Could not be read" and the error's class is logged (no data). Throws for an account that is
 * not the brand's (the reader's own check), before any block is built. When Pancake POS is the brand's source for sales and
 * profit (switch on, a Pancake connection, authority `pos`), `verifiedProfit` is not called: `verified` is empty and `verifiedNote` says so;
 * otherwise `verifiedNote` is null and everything is as before.
 */
export async function homeBlocks(tx: Db, brandId: string, accountIds: string[], now: Date, window: Window = lastSevenDays(now)): Promise<{ blocks: HomeBlock[]; verified: HomeVerified[]; verifiedError: string | null; verifiedNote: string | null; button: { label: string; href: string } }> {
  const today = manilaDate(now);
  const plans = await currentPlans(tx, brandId, today);
  const [cut] = await tx<{ finished_at: Date | null }[]>`
    select finished_at from cycle_runs where brand_id = ${brandId} and routine = 'cutoff' and slot >= ${manilaAt(today, "00:00")} and slot < ${manilaAt(today, "24:00")}
    order by started_at desc limit 1`;
  const accounts = await tx<{ meta_id: string; label: string | null; currency: string | null }[]>`
    select g.meta_id, coalesce((select ba.name from brand_accounts ba where ba.brand_id = g.brand_id and ba.ad_account_meta_id = g.meta_id), ma.name) as label, ma.currency
    from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account'`;
  // M4: the blocks count the brand's outcome event exactly as Home's headline numbers below them do
  const [b] = await tx<{ outcome_preset: string | null }[]>`select outcome_preset from brands where id = ${brandId}`;
  const event = outcomeEvent((b?.outcome_preset ?? "ecommerce") as Preset);
  const unknown = accountIds.find((id) => !accounts.some((a) => a.meta_id === id));
  if (unknown) throw new Error("This ad account is not connected to this brand");
  const blocks: HomeBlock[] = [];
  for (const id of accountIds) {
    const accountName = accounts.find((n) => n.meta_id === id)?.label || "Ad account";
    try {
      const numbers = await savepoint(tx, (sp) => ownerNumbers(sp, brandId, id, window, now, { event }));
      blocks.push({ accountId: id, accountName, scope: ACCOUNT_TOTAL, numbers, error: null });
    } catch (e) {
      log.warn("home: a block could not be read", { block: "account", error: (e as Error)?.constructor?.name ?? "unknown" });
      blocks.push({ accountId: id, accountName, scope: ACCOUNT_TOTAL, numbers: null, error: HOME_UNREADABLE });
    }
  }
  // one button for the page: review while any selected account's plan is open for review; what ran once every plan ran
  const finished = cut?.finished_at ? new Date(cut.finished_at) : null;
  const buttons = accountIds.map((id) => {
    const p = plans.find((x) => x.adAccountMetaId === id) ?? null;
    return homeButton(p ? { status: p.status, reviewClosesAt: p.reviewClosesAt, cutoffFinishedAt: finished } : null, now, brandId);
  });
  const button = buttons.find((b) => b.label === HOME_BUTTON.review) ?? (buttons.length && buttons.every((b) => b.label === HOME_BUTTON.ran) ? buttons[0] : homeButton(null, now, brandId));
  const currencies = new Set(blocks.map((b) => b.numbers?.currency).filter((c): c is string => !!c));
  let verified: HomeVerified[] = [];
  let verifiedError: string | null = null;
  if (await posIsSource(tx, brandId)) return { blocks, verified, verifiedError, verifiedNote: POS_SOURCE_SENTENCE, button };
  if (blocks.length) {
    try {
      const rows = (await savepoint(tx, (sp) => verifiedProfit(sp, brandId, window, now))).filter((v) => currencies.has(v.currency));
      verified = rows.map((row) => ({ row, title: verifiedScopeTitle(row, accounts, accountIds) }));
    } catch (e) {
      // the line stays, saying it could not be read (never a vanished block)
      log.warn("home: a block could not be read", { block: "verified", error: (e as Error)?.constructor?.name ?? "unknown" });
      verifiedError = HOME_UNREADABLE;
    }
  }
  return { blocks, verified, verifiedError, verifiedNote: null, button };
}
