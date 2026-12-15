import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { addDaysLocal, localDate, tzOffsetMs } from "@/domain/slots";
import { HISTORY_DAYS } from "@/domain/sync";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { AuthError, type Role } from "@/server/auth";
import type { RouteKey } from "@/pos/route";
import { AD_ID_FIELDS, checkMetaId, checkPostId, evidenceIds, type IdReject } from "@/attribution/evidence";
import { DEFAULT_AD_FIELDS, routeConfig } from "@/attribution/routes";
import { audienceAt, creativeAt, knownAd, type ResolvedBasis } from "@/attribution/history";

/**
 * Matching (design §8.2, rule version 1): each POS order gets at most ONE current attribution decision, made only from ids
 * the order itself carries, on the fields its route names. Missing credit is never spread by spend, product, phone, time or
 * fbclid; revenue is never copied to several candidate ads or assets. Conflicts and unknown ads are kept apart from
 * unattributed orders. The creative, asset, post and audience are resolved as of the order's own time and stored on the
 * match row, so a creative change tomorrow does not move yesterday's sales. A match says the order carried the ad's id; it is
 * not proof the ad caused the sale. Nothing here calls Meta or the shop or writes to an ad (R5): the database only.
 */
export const MATCH_RULE_VERSION = 1;

/** `utm_source` values that name Meta's family of apps (lower-case). Any other source is not Meta. */
export const META_SOURCES: string[] = ["facebook", "fb", "instagram", "ig", "meta", "messenger", "an"];

export type MatchState = "matched" | "partial_level" | "post_only" | "non_meta" | "unattributed" | "unknown_ad" | "conflict" | "not_a_purchase" | "route_disabled" | "needs_brand";
export type MatchReason = "no_evidence" | "unresolved_macro" | "invalid_format" | "wrong_account" | "hierarchy_mismatch" | "ad_not_delivering" | "ids_disagree" | "not_in_mirror" | "insights_not_synced" | "delivery_unknown" | "owner" | null;
export type MatchMethod = "native_ad_id" | "utm_content" | "both_agree" | "owner_correction";

export interface MatchDecision {
  level: "ad" | "adset" | "campaign" | "post" | "non_meta" | "none";
  state: MatchState;
  reason: MatchReason;
  adAccountMetaId: string | null;
  campaignMetaId: string | null;
  adsetMetaId: string | null;
  adMetaId: string | null;
  postId: string | null;
  method: MatchMethod | null;
  provisional: boolean;
  candidates: string[];
}

/** The three reasons an unattributed order is stored under; the finer `IdReject` stays in `evidenceIds`' result. */
export function storedReason(r: IdReject): "no_evidence" | "unresolved_macro" | "invalid_format" {
  if (r === "empty") return "no_evidence";
  if (r === "unresolved_macro") return "unresolved_macro";
  return "invalid_format";
}

/** How many account-local days, up to and including the order's day, an ad must have had an impression in. */
const DELIVERY_DAYS = 28;
/** The shop's own day when an ad account's time zone is not known. */
const FALLBACK_TZ = "Asia/Manila";
/** Days every insights sync fetches again (`syncInsights`' default `refetchDays`). */
const REFETCH_DAYS = 7;
/** A day's numbers count as downloaded only when fetched at least this long after the day ended (T9-R6). */
const SETTLE_MS = 6 * 3_600_000;

/**
 * The instant an account-local day ends: the account's midnight that starts the next day. The offset is sampled at that
 * local midnight itself (iterated), not at UTC midnight, so a day that is 23 or 25 hours long ends at the right instant.
 */
export function accountDayEnd(tz: string, day: string): Date {
  const next = addDaysLocal(day, 1);
  const wall = Date.parse(`${next}T00:00:00Z`);
  let t = wall - tzOffsetMs(tz, new Date(wall));
  for (let i = 0; i < 3; i++) {
    const again = wall - tzOffsetMs(tz, new Date(t));
    if (again === t) break;
    t = again;
  }
  return new Date(t);
}

