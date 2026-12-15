import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { withBrandScope } from "@/lib/db";
import { countingFactory, setNow } from "./cycle-helpers";
import { appNow } from "@/lib/clock";
import { runReconcile } from "@/pos/sync";
import { ADSET_A, ADSET_B, AD_A, AD_B, CAMPAIGN_1, POST_1, SHOP_A, enableAttribution, seedAd, seedPosConnection, seedSpend } from "./pos-helpers";
import { BIG_ID, order } from "./pos-fixtures";
import type { DemoIds } from "@/demo/seed";
import type { AdapterFactory } from "@/domain/executor";
import { stableStringify } from "@/lib/crypto";
import { UserError } from "@/lib/errors";
import { AuthError } from "@/server/auth";
import type { RawOrder } from "@/pos/types";
import { parseLossless } from "@/pos/pancake/normalize";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { audienceOf, recordAudience, snapshotHistory } from "@/attribution/history";
import { checkMetaId, evidenceIds } from "@/attribution/evidence";
import { DEFAULT_AD_FIELDS, routeConfig, setRouteState } from "@/attribution/routes";
import { MATCH_RULE_VERSION, META_SOURCES, accountDayEnd, correctMatch, decideMatch, rematchOrder, storedReason } from "@/attribution/match";
import { crmOverlap, linkCrm } from "@/attribution/crosswalk";
import { HANDLERS } from "@/jobs/handlers";
import type { JobRow } from "@/jobs/queue";

/**
 * Task 9 of the sales attribution plan: matching. Each order earns at most one current attribution decision, only from an
 * id the order itself carries, by a versioned rule per route; conflicts and unknowns are kept apart, and the creative and
 * audience are the ones of the order's own time. Every id and value here is synthetic.
 */
const ACCT = "act_demo_ph";
const OTHER_BRAND_ACCT = "act_demo_client", UNMAPPED_ACCT = "act_900000000000009";
const CR_A = "120210000000000901", CR_B = "120210000000000902", CR_1 = "120210000000000903", CR_2 = "120210000000000904";
const CR_MULTI = "120210000000000905", CR_LATE = "120210000000000906";
const AD_STALE = "120210000000000033", AD_NEW = "120210000000000044", AD_OTHER = "120210000000000055", AD_UNMAPPED = "120210000000000066";
const AD_CHG = "120210000000000077", AD_LATE = "120210000000000088", AD_MULTI = "120210000000000099", AD_HAND = "120210000000000111";
const ADSET_X = "120210000000000103", ADSET_CHG = "120210000000000104", ADSET_HAND = "120210000000000105";
const CAMPAIGN_X = "120210000000000002", CAMPAIGN_HAND = "120210000000000003";
const SHOP_CHAT = "900201", SHOP_RULES = "900202", SHOP_MOVE = "900206";
const AD_XB = "120210000000000122", ADSET_XB = "120210000000000123", CAMPAIGN_XB = "120210000000000124";
const AD_DLV = "120210000000000133", AD_PEND = "120210000000000144";
const AD_OUT = "120210000000000155", AD_DAY = "120210000000000166", AD_NULL = "120210000000000177", AD_RQ = "120210000000000188", AD_NEW_RQ = "120210000000000199";
const SHOP_RQ = "900207";
const POST_2 = "100000000000002_200000000000002", POST_3 = "100000000000003_200000000000003";
const NOW = new Date("2026-12-10T04:00:00Z");
const D = (iso: string) => new Date(iso);
const LINK = "https://shop.example/p";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };
let conn: string;
let assetA: string;

/** Applies a snapshot through the ledger, then runs the attr_rematch jobs it queued (the real handler). */
async function ingest(raw: RawOrder, o: { cid?: string; from?: "list" | "detail"; factory?: AdapterFactory } = {}): Promise<void> {
  await sys(async (tx) => {
    const c = await loadConnectionCtx(tx, o.cid ?? conn);
    await applyOrderSnapshot(tx, c!, raw, o.from ?? "detail", NOW);
  });
  await drain(o.factory, 20, ["attr_rematch"]);
}

const orderId = async (ext: string, cid = conn) =>
  (await db()<{ id: string }[]>`select id from pos_orders where connection_id = ${cid} and order_external_id = ${ext}`)[0].id;

type MatchRow = Record<string, unknown> & { id: string; state: string; level: string; is_current: boolean; rule_version: number };
const matchOf = async (ext: string, cid = conn) => (await db()<MatchRow[]>`
  select m.* from pos_order_matches m join pos_orders o on o.id = m.order_id
  where o.connection_id = ${cid} and o.order_external_id = ${ext} and m.is_current`)[0];
const matchRows = async (ext: string, cid = conn) => db()<MatchRow[]>`
  select m.* from pos_order_matches m join pos_orders o on o.id = m.order_id
  where o.connection_id = ${cid} and o.order_external_id = ${ext} order by m.is_current, m.decided_at`;
const rematch = async (ext: string, o?: { ruleVersion?: number }, cid = conn) => {
  const id = await orderId(ext, cid);
  // the application clock (set to NOW in beforeAll), as the queued jobs use: attempts sort in the order they were made
  return sys(async (tx) => rematchOrder(tx, id, await appNow(tx), o));
};
const decide = async (ext: string, cid = conn) => {
  const id = await orderId(ext, cid);
  return sys((tx) => decideMatch(tx, id));
};
/**
 * Proof that the account's days were downloaded (T9-R6): an account-level insights row per day, fetched `lagHours` after
 * the day ended in Manila (default 12), and the account's downloaded history starting at `historySince`.
 */
