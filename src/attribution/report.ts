import type { Db } from "@/lib/db";
import { addDaysLocal, tzOffsetMs } from "@/domain/slots";
import { GROUP_OF, type Group, type Stage } from "@/pos/status";
import { isKept } from "@/pos/money";
import type { RouteKey } from "@/pos/route";
import { checkMetaId } from "@/attribution/evidence";
import { UNKNOWN_AD_LABEL, type UnknownAdReason } from "@/attribution/labels";
/** The FW-R1 labels, for the screens and the chat (which reach the words through this reader). */
export { MATCHED_CPP, MATCHED_ROAS, NO_ORDERS, PENDING_COD_BASIS, PENDING_COD_UNREADABLE, WHOLE_SHOP, type PendingCodBasis } from "@/attribution/labels";
import { PENDING_COD_UNREADABLE as COD_UNREADABLE, type PendingCodBasis as CodBasis } from "@/attribution/labels";
import { settleDays } from "@/attribution/maturity";

/**
 * The report readers (design §9, §10): Meta spend joined with the POS orders matched to each ad, ad set, campaign and
 * creative, and the shop's own totals. Database reads only, through the handle given: nothing here reaches the provider
 * client, a job or Meta, and nothing is written. Every figure screens show comes from here.
 *
 * How the join is done (§10.4). Spend is summed first, from `insights_daily` at level `ad`, one attribution setting per ad
 * account and day (`account_default` when that day has it, else the alphabetically first present). Orders are summed apart,
 * from the current match rows. The two are joined by ad id: an ad with spend and no orders stays (zero orders), an ad with
 * orders and no spend rows stays (spend null). Spend is never multiplied by orders, items, creatives or settings, and
 * currencies are never mixed. A day whose spend cannot be read (an ad reported only under another setting than its account's
 * that day, or a row without spend) makes the spend incomplete: never dropped, never guessed.
 *
 * Fail closed. Whatever a stopped or late feed, or unconfirmed amounts, make untrustworthy is withheld here, by the reader,
 * as `null` or as `{ unavailable: <reason> }`, never as a 0 a screen could print:
 * - a day the feed does not cover (ruling T11-R3, judged per ad account on that account's day: covered through the EARLIEST
 *   watermark of the account's open connections, whatever their state, or of its disconnected ones when it has no open one;
 *   fresh only when every open connection is active and synced within 12 hours): every POS count and every money figure;
 * - amounts not confirmed, for the accounts' connections or for any connection whose orders are in a total (a retired
 *   shop's included): every money figure (counts stand).
 *
 * Money (§10.3), and the two adjustment kinds that are NOT sales. Decided here once, for every reader:
 * - Net collected sales are the sum of `retained_minor` over kept purchases (`isKept`). Retained value is collected
 *   merchandise less refunds and return value; shipping charged to the customer is never in it (it is its own column,
 *   `shippingChargedMinor`, shown apart).
 * - `courier_fee` adjustments (key `fee:partner`) are the courier's charge to the shop: a COST, never a deduction from sales.
 *   No reader here subtracts them. Contribution (§10.5) uses only the owner's verified `pos_cost_inputs`; their per-order
 *   outbound shipping is the same cost, so subtracting the courier fee as well would count shipping twice.
 * - `shipping_deduction` adjustments (keys `rf:<id>:excess`) are refund cash paid beyond what was still kept, typically the
 *   shipping refunded with an order. They are not a courier or shipping cost, they are never in retained value, and since the
 *   shipping the customer paid was never counted as sales, its refund is not counted either: not in net sales, not in
 *   contribution, not in the cash view.
 *
 * "Pending reconciliation" has two forms, both counted in `pendingMoney` and both left out of net sales, never as zero:
 * (a) `collection_basis = 'status'` with `collected_minor` null ("collected, amount pending"); (b) `collected_minor` known and
 * `retained_minor` null (a return or refund whose value cannot be put on the order). Form (b) did collect cash; (a) did not yet.
 */

export interface Scope {
  /** The ad accounts read; empty means every ad account of the brand. */
  accountIds: string[];
  from: string;
  to: string;
  campaignId?: string;
  assetId?: string;
}
export type Figure<T> = { value: T } | { unavailable: string };
export const roasText = (x100: number) => `${(x100 / 100).toFixed(2)}×`;

export interface PosFigures {
  currency: string;
  /** Meta's spend (ad level); null when the scope has no spend row for it, or when it is incomplete (the ratios say which). */
  spendMinor: bigint | null;
  /** Meta's own purchase count, its own column: never added to, subtracted from or averaged with POS figures. */
  metaPurchases: bigint | null;
  /** Null when the feed does not cover the scope (the money figures carry the reason). */
  placed: number | null;
  kept: number | null;
  netCollectedMinor: Figure<bigint>;
  costPerPlaced: Figure<bigint>;
  collectedCpp: Figure<bigint>;
  collectedRoasX100: Figure<number>;
  /** Whole percent of the orders that have settled, rounded down (82 means "82% settled"); null when the feed does not cover the scope. */
  settledPct: number | null;
  mature: boolean;
  /** Orders pending reconciliation (both forms): the screen adds "incomplete: N orders pending" to every money figure. */
  pendingMoney: number | null;
}
export interface AdRow extends PosFigures {
  adMetaId: string;
  adName: string;
  adsetMetaId: string | null;
  audienceKind: string | null;
  campaignMetaId: string | null;
  adAccountMetaId: string;
  managed: boolean;
}
export interface CreativeRow extends PosFigures {
  assetId: string;
  ads: AdRow[];
  /** Orders matched to this creative's post but to no one ad. */
  postOnly: number | null;
  /**
   * Orders of this creative's ads placed when no creative history covers them: creative unknown, never guessed. Each such
   * order is counted once across all rows, on the first row (by spend) that shows its ad.
   */
  notRecorded: number | null;
}
export interface FeedState {
  connected: boolean;
  status: string | null;
  statusText: string | null;
  lastReconciledAt: Date | null;
  watermarkAt: Date | null;
  lastAppliedAt: Date | null;
  pendingHints: number;
  metaSyncedAt: Date | null;
  stale: boolean;
  notSyncedSince: Date | null;
  moneyConfirmed: boolean;
  /** Shops that no longer speak for any ad account because an active shop replaced them (named apart, not the brand's status). */
  retired: Array<{ id: string; shop: string; status: string }>;
}
/**
 * `withheld` says why fields are null: a feed that does not cover the scope nulls every count and amount below (and the
 * `Figure` fields carry the same reason); amounts not confirmed null every amount (counts stand).
 */
export interface ShopSummary extends PosFigures {
  /**
   * Ruling FW-R1: the headline ratios, from kept orders matched to one ad of the shop's ad accounts in the scope (the
   * headline bucket) set against the same Meta spend as the whole-shop figures; a ratio of totals, with the same withheld
   * rules. Organic, marketplace, typed-in and every other order that is not matched to a Meta ad never enter it. The
   * PosFigures fields of the summary itself stay the whole shop's, all sources.
   */
  matched: Pick<PosFigures, "kept" | "netCollectedMinor" | "collectedCpp" | "collectedRoasX100" | "pendingMoney">;
  contribution: Figure<bigint>;
  /**
   * Delivered COD orders not collected yet. Each counts its COD due, else its merchandise value (`basis` says which); when any
   * of them has no readable amount (or no currency) the amount is withheld with `unavailable` (final review M4), never added as 0.
   */
  pendingCod: { orders: number; minor: bigint | null; basis: CodBasis | null; unavailable: string | null } | null;
  groups: Record<Group, number> | null;
  underReturned: { returning: number; partial_return: number; refunded: number } | null;
  coverage: { matched: number; eligible: number; netMatchedMinor: bigint | null; netEligibleMinor: bigint | null } | null;
  unmatched: { orders: number; minor: bigint | null } | null;
  provisional: number | null;
  shippingChargedMinor: bigint | null;
  withheld: string | null;
  feed: FeedState;
}
export type UnmatchedFilter = "all" | "no_ad_id" | "conflict" | "unknown_ad" | "route_not_confirmed" | "needs_brand";
export type Bucket = "matched_ad" | "adset_or_campaign" | "post_only" | "conflict" | "unknown_ad" | "unattributed" | "non_meta" | "route_not_confirmed" | "needs_brand";

const MANILA = "Asia/Manila";
export const NOT_CONFIRMED = "Amounts not confirmed yet";
const OTHER_CURRENCY = "different currencies";
const INCOMPLETE_SPEND = "Meta's spend is incomplete for these dates";
const PARTLY_SELECTED = "the shop also sells through ad accounts outside this selection";
const STALE_AFTER_MS = 12 * 3_600_000;
export const GROUPS: Group[] = ["Placed", "Confirmed", "Shipped", "Delivered", "Collected", "Canceled", "Returned", "Status not recognised"];

const STATUS_TEXT: Record<string, string> = {
  pending: "Waiting for the connection check",
  checking: "Checking the connection",
  active: "Connected",
  needs_attention: "Needs attention",
  paused: "Paused",
  disconnected: "Disconnected",
};
const ROUTE_NAME: Record<RouteKey, string> = { form: "Form", chat: "Chat", manual: "Typed-in", marketplace: "Marketplace", unknown: "Unknown-route" };

// ------------------------------------------------------------------------------------------ dates

const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** The calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function dayIn(tz: string, d: Date): string {
  let f = dayFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormats.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
}