interface OrderForMatch {
  id: string;
  brand_id: string;
  connection_id: string;
  order_kind: string;
  brand_state: "ok" | "needs_brand";
  route_key: RouteKey;
  placed_at: Date | null;
  first_seen_at: Date;
  ev_ad_id: string | null;
  ev_utm_source: string | null;
  ev_utm_campaign: string | null;
  ev_utm_term: string | null;
  ev_utm_content: string | null;
  ev_post_id: string | null;
}

interface Resolution {
  creativeMetaId: string | null;
  assetId: string | null;
  audienceKey: string | null;
  basis: ResolvedBasis | null;
}
const UNRESOLVED: Resolution = { creativeMetaId: null, assetId: null, audienceKey: null, basis: null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The order; with `brandId`, only when it belongs to that brand (an order of any other brand reads as none). */
async function loadOrder(tx: Db, orderId: string, brandId?: string): Promise<OrderForMatch | undefined> {
  if (!UUID.test(orderId) || (brandId !== undefined && !UUID.test(brandId))) return undefined;
  const [o] = brandId === undefined
    ? await tx<OrderForMatch[]>`
      select id, brand_id, connection_id, order_kind, brand_state, route_key, placed_at, first_seen_at,
        ev_ad_id, ev_utm_source, ev_utm_campaign, ev_utm_term, ev_utm_content, ev_post_id
      from pos_orders where id = ${orderId}`
    : await tx<OrderForMatch[]>`
      select id, brand_id, connection_id, order_kind, brand_state, route_key, placed_at, first_seen_at,
        ev_ad_id, ev_utm_source, ev_utm_campaign, ev_utm_term, ev_utm_content, ev_post_id
      from pos_orders where id = ${orderId} and brand_id = ${brandId}`;
  return o;
}

/** Serialises every decision about one order (a re-match and an owner correction cannot interleave). */
async function lockMatch(tx: Db, orderId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`attr_match:${orderId}`}::text, 0))`;
}

/** Every evidence value the order ever carried under an ad-id field, first value first. */
async function adIdEvidence(tx: Db, o: OrderForMatch): Promise<Array<{ field: string; value: string }>> {
  const rows = await tx<{ field: string; value: string }[]>`
    select field, value from pos_order_evidence where order_id = ${o.id} and brand_id = ${o.brand_id} and field = any(${[...AD_ID_FIELDS]}) order by seen_at, field, value`;
  const out: Array<{ field: string; value: string }> = [];
  if (o.ev_ad_id !== null) out.push({ field: "ad_id", value: o.ev_ad_id });
  if (o.ev_utm_content !== null) out.push({ field: "p_utm_content", value: o.ev_utm_content });
  for (const r of rows) if (!out.some((x) => x.field === r.field && x.value === r.value)) out.push(r);
  return out;
}

/** The distinct valid ad ids among everything the order carried under `ad_id` or `p_utm_content`, whatever the route says. */
function candidatesOf(evidence: Array<{ field: string; value: string }>): string[] {
  const out: string[] = [];
  for (const e of evidence) {
    const c = checkMetaId(e.value);
    if (c.ok && !out.includes(c.id)) out.push(c.id);
  }
  return out;
}

/**
 * The ad, only if it is in the order's own brand AND in an ad account mapped to the order's shop: the mirror first, then
 * the library (ads known only from insights: no parents). Nothing of another brand is read.
 */
async function scopedAd(tx: Db, o: OrderForMatch, adMetaId: string): Promise<{ account: string; adset: string | null; campaign: string | null } | null> {
  const [m] = await tx<{ account: string; adset: string | null; campaign: string | null }[]>`
    select m.ad_account_meta_id as account, m.parent_meta_id as adset, m.campaign_meta_id as campaign from meta_objects m
    where m.level = 'ad' and m.meta_id = ${adMetaId} and m.brand_id = ${o.brand_id}
      and m.ad_account_meta_id in (select ad_account_meta_id from pos_shop_accounts where connection_id = ${o.connection_id})
    order by m.last_synced_at desc nulls last limit 1`;
  if (m) return m;
  const [l] = await tx<{ account: string }[]>`
    select l.ad_account_meta_id as account from library_ads l
    where l.ad_meta_id = ${adMetaId} and l.brand_id = ${o.brand_id}
      and l.ad_account_meta_id in (select ad_account_meta_id from pos_shop_accounts where connection_id = ${o.connection_id})
    limit 1`;
  return l ? { account: l.account, adset: null, campaign: null } : null;
}

/** A campaign or ad set of the order's brand, in an ad account mapped to its shop. */
async function scopedParent(tx: Db, o: OrderForMatch, level: "campaign" | "adset", metaId: string): Promise<{ account: string; campaign: string | null } | null> {
  const [r] = await tx<{ account: string; campaign: string | null }[]>`
    select m.ad_account_meta_id as account, m.campaign_meta_id as campaign from meta_objects m
    where m.level = ${level} and m.meta_id = ${metaId} and m.brand_id = ${o.brand_id}
      and m.ad_account_meta_id in (select ad_account_meta_id from pos_shop_accounts where connection_id = ${o.connection_id})
    order by m.last_synced_at desc nulls last limit 1`;
  return r ?? null;
}

/**
 * Whether the ad delivered in the 28 account-local days up to the order's day (controller ruling T9-R6).
 * - `yes`: some day has impressions > 0 or spend > 0.
 * - `no` (final): every day of the window is proven downloaded and shows no delivery. A day is proven when an account-level
 *   insights row for it was fetched at least 6 hours after the day ended AND the day is inside the account's downloaded
 *   history; the ad's own row for that day, if any, must also be fetched that late and carry a number (both NULL is unknown).
 *   A sync timestamp alone is never proof.
 * - `pending`: some day is not proven but can still be downloaded (inside the re-fetch window, or inside the history goal
 *   still being filled, for an account mapped to the brand).
 * - `unknown` (terminal): some day is not proven and no sync will ever fetch it again.
 */
async function delivered(tx: Db, o: OrderForMatch, account: string, adMetaId: string, now: Date): Promise<"yes" | "no" | "pending" | "unknown"> {
  const [a] = await tx<{ tz: string | null }[]>`
    select ma.timezone_name as tz from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${o.brand_id} and g.kind = 'ad_account' and g.meta_id = ${account} order by g.created_at desc limit 1`;
  const at = o.placed_at ?? o.first_seen_at;
  let tz = a?.tz ?? FALLBACK_TZ;
  let day: string;
  try {
    day = localDate(tz, at);
  } catch {
    tz = FALLBACK_TZ;
    day = localDate(tz, at);
  }
  const from = addDaysLocal(day, -(DELIVERY_DAYS - 1));
  const adRows = await tx<{ date: string; impressions: bigint | null; spend_minor: bigint | null; fetched_at: Date }[]>`
    select date::text as date, impressions, spend_minor, fetched_at from insights_daily
    where brand_id = ${o.brand_id} and ad_account_meta_id = ${account} and level = 'ad' and object_meta_id = ${adMetaId}
      and date between ${from}::date and ${day}::date`;
  if (adRows.some((r) => (r.impressions ?? 0n) > 0n || (r.spend_minor ?? 0n) > 0n)) return "yes";

  const accountRows = await tx<{ date: string; fetched_at: Date }[]>`
    select date::text as date, max(fetched_at) as fetched_at from insights_daily
    where brand_id = ${o.brand_id} and ad_account_meta_id = ${account} and level = 'account' and date between ${from}::date and ${day}::date
    group by date`;
  const [h] = await tx<{ since: string | null; oldest: string | null }[]>`
    select s.cursor->>'historySince' as since,
      (select min(date)::text from insights_daily d where d.brand_id = s.brand_id and d.ad_account_meta_id = s.ad_account_meta_id and d.level = 'account') as oldest
    from sync_state s where s.brand_id = ${o.brand_id} and s.ad_account_meta_id = ${account} and s.kind = 'insights'`;
  const [g] = await tx<{ ok: boolean }[]>`select exists (select 1 from asset_grants where brand_id = ${o.brand_id} and kind = 'ad_account' and meta_id = ${account}) as ok`;
  const historyStart = h?.since ?? h?.oldest ?? null;
  const today = localDate(tz, now);
  const refetchFrom = addDaysLocal(today, -REFETCH_DAYS);
  const goal = addDaysLocal(today, -(HISTORY_DAYS - 1));
  const accountFetched = new Map(accountRows.map((r) => [r.date, r.fetched_at]));
  const adByDay = new Map(adRows.map((r) => [r.date, r]));

  let missing = false;
  let downloadable = false;
  for (let d = from; d <= day; d = addDaysLocal(d, 1)) {
    const settled = accountDayEnd(tz, d).getTime() + SETTLE_MS;
    const acc = accountFetched.get(d);
    const ad = adByDay.get(d);
    const proven = historyStart !== null && d >= historyStart && acc !== undefined && acc.getTime() >= settled
      && (ad === undefined || (ad.fetched_at.getTime() >= settled && !(ad.impressions === null && ad.spend_minor === null)));
    if (proven) continue;
    missing = true;
    // a sync fetches it again: the re-fetch window, or the history goal not yet downloaded (an account never synced has none)
    if (g.ok && (d >= refetchFrom || (d >= goal && (historyStart === null || d < historyStart)))) downloadable = true;
  }
  if (!missing) return "no";
  return downloadable ? "pending" : "unknown";
}

/**
 * Whether a post is the brand's own: on one of the brand's Pages (`<page id>_<post id>`), or the story of one of the brand's
 * creatives (the library, or the dated creative history). A post of another brand, or one nobody here knows, earns nothing.
 */
async function postOfBrand(tx: Db, o: OrderForMatch, postId: string): Promise<boolean> {
  const page = postId.includes("_") ? postId.split("_")[0] : null;
  const [r] = await tx<{ ok: boolean }[]>`
    select (
      (${page}::text is not null and exists (select 1 from asset_grants where brand_id = ${o.brand_id} and kind = 'page' and meta_id = ${page}::text))
      or exists (select 1 from library_creatives where brand_id = ${o.brand_id} and object_story_id = ${postId})
      or exists (select 1 from attr_ad_creative_history where brand_id = ${o.brand_id} and object_story_id = ${postId})
    ) as ok`;
  return r.ok;
}

/** Creative, asset, post and audience of an ad at the order's time; an order without a time resolves nothing. */
async function resolveAt(tx: Db, o: OrderForMatch, account: string, adMetaId: string, adsetMetaId: string | null): Promise<Resolution & { postId: string | null }> {
  if (!o.placed_at) return { ...UNRESOLVED, basis: "not_recorded", postId: null };
  const c = await creativeAt(tx, o.brand_id, account, adMetaId, o.placed_at);
  const a = adsetMetaId ? await audienceAt(tx, o.brand_id, account, adsetMetaId, o.placed_at) : { audienceKey: null };
  return { creativeMetaId: c.creativeMetaId, assetId: c.assetId, audienceKey: a.audienceKey, basis: c.basis, postId: c.objectStoryId };
}

const blank = (candidates: string[]): Omit<MatchDecision, "level" | "state" | "reason" | "provisional"> => ({
  adAccountMetaId: null, campaignMetaId: null, adsetMetaId: null, adMetaId: null, postId: null, method: null, candidates,
});

/** The decision, the route version it was made under, and the creative resolution for an ad-level credit. */
async function decide(tx: Db, o: OrderForMatch, opts: { treatRouteAs?: "provisional" }, now: Date): Promise<{ decision: MatchDecision; configVersion: number; resolution: Resolution }> {
  const evidence = await adIdEvidence(tx, o);
  const candidates = candidatesOf(evidence);
  const route = await routeConfig(tx, o.connection_id, o.route_key);
  const configVersion = route.configVersion;
  const out = (d: Omit<MatchDecision, "candidates" | "method" | "adAccountMetaId" | "campaignMetaId" | "adsetMetaId" | "adMetaId" | "postId"> & Partial<MatchDecision>, resolution = UNRESOLVED) =>
    ({ decision: { ...blank(candidates), ...d }, configVersion, resolution });

  if (o.brand_state === "needs_brand") return out({ level: "none", state: "needs_brand", reason: null, provisional: false });
  if (o.order_kind !== "sale") return out({ level: "none", state: "not_a_purchase", reason: null, provisional: false });
  const eff = opts.treatRouteAs ? { state: "provisional" as const, adFields: DEFAULT_AD_FIELDS[o.route_key] } : route;
  if (eff.state === "disabled") return out({ level: "none", state: "route_disabled", reason: null, provisional: false });
  const provisional = eff.state === "provisional";

  // 1. valid ad ids from the route's ad fields: the first value of each field, then every value seen since
  const ids: string[] = [];
  const rejected: Array<{ field: string; reason: IdReject }> = [];
  const carriedBy = new Map<string, Set<string>>();
  for (const e of evidence) {
    const { ids: found, rejected: bad } = evidenceIds(e.field === "ad_id" ? { adId: e.value, utmContent: null } : { adId: null, utmContent: e.value }, eff.adFields);
    rejected.push(...bad);
    for (const id of found) {
      if (!ids.includes(id)) ids.push(id);
      carriedBy.set(id, (carriedBy.get(id) ?? new Set<string>()).add(e.field));
    }
  }

  // 2. none
  if (ids.length === 0) {
    const term = checkMetaId(o.ev_utm_term);
    const camp = checkMetaId(o.ev_utm_campaign);
    const adset = term.ok ? await scopedParent(tx, o, "adset", term.id) : null;
    if (adset && term.ok) {
      if (camp.ok && adset.campaign && camp.id !== adset.campaign) return out({ level: "none", state: "conflict", reason: "hierarchy_mismatch", provisional });
      return out({ level: "adset", state: "partial_level", reason: null, provisional, adAccountMetaId: adset.account, adsetMetaId: term.id, campaignMetaId: adset.campaign });
    }
    const campaign = camp.ok ? await scopedParent(tx, o, "campaign", camp.id) : null;
    if (campaign && camp.ok && term.ok) {
      // the order names an ad set this brand's shop cannot vouch for, beside this brand's campaign: never campaign credit
      // M15: looked for in the order's own tenant only
      const [elsewhere] = await tx`select 1 from meta_objects where level = 'adset' and meta_id = ${term.id}
        and brand_id in (select id from brands where tenant_id = (select tenant_id from brands where id = ${o.brand_id})) limit 1`;
      return elsewhere
        ? out({ level: "none", state: "conflict", reason: "hierarchy_mismatch", provisional })
        : out({ level: "none", state: "unknown_ad", reason: "not_in_mirror", provisional });
    }
    if (campaign && camp.ok) return out({ level: "campaign", state: "partial_level", reason: null, provisional, adAccountMetaId: campaign.account, campaignMetaId: camp.id });
    const post = checkPostId(o.ev_post_id);
    if (post && eff.state === "verified" && (await postOfBrand(tx, o, post))) return out({ level: "post", state: "post_only", reason: null, provisional, postId: post });
    const source = o.ev_utm_source?.trim().toLowerCase() ?? "";
    if (o.route_key === "marketplace" || (source !== "" && !META_SOURCES.includes(source))) return out({ level: "non_meta", state: "non_meta", reason: null, provisional });
    return out({ level: "none", state: "unattributed", reason: rejected.length > 0 ? storedReason(rejected[0].reason) : "no_evidence", provisional });
  }

  // 4. several ids that disagree (two fields, or two values of one field over time)
  if (ids.length > 1) return out({ level: "none", state: "conflict", reason: "ids_disagree", provisional });

  // 3. one id
  const adMetaId = ids[0];
  const ad = await scopedAd(tx, o, adMetaId);
  if (!ad) {
    // known anywhere else (another brand, or an account not mapped to this shop): a conflict; nothing of it is read here
    const elsewhere = await knownAd(tx, adMetaId, o.brand_id);
    return elsewhere
      ? out({ level: "none", state: "conflict", reason: "wrong_account", provisional })
      : out({ level: "none", state: "unknown_ad", reason: "not_in_mirror", provisional });
  }
  const camp = checkMetaId(o.ev_utm_campaign);
  const term = checkMetaId(o.ev_utm_term);
  if ((camp.ok && ad.campaign !== null && camp.id !== ad.campaign) || (term.ok && ad.adset !== null && term.id !== ad.adset))
    return out({ level: "none", state: "conflict", reason: "hierarchy_mismatch", provisional });
  const delivery = await delivered(tx, o, ad.account, adMetaId, now);
  // not downloaded yet: retried like an unknown ad after the next sync; never downloadable again: terminal, earns nothing
  if (delivery === "pending") return out({ level: "none", state: "unknown_ad", reason: "insights_not_synced", provisional });
  if (delivery === "unknown") return out({ level: "none", state: "unknown_ad", reason: "delivery_unknown", provisional });
  if (delivery === "no") return out({ level: "none", state: "conflict", reason: "ad_not_delivering", provisional });

  const fields = carriedBy.get(adMetaId) ?? new Set<string>();
  const method: MatchMethod = fields.has("ad_id") && fields.has("p_utm_content") ? "both_agree" : fields.has("ad_id") ? "native_ad_id" : "utm_content";
  const r = await resolveAt(tx, o, ad.account, adMetaId, ad.adset);
  return out(
    { level: "ad", state: "matched", reason: null, provisional, method, adAccountMetaId: ad.account, campaignMetaId: ad.campaign, adsetMetaId: ad.adset, adMetaId, postId: r.postId },
    { creativeMetaId: r.creativeMetaId, assetId: r.assetId, audienceKey: r.audienceKey, basis: r.basis },
  );
}

/**
 * The rule-v1 decision for one order. Reads only. `treatRouteAs: "provisional"` (the diagnostic only) classifies the
 * evidence as if the order's route were provisional with `DEFAULT_AD_FIELDS`, whatever its stored state.
 */
export async function decideMatch(tx: Db, orderId: string, o: { treatRouteAs?: "provisional" } = {}): Promise<MatchDecision> {
  const order = await loadOrder(tx, orderId);
  if (!order) throw new UserError("That order is not in the ledger.");
  return (await decide(tx, order, o, await appNow(tx))).decision;
}

interface StoredMatch {
  id: string;
  level: string;
  state: MatchState;
  reason: string | null;
  ad_account_meta_id: string | null;
  campaign_meta_id: string | null;
  adset_meta_id: string | null;
  ad_meta_id: string | null;
  post_id: string | null;
  creative_meta_id: string | null;
  asset_id: string | null;
  audience_key: string | null;
  resolved_basis: string | null;
  method: string | null;
  rule_version: number;
  route_config_version: number | null;
  provisional: boolean;
}

type Row = Omit<StoredMatch, "id" | "rule_version" | "route_config_version">;

function rowOf(d: MatchDecision, r: Resolution): Row {
  return {
    level: d.level, state: d.state, reason: d.reason, ad_account_meta_id: d.adAccountMetaId, campaign_meta_id: d.campaignMetaId, adset_meta_id: d.adsetMetaId,
    ad_meta_id: d.adMetaId, post_id: d.postId, creative_meta_id: r.creativeMetaId, asset_id: r.assetId, audience_key: r.audienceKey, resolved_basis: r.basis,
    method: d.method, provisional: d.provisional,
  };
}

/** What moves totals: level, state, reason, every id the reports group by, and `provisional`. */
const CHANGE_KEYS = ["level", "state", "reason", "ad_account_meta_id", "campaign_meta_id", "adset_meta_id", "ad_meta_id", "post_id", "creative_meta_id", "asset_id", "audience_key", "provisional"] as const;
/** Recorded on the attempt, but credit the same thing. */
const RECORD_KEYS = ["method", "resolved_basis"] as const;
const differs = (a: Row, b: Row, keys: readonly (keyof Row)[]) => keys.some((k) => (a[k] ?? null) !== (b[k] ?? null));

async function currentMatch(tx: Db, orderId: string, brandId: string): Promise<StoredMatch | undefined> {
  const [m] = await tx<StoredMatch[]>`
    select id, level, state, reason, ad_account_meta_id, campaign_meta_id, adset_meta_id, ad_meta_id, post_id, creative_meta_id, asset_id::text as asset_id,
      audience_key, resolved_basis, method, rule_version, route_config_version, provisional
    from pos_order_matches where order_id = ${orderId} and brand_id = ${brandId} and is_current for update`;
  return m;
}

/** Appends an attempt and makes it the order's one current row, in the caller's transaction. */
async function insertCurrent(tx: Db, o: OrderForMatch, cur: StoredMatch | undefined, row: Row, ruleVersion: number, configVersion: number, now: Date, decidedBy: string): Promise<void> {
  if (cur) await tx`update pos_order_matches set is_current = false where id = ${cur.id}`;
  await tx`insert into pos_order_matches (order_id, brand_id, is_current, level, state, reason, ad_account_meta_id, campaign_meta_id, adset_meta_id, ad_meta_id,
      post_id, creative_meta_id, asset_id, audience_key, resolved_basis, method, rule_version, route_config_version, provisional, decided_at, decided_by)
    values (${o.id}, ${o.brand_id}, true, ${row.level}, ${row.state}, ${row.reason}, ${row.ad_account_meta_id}, ${row.campaign_meta_id}, ${row.adset_meta_id}, ${row.ad_meta_id},
      ${row.post_id}, ${row.creative_meta_id}, ${row.asset_id}::uuid, ${row.audience_key}, ${row.resolved_basis}, ${row.method}, ${ruleVersion}, ${configVersion}, ${row.provisional},
      ${now}, ${decidedBy})`;
}

/** Whether an order may earn credit at all: a sale, its brand settled, its route not disabled. */
async function creditable(tx: Db, o: OrderForMatch): Promise<boolean> {
  if (o.brand_state !== "ok" || o.order_kind !== "sale") return false;
  return (await routeConfig(tx, o.connection_id, o.route_key)).state !== "disabled";
}

/**
 * An owner's correction stands while the order may still earn credit and the ad chosen still belongs to the order's CURRENT
 * brand and an account mapped to its shop. Otherwise (a return, an order moved to another brand, a route switched off) the
 * order is decided again; the correction stays in the trail.
 */
async function correctionStands(tx: Db, o: OrderForMatch, cur: StoredMatch): Promise<boolean> {
  if (!(await creditable(tx, o))) return false;
  if (cur.level !== "ad") return cur.ad_meta_id === null && cur.ad_account_meta_id === null;
  if (cur.ad_meta_id === null) return false;
  const ad = await scopedAd(tx, o, cur.ad_meta_id);
  return ad !== null && ad.account === cur.ad_account_meta_id;
}

/**
 * Decides one order again and records the attempt when anything differs from the current row, or when the current row was
 * made under another rule or route version (`inserted`); `changed` only when what totals depend on differs. Nothing
 * different: nothing written. An owner's correction is never replaced. One transaction: the previous row stops being current
 * as the new one is written.
 */
export async function rematchOrder(tx: Db, orderId: string, now: Date, o: { ruleVersion?: number } = {}): Promise<{ changed: boolean; inserted: boolean; state: MatchState }> {
  const ruleVersion = o.ruleVersion ?? MATCH_RULE_VERSION;
  await lockMatch(tx, orderId);
  const order = await loadOrder(tx, orderId);
  if (!order) throw new UserError("That order is not in the ledger.");
  const cur = await currentMatch(tx, orderId, order.brand_id);
  if (cur?.method === "owner_correction" && (await correctionStands(tx, order, cur))) return { changed: false, inserted: false, state: cur.state };
  const { decision, configVersion, resolution } = await decide(tx, order, {}, now);
  const next = rowOf(decision, resolution);
  const changed = !cur || differs(cur, next, CHANGE_KEYS);
  const inserted = changed || differs(cur, next, RECORD_KEYS) || cur.rule_version !== ruleVersion || (cur.route_config_version ?? 0) !== configVersion;
  if (!inserted) return { changed: false, inserted: false, state: decision.state };
  await insertCurrent(tx, order, cur, next, ruleVersion, configVersion, now, "system");
  return { changed, inserted: true, state: decision.state };
}

/**
 * The owner settles an order (the drawer): one of the ads the order itself carries, or "no ad earned it". Writes a new
 * current match with method `owner_correction` and an audit row `attribution.corrected`. An ad the order carries no
 * evidence for is refused, and so is one outside the order's brand or the ad accounts mapped to its shop, and so is any
 * order that cannot earn credit (not a sale, brand not settled, route disabled).
 *
 * `brandId` is the brand the actor's role was computed for (controller ruling T9-R4): every read names it, and an order
 * of any other brand reads as not found. Callers run this inside that brand's scope (`withBrandScope([brandId], ...)`).
 */
export async function correctMatch(
  tx: Db,
  brandId: string,
  orderId: string,
  choice: { adMetaId: string } | "unattributed",
  actor: { id: string; role: Role },
  now: Date,
): Promise<void> {
  if (actor.role !== "owner") throw new AuthError("Only the owner can settle which ad an order is matched to", 403);
  if (!UUID.test(orderId)) throw new UserError("That order is not in the ledger.");
  await lockMatch(tx, orderId);
  const order = await loadOrder(tx, orderId, brandId);
  if (!order) throw new UserError("That order is not in the ledger.");
  if (!(await creditable(tx, order))) throw new UserError("This order cannot be matched to an ad.");
  const candidates = candidatesOf(await adIdEvidence(tx, order));
  const cur = await currentMatch(tx, orderId, order.brand_id);
  let row: Row;
  if (choice === "unattributed") {
    row = rowOf({ ...blank(candidates), level: "none", state: "unattributed", reason: "owner", method: "owner_correction", provisional: false }, UNRESOLVED);
  } else {
    if (!candidates.includes(choice.adMetaId)) throw new UserError("That ad is not on this order.");
    const ad = await scopedAd(tx, order, choice.adMetaId);
    if (!ad) throw new UserError("That ad is not in an ad account linked to this shop.");
    const r = await resolveAt(tx, order, ad.account, choice.adMetaId, ad.adset);
    row = rowOf(
      { ...blank(candidates), level: "ad", state: "matched", reason: "owner", method: "owner_correction", provisional: false,
        adAccountMetaId: ad.account, campaignMetaId: ad.campaign, adsetMetaId: ad.adset, adMetaId: choice.adMetaId, postId: r.postId },
      { creativeMetaId: r.creativeMetaId, assetId: r.assetId, audienceKey: r.audienceKey, basis: r.basis },
    );
  }
  const { configVersion } = await routeConfig(tx, order.connection_id, order.route_key);
  await insertCurrent(tx, order, cur, row, MATCH_RULE_VERSION, configVersion, now, `user:${actor.id}`);
  const [b] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  await audit(tx, {
    brandId: order.brand_id, tenantId: b?.tenant_id ?? null, actor: `user:${actor.id}`, action: "attribution.corrected", target: orderId,
    detail: { choice: choice === "unattributed" ? "unattributed" : choice.adMetaId, previousState: cur?.state ?? null },
  });
}