async function cover(from: string, to: string, o: { lagHours?: number } = {}): Promise<void> {
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d = new Date(d.getTime() + 86_400_000)) {
    const day = d.toISOString().slice(0, 10);
    // Manila midnight ends the day at 16:00 UTC
    const fetched = new Date(d.getTime() + 16 * 3_600_000 + (o.lagHours ?? 12) * 3_600_000);
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, fetched_at)
      values (${brand}, ${ACCT}, 'account', ${ACCT}, ${day}, 'PHP', 100000, 10000, ${fetched})
      on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update set fetched_at = excluded.fetched_at`;
  }
}
const historySince = (day: string) => db()`insert into sync_state (brand_id, ad_account_meta_id, kind, last_success_at, cursor) values (${brand}, ${ACCT}, 'insights', ${NOW}, ${db().json({ historySince: day } as never)})
  on conflict (brand_id, ad_account_meta_id, kind) do update set last_success_at = excluded.last_success_at, cursor = excluded.cursor`;
const reconcileJobs = async (ext: string, cid: string) => {
  const id = await orderId(ext, cid);
  return (await db()<{ n: number }[]>`select count(*)::int as n from jobs where idempotency_key like ${`attr_rematch:${id}:retry:%`}`)[0].n;
};
const comparable = (rows: Record<string, unknown>[]) =>
  stableStringify(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" ? `${v}n` : v instanceof Date ? v.toISOString() : v]))));

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  await enableAttribution(brand, owner.id);
  // accounts named explicitly: only act_demo_ph may earn credit from this shop
  conn = (await seedPosConnection(brand, { shopId: SHOP_A, accounts: [ACCT] })).id;
  await sys(async (tx) => {
    await setRouteState(tx, conn, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW);
    await setRouteState(tx, conn, brand, "chat", "verified", ["ad_id"], `user:${owner.id}`, NOW);
    await setRouteState(tx, conn, brand, "manual", "verified", [], `user:${owner.id}`, NOW);
    await setRouteState(tx, conn, brand, "marketplace", "verified", [], `user:${owner.id}`, NOW);
  });
  // two ads, one video (one asset), on one existing post
  ({ assetId: assetA } = await seedAd(brand, ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Ad A (test)", creative: CR_A }));
  await seedAd(brand, ACCT, { ad: AD_B, adset: ADSET_B, campaign: CAMPAIGN_1, name: "Ad B (test)", creative: CR_B, assetId: assetA });
  await seedAd(brand, ACCT, { ad: AD_MULTI, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Carousel (test)", creative: CR_MULTI, isMultiAsset: true });
  await db()`update library_creatives set object_story_id = ${POST_1} where creative_meta_id = any(${[CR_A, CR_B]})`;
  await sys((tx) => snapshotHistory(tx, brand, D("2026-11-01T00:00:00Z")));
  for (const ad of [AD_A, AD_B, AD_MULTI]) await seedSpend(brand, ACCT, ad, "2026-12-01", 50_000n);
  // the application clock reads 10 December, 12:00 Manila; the account's history is downloaded from 1 September, and every
  // day through 9 December was fetched after it ended, except a 10-day outage (20 to 29 September) no sync re-fetches now
  await setNow(NOW);
  await historySince("2026-09-01");
  // the demo's own account rows were written by the real clock; only the rows below say what was downloaded when
  await db()`delete from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account'`;
  await cover("2026-09-01", "2026-12-09");
  await db()`delete from insights_daily where ad_account_meta_id = ${ACCT} and level = 'account' and date between '2026-09-20' and '2026-09-29'`;
});

