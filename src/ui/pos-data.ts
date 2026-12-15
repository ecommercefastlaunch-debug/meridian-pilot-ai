import type { Db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { log } from "@/lib/log";
import { savepoint } from "@/cycle/records";
import { dateRange } from "@/cycle/numbers";
import { untrustedText } from "@/lib/untrusted";
import { refOk } from "@/pos/refs";
import { posSwitch } from "@/ui/home-data";
import { resultOf, type CampaignRow } from "@/ui/campaign-data";
import type { Preset } from "@/domain/measurement";
import {
  adReport, creativePosReport, campaignPosColumns, manilaTimeText, MATCHED_CPP, MATCHED_ROAS, NO_ORDERS, PENDING_COD_BASIS, roasText, shopSummary, unmatchedOrders, WHOLE_SHOP,
  type AdRow, type CreativeRow, type Figure, type PosFigures, type Scope, type ShopSummary, type UnmatchedFilter,
} from "@/attribution/report";
import { reconciliation } from "@/attribution/reconcile";
import { shadowVerdict } from "@/attribution/readiness";
import type { Stage } from "@/pos/status";
import type { RouteKey } from "@/pos/route";

/**
 * What Home, Campaigns and Creatives show from Pancake POS (sales attribution plan, Task 15; design §12.2 to §12.5), and the
 * words they show it in. Every figure is a Task 11 or 12 reader's own: nothing here adds, divides or values an order, except
 * the two display percentages of the coverage line (a count over a count, rounded down). Database reads only, inside the
 * brand's scope (`brandRead`): no provider client, no job, no Meta call, nothing written.
 *
 * Nothing new is shown unless migration 0019 is applied and the brand's switch is on (`on: false` otherwise). Each read is
 * contained in a savepoint, so a failure reads "Could not be read" and the rest of the page stands. A figure a reader withheld
 * is printed as "Unavailable: <its reason>", never as 0 and never as a blank.
 */
export const POS_UNREADABLE = "Could not be read";
/** Home's verified line when Pancake POS is the source for sales and profit; defined beside `homeBlocks`, which prints it. */
export { POS_SOURCE_SENTENCE } from "@/ui/home-data";
/** Home's one line when the switch is on but the brand has no Pancake connection (ruling T15-R2); nothing else is shown. */
export const CONNECT_SHOP = "Connect a Pancake shop on Connections to see collected sales.";
export const POS_TITLE = "Collected sales (Pancake POS)";
export const POS_GROUP = "Pancake POS, by order date";
export const META_PURCHASES = "Purchases (Meta-reported)";
export const REVIEW_UNMATCHED = "Review unmatched";
/** Ruling FW-R1: the headline ratios' labels, and the label of every whole-shop total. */
export { MATCHED_CPP, MATCHED_ROAS, WHOLE_SHOP };
/** Why the shop's own count and Orders placed can differ (both appear on Home). */
export const COUNTS_DIFFER =
  "The shop's own count takes every order of the shop on the Manila day it was placed, while Orders placed counts each order on its ad account's day and leaves out orders credited to ad accounts outside this selection and orders that still need a brand.";

type Authority = "crm" | "pos";

/**
 * The brand's switch: null when 0019 is not applied, the brand is off, or it has no Pancake connection at all (T15-R2: the
 * screens are then exactly as with the switch off). Never throws (a failed read is "off").
 */
async function switchOf(tx: Db, brandId: string): Promise<{ authority: Authority } | null> {
  const sw = await posSwitch(tx, brandId);
  return sw.state === "on" ? { authority: sw.authority } : null;
}

/** A provider or Meta name as the screens print it: through the one cleaner, else the plain fallback. */
const nameText = (name: string | null | undefined, fallback: string) => untrustedText(name, 80) || fallback;
/** An order's number as the drawer prints it: the shop's own number when it is fit to show, else a short Ads Pilot id. */
export const orderRefText = (o: { orderId: string; displayRef: string | null }) =>
  o.displayRef && refOk(o.displayRef) ? `#${o.displayRef}` : `order ${o.orderId.slice(0, 8)}`;

/** Runs a read in a savepoint; a failure is contained, its class logged (no data), and the block says "Could not be read". */
async function contained<T>(tx: Db, block: string, fn: (sp: Db) => Promise<T>): Promise<{ value: T } | { error: string }> {
  try {
    return { value: await savepoint(tx, fn) };
  } catch (e) {
    log.warn("pos screens: a block could not be read", { block, error: (e as Error)?.constructor?.name ?? "unknown" });
    return { error: POS_UNREADABLE };
  }
}

// ------------------------------------------------------------------------------------------ Home

export interface ShopTotal { currency: string | null; count: number | null; withheld: string | null }

/**
 * Home's POS block (§12.2): the shop summaries of the selected accounts and dates, one per currency, and the shop's own count
 * of those dates (`shopTotals`, from the reconciliation). `on: false` when the switch is off or 0019 is absent; a failed
 * read is contained in a savepoint and returns `error: POS_UNREADABLE`.
 */
export async function posHome(
  tx: Db,
  brandId: string,
  accountIds: string[],
  window: { from: string; to: string },
  now: Date,
): Promise<{ on: boolean; noShop: boolean; authority: Authority; summaries: ShopSummary[] | null; shopTotals: ShopTotal[] | null; error: string | null }> {
  const s = await posSwitch(tx, brandId);
  if (s.state !== "on") return { on: false, noShop: s.state === "no_shop", authority: "crm", summaries: null, shopTotals: null, error: null };
  const sw = { authority: s.authority };
  const scope: Scope = { accountIds, from: window.from, to: window.to };
  const r = await contained(tx, "pos_home", async (sp) => ({
    summaries: await shopSummary(sp, brandId, scope, now),
    shopTotals: (await reconciliation(sp, brandId, scope, now)).map((x) => ({ currency: x.currency, count: x.shop.count, withheld: x.withheld && x.shop.count === null ? x.withheld : null })),
  }));
  if ("error" in r) return { on: true, noShop: false, authority: sw.authority, summaries: null, shopTotals: null, error: r.error };
  return { on: true, noShop: false, authority: sw.authority, ...r.value, error: null };
}

const unavailable = (why: string | null | undefined) => `Unavailable: ${why ?? "not known"}`;

/** A money figure as Home prints it: the amount, or "Unavailable: <reason>". */
export function figureText(f: Figure<bigint>, currency: string): string {
  return "value" in f ? formatMoney(f.value, currency) : unavailable(f.unavailable);
}

/** A ROAS figure: "3.00×", or "Unavailable: <reason>". */
export function ratioText(f: Figure<number>): string {
  return "value" in f ? roasText(f.value) : unavailable(f.unavailable);
}

/**
 * "(incomplete: N orders pending)" when orders of the figure's total are pending reconciliation (design §10.3; final review
 * I3), else nothing. Appended to every shown figure built on net collected sales (net, collected CPP, ROAS); an unavailable
 * figure already says why it is missing.
 */
export function pendingNote(f: { pendingMoney: number | null }): string {
  const n = f.pendingMoney ?? 0;
  return n > 0 ? ` (incomplete: ${n} ${n === 1 ? "order" : "orders"} pending)` : "";
}
/** A money figure built on net sales: its text, and the pending note when it has a value. */
const netBased = <T>(f: Figure<T>, text: string, of: { pendingMoney: number | null }) => ("value" in f ? `${text}${pendingNote(of)}` : text);

/** A count, or the reason the reader withheld it. */
const countText = (n: number | bigint | null, why: string | null) => (n === null ? unavailable(why) : Number(n).toLocaleString("en-PH"));
/** Whole percent, rounded down (as the readers' own percentages are). */
const pctDown = (n: bigint, d: bigint) => `${(n * 100n) / d}%`;
/** Why a summary's counts or amounts are missing: the reader's own reason. */
const whyOf = (s: PosFigures & { withheld?: string | null }) => s.withheld ?? ("unavailable" in s.netCollectedMinor ? s.netCollectedMinor.unavailable : null);
const spendText = (s: PosFigures) => (s.spendMinor === null ? unavailable("Meta's spend for these dates is missing or incomplete") : formatMoney(s.spendMinor, s.currency));

/** The stages line: every group by its own count; status 16 is always "per POS status"; "Status not recognised" only above zero. */
function stagesText(s: ShopSummary): string {
  if (!s.groups) return unavailable(s.withheld);
  const g = s.groups;
  const parts = [`Placed ${g.Placed}`, `Confirmed ${g.Confirmed}`, `Shipped ${g.Shipped}`, `Delivered ${g.Delivered}`, `Collected (per POS status) ${g.Collected}`, `Canceled ${g.Canceled}`, `Returned ${g.Returned}`];
  if (g["Status not recognised"] > 0) parts.push(`Status not recognised ${g["Status not recognised"]}`);
  return parts.join(" · ");
}

/**
 * Home's lines for one summary (§12.2). Figure keys (`spend`, `net`, `kept`, `placed`, `cpp`, `roas`, `contribution`,
 * `pendingCod`) hold the value only, the block prints their labels; the others are whole lines. With `window` the title
 * names the dates.
 */
export function homeLines(
  s: ShopSummary,
  window?: { from: string; to: string },
): Record<"title" | "spend" | "net" | "kept" | "placed" | "cpp" | "roas" | "wholeShopRatios" | "contribution" | "pendingCod" | "stages" | "coverage" | "unmatched" | "feeds", string> {
  const cur = s.currency;
  const why = whyOf(s);
  // M5: a scope with no orders has nothing to settle
  const settled = s.settledPct === null ? why ?? "settled share not known" : s.placed === 0 ? NO_ORDERS : `${s.settledPct}% settled${s.mature ? "" : ", still collecting"}`;
  const title = [POS_TITLE, window ? `orders placed ${dateRange(window)}` : null, settled].filter(Boolean).join(" · ");
  const contribution = "value" in s.contribution
    ? formatMoney(s.contribution.value, cur)
    : s.contribution.unavailable.startsWith("needs your costs: ")
      ? `Needs your costs: ${s.contribution.unavailable.slice("needs your costs: ".length)}`
      : unavailable(s.contribution.unavailable);
  const pendingCod = s.pendingCod === null
    ? unavailable(s.withheld)
    : s.pendingCod.minor === null
      ? `${s.pendingCod.orders} orders delivered, not collected yet (amount unavailable: ${s.pendingCod.unavailable ?? s.withheld ?? "not known"})`
      : `${s.pendingCod.orders} orders, ${formatMoney(s.pendingCod.minor, cur)} delivered, not collected yet${s.pendingCod.basis ? ` (${PENDING_COD_BASIS[s.pendingCod.basis]})` : ""}`;
  let coverage: string;
  if (s.coverage === null) coverage = `Matched to an ad: ${unavailable(s.withheld)}`;
  else {
    const c = s.coverage;
    const orders = `${c.matched} of ${c.eligible} orders${c.eligible > 0 ? ` (${pctDown(BigInt(c.matched), BigInt(c.eligible))})` : ""}`;
    const money = c.netMatchedMinor === null || c.netEligibleMinor === null
      ? `amounts unavailable: ${s.withheld ?? "not known"}`
      : `${formatMoney(c.netMatchedMinor, cur)} of ${formatMoney(c.netEligibleMinor, cur)}${c.netEligibleMinor > 0n ? ` (${pctDown(c.netMatchedMinor, c.netEligibleMinor)})` : ""}`;
    coverage = c.eligible === 0 ? "Matched to an ad: no order here came on a route that can carry an ad id" : `Matched to an ad: ${orders} · ${money}`;
  }
  const unmatched = s.unmatched === null
    ? `Unmatched across the shop: ${unavailable(s.withheld)}`
    : `Unmatched across the shop: ${s.unmatched.orders} orders, ${s.unmatched.minor === null ? `amount unavailable: ${s.withheld ?? "not known"}` : formatMoney(s.unmatched.minor, cur)}`;
  const f = s.feed;
  const feeds = `${f.watermarkAt ? `Orders synced ${manilaTimeText(f.watermarkAt)}` : "Orders not synced yet"} · Meta synced ${f.metaSyncedAt ? manilaTimeText(f.metaSyncedAt) : "not yet"}`;
  return {
    title,
    spend: spendText(s),
    net: netBased(s.netCollectedMinor, figureText(s.netCollectedMinor, cur), s),
    kept: countText(s.kept, why),
    placed: countText(s.placed, why),
    // FW-R1: the headline ratios are the matched orders'; the whole shop's come second, labelled
    cpp: netBased(s.matched.collectedCpp, figureText(s.matched.collectedCpp, cur), s.matched),
    roas: netBased(s.matched.collectedRoasX100, ratioText(s.matched.collectedRoasX100), s.matched),
    wholeShopRatios: `${WHOLE_SHOP}: Collected CPP ${netBased(s.collectedCpp, figureText(s.collectedCpp, cur), s)} · Collected ROAS ${netBased(s.collectedRoasX100, ratioText(s.collectedRoasX100), s)}`,
    contribution,
    pendingCod,
    stages: stagesText(s),
    coverage,
    unmatched,
    feeds,
  };
}

/** The shop's own count of the dates (whole shop, Manila days), or the reason it is withheld. */
export function shopCountLine(t: ShopTotal): string {
  return `The shop's own count for these dates: ${t.count === null ? unavailable(t.withheld) : `${t.count} orders`}`;
}

// ------------------------------------------------------------------------------------------ Campaigns

/** The POS columns of the campaign list (§12.3), by campaign id. */
export async function posCampaigns(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ on: boolean; columns: Map<string, PosFigures> | null; error: string | null }> {
  if (!(await switchOf(tx, brandId))) return { on: false, columns: null, error: null };
  const r = await contained(tx, "pos_campaigns", (sp) => campaignPosColumns(sp, brandId, scope, now));
  return "error" in r ? { on: true, columns: null, error: r.error } : { on: true, columns: r.value, error: null };
}

/**
 * The label of a campaign's Meta result (ruling T15-R1): "Purchases (Meta-reported)" beside the POS columns only where the
 * campaign's result IS purchases; any other campaign keeps "Results" (its unit is printed beside the count).
 */
export function resultLabel(c: Pick<CampaignRow, "objective" | "purchases" | "leads" | "registrations" | "days">, preset: Preset, posOn: boolean): string {
  return posOn && resultOf(c, preset).unit === "purchases" ? META_PURCHASES : "Results";
}

/** The list's header for the result column: "Purchases (Meta-reported)" only when every campaign shown counts purchases. */
export function resultHeader(rows: Array<Pick<CampaignRow, "objective" | "purchases" | "leads" | "registrations" | "days">>, preset: Preset, posOn: boolean): string {
  return posOn && rows.length > 0 && rows.every((c) => resultLabel(c, preset, true) === META_PURCHASES) ? META_PURCHASES : "Results";
}

/** The four POS cells of a campaign row: Placed, Kept, Collected CPP, Collected ROAS. */
export function campaignCells(f: PosFigures | null): { placed: string; kept: string; cpp: string; roas: string } {
  if (!f) { const none = "Not in the POS report for these dates"; return { placed: none, kept: none, cpp: none, roas: none }; }
  const why = whyOf(f);
  return {
    placed: countText(f.placed, why), kept: countText(f.kept, why),
    cpp: netBased(f.collectedCpp, figureText(f.collectedCpp, f.currency), f), roas: netBased(f.collectedRoasX100, ratioText(f.collectedRoasX100), f),
  };
}

/**
 * The owner's target cost per purchase for an ad set, as Ads Pilot already holds it: the current economics of the offer its
 * newest discovery test names, else of the brand's only offer with a target in that currency. Null when none or several.
 */
async function targetCppFor(tx: Db, brandId: string, adsetMetaId: string, currency: string): Promise<bigint | null> {
  const rows = await tx<{ offer_id: string; target: bigint }[]>`
    select e.offer_id::text as offer_id, e.target_cpp_minor as target from offer_economics e join offers o on o.id = e.offer_id and o.brand_id = e.brand_id
    where e.brand_id = ${brandId} and e.superseded_at is null and e.currency = ${currency} and e.target_cpp_minor is not null`;
  const [t] = await tx<{ offer_id: string | null }[]>`
    select offer_id::text as offer_id from discovery_tests where brand_id = ${brandId} and adset_meta_id = ${adsetMetaId} and offer_id is not null
    order by created_at desc, id limit 1`;
  const named = t?.offer_id ? rows.find((r) => r.offer_id === t.offer_id) : undefined;
  if (named) return BigInt(named.target);
  return rows.length === 1 ? BigInt(rows[0].target) : null;
}

export type AdReport = Awaited<ReturnType<typeof adReport>>;

/**
 * One campaign's ad-level table (§12.3) and the shadow line of each of its ad sets that has one (Task 12's own words, shown
 * as given; never used for decisions). `scope.campaignId` names the campaign.
 */
export async function posCampaignPage(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ on: boolean; report: AdReport | null; shadow: string[]; error: string | null }> {
  if (!(await switchOf(tx, brandId))) return { on: false, report: null, shadow: [], error: null };
  const r = await contained(tx, "pos_campaign", async (sp) => {
    const report = await adReport(sp, brandId, scope, now);
    const shadow: string[] = [];
    const adsets = [...new Map(report.rows.filter((x) => x.adsetMetaId !== null).map((x) => [x.adsetMetaId!, x.currency])).entries()];
    for (const [adset, currency] of adsets) {
      const line = await shadowVerdict(sp, brandId, adset, scope, await targetCppFor(sp, brandId, adset, currency), now);
      if (line) shadow.push(await cleanAdsetName(sp, brandId, adset, line.line));
    }
    return { report, shadow };
  });
  return "error" in r ? { on: true, report: null, shadow: [], error: r.error } : { on: true, ...r.value, error: null };
}

/**
 * The shadow line as the reader gives it, except the ad set's own name (Meta text, which the line quotes) goes through the
 * one cleaner, as every name on these screens does.
 */
async function cleanAdsetName(tx: Db, brandId: string, adsetMetaId: string, line: string): Promise<string> {
  const [r] = await tx<{ name: string | null }[]>`
    select name from meta_objects where brand_id = ${brandId} and level = 'adset' and meta_id = ${adsetMetaId} order by last_synced_at desc nulls last limit 1`;
  return r?.name ? line.split(r.name).join(nameText(r.name, `ad set ${adsetMetaId}`)) : line;
}

export const AUDIENCE_LABEL: Record<string, string> = {
  broad: "Broad", interest: "Interest set", lookalike: "Lookalike", custom: "Custom audience", retargeting: "Retargeting", mixed: "Mixed audience", unknown: "Audience unknown",
};
const audienceText = (kind: string | null) => (kind === null ? "Audience not recorded" : AUDIENCE_LABEL[kind] ?? kind);

/** One ad row of the campaign page or a creative's detail, as printed. */
export function adCells(r: AdRow): Record<"id" | "name" | "audience" | "spend" | "metaPurchases" | "placed" | "kept" | "costPerPlaced" | "cpp" | "net" | "roas" | "settled", string> {
  const why = whyOf(r);
  return {
    id: r.adMetaId,
    name: nameText(r.adName, "Unnamed ad"),
    audience: audienceText(r.audienceKind),
    spend: r.spendMinor === null ? unavailable("no complete Meta spend for these dates") : formatMoney(r.spendMinor, r.currency),
    metaPurchases: r.metaPurchases === null ? unavailable("no complete Meta numbers for these dates") : Number(r.metaPurchases).toLocaleString("en-PH"),
    placed: countText(r.placed, why),
    kept: countText(r.kept, why),
    costPerPlaced: figureText(r.costPerPlaced, r.currency),
    cpp: netBased(r.collectedCpp, figureText(r.collectedCpp, r.currency), r),
    net: netBased(r.netCollectedMinor, figureText(r.netCollectedMinor, r.currency), r),
    roas: netBased(r.collectedRoasX100, ratioText(r.collectedRoasX100), r),
    settled: r.settledPct === null ? unavailable(why) : r.placed === 0 ? NO_ORDERS : `${r.settledPct}%`,
  };
}

/** The campaign page's notes under its ad table, each only when present. */
export function campaignNotes(r: AdReport, currency: string | null): string[] {
  const out: string[] = [];
  out.push(`Orders matched to this campaign but not to one ad: ${r.levelOnly === null ? unavailable(r.levelOnlyWithheld) : r.levelOnly}`);
  if (r.spendNotByAdMinor !== null && r.spendNotByAdMinor !== 0n && currency) out.push(`Spend not broken down by ad: ${formatMoney(r.spendNotByAdMinor, currency)}`);
  if (r.boundaryNote) out.push(r.boundaryNote);
  return out;
}

// ------------------------------------------------------------------------------------------ Creatives

/** The POS figures per creative (§12.4) and each creative's name from the library. */
export async function posCreatives(tx: Db, brandId: string, scope: Scope, now: Date): Promise<{ on: boolean; rows: CreativeRow[] | null; names: Map<string, string>; error: string | null }> {
  if (!(await switchOf(tx, brandId))) return { on: false, rows: null, names: new Map(), error: null };
  const r = await contained(tx, "pos_creatives", async (sp) => {
    const rows = await creativePosReport(sp, brandId, scope, now);
    const ids = [...new Set(rows.map((x) => x.assetId))];
    const names = new Map((await sp<{ id: string; name: string | null }[]>`select id::text as id, name from library_assets where brand_id = ${brandId} and id = any(${ids}::uuid[])`)
      .map((x) => [x.id, nameText(x.name, "Creative")] as const));
    return { rows, names };
  });
  return "error" in r ? { on: true, rows: null, names: new Map(), error: r.error } : { on: true, ...r.value, error: null };
}

/** A creative's POS lines (§12.4): its head line, one line per ad with its audience, and the two counts under them. */
export function creativeLines(c: CreativeRow, name: string): { head: string; ads: Array<ReturnType<typeof adCells>>; foot: string } {
  const why = whyOf(c);
  const head = [
    nameText(name, "Creative"), `${c.ads.length} ad${c.ads.length === 1 ? "" : "s"}`, `Spend ${spendText(c)}`, `Placed ${countText(c.placed, why)}`, `Kept ${countText(c.kept, why)}`,
    `Collected CPP ${netBased(c.collectedCpp, figureText(c.collectedCpp, c.currency), c)}`, `ROAS ${netBased(c.collectedRoasX100, ratioText(c.collectedRoasX100), c)}`,
  ].join(" · ");
  const foot = `Matched to this post but not to one ad: ${countText(c.postOnly, why)} · Creative on that date not recorded: ${countText(c.notRecorded, why)}`;
  return { head, ads: c.ads.map(adCells), foot };
}

// ------------------------------------------------------------------------------------------ the drawer

export const FILTERS: UnmatchedFilter[] = ["all", "no_ad_id", "conflict", "unknown_ad", "route_not_confirmed", "needs_brand"];
export const FILTER_LABEL: Record<UnmatchedFilter, string> = {
  all: "All", no_ad_id: "No ad id", conflict: "Conflict", unknown_ad: "Unknown ad", route_not_confirmed: "Route not confirmed", needs_brand: "Needs a brand",
};
export const STAGE_LABEL: Record<Stage, string> = {
  placed: "Placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", collected: "Collected (per POS status)", returning: "On the way back",
  partial_return: "Partly returned", returned: "Returned", canceled: "Canceled", removed: "Deleted in POS", unknown: "Status not recognised",
};
export const ROUTE_TEXT: Record<RouteKey, string> = { form: "Form", chat: "Chat", manual: "Typed in", marketplace: "Marketplace", unknown: "Unknown route" };
export const LEAVE_UNMATCHED = "Leave unmatched";

export type UnmatchedRow = Awaited<ReturnType<typeof unmatchedOrders>>["rows"][number];

/**
 * The Review unmatched drawer (§12.5): the rows of one filter, the count of every filter, which rows are conflicts (only they
 * have actions) and the names of the ads they carried. A row is exactly the reader's: number, date, stage, route, reason and
 * candidate ad ids; no customer field exists to show.
 */
export async function posUnmatched(
  tx: Db,
  brandId: string,
  scope: Scope,
  filter: UnmatchedFilter,
  now: Date,
): Promise<{ on: boolean; rows: UnmatchedRow[] | null; unavailable: string | null; counts: Record<UnmatchedFilter, number | null>; conflicts: string[]; adNames: Record<string, string>; error: string | null }> {
  const none = Object.fromEntries(FILTERS.map((f) => [f, null])) as Record<UnmatchedFilter, number | null>;
  if (!(await switchOf(tx, brandId))) return { on: false, rows: null, unavailable: null, counts: none, conflicts: [], adNames: {}, error: null };
  const pick = FILTERS.includes(filter) ? filter : "all";
  const r = await contained(tx, "pos_unmatched", async (sp) => {
    const counts = { ...none };
    let rows: UnmatchedRow[] = [];
    let why: string | null = null;
    let conflicts: string[] = [];
    for (const f of FILTERS) {
      const x = await unmatchedOrders(sp, brandId, scope, f, now);
      counts[f] = x.unavailable === null ? x.rows.length : null;
      if (f === pick) ({ rows, unavailable: why } = x);
      if (f === "conflict") conflicts = x.rows.map((o) => o.orderId);
    }
    conflicts = conflicts.filter((id) => rows.some((o) => o.orderId === id));
    const ids = [...new Set(rows.filter((o) => conflicts.includes(o.orderId)).flatMap((o) => o.candidates))];
    const adNames: Record<string, string> = {};
    if (ids.length)
      for (const a of await sp<{ meta_id: string; name: string | null }[]>`
        select distinct on (meta_id) meta_id, name from meta_objects where brand_id = ${brandId} and level = 'ad' and meta_id = any(${ids}::text[])
        order by meta_id, last_synced_at desc nulls last`) adNames[a.meta_id] = nameText(a.name, `ad ${a.meta_id}`);
    return { rows, unavailable: why, counts, conflicts, adNames };
  });
  return "error" in r ? { on: true, rows: null, unavailable: null, counts: none, conflicts: [], adNames: {}, error: r.error } : { on: true, ...r.value, error: null };
}
