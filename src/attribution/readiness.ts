import type { Db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { addDaysLocal } from "@/domain/slots";
import { settleDays } from "@/attribution/maturity";
import { reconciliation } from "@/attribution/reconcile";
import {
  adReport, bucketOf, campaignPosColumns, creativePosReport, dayIn, NOT_CONFIRMED, scopedOrders, scopeShops, scopeTrust, shopSummary,
  type AdRow, type Figure, type PosFigures, type Scope,
} from "@/attribution/report";

/**
 * Ready for a later Autopilot step (design §13). Read functions a FUTURE, separately approved decision step could use:
 * leading indicators for early tests; mature collected outcomes, marginal CPP and the blocks that stop a POS-based
 * recommendation to scale. NOTHING CALLS THEM FROM THE CYCLE: no file under src/cycle, src/agents, src/autopilot, src/worker
 * or src/jobs, and none of the guards, rules, budget, executor or launch, imports this module (ruling R4; tests/81 walks the
 * imports, and Task 16 the whole graph). Today's live Autopilot reads none of it.
 *
 * Built on the report readers (Task 11), never beside them: every count and amount comes from `adReport`, `shopSummary`,
 * `campaignPosColumns`, `creativePosReport` and `reconciliation`, so a stopped feed, unconfirmed amounts, pending
 * reconciliation and other currencies are withheld exactly as there. Totals here are sums of their rows and ratios are
 * ratios of those totals, half up; an input a reader withheld turns into "not ready" with its reason (a `Figure`'s
 * `unavailable` or a `Block`), never a number. Database reads only, through the handle given: nothing is written, nothing
 * is enqueued, no provider or Meta call is made.
 */

/**
 * For early tests: Meta's numbers beside the POS orders matched to the scope's ads, by order date. None of them is a verdict.
 * `placed`, `confirmed` and `canceled` are null (and every ratio unavailable with the reason) when the feed does not cover
 * the scope: an order count the feed cannot vouch for is never shown as a number. Confirmed means the shop confirmed it
 * (any stage from confirmed to returned); canceled means canceled or deleted in POS. An order merely not delivered yet is
 * never counted against the ad. `linkClicks` and `landingPageViews` are null when Meta did not report them for every ad
 * row, and for a creative (`assetId`) scope, where they cannot be split by creative.
 */
export interface Leading {
  currency: string | null;
  spendMinor: bigint | null;
  linkClicks: bigint | null;
  landingPageViews: bigint | null;
  metaPurchases: bigint | null;
  placed: number | null;
  confirmed: number | null;
  canceled: number | null;
  confirmationRatePct: Figure<number>;
  costPerPlaced: Figure<bigint>;
  costPerConfirmed: Figure<bigint>;
  earlyCancelRatePct: Figure<number>;
  label: "Leading indicators, not a verdict";
}

export type MatureOutcomes = {
  kept: number;
  netCollectedMinor: Figure<bigint>;
  collectedCpp: Figure<bigint>;
  collectedRoasX100: Figure<number>;
  contribution: Figure<bigint>;
  settledPct: number;
  /** Paid order match coverage of the scope's shops, whole percent rounded down; null when no order is on a route that can carry an ad id. */
  coveragePct: number | null;
};

export type Block =
  | "no_extra_kept_purchases"
  | "too_few_kept_purchases"
  | "still_collecting"
  | "feed_stale"
  | "reconciliation_open"
  | "coverage_low"
  | "amounts_unconfirmed"
  | "routes_unconfirmed"
  | "periods_differ"
  | "no_extra_spend"
  | "spend_unavailable";

/** The owner's words for each block, in the order a list of blocks is given. */
export const BLOCK_TEXT: Record<Block, string> = {
  no_extra_kept_purchases: "The test period kept no more purchases than the baseline",
  too_few_kept_purchases: "Fewer than 10 kept purchases: too few to judge",
  still_collecting: "Still collecting: some orders of these dates may yet be delivered, collected or returned",
  feed_stale: "Pancake orders were not synced in the last 12 hours, or no connected shop sells through these ad accounts",
  reconciliation_open: "The orders do not reconcile to the shop's own totals yet",
  coverage_low: "Fewer than 70% of the orders that can carry an ad id are matched to an ad",
  amounts_unconfirmed: "The shop's amounts are not confirmed yet",
  routes_unconfirmed: "An order route is not confirmed yet",
  periods_differ: "The two periods are not equally long, they overlap, or the test period does not come after the baseline",
  no_extra_spend: "The test period did not spend more than the baseline",
  spend_unavailable: "Meta's spend for these dates is incomplete, in another currency, or shared with ad accounts outside this selection",
};
const BLOCK_ORDER = Object.keys(BLOCK_TEXT) as Block[];
const ordered = (s: Set<Block>): Block[] => BLOCK_ORDER.filter((b) => s.has(b));

/** Fewer kept purchases than this, in a scope or either period, is too few to judge. */
export const MIN_KEPT = 10;
/** Paid order match coverage under this percent is too low to trust a POS figure. */
export const MIN_COVERAGE_PCT = 70;
const MANILA = "Asia/Manila";
const STILL_COLLECTING = "still collecting";
const OTHER_CURRENCY = "different currencies";
/** Reasons a ratio is missing that say only that its denominator is zero: not a fault in any input. */
const EMPTY = new Set(["no spend", "no orders", "no kept purchases"]);

const reasonOf = (f: Figure<unknown>): string | null => ("unavailable" in f ? f.unavailable : null);
const divHalfUp = (a: bigint, b: bigint): bigint => (a * 2n + b) / (b * 2n);
const pctHalfUp = (n: number, d: number): number => Math.floor((200 * n + d) / (2 * d));
const days = (p: { from: string; to: string }): number => Math.round((Date.parse(`${p.to}T00:00:00Z`) - Date.parse(`${p.from}T00:00:00Z`)) / 86_400_000) + 1;

/** "PHP 400" for a whole amount, "PHP 400.50" otherwise. */
const moneyText = (minor: bigint, currency: string) => formatMoney(minor, currency).replace(/\.0+$/, "");

// ------------------------------------------------------------------------------------------ totals of ad rows

/**
 * The total of some ad rows of one `adReport`: counts summed, spend and Meta's purchases summed, each with the first reason a
 * row gives for withholding it. No amount of the POS is summed here (money figures come from the readers' own totals).
 * - `countsBlock`: a row's counts are withheld (the feed does not cover it).
 * - `spendBlock`: a row's spend cannot be set against its orders (incomplete, another currency), told apart from a row that
 *   simply has no spend (`no spend`); a row with no spend and its counts withheld cannot be told apart, so it blocks too.
 * Rows of several currencies give `OTHER_CURRENCY` for spend.
 */
interface Total {
  currency: string | null;
  spend: bigint | null;
  purchases: bigint | null;
  placed: number | null;
  kept: number | null;
  countsBlock: string | null;
  spendBlock: string | null;
}

function totalOf(rows: AdRow[]): Total {
  const currencies = [...new Set(rows.map((r) => r.currency))];
  let countsBlock: string | null = null, spendBlock: string | null = null;
  let spend: bigint | null = null, purchases: bigint | null = null, placed = 0, kept = 0;
  for (const r of rows) {
    if (r.placed === null || r.kept === null) countsBlock ??= reasonOf(r.netCollectedMinor) ?? "unavailable";
    else {
      placed += r.placed;
      kept += r.kept;
    }
    const why = reasonOf(r.costPerPlaced);
    if (r.spendMinor === null ? why !== "no spend" : r.placed !== null && why !== null && !EMPTY.has(why)) spendBlock ??= why ?? "unavailable";
    if (r.spendMinor !== null) spend = (spend ?? 0n) + r.spendMinor;
    if (r.metaPurchases !== null) purchases = (purchases ?? 0n) + r.metaPurchases;
  }
  if (currencies.length > 1) spendBlock ??= OTHER_CURRENCY;
  return {
    currency: currencies.length === 1 ? currencies[0] : null,
    spend: spendBlock ? null : spend,
    purchases: spendBlock ? null : purchases,
    placed: countsBlock ? null : placed,
    kept: countsBlock ? null : kept,
    countsBlock,
    spendBlock,
  };
}

/** The rows of one ad set in a scope's `adReport`, and their total. */
async function adsetTotal(tx: Db, brandId: string, adsetMetaId: string, scope: Scope, now: Date): Promise<Total> {
  const { rows } = await adReport(tx, brandId, scope, now);
  return totalOf(rows.filter((r) => r.adsetMetaId === adsetMetaId));
}

// ------------------------------------------------------------------------------------------ leading indicators

const CONFIRMED_STAGES = new Set(["confirmed", "shipped", "delivered", "collected", "returning", "partial_return", "returned"]);
const CANCELED_STAGES = new Set(["canceled", "removed"]);

/**
 * Leading indicators of the scope's ads (design §13): Meta's spend, link clicks, landing page views and purchases, and the
 * POS orders matched to those ads by order date with their stages. The orders are exactly the ones `adReport` counts as
 * placed for the scope (same ads, same asset filter); if the two ever disagree, every POS count is withheld.
 */
export async function leadingIndicators(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Leading> {
  const { rows } = await adReport(tx, brandId, scope, now);
  const t = totalOf(rows);
  const s = await scopedOrders(tx, brandId, scope, now);
  const ads = new Set(rows.map((r) => r.adMetaId));
  const mine = s.dated.filter((o) => bucketOf(o) === "matched_ad" && o.m_ad !== null && ads.has(o.m_ad) && o.m_account !== null && s.accts.includes(o.m_account)
    && (!scope.assetId || (o.m_asset ?? "") === scope.assetId));
  // no ad row to speak for the feed: the scope's shops on the shop's own day say whether a 0 is a real 0
  let countsBlock = t.countsBlock ?? (rows.length === 0 ? scopeTrust(s, scope.to).stale : null);
  if (countsBlock === null && t.placed !== mine.length) countsBlock = "the order counts could not be checked";
  const placed = countsBlock ? null : mine.length;
  const confirmed = countsBlock ? null : mine.filter((o) => CONFIRMED_STAGES.has(o.stage)).length;
  const canceled = countsBlock ? null : mine.filter((o) => CANCELED_STAGES.has(o.stage)).length;

  const rate = (n: number | null): Figure<number> =>
    countsBlock ? { unavailable: countsBlock } : placed === 0 ? { unavailable: "no orders" } : { value: pctHalfUp(n!, placed!) };
  const cost = (n: number | null, none: string): Figure<bigint> => {
    const why = countsBlock ?? t.spendBlock ?? (t.spend === null || t.spend <= 0n ? "no spend" : n === 0 ? none : null);
    return why ? { unavailable: why } : { value: divHalfUp(t.spend!, BigInt(n!)) };
  };

  let linkClicks: bigint | null = null, landingPageViews: bigint | null = null;
  if (!scope.assetId && ads.size > 0 && t.spendBlock === null) {
    // the same reporting configuration per ad account and day as the spend (`account_default` when present)
    const [c] = await tx<{ n: number; nc: number; nl: number; clicks: bigint | null; views: bigint | null }[]>`
      with pick as (
        select d.ad_account_meta_id as account, d.date,
          case when bool_or(d.attribution_setting = 'account_default') then 'account_default' else min(d.attribution_setting) end as setting
        from insights_daily d
        where d.brand_id = ${brandId} and d.level = 'ad' and d.ad_account_meta_id = any(${s.accts}::text[]) and d.date between ${scope.from}::date and ${scope.to}::date
        group by 1, 2
      )
      select count(*)::int as n, count(d.link_clicks)::int as nc, count(d.landing_page_views)::int as nl,
        sum(d.link_clicks)::bigint as clicks, sum(d.landing_page_views)::bigint as views
      from insights_daily d join pick p on p.account = d.ad_account_meta_id and p.date = d.date and p.setting = d.attribution_setting
      where d.brand_id = ${brandId} and d.level = 'ad' and d.object_meta_id = any(${[...ads]}::text[])
        and d.date between ${scope.from}::date and ${scope.to}::date`;
    if (c.n > 0 && c.nc === c.n) linkClicks = c.clicks;
    if (c.n > 0 && c.nl === c.n) landingPageViews = c.views;
  }

  return {
    currency: t.currency,
    spendMinor: t.spend,
    linkClicks,
    landingPageViews,
    metaPurchases: t.purchases,
    placed,
    confirmed,
    canceled,
    confirmationRatePct: rate(confirmed),
    costPerPlaced: cost(placed, "no orders"),
    costPerConfirmed: cost(confirmed, "no confirmed orders"),
    earlyCancelRatePct: rate(canceled),
    label: "Leading indicators, not a verdict",
  };
}

// ------------------------------------------------------------------------------------------ mature outcomes and blocks

interface Gates {
  blocks: Set<Block>;
  /** The scope's figures: the whole shop, the campaign (`campaignId`) or the creative (`assetId`); undefined when there are none. */
  figs: PosFigures | undefined;
  /** How many currencies the scope's figures come in (more than one: no figure). */
  currencies: number;
  contribution: Figure<bigint>;
  coveragePct: number | null;
  mature: boolean;
  /** Why the feed does not cover the scope (no shop, or orders not synced), on the shop's day; null when it does. */
  feedReason: string | null;
}

/**
 * Every block of a scope that does not depend on volume: the scope still collecting (its newest day not older than the
 * shop's time to settle), a feed of the scope's ad accounts not synced within 12 hours (or no shop at all), amounts not
 * confirmed, an order route not confirmed (a provisional match, an order on an unconfirmed route, or no confirmed route that
 * carries an ad id), the reconciliation not balanced or with any difference (amount pending included), coverage under 70%,
 * and spend that cannot be set against the orders. An input that is withheld blocks: it is never read as fine.
 */
async function gates(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Gates> {
  const blocks = new Set<Block>();
  const shops = await scopeShops(tx, brandId, scope, now);
  const covs = shops.shopAccts.map((a) => shops.feed.cov(a));
  // fresh: every open shop of every one of the scope's ad accounts is active and synced within the last 12 hours
  if (covs.length === 0 || !covs.every((c) => c.fresh)) blocks.add("feed_stale");
  if (covs.length === 0 || !covs.every((c) => c.confirmed)) blocks.add("amounts_unconfirmed");

  const settle = await settleDays(tx, brandId);
  const mature = addDaysLocal(scope.to, settle.days) < dayIn(MANILA, now);
  if (!mature) blocks.add("still_collecting");

  const summaries = await shopSummary(tx, brandId, scope, now);
  for (const s of summaries) {
    if (s.withheld === NOT_CONFIRMED || reasonOf(s.netCollectedMinor) === NOT_CONFIRMED) blocks.add("amounts_unconfirmed");
    if (s.provisional === null || s.provisional > 0) blocks.add("routes_unconfirmed");
  }
  const matched = summaries.reduce((n, s) => n + (s.coverage?.matched ?? 0), 0);
  const eligible = summaries.reduce((n, s) => n + (s.coverage?.eligible ?? 0), 0);
  const coverageKnown = summaries.length > 0 && summaries.every((s) => s.coverage !== null);
  const coveragePct = coverageKnown && eligible > 0 ? Math.floor((matched * 100) / eligible) : null;
  if (coveragePct === null || coveragePct < MIN_COVERAGE_PCT) blocks.add("coverage_low");

  const recon = await reconciliation(tx, brandId, scope, now);
  if (recon.length === 0 || recon.some((r) => r.balanced !== true || r.differences.length > 0)) blocks.add("reconciliation_open");
  if (recon.some((r) => r.buckets.route_not_confirmed.count === null || r.buckets.route_not_confirmed.count > 0)) blocks.add("routes_unconfirmed");
  const conns = shops.conns.filter((c) => c.status !== "disconnected").map((c) => c.id);
  const [route] = conns.length
    ? await tx<{ ok: boolean }[]>`select exists (select 1 from pos_routes where brand_id = ${brandId} and connection_id = any(${conns}::uuid[])
        and superseded_at is null and state = 'verified' and cardinality(ad_fields) > 0) as ok`
    : [{ ok: false }];
  if (!route.ok) blocks.add("routes_unconfirmed");

  // the scope's own figures
  let figs: PosFigures | undefined;
  let currencies = 1;
  let contribution: Figure<bigint> = { unavailable: "Contribution is worked out for the whole shop only" };
  if (scope.assetId) {
    const rows = (await creativePosReport(tx, brandId, scope, now)).filter((r) => r.assetId === scope.assetId);
    figs = rows[0];
    currencies = rows.length;
  } else if (scope.campaignId) {
    figs = (await campaignPosColumns(tx, brandId, scope, now)).get(scope.campaignId);
  } else {
    figs = summaries[0];
    currencies = summaries.length;
    if (summaries[0]) contribution = summaries[0].contribution;
  }
  if (currencies > 1) blocks.add("spend_unavailable");
  if (figs) {
    const why = reasonOf(figs.costPerPlaced);
    // spend that cannot be set against the orders (not a stale feed, which is its own block, nor a zero denominator)
    if (figs.placed !== null && why !== null && !EMPTY.has(why)) blocks.add("spend_unavailable");
  }
  return { blocks, figs, currencies, contribution, coveragePct, mature, feedReason: scopeTrust(shops, scope.to).stale };
}

/**
 * For scaling (design §13): kept purchases, net collected sales, collected CPP ("actual CPP"), collected ROAS, contribution
 * after ads, settled share and match coverage, for a cohort that is mature. The figures are those of the whole shop
 * (`shopSummary`), of the campaign (`campaignId`, from `campaignPosColumns`) or of the creative (`assetId`, from
 * `creativePosReport`); contribution only for the whole shop. Unavailable, with the reason: the feed does not cover the
 * scope, the cohort is still collecting, the scope has several currencies or nothing at all. With orders pending
 * reconciliation every money figure reads "incomplete: N orders pending": never valued.
 */
export async function matureOutcomes(tx: Db, brandId: string, scope: Scope, now: Date): Promise<MatureOutcomes | { unavailable: string }> {
  const g = await gates(tx, brandId, scope, now);
  const f = g.figs;
  // nothing to show: the feed's own reason when it is the cause (no shop, orders not synced), never "no orders" then
  if (!f) return { unavailable: g.feedReason ?? "no orders" };
  if (g.currencies > 1) return { unavailable: OTHER_CURRENCY };
  if (f.placed === null || f.kept === null || f.settledPct === null) return { unavailable: reasonOf(f.netCollectedMinor) ?? "unavailable" };
  if (!g.mature) return { unavailable: STILL_COLLECTING };
  const pending = f.pendingMoney ?? 0;
  const incomplete = <T>(x: Figure<T>): Figure<T> => (pending > 0 && "value" in x ? { unavailable: `incomplete: ${pending} orders pending` } : x);
  return {
    kept: f.kept,
    netCollectedMinor: incomplete(f.netCollectedMinor),
    collectedCpp: incomplete(f.collectedCpp),
    collectedRoasX100: incomplete(f.collectedRoasX100),
    contribution: incomplete(g.contribution),
    settledPct: f.settledPct,
    coveragePct: g.coveragePct,
  };
}

/**
 * Every block that stops a POS-based recommendation to scale for the scope, in `BLOCK_TEXT` order; empty when none does.
 * Volume here is the scope's own kept purchases (the whole shop, the campaign or the creative): fewer than 10, or unknown,
 * is `too_few_kept_purchases`. The two-period blocks (`no_extra_kept_purchases`, `no_extra_spend`, `periods_differ`) belong
 * to `marginalCpp`.
 */
export async function posReadiness(tx: Db, brandId: string, scope: Scope, now: Date): Promise<Block[]> {
  const g = await gates(tx, brandId, scope, now);
  if (!g.figs || g.figs.kept === null || g.figs.kept < MIN_KEPT) g.blocks.add("too_few_kept_purchases");
  return ordered(g.blocks);
}

// ------------------------------------------------------------------------------------------ marginal CPP

/** The ad account an ad set belongs to, from the mirror; null when Ads Pilot does not know the ad set. */
async function adsetOf(tx: Db, brandId: string, adsetMetaId: string): Promise<{ account: string; name: string | null } | null> {
  const [r] = await tx<{ account: string; name: string | null }[]>`
    select ad_account_meta_id as account, name from meta_objects where brand_id = ${brandId} and level = 'adset' and meta_id = ${adsetMetaId}
    order by last_synced_at desc nulls last limit 1`;
  return r ?? null;
}

/**
 * Marginal CPP of an ad set (design §13): (spend in test − spend in baseline) ÷ (kept in test − kept in baseline), half up,
 * for two periods of the same ad set that are equally long, the test wholly after the baseline, and both mature. Spend is Meta's, at ad level,
 * of the ad set's ads; kept purchases are the POS orders matched to those ads, by order date. Blocked, with every block that
 * holds: the periods differ in length, overlap or come in the wrong order (`periods_differ`); an ad set not in the mirror
 * (`too_few_kept_purchases`, returned at once without reading any report); either period still collecting; either has fewer than 10 kept purchases;
 * extra kept ≤ 0; extra spend ≤ 0; and every block `posReadiness` names for either period's ad account (feed, amounts,
 * routes, reconciliation, coverage, spend). `rangeNote` says, in plain words, the assumptions, both volumes and how far chance
 * alone could move the figure.
 */
export async function marginalCpp(
  tx: Db,
  brandId: string,
  adsetMetaId: string,
  baseline: { from: string; to: string },
  test: { from: string; to: string },
  now: Date,
): Promise<{ value: bigint; currency: string; extraSpendMinor: bigint; extraKept: number; baselineKept: number; testKept: number; rangeNote: string } | { blocked: Block[] }> {
  const blocks = new Set<Block>();
  const n = days(baseline);
  // equally long, and the test wholly after the baseline (no overlap, never before it)
  if (n < 1 || days(test) !== n || test.from <= baseline.to) blocks.add("periods_differ");
  const adset = await adsetOf(tx, brandId, adsetMetaId);
  // an ad set Ads Pilot does not know has no kept purchases it can count; never read across every ad account of the brand
  if (!adset) return { blocked: ordered(new Set<Block>([...blocks, "too_few_kept_purchases"])) };
  const scopeOf = (p: { from: string; to: string }): Scope => ({ accountIds: [adset.account], from: p.from, to: p.to });

  const totals: Total[] = [];
  for (const p of [baseline, test]) {
    const g = await gates(tx, brandId, scopeOf(p), now);
    for (const b of g.blocks) blocks.add(b);
    const t = await adsetTotal(tx, brandId, adsetMetaId, scopeOf(p), now);
    if (t.kept === null) blocks.add("feed_stale");
    else if (t.kept < MIN_KEPT) blocks.add("too_few_kept_purchases");
    if (t.spendBlock !== null && t.countsBlock === null) blocks.add("spend_unavailable");
    totals.push(t);
  }
  const [b, t] = totals;
  const currency = t.currency ?? b.currency;
  if (b.currency !== null && t.currency !== null && b.currency !== t.currency) blocks.add("spend_unavailable");
  const extraKept = (t.kept ?? 0) - (b.kept ?? 0);
  const extraSpend = (t.spend ?? 0n) - (b.spend ?? 0n);
  if (b.kept !== null && t.kept !== null && extraKept <= 0) blocks.add("no_extra_kept_purchases");
  if (extraSpend <= 0n) blocks.add("no_extra_spend");
  if (blocks.size > 0 || currency === null || b.kept === null || t.kept === null) return { blocked: blocks.size ? ordered(blocks) : ["spend_unavailable"] };

  const value = divHalfUp(extraSpend, BigInt(extraKept));
  // the difference of two counts varies by chance by about the square root of their sum (one standard error)
  const se = Math.sqrt(b.kept + t.kept);
  const at = (k: number) => moneyText(BigInt(Math.round(Number(extraSpend) / k)), currency);
  const low = at(extraKept + se);
  const range = extraKept - se > 0 ? `between ${low} and ${at(extraKept - se)}` : `${low} or more, with no upper limit`;
  // compare equally mature groups: an older baseline has had longer for late returns and refunds to land
  const older = days({ from: baseline.from, to: test.from }) - 1;
  const rangeNote =
    `Assumes the two periods are comparable: the same ad set, ${n} days each, both settled; anything else that changed between them ` +
    `(creative, audience, season) is inside this figure. Volume: ${b.kept} kept purchases in the baseline and ${t.kept} in the test, ` +
    `${extraKept} extra for ${moneyText(extraSpend, currency)} extra spend. Chance alone moves the extra kept purchases by about ` +
    `${Math.round(se)} either way, so the marginal CPP could be ${range}.` +
    (older > 1 ? ` The baseline period is ${older} days older, so more of its late returns have landed; the marginal cost may read slightly low.` : "");
  return { value, currency, extraSpendMinor: extraSpend, extraKept, baselineKept: b.kept, testKept: t.kept, rangeNote };
}

// ------------------------------------------------------------------------------------------ the shadow line

/** Blocks under which no shadow line is shown at all: the figure itself cannot be trusted (spend the scope cannot set against its orders included). */
const SUPPRESS: Block[] = ["feed_stale", "amounts_unconfirmed", "routes_unconfirmed", "still_collecting", "spend_unavailable"];

const DECIDED: Record<string, string> = {
  continue: "continue",
  pause: "pause",
  resume: "resume",
  reduce: "reduce the budget",
  increase: "increase the budget",
  reverse: "reverse a change",
  hold: "hold",
  no_action: "no action",
};
const decidedDay = new Intl.DateTimeFormat("en-US", { timeZone: MANILA, month: "short", day: "numeric" });

/**
 * The one display line of design §12.3: what a rule on collected sales would say for the ad set over the scope, beside what
 * Autopilot itself last decided for it (read from `autopilot_decisions`, never written). A display line, not a recommendation
 * to scale, and not used for decisions. Above the target the rule would hold. At or below it the line NEVER says "increase"
 * (ruling T12-R1): an average collected CPP is not evidence for scaling, which needs a marginal CPP test and the margin, so
 * the line says exactly that. Null when no target is given, when `posReadiness` for the scope holds a stale feed, unconfirmed
 * amounts or routes, a cohort still collecting, or spend it cannot set against the orders, or when the ad set's collected
 * CPP cannot be worked out (no spend, counts withheld, spend unreadable). Too few kept purchases, low coverage and an open
 * reconciliation never hide the line.
 */
export async function shadowVerdict(
  tx: Db,
  brandId: string,
  adsetMetaId: string,
  scope: Scope,
  targetCppMinor: bigint | null,
  now: Date,
): Promise<{ line: string } | null> {
  if (targetCppMinor === null) return null;
  const blocks = await posReadiness(tx, brandId, scope, now);
  if (blocks.some((b) => SUPPRESS.includes(b))) return null;
  const t = await adsetTotal(tx, brandId, adsetMetaId, scope, now);
  if (t.kept === null || t.countsBlock || t.spendBlock || t.currency === null || t.spend === null || t.spend <= 0n) return null;
  const target = moneyText(targetCppMinor, t.currency);
  let verdict: string;
  if (t.kept === 0) verdict = `would hold (no kept purchases against your ${target} target)`;
  else if (divHalfUp(t.spend, BigInt(t.kept)) > targetCppMinor) verdict = `would hold (above your ${target} target)`;
  // ruling T12-R1: an average at or below the target is never a reason to increase. Scaling needs a marginal CPP test and
  // the margin (contribution), which this line does not have, so it says only that.
  else verdict = `would not increase on this alone. At or below your ${target} target on collected sales; an increase would still need a marginal CPP test and your margin`;
  const adset = await adsetOf(tx, brandId, adsetMetaId);
  const [d] = await tx<{ kind: string; created_at: Date }[]>`
    select kind, created_at from autopilot_decisions
    where brand_id = ${brandId} and adset_meta_id = ${adsetMetaId} and created_at <= ${now} and status <> 'rejected'
    order by created_at desc, id limit 1`;
  const decided = d ? ` Autopilot decided: ${DECIDED[d.kind] ?? d.kind.replace(/_/g, " ")} (${decidedDay.format(d.created_at)}).` : "";
  return { line: `If Autopilot used collected sales: ${adset?.name ?? adsetMetaId} ${verdict}.${decided} Not used for decisions.` };
}