describe("sales attribution: matching", () => {
  it("A2.1 two submissions match their own ads", async () => {
    await ingest(order({ id: "1001", ad_id: AD_A, p_utm_content: AD_A, link: LINK }));
    await ingest(order({ id: "1002", ad_id: AD_B, p_utm_content: AD_B, link: LINK }));
    expect(await matchOf("1001")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_A, adset_meta_id: ADSET_A, campaign_meta_id: CAMPAIGN_1, method: "both_agree" });
    expect(await matchOf("1002")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_B, adset_meta_id: ADSET_B });
    // two ad rows, one asset: the same video under both, never copied
    expect((await matchOf("1001")).asset_id).toBe(assetA);
    expect((await matchOf("1002")).asset_id).toBe(assetA);
    expect((await matchOf("1001")).ad_account_meta_id).toBe(ACCT);
    expect((await matchOf("1001")).rule_version).toBe(MATCH_RULE_VERSION);
  });

  it("ids are whole strings of 10 to 20 digits", () => {
    expect(checkMetaId(AD_A)).toEqual({ ok: true, id: AD_A });
    expect(checkMetaId("{{ad.id}}")).toEqual({ ok: false, reason: "unresolved_macro" });
    expect(checkMetaId("%7B%7Bad.id%7D%7D")).toEqual({ ok: false, reason: "unresolved_macro" });
    expect(checkMetaId(`video_${AD_A}`)).toEqual({ ok: false, reason: "embedded" });
    expect(checkMetaId("0")).toEqual({ ok: false, reason: "zero" });
    // T9-R5: a Meta id never starts with 0
    expect(checkMetaId(`0${AD_A.slice(1)}`)).toEqual({ ok: false, reason: "invalid_format" });
    expect(checkMetaId("0000000000")).toEqual({ ok: false, reason: "zero" });
    expect(checkMetaId("")).toEqual({ ok: false, reason: "empty" });
    expect(checkMetaId("null")).toEqual({ ok: false, reason: "invalid_format" });
    expect(checkMetaId("1".repeat(21))).toEqual({ ok: false, reason: "too_long" });
    expect(checkMetaId(null)).toEqual({ ok: false, reason: "empty" });
    expect(checkMetaId("undefined")).toEqual({ ok: false, reason: "invalid_format" });
    expect(checkMetaId("123456789")).toEqual({ ok: false, reason: "invalid_format" });
    expect(checkMetaId(` ${AD_A}`)).toEqual({ ok: false, reason: "embedded" });
    expect(checkMetaId("1".repeat(10))).toEqual({ ok: true, id: "1".repeat(10) });
    expect(checkMetaId("1".repeat(20))).toEqual({ ok: true, id: "1".repeat(20) });
    // only the fields the route names; equal ids count once
    expect(evidenceIds({ adId: AD_A, utmContent: AD_A }, ["ad_id", "p_utm_content"])).toEqual({ ids: [AD_A], rejected: [] });
    expect(evidenceIds({ adId: AD_A, utmContent: AD_B }, ["ad_id"])).toEqual({ ids: [AD_A], rejected: [] });
    expect(evidenceIds({ adId: "{{ad.id}}", utmContent: AD_B }, ["ad_id", "p_utm_content"])).toEqual({ ids: [AD_B], rejected: [{ field: "ad_id", reason: "unresolved_macro" }] });
    expect(evidenceIds({ adId: AD_A, utmContent: AD_B }, [])).toEqual({ ids: [], rejected: [] });
    expect(storedReason("empty")).toBe("no_evidence");
    expect(storedReason("unresolved_macro")).toBe("unresolved_macro");
    for (const r of ["embedded", "too_long", "zero", "invalid_format"] as const) expect(storedReason(r)).toBe("invalid_format");
    expect(META_SOURCES).toEqual(["facebook", "fb", "instagram", "ig", "meta", "messenger", "an"]);
  });

  it("A2.2 an organic order is unattributed", async () => {
    await ingest(order({ id: "1101", link: LINK }));
    await ingest(order({ id: "1102" }));
    await ingest(order({ id: "1103", link: `${LINK}?fbclid=MARKER_FBCLID` }));
    for (const id of ["1101", "1102", "1103"]) expect(await matchOf(id)).toMatchObject({ state: "unattributed", reason: "no_evidence", level: "none", ad_meta_id: null });
    expect((await db()`select route_key from pos_orders where connection_id = ${conn} and order_external_id = '1102'`)[0].route_key).toBe("manual");
  });

  it("A2.3 the order arrives with and without its tags", async () => {
    await ingest(order({ id: "1201", link: LINK, updated_at: "2026-12-01T05:00:00" }), { from: "list" });
    expect(await matchOf("1201")).toMatchObject({ state: "unattributed", reason: "no_evidence" });
    await ingest(order({ id: "1201", link: LINK, ad_id: AD_A, p_utm_content: AD_A, updated_at: "2026-12-01T05:00:00" }), { from: "detail" });
    expect(await matchOf("1201")).toMatchObject({ state: "matched", ad_meta_id: AD_A, method: "both_agree" });
    // a later, thinner snapshot says nothing about the ids: the evidence stays
    await ingest(order({ id: "1201", link: LINK, status: 1, updated_at: "2026-12-01T06:00:00" }), { from: "list" });
    expect(await matchOf("1201")).toMatchObject({ state: "matched", ad_meta_id: AD_A });
    expect((await matchRows("1201")).filter((r) => r.is_current)).toHaveLength(1);
  });

  it("A2.4 an id of an ad that stopped delivering is a conflict", async () => {
    await seedAd(brand, ACCT, { ad: AD_STALE, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Stale (test)" });
    await seedSpend(brand, ACCT, AD_STALE, "2026-10-22", 10_000n);
    await ingest(order({ id: "1301", ad_id: AD_STALE, link: LINK }));
    expect(await matchOf("1301")).toMatchObject({ state: "conflict", reason: "ad_not_delivering", level: "none", ad_meta_id: null });
    expect((await decide("1301")).candidates).toEqual([AD_STALE]);
    // the same evidence on an order placed while the ad delivered
    await ingest(order({ id: "1302", ad_id: AD_STALE, link: LINK, inserted_at: "2026-10-25T04:00:00", updated_at: "2026-10-25T04:00:00" }));
    expect(await matchOf("1302")).toMatchObject({ state: "matched", ad_meta_id: AD_STALE, method: "native_ad_id" });
    // 27 days after the last impression, account-local, still delivering; an impression-less row is not delivery
    await ingest(order({ id: "1303", ad_id: AD_STALE, link: LINK, inserted_at: "2026-11-18T04:00:00", updated_at: "2026-11-18T04:00:00" }));
    expect(await matchOf("1303")).toMatchObject({ state: "matched" });
    await seedSpend(brand, ACCT, AD_STALE, "2026-11-19", 0n, { impressions: 0 });
    await ingest(order({ id: "1304", ad_id: AD_STALE, link: LINK, inserted_at: "2026-11-19T04:00:00", updated_at: "2026-11-19T04:00:00" }));
    expect(await matchOf("1304")).toMatchObject({ state: "conflict", reason: "ad_not_delivering" });
  });

  it("A2.5 a conversation alone earns nothing", async () => {
    await ingest(order({ id: "1401", conversation_id: "MARKER_CONVERSATION" }));
    expect(await matchOf("1401")).toMatchObject({ state: "unattributed", reason: "no_evidence" });

    const chat = (await seedPosConnection(brand, { shopId: SHOP_CHAT, accounts: [ACCT] })).id;
    await sys((tx) => setRouteState(tx, chat, brand, "chat", "verified", ["ad_id"], `user:${owner.id}`, NOW));
    await ingest(order({ id: "1402", shop_id: SHOP_CHAT, conversation_id: "MARKER_CONVERSATION", ad_id: AD_A }), { cid: chat });
    expect(await matchOf("1402", chat)).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_A, method: "native_ad_id", provisional: false });

    await sys((tx) => setRouteState(tx, chat, brand, "chat", "provisional", ["ad_id"], "system:diagnostic", NOW));
    expect(await rematch("1402", undefined, chat)).toEqual({ changed: true, inserted: true, state: "matched" });
    expect(await matchOf("1402", chat)).toMatchObject({ state: "matched", ad_meta_id: AD_A, provisional: true });

    await sys((tx) => setRouteState(tx, chat, brand, "chat", "disabled", ["ad_id"], `user:${owner.id}`, NOW));
    expect(await rematch("1402", undefined, chat)).toEqual({ changed: true, inserted: true, state: "route_disabled" });
    expect(await matchOf("1402", chat)).toMatchObject({ state: "route_disabled", level: "none", ad_meta_id: null, provisional: false });
    expect((await matchRows("1402", chat)).map((r) => r.route_config_version)).toEqual([1, 2, 3]);
  });

  it("routes are versioned per connection; no row is disabled with the defaults", async () => {
    const c = (await seedPosConnection(brand, { shopId: "900203", accounts: [ACCT] })).id;
    expect(DEFAULT_AD_FIELDS).toEqual({ form: ["ad_id", "p_utm_content"], chat: ["ad_id"], manual: [], marketplace: [], unknown: [] });
    expect(await sys((tx) => routeConfig(tx, c, "form"))).toEqual({ state: "disabled", adFields: ["ad_id", "p_utm_content"], configVersion: 0 });
    expect(await sys((tx) => setRouteState(tx, c, brand, "form", "provisional", ["ad_id", "p_utm_content"], "system:diagnostic", NOW))).toBe(1);
    // saving the same settings twice adds nothing
    expect(await sys((tx) => setRouteState(tx, c, brand, "form", "provisional", ["p_utm_content", "ad_id"], "system:diagnostic", NOW))).toBe(1);
    expect(await sys((tx) => setRouteState(tx, c, brand, "form", "verified", ["ad_id"], `user:${owner.id}`, NOW))).toBe(2);
    expect(await sys((tx) => routeConfig(tx, c, "form"))).toEqual({ state: "verified", adFields: ["ad_id"], configVersion: 2 });
    const rows = await db()<{ state: string; verified_by: string | null; superseded_at: Date | null }[]>`
      select state, verified_by, superseded_at from pos_routes where connection_id = ${c} order by config_version`;
    expect(rows.map((r) => [r.state, r.verified_by, r.superseded_at !== null])).toEqual([["provisional", null, true], ["verified", `user:${owner.id}`, false]]);
    // another brand's connection, or a field that is not an ad field, is refused
    await expect(sys((tx) => setRouteState(tx, c, ids.brands.shop, "form", "verified", ["ad_id"], "system:diagnostic", NOW))).rejects.toThrow(new UserError("That shop is not connected to this brand."));
    await expect(sys((tx) => setRouteState(tx, c, brand, "form", "verified", ["fbclid"], "system:diagnostic", NOW))).rejects.toThrow(new UserError("Only the ad id and utm_content fields can carry an ad id."));
    await expect(sys((tx) => setRouteState(tx, c, brand, "form", "trusted" as never, ["ad_id"], "system:diagnostic", NOW))).rejects.toThrow(new UserError("That route setting is not one Ads Pilot knows."));
    await expect(sys((tx) => setRouteState(tx, c, brand, "web" as never, "verified", ["ad_id"], "system:diagnostic", NOW))).rejects.toThrow(new UserError("That route setting is not one Ads Pilot knows."));
  });

  it("A2.6 a reused post credits the ad, else the post", async () => {
    await ingest(order({ id: "1501", ad_id: AD_A, post_id: POST_1, link: LINK }));
    expect(await matchOf("1501")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_A, post_id: POST_1, creative_meta_id: CR_A, resolved_basis: "history" });
    await ingest(order({ id: "1502", post_id: POST_1, link: LINK }));
    expect(await matchOf("1502")).toMatchObject({ state: "post_only", level: "post", post_id: POST_1, ad_meta_id: null, adset_meta_id: null, campaign_meta_id: null });
    for (const id of ["1501", "1502"]) expect((await matchRows(id)).filter((r) => r.is_current)).toHaveLength(1);
    // a post id on a route that is only provisional earns nothing
    const c = (await seedPosConnection(brand, { shopId: "900204", accounts: [ACCT] })).id;
    await sys((tx) => setRouteState(tx, c, brand, "form", "provisional", ["ad_id", "p_utm_content"], "system:diagnostic", NOW));
    await ingest(order({ id: "1503", shop_id: "900204", post_id: POST_1, link: LINK }), { cid: c });
    expect(await matchOf("1503", c)).toMatchObject({ state: "unattributed", reason: "no_evidence", provisional: true });
  });

  it("A4.4 a creative change tomorrow does not move yesterday's sales", async () => {
    const { assetId: assetX } = await seedAd(brand, ACCT, { ad: AD_CHG, adset: ADSET_CHG, campaign: CAMPAIGN_X, name: "Changing (test)", creative: CR_1 });
    const targeting = { geo_locations: { countries: ["PH"] }, age_min: 25 };
    await sys((tx) => recordAudience(tx, brand, ACCT, ADSET_CHG, targeting, null, D("2026-11-01T00:00:00Z")));
    for (const day of ["2026-12-05", "2026-12-06"]) await seedSpend(brand, ACCT, AD_CHG, day, 20_000n);
    await sys((tx) => snapshotHistory(tx, brand, D("2026-12-04T00:00:00Z")));
    await ingest(order({ id: "1601", ad_id: AD_CHG, link: LINK, inserted_at: "2026-12-05T04:00:00", updated_at: "2026-12-05T04:00:00" }));
    expect(await matchOf("1601")).toMatchObject({ state: "matched", creative_meta_id: CR_1, asset_id: assetX, audience_key: audienceOf(targeting).key, resolved_basis: "history" });

    // today the ad shows another creative (another video)
    const [{ id: assetY }] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${brand}, 'video', 'meta', 'Video Y (test)', ${ACCT}) returning id`;
    await db()`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, is_multi_asset) values (${brand}, ${ACCT}, ${CR_2}, ${assetY}, 'Creative 2 (test)', false)`;
    await db()`update meta_objects set creative_meta_id = ${CR_2} where ad_account_meta_id = ${ACCT} and meta_id = ${AD_CHG}`;
    await sys((tx) => snapshotHistory(tx, brand, D("2026-12-06T00:00:00Z")));
    expect(await rematch("1601")).toEqual({ changed: false, inserted: false, state: "matched" });
    expect(await matchOf("1601")).toMatchObject({ creative_meta_id: CR_1, asset_id: assetX });

    await ingest(order({ id: "1602", ad_id: AD_CHG, link: LINK, inserted_at: "2026-12-06T04:00:00", updated_at: "2026-12-06T04:00:00" }));
    expect(await matchOf("1602")).toMatchObject({ state: "matched", ad_meta_id: AD_CHG, creative_meta_id: CR_2, asset_id: assetY });
  });

  it("an order before history began keeps its ad and leaves the creative empty", async () => {
    await seedAd(brand, ACCT, { ad: AD_LATE, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Late (test)", creative: CR_LATE });
    await seedSpend(brand, ACCT, AD_LATE, "2026-12-01", 10_000n);
    await ingest(order({ id: "1701", ad_id: AD_LATE, link: LINK }));
    await sys((tx) => snapshotHistory(tx, brand, D("2026-12-03T00:00:00Z")));
    expect(await rematch("1701")).toMatchObject({ changed: false, inserted: false });
    expect(await matchOf("1701")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_LATE, adset_meta_id: ADSET_X, resolved_basis: "not_recorded", creative_meta_id: null, asset_id: null, post_id: null, audience_key: null });
  });

  it("a multi-asset creative earns ad credit only", async () => {
    await ingest(order({ id: "1801", ad_id: AD_MULTI, link: LINK }));
    expect(await matchOf("1801")).toMatchObject({ state: "matched", ad_meta_id: AD_MULTI, creative_meta_id: CR_MULTI, asset_id: null, resolved_basis: "history" });
  });

  it("different ids are a conflict the owner settles", async () => {
    await ingest(order({ id: "1901", ad_id: AD_A, p_utm_content: AD_B, link: LINK }));
    expect(await matchOf("1901")).toMatchObject({ state: "conflict", reason: "ids_disagree", level: "none", ad_meta_id: null });
    expect((await decide("1901")).candidates.sort()).toEqual([AD_A, AD_B].sort());
    const oid = await orderId("1901");

    await expect(sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_STALE }, owner, NOW))).rejects.toThrow(new UserError("That ad is not on this order."));
    await expect(sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_B }, { id: ids.users.owner, role: "operator" }, NOW))).rejects.toBeInstanceOf(AuthError);

    await sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_B }, owner, NOW));
    expect(await matchOf("1901")).toMatchObject({ state: "matched", level: "ad", ad_meta_id: AD_B, adset_meta_id: ADSET_B, method: "owner_correction", decided_by: `user:${owner.id}` });
    const audits = await db()<{ actor: string; target: string; detail: Record<string, unknown> }[]>`select actor, target, detail from audit_log where action = 'attribution.corrected'`;
    expect(audits).toEqual([{ actor: `user:${owner.id}`, target: oid, detail: { choice: AD_B, previousState: "conflict" } }]);

    // an automatic re-match, even under a new rule version, never replaces the owner's choice
    expect(await rematch("1901")).toEqual({ changed: false, inserted: false, state: "matched" });
    expect(await rematch("1901", { ruleVersion: 2 })).toEqual({ changed: false, inserted: false, state: "matched" });
    expect(await matchOf("1901")).toMatchObject({ ad_meta_id: AD_B, method: "owner_correction" });

    // the owner may also say no ad earned it
    await sys((tx) => correctMatch(tx, brand, oid, "unattributed", owner, NOW));
    expect(await matchOf("1901")).toMatchObject({ state: "unattributed", reason: "owner", level: "none", ad_meta_id: null, method: "owner_correction" });
    expect((await matchRows("1901")).filter((r) => r.is_current)).toHaveLength(1);
  });

  it("an unknown ad is retried after the next sync", async () => {
    await ingest(order({ id: "2001", ad_id: AD_NEW, link: LINK }));
    expect(await matchOf("2001")).toMatchObject({ state: "unknown_ad", reason: "not_in_mirror", level: "none", ad_meta_id: null });
    await seedAd(brand, ACCT, { ad: AD_NEW, adset: ADSET_X, campaign: CAMPAIGN_X, name: "New (test)" });
    await seedSpend(brand, ACCT, AD_NEW, "2026-12-01", 10_000n);
    expect(await rematch("2001")).toEqual({ changed: true, inserted: true, state: "matched" });
    const rows = await matchRows("2001");
    expect(rows.map((r) => [r.state, r.is_current])).toEqual([["unknown_ad", false], ["matched", true]]);
  });

  it("an ad of another brand or an unmapped account is a conflict", async () => {
    await seedAd(ids.brands.client, OTHER_BRAND_ACCT, { ad: AD_OTHER, adset: "120210000000000201", campaign: "120210000000000202", name: "Other brand (test)" });
    await seedSpend(ids.brands.client, OTHER_BRAND_ACCT, AD_OTHER, "2026-12-01", 10_000n);
    await seedAd(brand, UNMAPPED_ACCT, { ad: AD_UNMAPPED, adset: "120210000000000301", campaign: "120210000000000302", name: "Unmapped (test)" });
    await seedSpend(brand, UNMAPPED_ACCT, AD_UNMAPPED, "2026-12-01", 10_000n);
    await ingest(order({ id: "2101", ad_id: AD_OTHER, link: LINK }));
    await ingest(order({ id: "2102", ad_id: AD_UNMAPPED, link: LINK }));
    for (const id of ["2101", "2102"])
      expect(await matchOf(id)).toMatchObject({
        state: "conflict", reason: "wrong_account", level: "none", ad_meta_id: null, adset_meta_id: null, campaign_meta_id: null, ad_account_meta_id: null, creative_meta_id: null,
      });
    // nothing of the other brand was written into this brand's rows
    expect((await db()`select count(*)::int as n from pos_order_matches where brand_id = ${brand} and (ad_account_meta_id = ${OTHER_BRAND_ACCT} or campaign_meta_id = '120210000000000202')`)[0].n).toBe(0);
    // the owner cannot assign it either
    const oid = await orderId("2101");
    await expect(sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_OTHER }, owner, NOW))).rejects.toBeInstanceOf(UserError);
  });

  it("a campaign id that disagrees with the ad's parents is a conflict", async () => {
    await ingest(order({ id: "2201", ad_id: AD_A, p_utm_campaign: CAMPAIGN_X, link: LINK }));
    await ingest(order({ id: "2202", ad_id: AD_A, p_utm_term: ADSET_B, link: LINK }));
    for (const id of ["2201", "2202"]) expect(await matchOf(id)).toMatchObject({ state: "conflict", reason: "hierarchy_mismatch", ad_meta_id: null });
    // agreeing parents, or a macro left unresolved in the campaign tag, do not block the match
    await ingest(order({ id: "2203", ad_id: AD_A, p_utm_campaign: CAMPAIGN_1, p_utm_term: ADSET_A, link: LINK }));
    await ingest(order({ id: "2204", ad_id: AD_A, p_utm_campaign: "{{campaign.id}}", link: LINK }));
    for (const id of ["2203", "2204"]) expect(await matchOf(id)).toMatchObject({ state: "matched", ad_meta_id: AD_A });
  });

  it("campaign or ad set only keeps that level", async () => {
    await ingest(order({ id: "2301", p_utm_campaign: CAMPAIGN_1, p_utm_term: ADSET_A, p_utm_content: "{{ad.id}}", link: LINK }));
    expect(await matchOf("2301")).toMatchObject({ state: "partial_level", level: "adset", adset_meta_id: ADSET_A, campaign_meta_id: CAMPAIGN_1, ad_meta_id: null, ad_account_meta_id: ACCT });
    await ingest(order({ id: "2302", p_utm_campaign: CAMPAIGN_1, link: LINK }));
    expect(await matchOf("2302")).toMatchObject({ state: "partial_level", level: "campaign", campaign_meta_id: CAMPAIGN_1, adset_meta_id: null });
    // an id no mirror knows earns no level; the rejected ad id is the reason
    await ingest(order({ id: "2303", p_utm_campaign: "120219999999999999", p_utm_content: "{{ad.id}}", link: LINK }));
    expect(await matchOf("2303")).toMatchObject({ state: "unattributed", reason: "unresolved_macro" });
    // another brand's campaign is not this brand's level
    await ingest(order({ id: "2304", p_utm_campaign: "120210000000000202", link: LINK }));
    expect(await matchOf("2304")).toMatchObject({ state: "unattributed", reason: "no_evidence" });
  });

  it("a marketplace order and a non-Meta source are non_meta, apart from unattributed", async () => {
    await ingest(order({ id: "2401", order_sources_name: "Shopee" }));
    await ingest(order({ id: "2402", p_utm_source: "google", link: LINK }));
    await ingest(order({ id: "2403", p_utm_source: "facebook", link: LINK }));
    await ingest(order({ id: "2404", p_utm_source: "IG", link: LINK }));
    expect(await matchOf("2401")).toMatchObject({ state: "non_meta", level: "non_meta" });
    expect(await matchOf("2402")).toMatchObject({ state: "non_meta", level: "non_meta" });
    expect(await matchOf("2403")).toMatchObject({ state: "unattributed", reason: "no_evidence" });
    expect(await matchOf("2404")).toMatchObject({ state: "unattributed", reason: "no_evidence" });
  });

  it("a return order is not a purchase", async () => {
    await ingest(order({ id: "2501", order_returned_ids: ["1001"], ad_id: AD_A, link: LINK }));
    expect(await matchOf("2501")).toMatchObject({ state: "not_a_purchase", level: "none", ad_meta_id: null });
    // the original keeps its credit
    expect(await matchOf("1001")).toMatchObject({ state: "matched", ad_meta_id: AD_A });
  });

  it("an order whose brand is not settled earns nothing", async () => {
    const c = (await seedPosConnection(brand, { shopId: SHOP_RULES, accounts: [ACCT] })).id;
    await db()`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id) values (${brand}, ${c}, 'page_id', 'MARKER_PAGE', ${brand})`;
    await sys((tx) => setRouteState(tx, c, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW));
    await ingest(order({ id: "2601", shop_id: SHOP_RULES, ad_id: AD_A, link: LINK }), { cid: c });
    expect(await matchOf("2601", c)).toMatchObject({ state: "needs_brand", level: "none", ad_meta_id: null });
  });

  it("a rule version bump adds an attempt and keeps the old row", async () => {
    expect(await rematch("1002", { ruleVersion: 2 })).toEqual({ changed: false, inserted: true, state: "matched" });
    const rows = await matchRows("1002");
    expect(rows.map((r) => [r.rule_version, r.is_current, r.ad_meta_id])).toEqual([[1, false, AD_B], [2, true, AD_B]]);
    expect(await rematch("1002", { ruleVersion: 2 })).toEqual({ changed: false, inserted: false, state: "matched" });
    expect(await matchRows("1002")).toHaveLength(2);
    // nothing new under the version already in force
    expect(await rematch("1001")).toEqual({ changed: false, inserted: false, state: "matched" });
  });

  it("a 17-digit ad id reaches the match row exactly", async () => {
    await seedAd(brand, ACCT, { ad: BIG_ID, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Big id (test)" });
    await seedSpend(brand, ACCT, BIG_ID, "2026-12-01", 10_000n);
    const text = JSON.stringify(order({ id: "2701", link: LINK, ad_id: "__BIG__" })).replace('"__BIG__"', BIG_ID);
    expect(text).toContain(`"ad_id":${BIG_ID}`);
    await ingest(parseLossless(text) as RawOrder);
    expect(await matchOf("2701")).toMatchObject({ state: "matched", ad_meta_id: "12345678901234567" });
  });

  it("a rejected id is stored under one of three reasons", async () => {
    const cases: Array<[string, string, string]> = [
      ["2801", "0", "invalid_format"], ["2802", `video_${AD_A}`, "invalid_format"], ["2803", "1".repeat(21), "invalid_format"],
      ["2804", "", "no_evidence"], ["2805", "{{ad.id}}", "unresolved_macro"],
    ];
    for (const [id, adId, reason] of cases) {
      await ingest(order({ id, ad_id: adId, link: LINK }));
      expect(await matchOf(id)).toMatchObject({ state: "unattributed", reason });
    }
    expect(evidenceIds({ adId: "0", utmContent: `video_${AD_A}` }, ["ad_id", "p_utm_content"]).rejected).toEqual([{ field: "ad_id", reason: "zero" }, { field: "p_utm_content", reason: "embedded" }]);
    expect(evidenceIds({ adId: "1".repeat(21), utmContent: null }, ["ad_id"]).rejected).toEqual([{ field: "ad_id", reason: "too_long" }]);
  });

  it("RD addition 1: a hand-made ad in Ads Manager earns credit and nothing is written", async () => {
    await seedAd(brand, ACCT, { ad: AD_HAND, adset: ADSET_HAND, campaign: CAMPAIGN_HAND, name: "Hand-made (test)", management: "monitor_only" });
    await seedSpend(brand, ACCT, AD_HAND, "2026-12-01", 30_000n);
    const mirror = () => db()<Record<string, unknown>[]>`select * from meta_objects where meta_id = any(${[AD_HAND, ADSET_HAND, CAMPAIGN_HAND]}) order by level`;
    const before = comparable(await mirror());
    const counting = countingFactory();
    await ingest(order({ id: "2901", ad_id: AD_HAND, p_utm_content: AD_HAND, link: LINK }), { factory: counting.factory });
    expect(await matchOf("2901")).toMatchObject({ state: "matched", ad_meta_id: AD_HAND, adset_meta_id: ADSET_HAND, campaign_meta_id: CAMPAIGN_HAND });
    expect(comparable(await mirror())).toBe(before);
    expect(counting.writes).toEqual([]);
    expect((await db()`select count(*)::int as n from jobs where is_write`)[0].n).toBe(0);
  });

  it("one sale reported twice is linked, not counted twice", async () => {
    await ingest(order({ id: "3001", display_id: "MARKER-REF-3001", ad_id: AD_A, link: LINK }));
    await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency)
      values (${brand}, 'csv', 'MARKER-REF-3001', 'purchase', ${D("2026-12-01T05:00:00Z")}, 129900, 'PHP'),
             (${brand}, 'csv', 'MARKER-REF-NOPE', 'purchase', ${D("2026-12-01T05:00:00Z")}, 129900, 'PHP')`;
    // another brand's event with the same reference is never linked to this brand's order
    await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at) values (${ids.brands.shop}, 'csv', 'MARKER-REF-3001', 'purchase', ${D("2026-12-01T05:00:00Z")})`;
    const crm = async () => comparable(await db()<Record<string, unknown>[]>`select * from crm_events order by brand_id, external_id`);
    const before = await crm();
    expect(await sys((tx) => linkCrm(tx, brand))).toBe(1);
    expect(await sys((tx) => linkCrm(tx, brand))).toBe(0);
    expect(await sys((tx) => crmOverlap(tx, brand))).toBe(1);
    expect(await sys((tx) => linkCrm(tx, ids.brands.shop))).toBe(0);
    expect(await crm()).toBe(before);
    expect(await db()`select x.source, x.external_id, o.order_external_id from pos_order_xref x join pos_orders o on o.id = x.order_id where x.brand_id = ${brand}`)
      .toEqual([{ source: "crm", external_id: "MARKER-REF-3001", order_external_id: "3001" }]);
  });

  it("the attr_rematch job re-matches one order and enqueues nothing", async () => {
    const oid = await orderId("1001");
    const job = (payload: Record<string, unknown>, brandId: string | null): JobRow =>
      ({ id: "00000000-0000-4000-8000-000000000009", tenant_id: null, brand_id: brandId, kind: "attr_rematch", lane: "internal", payload, idempotency_key: "t", status: "running", is_write: false, attempts: 0, max_attempts: 3 }) as JobRow;
    const [{ n: jobsBefore }] = await db()<{ n: number }[]>`select count(*)::int as n from jobs`;
    expect(await HANDLERS.attr_rematch(job({ orderId: oid }, brand))).toEqual({ changed: false, inserted: false, state: "matched" });
    expect(await HANDLERS.attr_rematch(job({}, null))).toEqual({ skipped: "off" });
    expect(await HANDLERS.attr_rematch(job({ orderId: oid }, ids.brands.shop))).toEqual({ skipped: "off" });
    expect(await HANDLERS.attr_rematch(job({ orderId: "not-a-uuid" }, brand))).toEqual({ skipped: "no order" });
    expect((await db()<{ n: number }[]>`select count(*)::int as n from jobs`)[0].n).toBe(jobsBefore);
  });

  it("the diagnostic can read an order as if its route were provisional", async () => {
    const c = (await seedPosConnection(brand, { shopId: "900205", accounts: [ACCT] })).id;
    await ingest(order({ id: "3101", shop_id: "900205", ad_id: AD_A, link: LINK }), { cid: c });
    expect(await matchOf("3101", c)).toMatchObject({ state: "route_disabled" });
    const oid = await orderId("3101", c);
    expect(await sys((tx) => decideMatch(tx, oid, { treatRouteAs: "provisional" }))).toMatchObject({ state: "matched", level: "ad", adMetaId: AD_A, provisional: true, method: "native_ad_id", candidates: [AD_A] });
    // reading it wrote nothing
    expect((await matchRows("3101", c)).map((r) => r.state)).toEqual(["route_disabled"]);
  });

  it("fix 5: a Meta id never starts with a zero", async () => {
    await ingest(order({ id: "3401", ad_id: `0${AD_A.slice(1)}`, link: LINK }));
    expect(await matchOf("3401")).toMatchObject({ state: "unattributed", reason: "invalid_format" });
  });

  it("fix 6: an ad id that changes between snapshots is a conflict", async () => {
    await ingest(order({ id: "3501", ad_id: AD_A, link: LINK, updated_at: "2026-12-01T05:00:00" }));
    expect(await matchOf("3501")).toMatchObject({ state: "matched", ad_meta_id: AD_A });
    await ingest(order({ id: "3501", ad_id: AD_B, link: LINK, updated_at: "2026-12-01T06:00:00" }));
    // the first value stays on the row; the second is in the evidence, and the two disagree
    expect((await db()`select ev_ad_id from pos_orders where connection_id = ${conn} and order_external_id = '3501'`)[0].ev_ad_id).toBe(AD_A);
    expect(await matchOf("3501")).toMatchObject({ state: "conflict", reason: "ids_disagree", ad_meta_id: null });
    expect((await decide("3501")).candidates).toEqual([AD_A, AD_B]);
  });

  it("fix 6: another brand's ad, campaign or spend in an account mapped to the shop earns nothing here", async () => {
    // the client brand's ad, ad set and campaign in act_demo_ph, the account this shop is mapped to
    await seedAd(ids.brands.client, ACCT, { ad: AD_XB, adset: ADSET_XB, campaign: CAMPAIGN_XB, name: "Other brand, same account (test)" });
    await seedSpend(ids.brands.client, ACCT, AD_XB, "2026-12-01", 10_000n);
    await ingest(order({ id: "3601", ad_id: AD_XB, link: LINK }));
    expect(await matchOf("3601")).toMatchObject({ state: "conflict", reason: "wrong_account", ad_meta_id: null, ad_account_meta_id: null });
    await ingest(order({ id: "3602", p_utm_campaign: CAMPAIGN_XB, link: LINK }));
    expect(await matchOf("3602")).toMatchObject({ state: "unattributed", reason: "no_evidence", campaign_meta_id: null });
    // this brand's ad whose only delivery row was stored under another brand: no delivery here
    await seedAd(brand, ACCT, { ad: AD_DLV, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Delivery elsewhere (test)" });
    await seedSpend(ids.brands.client, ACCT, AD_DLV, "2026-12-01", 10_000n);
    await ingest(order({ id: "3603", ad_id: AD_DLV, link: LINK }));
    expect(await matchOf("3603")).toMatchObject({ state: "conflict", reason: "ad_not_delivering" });
  });

  it("fix 7: an ad set outside the brand with this brand's campaign is a conflict, not campaign credit", async () => {
    await ingest(order({ id: "3701", p_utm_campaign: CAMPAIGN_1, p_utm_term: ADSET_XB, link: LINK }));
    expect(await matchOf("3701")).toMatchObject({ state: "conflict", reason: "hierarchy_mismatch", level: "none", campaign_meta_id: null });
    // an ad set no mirror knows yet, with this brand's campaign: retried after the next sync, not credited to the campaign
    await ingest(order({ id: "3702", p_utm_campaign: CAMPAIGN_1, p_utm_term: "120219999999999998", link: LINK }));
    expect(await matchOf("3702")).toMatchObject({ state: "unknown_ad", reason: "not_in_mirror", level: "none", campaign_meta_id: null });
  });

  it("M15 an ad or ad set known only in another tenant reads as not in Ads Pilot, never as a conflict", async () => {
    const AD_FOREIGN = "120210000000000411", ADSET_FOREIGN = "120210000000000412", CAMPAIGN_FOREIGN = "120210000000000413";
    const foreign = await sys(async (tx) => {
      const [t] = await tx<{ id: string }[]>`insert into tenants (name) values ('Other tenant (test)') returning id`;
      const [b] = await tx<{ id: string }[]>`insert into brands (tenant_id, name, slug) values (${t.id}, 'Other tenant brand (test)', 'other-tenant-brand-test') returning id`;
      return b.id;
    });
    await seedAd(foreign, "act_900000000000011", { ad: AD_FOREIGN, adset: ADSET_FOREIGN, campaign: CAMPAIGN_FOREIGN, name: "Other tenant (test)" });
    await ingest(order({ id: "3751", ad_id: AD_FOREIGN, link: LINK }));
    expect(await matchOf("3751")).toMatchObject({ state: "unknown_ad", reason: "not_in_mirror", level: "none", ad_meta_id: null });
    await ingest(order({ id: "3752", p_utm_campaign: CAMPAIGN_1, p_utm_term: ADSET_FOREIGN, link: LINK }));
    expect(await matchOf("3752")).toMatchObject({ state: "unknown_ad", reason: "not_in_mirror", level: "none", campaign_meta_id: null });
  });

  it("fix 3 (T9-R2): a post earns credit only when it is the brand's own", async () => {
    // a post the client brand's creative uses
    const [{ id: a }] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${ids.brands.client}, 'video', 'meta', 'Other post (test)', ${OTHER_BRAND_ACCT}) returning id`;
    await db()`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, is_multi_asset, object_story_id)
      values (${ids.brands.client}, ${OTHER_BRAND_ACCT}, '120210000000000908', ${a}, 'Other post creative (test)', false, ${POST_2})`;
    await ingest(order({ id: "3801", post_id: POST_2, link: LINK }));
    await ingest(order({ id: "3802", post_id: POST_3, link: LINK }));
    for (const id of ["3801", "3802"]) expect(await matchOf(id)).toMatchObject({ state: "unattributed", reason: "no_evidence", level: "none", post_id: null });
    // the brand's own post still earns post credit
    expect(await matchOf("1502")).toMatchObject({ state: "post_only", post_id: POST_1 });
  });

  it("fix round 2 (T9-R6): an outage day never downloaded is not proof the ad stopped", async () => {
    await seedAd(brand, ACCT, { ad: AD_OUT, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Outage (test)" });
    // placed inside the 10-day outage, too old for any sync to fetch again: nothing can confirm or deny delivery
    await ingest(order({ id: "4201", ad_id: AD_OUT, link: LINK, inserted_at: "2026-09-29T04:00:00", updated_at: "2026-09-29T04:00:00" }));
    expect(await matchOf("4201")).toMatchObject({ state: "unknown_ad", reason: "delivery_unknown", level: "none", ad_meta_id: null });
    // its window starts before the downloaded history, whose goal (180 days) is still being filled: wait, do not judge
    await ingest(order({ id: "4202", ad_id: AD_OUT, link: LINK, inserted_at: "2026-09-10T04:00:00", updated_at: "2026-09-10T04:00:00" }));
    expect(await matchOf("4202")).toMatchObject({ state: "unknown_ad", reason: "insights_not_synced" });
    // a window wholly downloaded with no delivery is final
    await ingest(order({ id: "4203", ad_id: AD_OUT, link: LINK, inserted_at: "2026-11-20T04:00:00", updated_at: "2026-11-20T04:00:00" }));
    expect(await matchOf("4203")).toMatchObject({ state: "conflict", reason: "ad_not_delivering" });
  });

  it("fix round 2 (T9-R6): a row written during the order's day is not final, and empty numbers are unknown", async () => {
    await seedAd(brand, ACCT, { ad: AD_DAY, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Same day (test)" });
    // the ad's only row for 8 December was written that afternoon (Manila), before the day ended
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, fetched_at)
      values (${brand}, ${ACCT}, 'ad', ${AD_DAY}, '2026-12-08', 'PHP', 0, 0, ${D("2026-12-08T06:00:00Z")})`;
    await ingest(order({ id: "4301", ad_id: AD_DAY, link: LINK, inserted_at: "2026-12-08T04:00:00", updated_at: "2026-12-08T04:00:00" }));
    expect(await matchOf("4301")).toMatchObject({ state: "unknown_ad", reason: "insights_not_synced" });

    await seedAd(brand, ACCT, { ad: AD_NULL, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Empty numbers (test)" });
    // Meta left out both numbers for 25 November (stored as NULL): not "no delivery"; too old to fetch again
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions)
      values (${brand}, ${ACCT}, 'ad', ${AD_NULL}, '2026-11-25', 'PHP', null, null)`;
    await ingest(order({ id: "4302", ad_id: AD_NULL, link: LINK, inserted_at: "2026-11-25T04:00:00", updated_at: "2026-11-25T04:00:00" }));
    expect(await matchOf("4302")).toMatchObject({ state: "unknown_ad", reason: "delivery_unknown" });
    // spend without an impression count is delivery
    await db()`update insights_daily set spend_minor = 500 where ad_account_meta_id = ${ACCT} and level = 'ad' and object_meta_id = ${AD_NULL}`;
    expect(await rematch("4302")).toMatchObject({ changed: true, state: "matched" });
  });

  it("fix round 2 (T9-R6): a day ends at the account's own midnight, across a DST change", () => {
    expect(accountDayEnd("Asia/Manila", "2026-12-01").toISOString()).toBe("2026-12-01T16:00:00.000Z");
    // Santiago leaves summer time at 00:00 on 5 April 2026 (clocks go back to 23:00): 4 April lasts 25 hours
    expect(accountDayEnd("America/Santiago", "2026-04-04").toISOString()).toBe("2026-04-05T04:00:00.000Z");
    expect(accountDayEnd("America/New_York", "2026-03-08").toISOString()).toBe("2026-03-09T04:00:00.000Z");
  });

  it("fix round 2 (T9-R6): the reconcile retries what may still change and never what cannot", async () => {
    const PROVEN = { listDetailAgree: true, idField: "id" };
    const c = (await seedPosConnection(brand, { shopId: SHOP_RQ, accounts: [ACCT], watermarkAt: new Date(NOW.getTime() - 6 * 3_600_000), contract: PROVEN })).id;
    await sys((tx) => setRouteState(tx, c, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW));
    await seedAd(brand, ACCT, { ad: AD_RQ, adset: ADSET_X, campaign: CAMPAIGN_X, name: "Re-queue (test)" });
    const put = (id: string, day: string, ad = AD_RQ) => ingest(order({ id, shop_id: SHOP_RQ, ad_id: ad, link: LINK, inserted_at: `${day}T04:00:00`, updated_at: `${day}T04:00:00` }), { cid: c });
    await put("4401", "2026-09-29"); // inside the outage: terminal
    await put("4402", "2026-12-04"); // every day downloaded, inside the 7-day re-fetch window: final for now
    await put("4403", "2026-12-10"); // today: waiting for Meta's numbers
    await put("4404", "2026-11-20"); // every day downloaded, older than the re-fetch window: final
    await put("4405", "2026-12-04", AD_NEW_RQ); // an ad not in Ads Pilot yet
    expect((await matchOf("4401", c)).reason).toBe("delivery_unknown");
    expect(await matchOf("4402", c)).toMatchObject({ state: "conflict", reason: "ad_not_delivering" });
    expect((await matchOf("4403", c)).reason).toBe("insights_not_synced");
    expect(await matchOf("4404", c)).toMatchObject({ state: "conflict", reason: "ad_not_delivering" });
    expect((await matchOf("4405", c)).reason).toBe("not_in_mirror");

    await runReconcile(c, await appNow(db()));
    expect(await reconcileJobs("4401", c)).toBe(0);
    expect(await reconcileJobs("4402", c)).toBe(1);
    expect(await reconcileJobs("4403", c)).toBe(1);
    expect(await reconcileJobs("4404", c)).toBe(0);
    expect(await reconcileJobs("4405", c)).toBe(1);

    // the next sync writes the ad's numbers for 4 December: the queued retry credits it
    await seedSpend(brand, ACCT, AD_RQ, "2026-12-04", 20_000n);
    await drain(undefined, 20, ["attr_rematch"]);
    expect(await matchOf("4402", c)).toMatchObject({ state: "matched", ad_meta_id: AD_RQ });
    expect((await matchOf("4401", c)).reason).toBe("delivery_unknown");
  });

  it("fix 1: an order that cannot earn credit cannot be corrected", async () => {
    for (const [id, cid] of [["2501", conn], ["3101", null], ["2601", null]] as const) {
      const [{ id: oid }] = await db()<{ id: string }[]>`select id from pos_orders where order_external_id = ${id} and (${cid}::uuid is null or connection_id = ${cid})`;
      await expect(sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_A }, owner, NOW))).rejects.toThrow(new UserError("This order cannot be matched to an ad."));
      await expect(sys((tx) => correctMatch(tx, brand, oid, "unattributed", owner, NOW))).rejects.toThrow(new UserError("This order cannot be matched to an ad."));
    }
  });

  it("fix 1: a correction does not survive the order moving to another brand", async () => {
    const c = (await seedPosConnection(brand, { shopId: SHOP_MOVE, accounts: [ACCT] })).id;
    await sys((tx) => setRouteState(tx, c, brand, "form", "verified", ["ad_id", "p_utm_content"], `user:${owner.id}`, NOW));
    // first rule wins: the tag sends the order to the client brand, else the page keeps it here
    await db()`insert into pos_brand_rules (brand_id, connection_id, match_field, match_value, target_brand_id, created_at) values
      (${brand}, ${c}, 'tag', 'MARKER_MOVE', ${ids.brands.client}, ${D("2026-11-01T00:00:00Z")}),
      (${brand}, ${c}, 'page_id', 'MARKER_PAGE', ${brand}, ${D("2026-11-02T00:00:00Z")})`;
    await ingest(order({ id: "4001", shop_id: SHOP_MOVE, page_id: "MARKER_PAGE", ad_id: AD_A, p_utm_content: AD_B, link: LINK, updated_at: "2026-12-01T05:00:00" }), { cid: c });
    expect(await matchOf("4001", c)).toMatchObject({ state: "conflict", reason: "ids_disagree" });
    const oid = await orderId("4001", c);
    await sys((tx) => correctMatch(tx, brand, oid, { adMetaId: AD_B }, owner, NOW));
    expect(await matchOf("4001", c)).toMatchObject({ state: "matched", ad_meta_id: AD_B, ad_account_meta_id: ACCT, method: "owner_correction" });
    // while nothing changes, the correction stands
    expect(await rematch("4001", undefined, c)).toEqual({ changed: false, inserted: false, state: "matched" });

    await ingest(order({ id: "4001", shop_id: SHOP_MOVE, page_id: "MARKER_PAGE", tags: ["MARKER_MOVE"], link: LINK, updated_at: "2026-12-01T06:00:00" }), { cid: c });
    expect((await db()`select brand_id from pos_orders where id = ${oid}`)[0].brand_id).toBe(ids.brands.client);
    await rematch("4001", undefined, c);
    const cur = await matchOf("4001", c);
    expect(cur).toMatchObject({ brand_id: ids.brands.client, state: "conflict", reason: "ids_disagree", method: null, decided_by: "system" });
    for (const k of ["ad_account_meta_id", "campaign_meta_id", "adset_meta_id", "ad_meta_id", "creative_meta_id", "asset_id", "audience_key"]) expect(cur[k]).toBeNull();
    // the owner's earlier choice stays in the trail, no longer current
    expect((await matchRows("4001", c)).filter((r) => r.method === "owner_correction").map((r) => r.is_current)).toEqual([false]);
  });

  it("fix 2 (T9-R4): a correction reads only the brand the owner's role was computed for", async () => {
    await ingest(order({ id: "4101", ad_id: AD_A, p_utm_content: AD_B, link: LINK }));
    const oid = await orderId("4101");
    const notFound = new UserError("That order is not in the ledger.");
    await expect(sys((tx) => correctMatch(tx, ids.brands.shop, oid, { adMetaId: AD_B }, owner, NOW))).rejects.toThrow(notFound);
    await expect(withBrandScope([ids.brands.shop], (tx) => correctMatch(tx, ids.brands.shop, oid, { adMetaId: AD_B }, owner, NOW))).rejects.toThrow(notFound);
    expect(await matchOf("4101")).toMatchObject({ state: "conflict" });
    await withBrandScope([brand], (tx) => correctMatch(tx, brand, oid, { adMetaId: AD_B }, owner, NOW));
    expect(await matchOf("4101")).toMatchObject({ state: "matched", ad_meta_id: AD_B, adset_meta_id: ADSET_B, method: "owner_correction" });
  });
});