function validTz(tz: string | null): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const manilaStamp = new Intl.DateTimeFormat("en-US", { timeZone: MANILA, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
/** "Dec 3, 12:00 PM", Manila time. */
export function manilaTimeText(d: Date): string {
  return manilaStamp.format(d).replace(/[  ]/g, " ");
}

function utcOffsetText(tz: string, at: Date): string {
  const min = Math.round(tzOffsetMs(tz, at) / 60_000);
  if (min === 0) return "UTC";
  const abs = Math.abs(min);
  return `UTC${min < 0 ? "-" : "+"}${Math.floor(abs / 60)}${abs % 60 ? `:${String(abs % 60).padStart(2, "0")}` : ""}`;
}

/** The instant a Manila day starts (Manila keeps UTC+8 all year). */
const manilaStart = (day: string) => new Date(`${day}T00:00:00+08:00`);

/** Integer division of two positive totals, half up. */
const divHalfUp = (a: bigint, b: bigint): bigint => (a * 2n + b) / (b * 2n);

// ------------------------------------------------------------------------------------------ the feed

interface ConnRow {
  id: string;
  shop: string;
  status: string;
  watermark_at: Date | null;
  last_reconciled_at: Date | null;
  last_applied_at: Date | null;
  money_confirmed_at: Date | null;
}
interface Link { connection_id: string; account: string }

/** Every connection of the brand, disconnected ones included (a disconnected shop is a stopped feed, not an empty one). */
async function connectionsOf(tx: Db, brandId: string): Promise<ConnRow[]> {
  return tx<ConnRow[]>`
    select id::text as id, coalesce(shop_label, shop_external_id) as shop, status, watermark_at, last_reconciled_at, last_applied_at, money_confirmed_at
    from pos_connections where brand_id = ${brandId} order by created_at, id`;
}

/** Which ad accounts each connection of the brand may earn credit for. */
async function linksOf(tx: Db, brandId: string): Promise<Link[]> {
  return tx<Link[]>`select connection_id::text as connection_id, ad_account_meta_id as account from pos_shop_accounts where brand_id = ${brandId}`;
}

export const NO_SHOP = "No connected shop sells through these ad accounts";
const NOT_SYNCED_YET = "Orders not synced yet";
const notSyncedSince = (w: Date) => `Orders not synced since ${manilaTimeText(w)}`;

/**
 * The feed of one ad account (ruling T11-R3). The connections that speak for the account are its open (not disconnected)
 * ones, whatever their state; a disconnected connection speaks only when the account has no open one (then it blocks every
 * day after its own watermark). Only a disconnected connection can be replaced ("retired").
 * - `fresh`: EVERY open connection is active with a watermark at most 12 hours old: every day is covered.
 * - otherwise every day that ENDS by `end`, the EARLIEST watermark of the speakers, is covered (two shops selling different
 *   orders through one account cover it only as far as the one furthest behind); a speaker never synced: nothing is.
 * - `confirmed`: every speaker has its amounts confirmed by an owner. Orders of any other connection in a total are checked
 *   apart, through `Ctx.unconfirmed` (a retired, unconfirmed shop's orders withhold the amounts they are in).
 * - `hasShop`: some connection, of any status, sells through the account.
 */
interface Coverage { hasShop: boolean; fresh: boolean; end: Date | null; confirmed: boolean; speakers: ConnRow[] }

const isFresh = (c: ConnRow, now: Date) => c.status === "active" && c.watermark_at !== null && c.watermark_at.getTime() >= now.getTime() - STALE_AFTER_MS;

function coverageOf(account: string, conns: ConnRow[], links: Link[], now: Date): Coverage {
  const linked = conns.filter((c) => links.some((l) => l.connection_id === c.id && l.account === account));
  if (linked.length === 0) return { hasShop: false, fresh: false, end: null, confirmed: false, speakers: [] };
  const open = linked.filter((c) => c.status !== "disconnected");
  const speakers = open.length > 0 ? open : linked;
  const fresh = open.length > 0 && open.every((c) => isFresh(c, now));
  const end = speakers.some((c) => c.watermark_at === null) ? null : new Date(Math.min(...speakers.map((c) => c.watermark_at!.getTime())));
  return { hasShop: true, fresh, end, confirmed: speakers.every((c) => c.money_confirmed_at !== null), speakers };
}

/** The instant a local day ends: the next local midnight (the offset sampled at that midnight itself, so 23- and 25-hour days end right). */
function dayEnd(tz: string, day: string): Date {
  const wall = Date.parse(`${addDaysLocal(day, 1)}T00:00:00Z`);
  let t = wall - tzOffsetMs(tz, new Date(wall));
  for (let i = 0; i < 3; i++) {
    const again = wall - tzOffsetMs(tz, new Date(t));
    if (again === t) break;
    t = again;
  }
  return new Date(t);
}

/** Whether `day` (on the calendar of `tz`) is covered: the feed is fresh, or the day ended by the watermark that speaks. */
const covers = (c: Coverage, tz: string, day: string) => c.fresh || (c.end !== null && dayEnd(tz, day).getTime() <= c.end.getTime());

/** Why `day` of the account is not covered, in the owner's words; null when it is. */
function uncovered(c: Coverage, tz: string, day: string): string | null {
  if (!c.hasShop) return NO_SHOP;
  if (covers(c, tz, day)) return null;
  return c.end === null ? NOT_SYNCED_YET : notSyncedSince(c.end);
}

/** The feed as the readers need it: each ad account's coverage, from every connection and link of the brand. */
interface Feed { conns: ConnRow[]; links: Link[]; now: Date; cov: (account: string) => Coverage; unconfirmed: Set<string> }

async function feedOf(tx: Db, brandId: string, now: Date): Promise<Feed> {
  const conns = await connectionsOf(tx, brandId);
  const links = await linksOf(tx, brandId);
  const memo = new Map<string, Coverage>();
  const cov = (account: string) => {
    let c = memo.get(account);
    if (!c) memo.set(account, (c = coverageOf(account, conns, links, now)));
    return c;
  };
  return { conns, links, now, cov, unconfirmed: new Set(conns.filter((c) => c.money_confirmed_at === null).map((c) => c.id)) };
}

/**
 * Whether a set of (ad account, calendar) pairs is trustworthy through `to`: the first reason one of them is not covered (the
 * oldest watermark first), whether every one's speakers have their amounts confirmed, and the brand's unconfirmed
 * connections (a total holding an order of one of them shows no amount). No pair: no shop.
 */
function trustOf(feed: Feed, pairs: Array<{ account: string; tz: string }>, to: string): { stale: string | null; confirmed: boolean; unconfirmed: Set<string> } {
  if (pairs.length === 0) return { stale: NO_SHOP, confirmed: false, unconfirmed: feed.unconfirmed };
  const misses = pairs.map((p) => ({ p, c: feed.cov(p.account) })).filter(({ p, c }) => uncovered(c, p.tz, to) !== null);
  misses.sort((a, b) => (a.c.end?.getTime() ?? -Infinity) - (b.c.end?.getTime() ?? -Infinity));
  const stale = misses.length ? uncovered(misses[0].c, misses[0].p.tz, to) : null;
  return { stale, confirmed: pairs.every((p) => feed.cov(p.account).confirmed), unconfirmed: feed.unconfirmed };
}

const STATUS_RANK: Record<string, number> = { active: 0, pending: 1, checking: 2, paused: 3, disconnected: 4, needs_attention: 5 };

/**
 * The POS feed of the brand, judged per ad account (T11-R3). For each ad account the connections that speak are its open
 * (not disconnected) ones, else its disconnected ones; `status` is the worst state among the speakers of every account (a
 * connection linked to no account speaks for itself), so a refused key keeps showing beside a healthy shop. `retired` names
 * only DISCONNECTED shops whose every account has an open shop. `stale` when some account's feed is not fresh;
 * `notSyncedSince` is the oldest watermark among those. `moneyConfirmed` when every speaker is confirmed and so is every
 * retired shop that holds orders. `connected`: a connection not disconnected exists.
 */
export async function feedState(tx: Db, brandId: string, now: Date): Promise<FeedState> {
  const feed = await feedOf(tx, brandId, now);
  const { conns, links } = feed;
  const accounts = [...new Set(links.map((l) => l.account))];
  const covs = accounts.map((a) => feed.cov(a));
  const unlinked = conns.filter((c) => !links.some((l) => l.connection_id === c.id));
  const speakers = [...new Map([...covs.flatMap((c) => c.speakers), ...unlinked].map((c) => [c.id, c])).values()];
  const retired = conns.filter((c) => !speakers.some((s) => s.id === c.id)).map((c) => ({ id: c.id, shop: c.shop, status: c.status }));
  const [h] = await tx<{ n: number }[]>`
    select count(*)::int as n from pos_order_refresh f join pos_connections c on c.id = f.connection_id
    where f.brand_id = ${brandId} and c.status <> 'disconnected' and f.applied_seq < f.requested_seq`;
  const [m] = await tx<{ at: Date | null }[]>`select max(last_success_at) as at from sync_state where brand_id = ${brandId} and kind = 'insights'`;
  const minOf = (xs: Array<Date | null>): Date | null => (xs.length === 0 || xs.some((x) => x === null) ? null : new Date(Math.min(...xs.map((x) => x!.getTime()))));
  const maxOf = (xs: Array<Date | null>): Date | null => {
    const t = xs.filter((x): x is Date => x !== null).map((x) => x.getTime());
    return t.length ? new Date(Math.max(...t)) : null;
  };
  const late = covs.filter((c) => !c.fresh);
  const lateUnlinked = unlinked.filter((c) => !isFresh(c, now));
  const holding = new Set((await tx<{ id: string }[]>`select distinct connection_id::text as id from pos_orders where brand_id = ${brandId}`).map((r) => r.id));
  const retiredConns = conns.filter((c) => !speakers.some((x) => x.id === c.id));
  const status = speakers.length === 0 ? null : speakers.map((c) => c.status).sort((a, b) => (STATUS_RANK[b] ?? 9) - (STATUS_RANK[a] ?? 9))[0];
  const stale = late.length > 0 || lateUnlinked.length > 0;
  return {
    connected: conns.some((c) => c.status !== "disconnected"),
    status,
    statusText: status === null ? null : (STATUS_TEXT[status] ?? null),
    lastReconciledAt: minOf(speakers.map((c) => c.last_reconciled_at)),
    watermarkAt: minOf(speakers.map((c) => c.watermark_at)),
    lastAppliedAt: maxOf(speakers.map((c) => c.last_applied_at)),
    pendingHints: h.n,
    metaSyncedAt: m?.at ?? null,
    stale,
    notSyncedSince: stale ? minOf([...late.map((c) => c.end), ...lateUnlinked.map((c) => c.watermark_at)]) : null,
    moneyConfirmed: speakers.length > 0 && speakers.every((c) => c.money_confirmed_at !== null)
      && retiredConns.every((c) => !holding.has(c.id) || c.money_confirmed_at !== null),
    retired,
  };
}

// ------------------------------------------------------------------------------------------ loading

interface Account { tz: string; currency: string | null }

/** The brand's ad accounts with their time zone (Manila when unknown or unreadable) and currency. */
async function accountsOf(tx: Db, brandId: string): Promise<Map<string, Account>> {
  const rows = await tx<{ meta_id: string; tz: string | null; currency: string | null }[]>`
    select g.meta_id, ma.timezone_name as tz, ma.currency from asset_grants g left join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' order by g.created_at, g.meta_id`;
  const out = new Map<string, Account>();
  for (const r of rows) if (!out.has(r.meta_id)) out.set(r.meta_id, { tz: validTz(r.tz) ? r.tz : MANILA, currency: r.currency });
  return out;
}

function scopeAccounts(scope: Scope, accounts: Map<string, Account>): string[] {
  return scope.accountIds.length > 0 ? [...new Set(scope.accountIds)] : [...accounts.keys()];
}

/** A sale order of the scope's shops with its current match and the state of its route. */
export interface ScopedOrder {
  id: string;
  connection_id: string;
  order_external_id: string;
  display_ref: string | null;
  placed_at: Date | null;
  stage: Stage;
  brand_state: "ok" | "needs_brand";
  route_key: RouteKey;
  currency: string | null;
  money_state: string;
  merchandise_minor: bigint | null;
  cod_due_minor: bigint | null;
  collected_minor: bigint | null;
  retained_minor: bigint | null;
  collection_basis: string;
  payment_kind: string;
  shipping_charged_minor: bigint | null;
  refunded_minor: bigint | null;
  shipped_at: Date | null;
  delivered_at: Date | null;
  m_level: string | null;
  m_state: string | null;
  m_reason: string | null;
  m_provisional: boolean | null;
  m_account: string | null;
  m_campaign: string | null;
  m_adset: string | null;
  m_ad: string | null;
  m_post: string | null;
  m_asset: string | null;
  m_basis: string | null;
  route_state: string | null;
  route_fields: string[] | null;
  /** The date the order is counted on: its cohort date (§6.4), or the shop's own day with `shopDay`. */
  cohort: string;
}

/** The scope as read: its accounts, its shops (connections linked to one of its accounts) and those shops' links. */
export interface ScopeShops {
  accounts: Map<string, Account>;
  /** The scope's ad accounts (all of the brand's when the scope names none). */
  accts: string[];
  /** The scope's shops. */
  conns: ConnRow[];
  /** The scope's accounts that are linked to one of its shops: the spend a shop's figures are set against. */
  shopAccts: string[];
  /** A scope shop is also linked to an ad account outside the scope. */
  partly: boolean;
  /** Every connection and link of the brand, each ad account's coverage. */
  feed: Feed;
}

/** The scope's shops: every connection linked (pos_shop_accounts) to one of the scope's ad accounts. */
export async function scopeShops(tx: Db, brandId: string, scope: Scope, now: Date): Promise<ScopeShops> {
  const accounts = await accountsOf(tx, brandId);
  const accts = scopeAccounts(scope, accounts);
  const feed = await feedOf(tx, brandId, now);
  const ids = new Set(feed.links.filter((l) => accts.includes(l.account)).map((l) => l.connection_id));
  const conns = feed.conns.filter((c) => ids.has(c.id));
  const mine = feed.links.filter((l) => ids.has(l.connection_id));
  const shopAccts = accts.filter((a) => mine.some((l) => l.account === a));
  return { accounts, accts, conns, shopAccts, partly: mine.some((l) => !accts.includes(l.account)), feed };
}

/**
 * The sale orders of the scope's shops. `dated`: those counted on a date inside the scope: the acquisition cohort date
 * (`placed_at` on the calendar of the ad account the match names, else Manila's, §6.4), or with `shopDay` the shop's own
 * (Manila) day for every order, as the shop itself counts them. `undated`: those whose placed time could not be read (they
 * belong to no date). Orders of any kind other than `sale` are never counted: a refund or a return changes its sale, it
 * never adds an order.
 */
export async function scopedOrders(
  tx: Db,
  brandId: string,
  scope: Scope,
  now: Date,
  o: { shopDay?: boolean } = {},
): Promise<ScopeShops & { dated: ScopedOrder[]; undated: ScopedOrder[] }> {
  const shops = await scopeShops(tx, brandId, scope, now);
  if (shops.conns.length === 0) return { ...shops, dated: [], undated: [] };
  // every zone is within a day of UTC: read a margin, then cut on each order's own date
  const lo = new Date(`${addDaysLocal(scope.from, -2)}T00:00:00Z`);
  const hi = new Date(`${addDaysLocal(scope.to, 3)}T00:00:00Z`);
  const rows = await tx<Omit<ScopedOrder, "cohort">[]>`
    select o.id::text as id, o.connection_id::text as connection_id, o.order_external_id, o.display_ref, o.placed_at, o.stage, o.brand_state, o.route_key,
      o.currency, o.money_state, o.merchandise_minor, o.cod_due_minor, o.collected_minor, o.retained_minor, o.collection_basis, o.payment_kind, o.shipping_charged_minor,
      o.refunded_minor, o.shipped_at, o.delivered_at,
      m.level as m_level, m.state as m_state, m.reason as m_reason, m.provisional as m_provisional, m.ad_account_meta_id as m_account,
      m.campaign_meta_id as m_campaign, m.adset_meta_id as m_adset, m.ad_meta_id as m_ad, m.post_id as m_post, m.asset_id::text as m_asset,
      m.resolved_basis as m_basis, r.state as route_state, r.ad_fields as route_fields
    from pos_orders o
    left join pos_order_matches m on m.order_id = o.id and m.is_current and m.brand_id = o.brand_id
    left join pos_routes r on r.connection_id = o.connection_id and r.route_key = o.route_key and r.superseded_at is null
    where o.brand_id = ${brandId} and o.connection_id = any(${shops.conns.map((c) => c.id)}::uuid[]) and o.order_kind = 'sale'
      and (o.placed_at is null or (o.placed_at >= ${lo} and o.placed_at < ${hi}))
    order by o.placed_at nulls last, o.order_external_id, o.id`;
  const dated: ScopedOrder[] = [];
  const undated: ScopedOrder[] = [];
  for (const r of rows) {
    if (!r.placed_at) {
      undated.push({ ...r, cohort: "" });
      continue;
    }
    const tz = !o.shopDay && r.m_account ? (shops.accounts.get(r.m_account)?.tz ?? MANILA) : MANILA;
    const cohort = dayIn(tz, r.placed_at);
    if (cohort >= scope.from && cohort <= scope.to) dated.push({ ...r, cohort });
  }
  return { ...shops, dated, undated };
}

interface SpendRow { account: string; ad: string; date: string; currency: string; spend: bigint | null; purchases: bigint; asset: string | null; incomplete: boolean }

/**
 * One reporting configuration per ad account and day: `account_default` when that account's day has it, else the
 * alphabetically first setting present that day. Rows of every setting are read, so that an object reported only under
 * another setting than its account's that day (or a picked row without spend) is seen as incomplete instead of dropped.
 * One row per account, day and object.
 */
async function pickedSpend(
  tx: Db,
  brandId: string,
  level: "ad" | "campaign" | "account",
  accts: string[],
  accounts: Map<string, Account>,
  from: string,
  to: string,
  objectId?: string,
): Promise<SpendRow[]> {
  const tzs = accts.map((a) => accounts.get(a)?.tz ?? MANILA);
  const rows = await tx<{ account: string; ad: string; date: string; currency: string; spend: bigint | null; purchases: bigint; picked: boolean; asset: string | null }[]>`
    with pick as (
      select d.ad_account_meta_id as account, d.date,
        case when bool_or(d.attribution_setting = 'account_default') then 'account_default' else min(d.attribution_setting) end as setting
      from insights_daily d
      where d.brand_id = ${brandId} and d.level = ${level} and d.ad_account_meta_id = any(${accts}::text[]) and d.date between ${from}::date and ${to}::date
      group by 1, 2
    ), z as (select * from unnest(${accts}::text[], ${tzs}::text[]) as z(account, tz))
    select d.ad_account_meta_id as account, d.object_meta_id as ad, d.date::text as date, d.currency, d.spend_minor as spend,
      case when d.actions->>'purchase' ~ '^[0-9]+([.][0-9]+)?$' then round((d.actions->>'purchase')::numeric)::bigint else 0::bigint end as purchases,
      (d.attribution_setting = p.setting) as picked, h.asset_id as asset
    from insights_daily d
    join pick p on p.account = d.ad_account_meta_id and p.date = d.date
    left join z on z.account = d.ad_account_meta_id
    left join lateral (
      select hh.asset_id::text as asset_id from attr_ad_creative_history hh
      where ${level} = 'ad' and hh.brand_id = d.brand_id and hh.ad_account_meta_id = d.ad_account_meta_id and hh.ad_meta_id = d.object_meta_id
        and hh.valid_from <= ((d.date::timestamp + interval '12 hours') at time zone coalesce(z.tz, 'Asia/Manila'))
        and (hh.valid_to is null or hh.valid_to > ((d.date::timestamp + interval '12 hours') at time zone coalesce(z.tz, 'Asia/Manila')))
      order by hh.valid_from desc limit 1
    ) h on true
    where d.brand_id = ${brandId} and d.level = ${level} and d.ad_account_meta_id = any(${accts}::text[]) and d.date between ${from}::date and ${to}::date
      ${objectId ? tx`and d.object_meta_id = ${objectId}` : tx``}
    order by d.date, d.object_meta_id, picked desc`;
  const out = new Map<string, SpendRow>();
  for (const r of rows) {
    const k = `${r.account}|${r.date}|${r.ad}`;
    if (out.has(k)) continue; // the picked row comes first when there is one
    const ok = r.picked && r.spend !== null;
    out.set(k, { account: r.account, ad: r.ad, date: r.date, currency: r.currency, spend: ok ? r.spend : null, purchases: ok ? r.purchases : 0n, asset: r.asset, incomplete: !ok });
  }
  return [...out.values()];
}

// ------------------------------------------------------------------------------------------ order rules

const kept = (o: ScopedOrder) =>
  isKept({ orderKind: "sale", stage: o.stage, paymentKind: o.payment_kind, retainedMinor: o.retained_minor, collectedMinor: o.collected_minor });

/** Both forms of "pending reconciliation" (see the header). */
export const pendingMoney = (o: ScopedOrder) => (o.collection_basis === "status" && o.collected_minor === null) || (o.collected_minor !== null && o.retained_minor === null);

/** Collected, canceled, deleted or returned; a prepaid order delivered (and so collected); a partial return whose value is known. */
const settled = (o: ScopedOrder) =>
  o.stage === "collected" || o.stage === "returned" || o.stage === "canceled" || o.stage === "removed"
  || (o.stage === "delivered" && o.collected_minor !== null) || (o.stage === "partial_return" && o.retained_minor !== null);

/**
 * The one reconciliation bucket of a sale order (§10.7). A route that is not verified, or a decision made on a provisional
 * route, is "route not confirmed" whatever the decision; an order with no current decision yet has no bucket (null).
 */
export function bucketOf(o: ScopedOrder): Bucket | null {
  if (o.brand_state === "needs_brand" || o.m_state === "needs_brand") return "needs_brand";
  if (o.m_state === null) return null;
  if (o.m_state === "route_disabled" || o.m_provisional === true || o.route_state !== "verified") return "route_not_confirmed";
  switch (o.m_state) {
    case "matched": return o.m_level === "ad" ? "matched_ad" : null;
    case "partial_level": return "adset_or_campaign";
    case "post_only": return "post_only";
    case "conflict": return "conflict";
    case "unknown_ad": return "unknown_ad";
    case "unattributed": return "unattributed";
    case "non_meta": return "non_meta";
    default: return null;
  }
}

/** Headline figures count only orders matched to one ad, on a verified route, not provisional, of a settled brand. */
const headline = (o: ScopedOrder) => bucketOf(o) === "matched_ad";

/** Buckets that leave an order unmatched across the shop (the drawer); an order not decided yet is unmatched too. */
const UNMATCHED: ReadonlySet<Bucket | null> = new Set<Bucket | null>(["conflict", "unknown_ad", "unattributed", "route_not_confirmed", "needs_brand", null]);

/**
 * The orders of the shop figures: the scope's shops' orders of a settled brand, less those credited to an ad account
 * outside the shop's accounts in the scope (they are set against no spend here).
 */
const shopOrders = (s: ScopeShops & { dated: ScopedOrder[] }) =>
  s.dated.filter((o) => o.brand_state === "ok" && bucketOf(o) !== "needs_brand" && (o.m_account === null || s.shopAccts.includes(o.m_account)));

// ------------------------------------------------------------------------------------------ totals

interface Acc {
  currency: string;
  spend: bigint | null;
  purchases: bigint | null;
  placed: number;
  kept: number;
  net: bigint;
  pending: number;
  settled: number;
  /** Spend in another currency than `currency` belongs here: no ratio (the POS figures themselves stand). */
  otherSpend: boolean;
  /** A kept sale in another currency than `currency` belongs here: no net figure and no ratio. */
  otherValue: boolean;
  /** Some day's spend could not be read: spend unknown, no ratio. */
  spendIncomplete: boolean;
  /** A reason every ratio is withheld for this total (a partly selected shop). */
  ratioBlock: string | null;
  /** The connections whose orders are in this total: an unconfirmed one withholds its amounts. */
  conns: Set<string>;
}
const emptyAcc = (currency: string): Acc => ({
  currency, spend: null, purchases: null, placed: 0, kept: 0, net: 0n, pending: 0, settled: 0, otherSpend: false, otherValue: false, spendIncomplete: false, ratioBlock: null,
  conns: new Set<string>(),
});

function addSpend(a: Acc, r: SpendRow): void {
  if (r.currency !== a.currency) {
    a.otherSpend = true;
    return;
  }
  if (r.incomplete) {
    a.spendIncomplete = true;
    return;
  }
  a.purchases = (a.purchases ?? 0n) + r.purchases;
  if (r.spend !== null) a.spend = (a.spend ?? 0n) + r.spend;
}

/** An order counts in `placed`; it is valued only in its own currency (an order without one is counted, never valued). */
function addOrder(a: Acc, o: ScopedOrder): void {
  a.placed += 1;
  a.conns.add(o.connection_id);
  if (pendingMoney(o)) a.pending += 1;
  if (settled(o)) a.settled += 1;
  if (!kept(o)) return;
  a.kept += 1;
  if (o.currency !== a.currency) a.otherValue = true;
  else a.net += o.retained_minor!;
}

function merge(into: Acc, from: Acc): void {
  for (const c of from.conns) into.conns.add(c);
  into.placed += from.placed;
  into.kept += from.kept;
  into.pending += from.pending;
  into.settled += from.settled;
  if (from.currency !== into.currency) {
    if (from.spend !== null || from.purchases !== null || from.spendIncomplete) into.otherSpend = true;
    if (from.kept > 0) into.otherValue = true;
    return;
  }
  into.otherSpend ||= from.otherSpend;
  into.otherValue ||= from.otherValue;
  into.spendIncomplete ||= from.spendIncomplete;
  into.ratioBlock ??= from.ratioBlock;
  if (from.spend !== null) into.spend = (into.spend ?? 0n) + from.spend;
  if (from.purchases !== null) into.purchases = (into.purchases ?? 0n) + from.purchases;
  into.net += from.net;
}

/** `unconfirmed`: the brand's connections whose amounts no owner has confirmed; a total holding one of their orders shows no amount. */
interface Ctx { stale: string | null; confirmed: boolean; mature: boolean; unconfirmed: Set<string> }

/** Amounts can be shown: the accounts' speakers are confirmed, and so is every connection whose orders are in the total. */
const amountsConfirmed = (conns: Iterable<string>, c: Ctx) => c.confirmed && ![...conns].some((id) => c.unconfirmed.has(id));

/**
 * Why a figure of `a` cannot be shown, first that holds: the feed does not cover the scope; something in another currency
 * belongs to it (a kept sale: net and every ratio; spend: every ratio, as spend and sales are then side by side with no
 * ratio); a ratio of a partly selected shop; the shop's amounts are not confirmed (`money`: net, collected CPP, ROAS and
 * contribution rest on POS amounts); spend that could not be read in full (every ratio).
 */
function blockedOf(a: Acc, c: Ctx, o: { money: boolean; ratio: boolean }): string | null {
  if (c.stale) return c.stale;
  if (a.otherValue || (o.ratio && a.otherSpend)) return OTHER_CURRENCY;
  if (o.ratio && a.ratioBlock) return a.ratioBlock;
  if (o.money && !amountsConfirmed(a.conns, c)) return NOT_CONFIRMED;
  if (o.ratio && a.spendIncomplete) return INCOMPLETE_SPEND;
  return null;
}

/**
 * The figures of one total. A money figure or ratio is unavailable, with its reason, when `blockedOf` says so, or when its
 * denominator is missing or zero; the counts are null when the feed does not cover the scope. Never 0 for missing, never
 * infinity.
 */
function figures(a: Acc, c: Ctx): PosFigures {
  const blocked = (money: boolean, ratio = true): string | null => blockedOf(a, c, { money, ratio });
  const spend = a.spend !== null && a.spend > 0n ? a.spend : null;
  const fig = <T>(reason: string | null, value: () => T): Figure<T> => (reason !== null ? { unavailable: reason } : { value: value() });
  const counts = c.stale === null;
  return {
    currency: a.currency,
    spendMinor: a.spendIncomplete ? null : a.spend,
    metaPurchases: a.spendIncomplete ? null : a.purchases,
    placed: counts ? a.placed : null,
    kept: counts ? a.kept : null,
    netCollectedMinor: fig(blocked(true, false), () => a.net),
    costPerPlaced: fig(blocked(false) ?? (spend === null ? "no spend" : a.placed === 0 ? "no orders" : null), () => divHalfUp(spend!, BigInt(a.placed))),
    collectedCpp: fig(blocked(true) ?? (spend === null ? "no spend" : a.kept === 0 ? "no kept purchases" : null), () => divHalfUp(spend!, BigInt(a.kept))),
    collectedRoasX100: fig(blocked(true) ?? (spend === null ? "no spend" : null), () => Number(divHalfUp(a.net * 100n, spend!))),
    settledPct: !counts ? null : a.placed === 0 ? 0 : Math.floor((a.settled * 100) / a.placed),
    mature: c.mature,
    pendingMoney: counts ? a.pending : null,
  };
}

/** The pairs (ad account, calendar) the shop figures of a scope rest on: each shop account on its own day and on Manila's. */
const shopPairs = (s: ScopeShops) => s.shopAccts.flatMap((a) => [{ account: a, tz: s.accounts.get(a)?.tz ?? MANILA }, { account: a, tz: MANILA }]);

/** Whether the cohort of a scope is mature: its newest day is older than the shop's time to settle. */
async function matureOf(tx: Db, brandId: string, scope: Scope, now: Date): Promise<boolean> {
  const settle = await settleDays(tx, brandId);
  return addDaysLocal(scope.to, settle.days) < dayIn(MANILA, now);
}

/** Two contexts as one (a total over several ad accounts): the first reason wins, amounts confirmed only when both are. */
const both = (a: Ctx, b: Ctx): Ctx => ({ stale: a.stale ?? b.stale, confirmed: a.confirmed && b.confirmed, mature: a.mature, unconfirmed: a.unconfirmed });

// ------------------------------------------------------------------------------------------ ads, creatives, campaigns

interface AdMeta { account: string; name: string | null; adset: string | null; campaign: string | null; management: string | null }

/** One ad's share of a scope, cut by the asset it showed (asset "" when none or not recorded). */
interface Unit { ad: string; asset: string; acc: Acc }

interface AdModel {
  units: Unit[];
  meta: Map<string, AdMeta>;
  info: Map<string, { account: string; adset: string | null; campaign: string | null; currency: string }>;
  audience: Map<string, string>;
  orders: ScopedOrder[];
  dated: ScopedOrder[];
  /** The context of a total over these ads: each ad judged by its own ad account's feed, on that account's day (T11-R2). */
  ctxOf: (ads: Iterable<string>) => Ctx;
  /** The context of the scope's accounts together (counts that span them, like `levelOnly`). */
  scopeCtx: Ctx;
  accts: string[];
  accounts: Map<string, Account>;
  spendRows: SpendRow[];
}

/** Spend and headline orders of the scope, per ad and asset, before any total is formed. */
async function adModel(tx: Db, brandId: string, scope: Scope, now: Date): Promise<AdModel> {
  const s = await scopedOrders(tx, brandId, scope, now);
  const { dated, accounts, accts } = s;
  const mature = await matureOf(tx, brandId, scope, now);
  const spendRows = await pickedSpend(tx, brandId, "ad", accts, accounts, scope.from, scope.to);
  const orders = dated.filter((o) => headline(o) && o.m_ad !== null && o.m_account !== null && accts.includes(o.m_account));

  const adIds = [...new Set([...spendRows.map((r) => r.ad), ...orders.map((o) => o.m_ad!)])];
  const meta = new Map<string, AdMeta>();
  for (const r of await tx<{ meta_id: string; account: string; name: string | null; adset: string | null; campaign: string | null; management: string | null }[]>`
    select distinct on (meta_id) meta_id, ad_account_meta_id as account, name, parent_meta_id as adset, campaign_meta_id as campaign, management
    from meta_objects where brand_id = ${brandId} and level = 'ad' and meta_id = any(${adIds}::text[])
    order by meta_id, last_synced_at desc nulls last`) meta.set(r.meta_id, r);

  const info = new Map<string, { account: string; adset: string | null; campaign: string | null; currency: string }>();
  for (const ad of adIds) {
    const m = meta.get(ad);
    const sp = spendRows.find((r) => r.ad === ad);
    const os = orders.filter((o) => o.m_ad === ad);
    const account = m?.account ?? sp?.account ?? os[0]?.m_account ?? "";
    const currency = sp?.currency ?? accounts.get(account)?.currency ?? os.find((o) => o.currency !== null)?.currency ?? "";
    info.set(ad, { account, adset: m?.adset ?? os.find((o) => o.m_adset)?.m_adset ?? null, campaign: m?.campaign ?? os.find((o) => o.m_campaign)?.m_campaign ?? null, currency });
  }
  const keepAd = (ad: string) => !scope.campaignId || info.get(ad)?.campaign === scope.campaignId;

  const units = new Map<string, Unit>();
  const unit = (ad: string, asset: string | null): Unit => {
    const k = `${ad}|${asset ?? ""}`;
    let u = units.get(k);
    if (!u) units.set(k, (u = { ad, asset: asset ?? "", acc: emptyAcc(info.get(ad)!.currency) }));
    return u;
  };
  for (const r of spendRows) if (keepAd(r.ad)) addSpend(unit(r.ad, r.asset).acc, r);
  for (const o of orders) if (keepAd(o.m_ad!)) addOrder(unit(o.m_ad!, o.m_asset).acc, o);
  const inScope = [...units.values()].filter((u) => !scope.assetId || u.asset === scope.assetId);

  const adsets = [...new Set([...info.values()].map((i) => i.adset).filter((x): x is string => x !== null))];
  const end = manilaStart(addDaysLocal(scope.to, 1));
  const audience = new Map<string, string>();
  for (const r of await tx<{ adset: string; kind: string }[]>`
    select distinct on (adset_meta_id) adset_meta_id as adset, audience_kind as kind from attr_adset_audience_history
    where brand_id = ${brandId} and adset_meta_id = any(${adsets}::text[]) and valid_from < ${end}
    order by adset_meta_id, valid_from desc`) audience.set(r.adset, r.kind);

  const accountCtx = (account: string): Ctx => ({ ...trustOf(s.feed, [{ account, tz: accounts.get(account)?.tz ?? MANILA }], scope.to), mature });
  const ctxOf = (ads: Iterable<string>): Ctx => {
    let ctx: Ctx | null = null;
    for (const ad of ads) {
      const c = accountCtx(info.get(ad)?.account ?? "");
      ctx = ctx === null ? c : both(ctx, c);
    }
    return ctx ?? { stale: NO_SHOP, confirmed: false, mature, unconfirmed: s.feed.unconfirmed };
  };
  const scopeCtx: Ctx = { ...trustOf(s.feed, accts.filter((a) => s.feed.cov(a).hasShop).map((a) => ({ account: a, tz: accounts.get(a)?.tz ?? MANILA })), scope.to), mature };
  return { units: inScope, meta, info, audience, orders, dated, ctxOf, scopeCtx, accts, accounts, spendRows };
}

function adRowOf(m: AdModel, ad: string, acc: Acc): AdRow {
  const i = m.info.get(ad)!;
  const meta = m.meta.get(ad);
  return {
    ...figures(acc, m.ctxOf([ad])),
    adMetaId: ad,
    adName: meta?.name ?? ad,
    adsetMetaId: i.adset,
    audienceKind: i.adset ? (m.audience.get(i.adset) ?? null) : null,
    campaignMetaId: i.campaign,
    adAccountMetaId: i.account,
    managed: meta?.management === "managed",
  };
}

/** Sort key: spend (biggest first; unknown last), then placed orders, then the key. Rows keep the reader's order, not a figure's visibility. */
function sortBy<T>(xs: T[], spend: (x: T) => bigint | null, placed: (x: T) => number, key: (x: T) => string): T[] {
  return [...xs].sort((a, b) => {
    const sa = spend(a) ?? -1n, sb = spend(b) ?? -1n;
    return sa !== sb ? (sb > sa ? 1 : -1) : placed(b) - placed(a) || key(a).localeCompare(key(b));
  });
}

/**
 * One row per ad: spend, Meta's purchases, placed orders, kept purchases, net collected sales and the ratios. `levelOnly`
 * counts the orders credited to an ad set or campaign but not to one ad (null when the feed does not cover the scope, with
 * `levelOnlyWithheld` saying why).
 * `spendNotByAdMinor` is the spend Meta reports for the account (or the campaign, with `campaignId`) beyond the ad rows:
 * shown apart, never added in; null when it cannot be told (no such rows, an incomplete day, several currencies, or an asset
 * filter). `boundaryNote` says when the ad accounts' day is not Manila's.
 */
export async function adReport(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ rows: AdRow[]; levelOnly: number | null; levelOnlyWithheld: string | null; spendNotByAdMinor: bigint | null; boundaryNote: string | null }> {
  const m = await adModel(tx, brandId, scope, now);
  const byAd = new Map<string, Acc>();
  for (const u of m.units) {
    const acc = byAd.get(u.ad) ?? emptyAcc(u.acc.currency);
    merge(acc, u.acc);
    byAd.set(u.ad, acc);
  }
  const sorted = sortBy([...byAd.entries()], ([, a]) => (a.spendIncomplete ? null : a.spend), ([, a]) => a.placed, ([ad]) => ad);
  const rows = sorted.map(([ad, acc]) => adRowOf(m, ad, acc));

  const levelOnly = m.scopeCtx.stale !== null ? null : m.dated.filter((o) => bucketOf(o) === "adset_or_campaign" && o.m_account !== null && m.accts.includes(o.m_account)
    && (!scope.campaignId || o.m_campaign === scope.campaignId)).length;

  let spendNotByAdMinor: bigint | null = null;
  if (!scope.assetId) {
    const ref = await pickedSpend(tx, brandId, scope.campaignId ? "campaign" : "account", m.accts, m.accounts, scope.from, scope.to, scope.campaignId);
    const adRows = m.spendRows.filter((r) => !scope.campaignId || m.info.get(r.ad)?.campaign === scope.campaignId);
    const currencies = new Set([...ref.map((r) => r.currency), ...adRows.map((r) => r.currency)]);
    if (ref.length > 0 && currencies.size === 1 && ![...ref, ...adRows].some((r) => r.incomplete)) {
      const sum = (xs: SpendRow[]) => xs.reduce((s, r) => s + (r.spend ?? 0n), 0n);
      spendNotByAdMinor = sum(ref) - sum(adRows);
    }
  }

  const at = new Date(`${scope.to}T12:00:00Z`);
  const manila = tzOffsetMs(MANILA, at);
  const offsets = [...new Set(m.accts.map((a) => m.accounts.get(a)?.tz ?? MANILA).filter((tz) => tzOffsetMs(tz, at) !== manila).map((tz) => utcOffsetText(tz, at)))];
  const boundaryNote = offsets.length ? `Orders are grouped by the ad account's day (${offsets.join(", ")}); the shop's day is Manila.` : null;
  return { rows, levelOnly, levelOnlyWithheld: m.scopeCtx.stale, spendNotByAdMinor, boundaryNote };
}

/**
 * One row per creative asset (and currency): the spend of its ads on the days they showed it, and the union of the orders
 * resolved to it at their own time (no order twice, no revenue copied across assets). `ads` holds each ad's share. An order
 * whose creative was not recorded is never put on an asset; it is counted once in `notRecorded`, on the first row that
 * shows its ad.
 */
export async function creativePosReport(tx: Db, brandId: string, scope: Scope, now: Date): Promise<CreativeRow[]> {
  const m = await adModel(tx, brandId, scope, now);
  const groups = new Map<string, { asset: string; acc: Acc; ads: Map<string, Acc> }>();
  for (const u of m.units) {
    if (u.asset === "") continue;
    const k = `${u.asset}|${u.acc.currency}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { asset: u.asset, acc: emptyAcc(u.acc.currency), ads: new Map() }));
    merge(g.acc, u.acc);
    const a = g.ads.get(u.ad) ?? emptyAcc(u.acc.currency);
    merge(a, u.acc);
    g.ads.set(u.ad, a);
  }
  const ordered = sortBy([...groups.values()], (g) => (g.acc.spendIncomplete ? null : g.acc.spend), (g) => g.acc.placed, (g) => `${g.asset}|${g.acc.currency}`);

  // post-only orders: credited to the creative only when its post names exactly one asset of the brand
  const posts = m.dated.filter((o) => bucketOf(o) === "post_only" && o.m_post !== null);
  const postAssets = new Map<string, string[]>();
  if (posts.length) {
    const ids = [...new Set(posts.map((o) => o.m_post!))];
    for (const r of await tx<{ post: string; assets: string[] }[]>`
      select post, array_agg(distinct asset) as assets from (
        select object_story_id as post, asset_id::text as asset from attr_ad_creative_history
        where brand_id = ${brandId} and object_story_id = any(${ids}::text[]) and asset_id is not null
        union
        select object_story_id, asset_id::text from library_creatives
        where brand_id = ${brandId} and object_story_id = any(${ids}::text[]) and asset_id is not null and not is_multi_asset
      ) x group by post`) postAssets.set(r.post, r.assets);
  }
  // each order whose creative was not recorded, once: on the first row (by spend) that shows its ad
  const notRecorded = new Map<number, number>();
  for (const o of m.orders) {
    if (o.m_basis !== "not_recorded") continue;
    const i = ordered.findIndex((g) => g.ads.has(o.m_ad!));
    if (i >= 0) notRecorded.set(i, (notRecorded.get(i) ?? 0) + 1);
  }

  return ordered.map((g, i) => {
    const ctx = m.ctxOf(g.ads.keys());
    const counts = ctx.stale === null;
    return {
    ...figures(g.acc, ctx),
    assetId: g.asset,
    ads: sortBy([...g.ads.entries()], ([, a]) => (a.spendIncomplete ? null : a.spend), ([, a]) => a.placed, ([ad]) => ad).map(([ad, acc]) => adRowOf(m, ad, acc)),
    postOnly: !counts ? null : posts.filter((o) => {
      const a = postAssets.get(o.m_post!);
      return a !== undefined && a.length === 1 && a[0] === g.asset;
    }).length,
    notRecorded: counts ? (notRecorded.get(i) ?? 0) : null,
    };
  });
}

/** The POS columns of the campaign list, by campaign id: the campaign's ads' spend and their orders, by order date. */
export async function campaignPosColumns(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Map<string, PosFigures>> {
  const m = await adModel(tx, brandId, scope, now);
  const byCampaign = new Map<string, { acc: Acc; ads: Set<string> }>();
  for (const u of m.units) {
    const c = m.info.get(u.ad)?.campaign;
    if (!c) continue;
    const g = byCampaign.get(c) ?? { acc: emptyAcc(u.acc.currency), ads: new Set<string>() };
    merge(g.acc, u.acc);
    g.ads.add(u.ad);
    byCampaign.set(c, g);
  }
  return new Map([...byCampaign.entries()].map(([c, g]) => [c, figures(g.acc, m.ctxOf(g.ads))]));
}

// ------------------------------------------------------------------------------------------ the shop

/** The shop's main currency: the one most of its valued orders use (ties: alphabetical), else the first fallback. */
export function mainCurrency(orders: ScopedOrder[], fallback: Array<string | null>): string | null {
  const n = new Map<string, number>();
  for (const o of orders) if (o.currency !== null) n.set(o.currency, (n.get(o.currency) ?? 0) + 1);
  const best = [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return best?.[0] ?? fallback.find((c): c is string => typeof c === "string" && c !== "") ?? null;
}

const COST_LABELS = ["cost of goods", "outbound shipping", "failed delivery", "return costs", "payment and COD fees", "other variable costs"] as const;
interface CostRow {
  id: string;
  connection_id: string;
  effective_date: string;
  cogs_basis: "per_order" | "percent";
  cogs_value: bigint | null;
  outbound_shipping_minor: bigint | null;
  failed_delivery_minor: bigint | null;
  return_cost_minor: bigint | null;
  payment_fee_bp: number | null;
  other_variable_minor: bigint | null;
}

/**
 * Contribution after ads (§10.5) = net collected sales − cost of goods − outbound shipping − failed-delivery and return costs −
 * payment and COD fees − other variable costs − ad spend, only with the owner's VERIFIED cost inputs: for each shop, a
 * verified, current `pos_cost_inputs` row in the currency dated on or before the scope's first day; each order uses the newest
 * such row on or before its own cohort date. Otherwise "needs your costs: <the inputs missing>". How each input applies:
 * cost of goods per kept purchase (`per_order`: minor units per order; `percent`: basis points of the kept value); outbound
 * shipping per order that was shipped; failed delivery per order returned without ever being delivered; return costs per
 * order returned after delivery or partly returned; payment and COD fees in basis points of the amounts collected; other
 * variable costs per kept purchase. Recorded courier fees and refunded shipping are not subtracted (see the header).
 */
async function contributionOf(tx: Db, brandId: string, currency: string, scope: Scope, orders: ScopedOrder[], acc: Acc, blocked: string | null): Promise<Figure<bigint>> {
  if (blocked) return { unavailable: blocked };
  if (acc.spend === null) return { unavailable: "no spend" };
  const rows = await tx<CostRow[]>`
    select id::text as id, connection_id::text as connection_id, effective_date::text as effective_date, cogs_basis, cogs_value, outbound_shipping_minor,
      failed_delivery_minor, return_cost_minor, payment_fee_bp, other_variable_minor
    from pos_cost_inputs where brand_id = ${brandId} and currency = ${currency} and verified_at is not null and superseded_at is null
    order by effective_date desc, created_at desc, id`;
  const all = `needs your costs: ${COST_LABELS.join(", ")}`;
  const valued = orders.filter((o) => o.currency === currency);
  const conns = [...new Set(valued.map((o) => o.connection_id))];
  const covers = (c: string | null) => rows.some((r) => (c === null || r.connection_id === c) && r.effective_date <= scope.from);
  if (conns.length === 0 ? !covers(null) : !conns.every(covers)) return { unavailable: all };
  const rowFor = (o: ScopedOrder) => rows.find((r) => r.connection_id === o.connection_id && r.effective_date <= o.cohort)!;

  const used = new Map<string, { row: CostRow; kept: number; keptValue: bigint; shipped: number; failed: number; returned: number; collected: bigint }>();
  for (const o of valued) {
    const row = rowFor(o);
    const u = used.get(row.id) ?? { row, kept: 0, keptValue: 0n, shipped: 0, failed: 0, returned: 0, collected: 0n };
    if (kept(o)) {
      u.kept += 1;
      u.keptValue += o.retained_minor!;
    }
    if (o.shipped_at !== null || ["shipped", "delivered", "collected", "returning", "partial_return", "returned"].includes(o.stage)) u.shipped += 1;
    if ((o.stage === "returning" || o.stage === "returned") && o.delivered_at === null) u.failed += 1;
    if (o.stage === "partial_return" || ((o.stage === "returning" || o.stage === "returned") && o.delivered_at !== null)) u.returned += 1;
    if (o.collected_minor !== null) u.collected += o.collected_minor;
    used.set(row.id, u);
  }
  const missing = new Set<string>();
  for (const { row } of used.values()) {
    if (row.cogs_value === null) missing.add(COST_LABELS[0]);
    if (row.outbound_shipping_minor === null) missing.add(COST_LABELS[1]);
    if (row.failed_delivery_minor === null) missing.add(COST_LABELS[2]);
    if (row.return_cost_minor === null) missing.add(COST_LABELS[3]);
    if (row.payment_fee_bp === null) missing.add(COST_LABELS[4]);
    if (row.other_variable_minor === null) missing.add(COST_LABELS[5]);
  }
  if (missing.size) return { unavailable: `needs your costs: ${COST_LABELS.filter((l) => missing.has(l)).join(", ")}` };
  let costs = 0n;
  for (const u of used.values()) {
    const r = u.row;
    costs += r.cogs_basis === "percent" ? divHalfUp(u.keptValue * r.cogs_value!, 10_000n) : BigInt(u.kept) * r.cogs_value!;
    costs += BigInt(u.shipped) * r.outbound_shipping_minor! + BigInt(u.failed) * r.failed_delivery_minor! + BigInt(u.returned) * r.return_cost_minor!;
    costs += divHalfUp(u.collected * BigInt(r.payment_fee_bp!), 10_000n) + BigInt(u.kept) * r.other_variable_minor!;
  }
  return { value: acc.net - costs - acc.spend };
}

/**
 * The whole shop, one summary per currency (§12.2): the sale orders of the scope's shops (the connections linked to one of
 * the scope's ad accounts) placed in the scope by their cohort date, matched or not, less those credited to an ad account
 * outside the scope; set against the ad-level spend of exactly the scope's accounts that are linked to those shops (an ad
 * account linked to no shop adds no spend). When a shop is also linked to an account outside the scope, its unattributed
 * orders cannot be split between the accounts: every ratio and contribution is then unavailable ("the shop also sells
 * through ad accounts outside this selection"), the counts and net sales stand. Orders that need a brand are in no figure
 * (only in their reconciliation bucket). An order without a currency is counted in the main currency's summary and never
 * valued. Spend in another currency makes every ratio "different currencies". What the feed or unconfirmed amounts make
 * untrustworthy is null, with `withheld` saying why: the shops' feed is judged per ad account (T11-R2), each account on its
 * own day and on Manila's. A scope none of whose accounts any shop sells through gives no POS figure at all, only Meta's
 * spend, with "No connected shop sells through these ad accounts".
 */
export async function shopSummary(tx: Db, brandId: string, scope: Scope, now: Date): Promise<ShopSummary[]> {
  const s = await scopedOrders(tx, brandId, scope, now);
  // the shops' accounts, each on its own day and on Manila's; none at all: "No connected shop sells through these ad accounts"
  const ctx: Ctx = { ...trustOf(s.feed, shopPairs(s), scope.to), mature: await matureOf(tx, brandId, scope, now) };
  const feed = await feedState(tx, brandId, now);
  const orders = shopOrders(s);
  // Meta's spend stands beside the reason even when no shop sells through the scope's accounts
  const spend = await pickedSpend(tx, brandId, "ad", s.shopAccts.length ? s.shopAccts : s.accts, s.accounts, scope.from, scope.to);
  const spendCurrencies = [...new Set(spend.map((r) => r.currency))].sort();
  const main = mainCurrency(orders, [...spendCurrencies, ...s.accts.map((a) => s.accounts.get(a)?.currency ?? null)]);
  const currencies = [...new Set([...orders.map((o) => o.currency ?? main ?? ""), ...spendCurrencies])];
  if (currencies.length === 0 && main !== null) currencies.push(main);
  currencies.sort((a, b) => (a === main ? -1 : b === main ? 1 : a.localeCompare(b)));
  const counts = ctx.stale === null;

  const out: ShopSummary[] = [];
  for (const currency of currencies) {
    const mine = orders.filter((o) => (o.currency ?? main ?? "") === currency);
    // amounts are shown only when every connection whose orders are here is confirmed, a retired shop's included (T11-R3)
    const confirmed = amountsConfirmed(mine.map((o) => o.connection_id), ctx);
    const withheld = ctx.stale ?? (confirmed ? null : NOT_CONFIRMED);
    const amount = (v: bigint): bigint | null => (counts && confirmed ? v : null);
    const acc = emptyAcc(currency);
    if (s.partly) acc.ratioBlock = PARTLY_SELECTED;
    for (const r of spend) addSpend(acc, r);
    for (const o of mine) addOrder(acc, o);
    // FW-R1: the same spend against the orders matched to Meta ads only
    const matchedAcc = emptyAcc(currency);
    matchedAcc.ratioBlock = acc.ratioBlock;
    for (const r of spend) addSpend(matchedAcc, r);
    for (const o of mine) if (headline(o)) addOrder(matchedAcc, o);
    const mf = figures(matchedAcc, ctx);
    const groups = Object.fromEntries(GROUPS.map((g) => [g, 0])) as Record<Group, number>;
    const underReturned = { returning: 0, partial_return: 0, refunded: 0 };
    const pendingCod = { orders: 0, minor: 0n, unreadable: false, cod: false, merchandise: false };
    const coverage = { matched: 0, eligible: 0, netMatchedMinor: 0n, netEligibleMinor: 0n };
    const unmatched = { orders: 0, minor: 0n };
    let provisional = 0;
    let shippingChargedMinor = 0n;
    for (const o of mine) {
      groups[GROUP_OF[o.stage] ?? "Status not recognised"] += 1;
      if (o.stage === "returning") underReturned.returning += 1;
      if (o.stage === "partial_return") underReturned.partial_return += 1;
      if (o.refunded_minor !== null && o.refunded_minor > 0n) underReturned.refunded += 1;
      if (o.stage === "delivered" && (o.payment_kind === "cod" || o.payment_kind === "mixed") && o.collected_minor === null) {
        pendingCod.orders += 1;
        const due = o.cod_due_minor ?? o.merchandise_minor;
        if (o.currency !== currency || due === null) pendingCod.unreadable = true;
        else {
          pendingCod.minor += due;
          if (o.cod_due_minor !== null) pendingCod.cod = true;
          else pendingCod.merchandise = true;
        }
      }
      const value = kept(o) && o.currency === currency ? o.retained_minor! : 0n;
      if (o.route_state === "verified" && (o.route_fields ?? []).length > 0) {
        coverage.eligible += 1;
        coverage.netEligibleMinor += value;
        if (headline(o)) {
          coverage.matched += 1;
          coverage.netMatchedMinor += value;
        }
      }
      if (UNMATCHED.has(bucketOf(o))) {
        unmatched.orders += 1;
        unmatched.minor += value;
      }
      if (o.m_provisional === true && o.m_state === "matched") provisional += 1;
      if (kept(o) && o.currency === currency) shippingChargedMinor += o.shipping_charged_minor ?? 0n;
    }
    out.push({
      ...figures(acc, ctx),
      matched: { kept: mf.kept, netCollectedMinor: mf.netCollectedMinor, collectedCpp: mf.collectedCpp, collectedRoasX100: mf.collectedRoasX100, pendingMoney: mf.pendingMoney },
      contribution: await contributionOf(tx, brandId, currency, scope, mine, acc, blockedOf(acc, ctx, { money: true, ratio: true })),
      pendingCod: counts ? pendingCodOf(pendingCod, amount(pendingCod.minor), withheld) : null,
      groups: counts ? groups : null,
      underReturned: counts ? underReturned : null,
      coverage: counts ? { matched: coverage.matched, eligible: coverage.eligible, netMatchedMinor: amount(coverage.netMatchedMinor), netEligibleMinor: amount(coverage.netEligibleMinor) } : null,
      unmatched: counts ? { orders: unmatched.orders, minor: amount(unmatched.minor) } : null,
      provisional: counts ? provisional : null,
      shippingChargedMinor: amount(shippingChargedMinor),
      withheld,
      feed,
    });
  }
  return out;
}

/** Final review M4: the Pending COD figure, withheld when an amount cannot be read or amounts are withheld, with its basis. */
function pendingCodOf(p: { orders: number; unreadable: boolean; cod: boolean; merchandise: boolean }, minor: bigint | null, withheld: string | null): NonNullable<ShopSummary["pendingCod"]> {
  if (p.unreadable) return { orders: p.orders, minor: null, basis: null, unavailable: COD_UNREADABLE };
  if (minor === null) return { orders: p.orders, minor: null, basis: null, unavailable: withheld };
  const basis: CodBasis | null = p.cod && p.merchandise ? "mixed" : p.cod ? "cod_due" : p.merchandise ? "merchandise" : null;
  return { orders: p.orders, minor, basis, unavailable: null };
}

/**
 * The cash view (§10.6): money that moved, by the Manila date of each adjustment's `occurred_at`, per currency. Collections
 * come only from orders whose collected amount is known; refunds (negative) are the merchandise refunds of those same sales.
 * A late refund is one row on the day it happened, never a negative sale in that day's cohort. Not in here: return value (no
 * cash moved), courier fees (a cost), refunded shipping (never counted as sales). A day's row that holds money of a shop
 * whose amounts are not confirmed (a retired one included) shows no amount.
 *
 * Fail closed over every ad account a shop of the brand sells through, each judged per account (T11-R2): from the first day
 * one of them does not cover, each day is one row with no currency, no amount and the reason ("a day with no movement" is never shown for it); with amounts not confirmed, every row keeps its
 * date and currency and loses its amounts, with the reason. A covered day without movement has no row.
 */
export async function cashView(
  tx: Db,
  brandId: string,
  from: string,
  to: string,
  now: Date,
): Promise<Array<{ date: string; currency: string | null; collectedMinor: bigint | null; refundedMinor: bigint | null; unavailable: string | null }>> {
  // every ad account a shop of the brand sells through, judged per account on Manila's calendar (T11-R2)
  const feed = await feedOf(tx, brandId, now);
  const pairs = [...new Set(feed.links.map((l) => l.account))].map((account) => ({ account, tz: MANILA }));
  const confirmed = pairs.length > 0 && trustOf(feed, pairs, from).confirmed;
  const unconfirmed = new Set<string>();
  // the first day the feed does not cover, and why
  let staleText: string | null = null;
  let firstUncovered: string | null = null;
  for (let d = from; d <= to; d = addDaysLocal(d, 1)) {
    const t = trustOf(feed, pairs, d).stale;
    if (t !== null) {
      staleText = t;
      firstUncovered = d;
      break;
    }
  }
  const rows = await tx<{ occurred_at: Date; currency: string; kind: string; amount_minor: bigint; connection_id: string }[]>`
    select a.occurred_at, a.currency, a.kind, a.amount_minor, o.connection_id::text as connection_id from pos_order_adjustments a join pos_orders o on o.id = a.order_id
    where a.brand_id = ${brandId} and o.brand_id = ${brandId} and o.order_kind = 'sale' and o.brand_state = 'ok' and o.collected_minor is not null
      and a.kind in ('collection', 'refund', 'partial_refund') and a.occurred_at >= ${manilaStart(from)} and a.occurred_at < ${manilaStart(addDaysLocal(to, 1))}`;
  const out = new Map<string, { date: string; currency: string | null; collectedMinor: bigint | null; refundedMinor: bigint | null; unavailable: string | null }>();
  for (const r of rows) {
    const date = dayIn(MANILA, r.occurred_at);
    if (firstUncovered !== null && date >= firstUncovered) continue;
    const k = `${date}|${r.currency}`;
    const v = out.get(k) ?? { date, currency: r.currency, collectedMinor: 0n, refundedMinor: 0n, unavailable: null };
    if (r.kind === "collection") v.collectedMinor! += r.amount_minor;
    else v.refundedMinor! += r.amount_minor;
    out.set(k, v);
    // a row holding money of an unconfirmed shop (a retired one included) shows no amount (T11-R3)
    if (feed.unconfirmed.has(r.connection_id)) unconfirmed.add(k);
  }
  for (const [k, v] of out) if (!confirmed || unconfirmed.has(k)) Object.assign(v, { collectedMinor: null, refundedMinor: null, unavailable: NOT_CONFIRMED });
  if (firstUncovered !== null)
    for (let d = firstUncovered; d <= to; d = addDaysLocal(d, 1))
      out.set(`${d}|`, { date: d, currency: null, collectedMinor: null, refundedMinor: null, unavailable: staleText });
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.currency ?? "").localeCompare(b.currency ?? ""));
}

// ------------------------------------------------------------------------------------------ unmatched orders

const CONFLICT_TEXT: Record<string, string> = {
  ids_disagree: "Conflict: two different ad ids",
  wrong_account: "Conflict: the ad is in an ad account this shop is not linked to",
  hierarchy_mismatch: "Conflict: the ad set or campaign does not belong with the ad",
  ad_not_delivering: "Conflict: the ad was not running in the 28 days before the order",
};
const NO_ID_TEXT: Record<string, string> = {
  no_evidence: "No ad id: the order carried no ad id",
  unresolved_macro: "No ad id: the link's ad id tag was never filled in",
  invalid_format: "No ad id: the value is not a valid ad id",
};

/** Why an order is unmatched, in the owner's words. */
export function reasonText(o: ScopedOrder): string {
  const b = bucketOf(o);
  if (b === "needs_brand") return "Needs a brand: no brand rule names this order";
  if (b === null) return "Not matched yet: Ads Pilot has not decided this order";
  if (b === "route_not_confirmed") {
    const route = ROUTE_NAME[o.route_key] ?? "Unknown-route";
    return o.m_provisional ? `Route not confirmed: ${route} orders are matched provisionally until you confirm this route` : `Route not confirmed: ${route} orders count once you confirm this route`;
  }
  if (b === "conflict") return CONFLICT_TEXT[o.m_reason ?? ""] ?? "Conflict";
  if (b === "unknown_ad") return `Unknown ad: ${UNKNOWN_AD_LABEL[(o.m_reason ?? "") as UnknownAdReason] ?? UNKNOWN_AD_LABEL.not_in_mirror}`;
  if (b === "unattributed") return o.m_reason === "owner" ? "Left unmatched by you" : (NO_ID_TEXT[o.m_reason ?? ""] ?? "No ad id");
  return "Matched";
}

const FILTER: Record<UnmatchedFilter, (o: ScopedOrder) => boolean> = {
  all: (o) => UNMATCHED.has(bucketOf(o)),
  no_ad_id: (o) => bucketOf(o) === "unattributed" && Object.hasOwn(NO_ID_TEXT, o.m_reason ?? ""),
  conflict: (o) => bucketOf(o) === "conflict",
  unknown_ad: (o) => bucketOf(o) === "unknown_ad",
  route_not_confirmed: (o) => bucketOf(o) === "route_not_confirmed",
  needs_brand: (o) => bucketOf(o) === "needs_brand",
};

/**
 * The drawer's rows (§12.5): each unmatched order of the scope with its number, date, stage, route and reason. `candidates`
 * are the distinct valid ad ids the order ever carried under `ad_id` or `p_utm_content` (from `pos_order_evidence`). No
 * customer field exists to show. Only days the shops' feed covers are listed; `unavailable` says why when the scope reaches
 * a day it does not (never an empty list that would read as "nothing unmatched").
 */
export async function unmatchedOrders(
  tx: Db,
  brandId: string,
  scope: Scope,
  filter: UnmatchedFilter,
  now: Date,
): Promise<{ rows: Array<{ orderId: string; displayRef: string; placedAt: Date; stage: Stage; route: RouteKey; reasonText: string; candidates: string[] }>; unavailable: string | null }> {
  const s = await scopedOrders(tx, brandId, scope, now);
  // days the feed does not cover list nothing, and say so: an empty list there would read as "nothing unmatched"
  const pairs = shopPairs(s);
  const unavailable = trustOf(s.feed, pairs, scope.to).stale;
  const covered = new Map<string, boolean>();
  const isCovered = (day: string) => {
    if (!covered.has(day)) covered.set(day, trustOf(s.feed, pairs, day).stale === null);
    return covered.get(day)!;
  };
  const picked = s.dated.filter((o) => isCovered(o.cohort)).filter(FILTER[filter] ?? FILTER.all)
    .sort((a, b) => a.placed_at!.getTime() - b.placed_at!.getTime() || (a.display_ref ?? a.order_external_id).localeCompare(b.display_ref ?? b.order_external_id));
  const evidence = new Map<string, string[]>();
  if (picked.length) {
    for (const r of await tx<{ order_id: string; value: string }[]>`
      select order_id::text as order_id, value from pos_order_evidence
      where brand_id = ${brandId} and order_id = any(${picked.map((o) => o.id)}::uuid[]) and field in ('ad_id', 'p_utm_content')
      order by seen_at, field, value`) {
      const c = checkMetaId(r.value);
      if (!c.ok) continue;
      const list = evidence.get(r.order_id) ?? [];
      if (!list.includes(c.id)) list.push(c.id);
      evidence.set(r.order_id, list);
    }
  }
  const rows = picked.map((o) => ({
    orderId: o.id,
    displayRef: o.display_ref ?? o.order_external_id,
    placedAt: o.placed_at!,
    stage: o.stage,
    route: o.route_key,
    reasonText: reasonText(o),
    candidates: evidence.get(o.id) ?? [],
  }));
  return { rows, unavailable };
}

/**
 * How many sale orders the shop figures of the scope hold (every currency; the same orders `shopSummary` counts as placed).
 * Null when the feed does not cover the scope.
 */
export async function orderCount(tx: Db, brandId: string, scope: Scope, now: Date): Promise<number | null> {
  const s = await scopedOrders(tx, brandId, scope, now);
  if (trustOf(s.feed, shopPairs(s), scope.to).stale !== null) return null;
  return shopOrders(s).length;
}

/** For reconcile.ts: whether the shops' feed covers the scope on the shop's own (Manila) day, and whether amounts are confirmed. */
export function scopeTrust(s: ScopeShops, to: string): { stale: string | null; confirmed: boolean; unconfirmed: Set<string> } {
  return trustOf(s.feed, s.shopAccts.map((a) => ({ account: a, tz: MANILA })), to);
}
