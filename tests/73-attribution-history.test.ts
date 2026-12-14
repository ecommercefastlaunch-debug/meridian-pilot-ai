import { beforeAll, describe, expect, it, vi } from "vitest";
import { db, DemoAdapter, drain, freshDemo, sys } from "./helpers";
import { countingFactory, handEdit, setNow } from "./cycle-helpers";
import { ADSET_A, ADSET_B, AD_A, AD_B, CAMPAIGN_1, enableAttribution, seedAd, without0019 } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import type { CreativeInfo } from "@/meta/types";
import { hashObject, stableStringify } from "@/lib/crypto";
import { syncStructure } from "@/domain/sync";
import { startLibrarySync, storeCreatives } from "@/library/sync";
import { AUDIENCE_NORMALISER_VERSION, audienceAt, audienceOf, creativeAt, knownAd, recordAudience, snapshotHistory } from "@/attribution/history";
import { toCreativeInfo } from "@/meta/graph-adapter";
import { auditTags, runTagAudit, TAG_LABEL, type TagState } from "@/attribution/tag-audit";
import { HANDLERS } from "@/jobs/handlers";
import type { JobRow } from "@/jobs/queue";

/**
 * Task 4 of the sales attribution plan: which creative each ad showed and which audience each ad set targeted, dated, and a
 * read-only audit of each ad's tracking tags. Built only from what the existing syncs already read: no new Meta call, and
 * nothing is ever written to Meta (R5). Every id and value here is synthetic.
 */

// the audience hook can be made to fail (vi.mock is hoisted, so the switch is too)
const hook = vi.hoisted(() => ({ fail: false }));
vi.mock("@/attribution/history", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/attribution/history")>();
  return {
    ...real,
    recordAudience: async (...args: Parameters<typeof real.recordAudience>) => {
      // a failing statement on the handle it was given: outside a savepoint this would abort the sync's own transaction
      if (hook.fail) await args[0]`select * from attr_no_such_table_for_test`;
      return real.recordAudience(...args);
    },
  };
});

const ACCT = "act_demo_ph";
const OTHER_ACCT = "act_900000000000001", RACE_ACCT = "act_900000000000002", CHANGE_ACCT = "act_900000000000003";
const CR_1 = "120210000000000901", CR_2 = "120210000000000902", CR_3 = "120210000000000907", CR_VIDEO = "120210000000000903", CR_TAGGED_NAME = "Tagged creative (test)";
const AD_LEGACY = "demo_ad_legacy";
const AD_POST = "120210000000000044", AD_VIDEO = "120210000000000055", AD_RACE = "120210000000000066", AD_CHANGE = "120210000000000077";
const ADSET_RACE = "120210000000000103", ADSET_INT = "120210000000000111", ADSET_BROAD = "120210000000000112";
const LIB_KINDS = ["library_sync", "library_history", "library_thumbs", "media_download"];
const D = (iso: string) => new Date(iso);
let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };

/** A row as comparable text: bigints and times made plain. */
const comparable = (r: Record<string, unknown> | undefined) =>
  stableStringify(Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, typeof v === "bigint" ? `${v}n` : v instanceof Date ? v.toISOString() : v])));

/** An object in the simulated Meta account, as if someone made it in Ads Manager. */
const putDemo = (o: Record<string, unknown> & { id: string; level: string }) =>
  db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${ACCT}, ${o.level}, ${o.id}, ${db().json({ account: ACCT, ...o } as never)})
    on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;

const audienceRows = (adset: string) => db()<{ audience_key: string; audience_kind: string; summary: Record<string, unknown>; valid_to: Date | null }[]>`
  select audience_key, audience_kind, summary, valid_to from attr_adset_audience_history where ad_account_meta_id = ${ACCT} and adset_meta_id = ${adset} order by valid_from`;
const mirrorState = () => db()<{ meta_id: string; state_hash: string | null; local_version: number }[]>`
  select meta_id, state_hash, local_version from meta_objects where brand_id = ${brand} order by meta_id`;

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
});

describe("sales attribution: creative and audience history", () => {
  it("history starts from Meta's own updated time", async () => {
    // a brand of its own, so the counts are this ad's alone
    const b = ids.brands.client;
    const { assetId } = await seedAd(b, OTHER_ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Hand-made (test)", creative: CR_1 });
    await db()`update meta_objects set meta_updated_time = ${D("2026-11-20T00:00:00Z")} where ad_account_meta_id = ${OTHER_ACCT} and meta_id = ${AD_A}`;

    expect(await sys((tx) => snapshotHistory(tx, b, D("2026-12-01T00:00:00Z")))).toEqual({ opened: 1, closed: 0 });
    const rows = await db()<{ valid_from: Date; valid_from_basis: string; valid_to: Date | null; creative_meta_id: string }[]>`
      select valid_from, valid_from_basis, valid_to, creative_meta_id from attr_ad_creative_history where ad_account_meta_id = ${OTHER_ACCT} and ad_meta_id = ${AD_A}`;
    expect(rows).toEqual([{ valid_from: D("2026-11-20T00:00:00Z"), valid_from_basis: "unchanged_since", valid_to: null, creative_meta_id: CR_1 }]);

    expect(await sys((tx) => creativeAt(tx, b, OTHER_ACCT, AD_A, D("2026-11-25T00:00:00Z")))).toEqual({ creativeMetaId: CR_1, assetId, objectStoryId: null, basis: "unchanged_since" });
    expect(await sys((tx) => creativeAt(tx, b, OTHER_ACCT, AD_A, D("2026-11-10T00:00:00Z")))).toEqual({ creativeMetaId: null, assetId: null, objectStoryId: null, basis: "not_recorded" });
    // another brand never sees it
    expect(await sys((tx) => creativeAt(tx, brand, OTHER_ACCT, AD_A, D("2026-11-25T00:00:00Z")))).toMatchObject({ creativeMetaId: null, basis: "not_recorded" });

    // the known-ad lookup: the mirror first, any brand (the caller compares brands)
    expect(await sys((tx) => knownAd(tx, AD_A))).toEqual({ brandId: b, adAccountMetaId: OTHER_ACCT, adsetMetaId: ADSET_A, campaignMetaId: CAMPAIGN_1, name: "Hand-made (test)", management: "monitor_only" });
    // an ad known only from the library (insights only): no parents, no name
    await db()`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id, insights_only) values (${b}, ${OTHER_ACCT}, ${AD_B}, ${assetId}, true)`;
    expect(await sys((tx) => knownAd(tx, AD_B))).toEqual({ brandId: b, adAccountMetaId: OTHER_ACCT, adsetMetaId: null, campaignMetaId: null, name: null, management: null });
    expect(await sys((tx) => knownAd(tx, "120210000000009999"))).toBeNull();
  });

  it("a creative change closes the old row and opens a new one", async () => {
    // the hand-made legacy ad in the simulated account (made on the first read) gets its first creative, and the mirror reads it
    await syncStructure(brand, ACCT);
    expect(await sys((tx) => snapshotHistory(tx, brand, D("2026-11-29T00:00:00Z")))).toEqual({ opened: 0, closed: 0 }); // no creative known yet: nothing to date
    await handEdit(ACCT, AD_LEGACY, D("2026-11-30T00:00:00Z"), { creative_id: CR_1 });
    await syncStructure(brand, ACCT);
    expect(await sys((tx) => snapshotHistory(tx, brand, D("2026-12-01T00:00:00Z")))).toEqual({ opened: 1, closed: 0 });

    // someone changes the ad's creative in Ads Manager; the next sync sees it on Dec 2
    await handEdit(ACCT, AD_LEGACY, D("2026-12-02T00:00:00Z"), { creative_id: CR_2 });
    await syncStructure(brand, ACCT);
    expect(await sys((tx) => snapshotHistory(tx, brand, D("2026-12-02T00:00:00Z")))).toEqual({ opened: 1, closed: 1 });

    expect(await sys((tx) => creativeAt(tx, brand, ACCT, AD_LEGACY, D("2026-12-01T12:00:00Z")))).toMatchObject({ creativeMetaId: CR_1 });
    expect(await sys((tx) => creativeAt(tx, brand, ACCT, AD_LEGACY, D("2026-12-03T00:00:00Z")))).toMatchObject({ creativeMetaId: CR_2, basis: "history" });
    // nothing changed since: a second run adds nothing
    expect(await sys((tx) => snapshotHistory(tx, brand, D("2026-12-03T00:00:00Z")))).toEqual({ opened: 0, closed: 0 });
    const [{ open }] = await db()<{ open: number }[]>`select count(*)::int as open from attr_ad_creative_history where ad_meta_id = ${AD_LEGACY} and valid_to is null`;
    expect(open).toBe(1);
  });

  it("a change is dated from Meta's own updated time when it falls inside the open row (T4-R4)", async () => {
    const b = ids.brands.client;
    await seedAd(b, CHANGE_ACCT, { ad: AD_CHANGE, adset: "120210000000000104", campaign: "120210000000000003", name: "Change (test)", creative: CR_1 });
    const edit = (creative: string, updated: string) =>
      db()`update meta_objects set creative_meta_id = ${creative}, meta_updated_time = ${D(updated)} where ad_account_meta_id = ${CHANGE_ACCT} and meta_id = ${AD_CHANGE}`;
    const rows = () => db()<{ creative_meta_id: string; valid_from: Date; valid_to: Date | null; valid_from_basis: string }[]>`
      select creative_meta_id, valid_from, valid_to, valid_from_basis from attr_ad_creative_history where ad_account_meta_id = ${CHANGE_ACCT} and ad_meta_id = ${AD_CHANGE} order by valid_from`;
    await edit(CR_1, "2026-11-01T00:00:00Z");
    expect(await sys((tx) => snapshotHistory(tx, b, D("2026-12-10T00:00:00Z")))).toEqual({ opened: 1, closed: 0 });

    // changed in Ads Manager at 19:00; the snapshot sees it 5 hours later: an order at 22:00 is the NEW creative's
    await edit(CR_2, "2026-12-10T19:00:00Z");
    expect(await sys((tx) => snapshotHistory(tx, b, D("2026-12-11T00:00:00Z")))).toEqual({ opened: 1, closed: 1 });
    expect(await sys((tx) => creativeAt(tx, b, CHANGE_ACCT, AD_CHANGE, D("2026-12-10T22:00:00Z")))).toMatchObject({ creativeMetaId: CR_2, basis: "unchanged_since" });
    expect(await sys((tx) => creativeAt(tx, b, CHANGE_ACCT, AD_CHANGE, D("2026-12-10T18:00:00Z")))).toMatchObject({ creativeMetaId: CR_1 });

    // an updated time later than now: dated from now
    await edit(CR_3, "2026-12-13T00:00:00Z");
    expect(await sys((tx) => snapshotHistory(tx, b, D("2026-12-12T00:00:00Z")))).toEqual({ opened: 1, closed: 1 });
    // an updated time before the open row starts: dated from now
    await edit(CR_1, "2026-12-11T12:00:00Z");
    expect(await sys((tx) => snapshotHistory(tx, b, D("2026-12-14T00:00:00Z")))).toEqual({ opened: 1, closed: 1 });
    expect((await rows()).map((r) => [r.creative_meta_id, r.valid_from.toISOString(), r.valid_to?.toISOString() ?? null, r.valid_from_basis])).toEqual([
      [CR_1, "2026-11-01T00:00:00.000Z", "2026-12-10T19:00:00.000Z", "unchanged_since"],
      [CR_2, "2026-12-10T19:00:00.000Z", "2026-12-12T00:00:00.000Z", "unchanged_since"],
      [CR_3, "2026-12-12T00:00:00.000Z", "2026-12-14T00:00:00.000Z", "first_seen"],
      [CR_1, "2026-12-14T00:00:00.000Z", null, "first_seen"],
    ]);

    // the same rule for an ad set's audience
    const adset = "120210000000000105";
    const t = (age: number) => ({ geo_locations: { countries: ["PH"] }, age_min: age, age_max: 55 });
    const rec = (age: number, updated: string, now: string) => sys((tx) => recordAudience(tx, b, CHANGE_ACCT, adset, t(age), D(updated), D(now)));
    await rec(21, "2026-11-01T00:00:00Z", "2026-12-10T00:00:00Z");
    await rec(30, "2026-12-10T19:00:00Z", "2026-12-11T00:00:00Z");
    expect(await sys((tx) => audienceAt(tx, b, CHANGE_ACCT, adset, D("2026-12-10T22:00:00Z")))).toEqual({ audienceKey: audienceOf(t(30)).key, audienceKind: "broad" });
    expect(await sys((tx) => audienceAt(tx, b, CHANGE_ACCT, adset, D("2026-12-10T18:00:00Z")))).toEqual({ audienceKey: audienceOf(t(21)).key, audienceKind: "broad" });
    await rec(35, "2026-12-13T00:00:00Z", "2026-12-12T00:00:00Z"); // later than now
    await rec(40, "2026-12-11T12:00:00Z", "2026-12-14T00:00:00Z"); // before the open row starts
    const aud = await db()<{ valid_from: Date; valid_to: Date | null }[]>`
      select valid_from, valid_to from attr_adset_audience_history where ad_account_meta_id = ${CHANGE_ACCT} and adset_meta_id = ${adset} order by valid_from`;
    expect(aud.map((r) => [r.valid_from.toISOString(), r.valid_to?.toISOString() ?? null])).toEqual([
      ["2026-11-01T00:00:00.000Z", "2026-12-10T19:00:00.000Z"],
      ["2026-12-10T19:00:00.000Z", "2026-12-12T00:00:00.000Z"],
      ["2026-12-12T00:00:00.000Z", "2026-12-14T00:00:00.000Z"],
      ["2026-12-14T00:00:00.000Z", null],
    ]);
  });

  it("two snapshot runs at once leave one open row", async () => {
    await seedAd(brand, RACE_ACCT, { ad: AD_RACE, adset: ADSET_RACE, campaign: "120210000000000002", name: "Race (test)", creative: CR_2 });
    const now = D("2026-12-04T00:00:00Z");
    const runs = await Promise.all([sys((tx) => snapshotHistory(tx, brand, now)), sys((tx) => snapshotHistory(tx, brand, now))]);
    expect(runs.reduce((n, r) => n + r.opened, 0)).toBe(1);
    const [{ open }] = await db()<{ open: number }[]>`select count(*)::int as open from attr_ad_creative_history where ad_meta_id = ${AD_RACE} and valid_to is null`;
    expect(open).toBe(1);
  });

  it("a hand-made ad set's audience is recorded when the switch is on, and only then", async () => {
    await putDemo({ id: ADSET_INT, level: "adset", name: "Interests (test)", campaign_id: "demo_campaign_legacy", status: "ACTIVE", daily_budget: "50000", optimization_goal: "OFFSITE_CONVERSIONS",
      targeting: { geo_locations: { countries: ["PH"] }, age_min: 21, age_max: 55, flexible_spec: [{ interests: [{ id: "6003000000001", name: "MARKER_INTEREST_NAME" }] }] },
      updated_time: "2026-11-15T00:00:00Z" });
    await putDemo({ id: ADSET_BROAD, level: "adset", name: "Broad (test)", campaign_id: "demo_campaign_legacy", status: "ACTIVE", daily_budget: "50000", optimization_goal: "OFFSITE_CONVERSIONS",
      targeting: { geo_locations: { countries: ["PH"] }, age_min: 25, age_max: 45 }, updated_time: "2026-11-15T00:00:00Z" });

    await syncStructure(brand, ACCT);
    expect(await db()`select 1 from attr_adset_audience_history where brand_id = ${brand}`).toHaveLength(0);
    const off = await mirrorState();

    await enableAttribution(brand, owner.id);
    await syncStructure(brand, ACCT);
    const a = await audienceRows(ADSET_INT);
    const b = await audienceRows(ADSET_BROAD);
    expect(a.map((r) => r.audience_kind)).toEqual(["interest"]);
    expect(b.map((r) => r.audience_kind)).toEqual(["broad"]);
    expect(a[0].audience_key).not.toBe(b[0].audience_key);
    // ids only, never a name
    expect(JSON.stringify(a[0].summary)).toContain("6003000000001");
    expect(JSON.stringify(a[0].summary)).not.toContain("MARKER_INTEREST_NAME");
    // the mirror is exactly as a sync with the switch off leaves it
    expect(await mirrorState()).toEqual(off);

    // a second sync with the same targeting adds nothing; a changed audience closes the row and opens a new one
    await syncStructure(brand, ACCT);
    expect(await audienceRows(ADSET_INT)).toHaveLength(1);
    await handEdit(ACCT, ADSET_BROAD, D("2026-12-05T00:00:00Z"), { targeting: { geo_locations: { countries: ["PH"] }, age_min: 25, age_max: 45, custom_audiences: [{ id: "23850000000000001", name: "MARKER_AUDIENCE_NAME" }] } });
    await syncStructure(brand, ACCT);
    const b2 = await audienceRows(ADSET_BROAD);
    expect(b2.map((r) => [r.audience_kind, r.valid_to === null])).toEqual([["broad", false], ["custom", true]]);
    expect(await sys((tx) => audienceAt(tx, brand, ACCT, ADSET_BROAD, D("2026-12-06T00:00:00Z")))).toEqual({ audienceKey: b2[1].audience_key, audienceKind: "custom" });
    expect(await sys((tx) => audienceAt(tx, brand, ACCT, ADSET_BROAD, D("2026-11-01T00:00:00Z")))).toEqual({ audienceKey: null, audienceKind: null });
  });

  it("audience kinds come from the targeting alone, keyed without names or order", () => {
    const geo = { geo_locations: { countries: ["PH"] }, age_min: 21, age_max: 55 };
    expect(audienceOf(null)).toMatchObject({ kind: "unknown" });
    expect(audienceOf(geo).kind).toBe("broad");
    expect(audienceOf({ ...geo, flexible_spec: [{ interests: [{ id: "1", name: "A" }], behaviors: [{ id: "2", name: "B" }] }] }).kind).toBe("interest");
    expect(audienceOf({ ...geo, custom_audiences: [{ id: "3", name: "Buyers" }] }).kind).toBe("custom");
    expect(audienceOf({ ...geo, custom_audiences: [{ id: "4", name: "Lookalike (PH, 1%) - Buyers" }] }).kind).toBe("lookalike");
    expect(audienceOf({ ...geo, custom_audiences: [{ id: "3", name: "Buyers" }], flexible_spec: [{ interests: [{ id: "1", name: "A" }] }] }).kind).toBe("mixed");
    // excluding people does not narrow a broad audience into another kind
    expect(audienceOf({ ...geo, excluded_custom_audiences: [{ id: "3", name: "Buyers" }] }).kind).toBe("broad");
    // the same audience with other names, another order or other placements is the same key
    const k1 = audienceOf({ ...geo, flexible_spec: [{ interests: [{ id: "1", name: "A" }, { id: "2", name: "B" }] }], publisher_platforms: ["facebook"] }).key;
    const k2 = audienceOf({ age_max: 55, flexible_spec: [{ interests: [{ id: "2", name: "renamed" }, { id: "1", name: "A" }] }], age_min: 21, geo_locations: { countries: ["PH"] }, publisher_platforms: ["instagram"] }).key;
    expect(k1).toBe(k2);
    expect(audienceOf({ ...geo, age_min: 30 }).key).not.toBe(audienceOf(geo).key);
  });

  it("the audience key carries the normaliser's version", () => {
    const geo = { geo_locations: { countries: ["PH"] }, age_min: 21, age_max: 55 };
    const a = audienceOf(geo);
    expect(audienceOf({ ...geo }).key).toBe(a.key);
    expect(a.summary.v).toBe(AUDIENCE_NORMALISER_VERSION);
    expect(a.key).toBe(hashObject(a.summary));
    const { v: _v, ...unversioned } = a.summary;
    expect(a.key).not.toBe(hashObject(unversioned));
    expect(audienceOf(null).key).toBe(hashObject({ v: AUDIENCE_NORMALISER_VERSION, unknown: true }));
  });

  it("a failing audience hook never fails the sync", async () => {
    const stored = async () => (await db()<{ meta_updated_time: Date | null; last_synced_at: Date }[]>`select meta_updated_time, last_synced_at from meta_objects where meta_id = ${ADSET_INT}`)[0];
    const before = await stored();
    await handEdit(ACCT, ADSET_INT, D("2026-12-06T00:00:00Z"), { targeting: { geo_locations: { countries: ["PH"] }, age_min: 30, age_max: 55 } });
    const [{ updated }] = await db()<{ updated: string }[]>`select data->>'updated_time' as updated from demo_meta_state where meta_id = ${ADSET_INT} and kind = 'adset'`;
    hook.fail = true;
    try {
      await expect(syncStructure(brand, ACCT)).resolves.toMatchObject({ objects: expect.any(Number) });
    } finally {
      hook.fail = false;
    }
    // the page's own applySnapshot stands (the Dec 6 edit's updated time, synced on Dec 6); the audience history simply did not move
    const after = await stored();
    expect(after.meta_updated_time).toEqual(new Date(updated));
    expect(after.meta_updated_time).not.toEqual(before.meta_updated_time);
    expect(after.last_synced_at.getTime()).toBeGreaterThanOrEqual(D("2026-12-06T00:00:00Z").getTime());
    expect(after.last_synced_at.getTime()).toBeGreaterThan(before.last_synced_at.getTime());
    expect((await audienceRows(ADSET_INT)).map((r) => r.audience_kind)).toEqual(["interest"]);
  });
});

describe("sales attribution: tag audit (read only)", () => {
  it("tag states", () => {
    const link = "https://shop.example/p";
    const audit = (urlTags: string | null | undefined, linkUrl: string | null = link, adId = AD_A, others: string[] = [AD_B]) => auditTags({ urlTags, linkUrl, adId, otherAdIds: new Set(others) });
    const cases: Array<[string | null | undefined, string | null, TagState]> = [
      ["utm_source=facebook&utm_content={{ad.id}}", link, "ok"],
      ["utm_content=%7B%7Bad.id%7D%7D", link, "ok"],
      ["utm_campaign={{campaign.id}}", link, "partial"],
      ["utm_term={{adset.id}}&utm_campaign={{campaign.id}}", link, "partial"],
      ["utm_content=video1", link, "hardcoded"],
      [`utm_content=${AD_B}`, link, "stale"],
      ["utm_content={{ad.id}}", "https://shop.example/p?utm_content=x", "collision"],
      ["", link, "missing"],
      [null, link, "missing"],
      [undefined, link, "unverifiable"],
      ["utm_content={{ad.id}}", null, "unverifiable"],
    ];
    for (const [tags, l, state] of cases) expect([tags, l, audit(tags, l).state]).toEqual([tags, l, state]);
    expect(audit("utm_content={{ad.id}}&utm_term={{adset.id}}&utm_campaign={{campaign.id}}")).toEqual({ state: "ok", hasAdMacro: true, hasAdsetMacro: true, hasCampaignMacro: true });
    expect(audit("utm_campaign={{campaign.id}}")).toEqual({ state: "partial", hasAdMacro: false, hasAdsetMacro: false, hasCampaignMacro: true });
    // what RD sees, word for word (section 8.6)
    expect(TAG_LABEL).toEqual({
      ok: "Tracked per ad", partial: "Tracked to the ad set only", hardcoded: "Every ad using this link reports the same value", stale: "Points at a different ad",
      collision: "The link overrides the tag", missing: "Not tracked", unverifiable: "Cannot be checked here",
    });
  });

  it("R5 auditing an existing-post ad reads and never writes", async () => {
    // made by hand in Ads Manager: one ad on an existing (dark) post, one ordinary video ad
    await putDemo({ id: CR_VIDEO, level: "creative", name: "Video (test)", video_id: "lib_vid_t4", message: "Test", headline: "Test", cta: "LEARN_MORE", link: "https://shop.example/v", page_id: "demo_page_rd" });
    await putDemo({ id: AD_POST, level: "ad", name: "Post ad (test)", campaign_id: "demo_campaign_legacy", adset_id: "demo_adset_legacy", creative_id: "lib_cr_dark_1", status: "ACTIVE", review: "APPROVED", updated_time: "2026-11-10T00:00:00Z" });
    await putDemo({ id: AD_VIDEO, level: "ad", name: "Video ad (test)", campaign_id: "demo_campaign_legacy", adset_id: "demo_adset_legacy", creative_id: CR_VIDEO, status: "ACTIVE", review: "APPROVED", updated_time: "2026-11-10T00:00:00Z" });
    const [{ n: writeJobsBefore }] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where is_write`;

    const counting = countingFactory();
    await syncStructure(brand, ACCT, counting.factory);
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual", accounts: [ACCT] }));
    await drain(counting.factory, 200, LIB_KINDS);
    expect(counting.reads.length).toBeGreaterThan(0);

    const rowsOf = async () => ({
      ad: comparable((await db()<Record<string, unknown>[]>`select * from meta_objects where meta_id = ${AD_POST}`)[0]),
      creative: comparable((await db()<Record<string, unknown>[]>`select * from library_creatives where ad_account_meta_id = ${ACCT} and creative_meta_id = 'lib_cr_dark_1'`)[0]),
    });
    const before = await rowsOf();
    expect(before.creative).toContain('"object_story_id":"demo_page_rd_dark_1"');
    const now = D("2026-12-07T00:00:00Z");
    await sys((tx) => runTagAudit(tx, brand, now));
    await sys((tx) => snapshotHistory(tx, brand, now));

    expect(counting.writes).toEqual([]);
    expect(await rowsOf()).toEqual(before);
    const [{ n: writeJobsAfter }] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where is_write`;
    expect(writeJobsAfter).toBe(writeJobsBefore);

    const audit = async (ad: string) => (await db()<{ uses_existing_post: boolean; tag_state: TagState; creative_meta_id: string | null }[]>`
      select uses_existing_post, tag_state, creative_meta_id from attr_tag_audit where brand_id = ${brand} and ad_meta_id = ${ad}`)[0];
    // the existing-post creative passes no url_tags: it reads "Not tracked" and stays as it is
    expect(await audit(AD_POST)).toEqual({ uses_existing_post: true, tag_state: "missing", creative_meta_id: "lib_cr_dark_1" });
    // an ordinary video ad has an effective_object_story_id (Meta fills it for every link creative) and no object_story_id
    const [v] = await db()<{ object_story_id: string | null; effective_object_story_id: string | null }[]>`
      select object_story_id, effective_object_story_id from library_creatives where creative_meta_id = ${CR_VIDEO}`;
    expect(v).toEqual({ object_story_id: null, effective_object_story_id: expect.any(String) });
    expect(await audit(AD_VIDEO)).toMatchObject({ uses_existing_post: false });
    // history carries the post the ad showed
    expect(await sys((tx) => creativeAt(tx, brand, ACCT, AD_POST, now))).toMatchObject({ creativeMetaId: "lib_cr_dark_1", objectStoryId: "demo_page_rd_dark_1" });
  });

  it("the audit keeps one row per ad", async () => {
    const counts: Array<Record<TagState, number>> = [];
    for (let i = 0; i < 3; i++) counts.push(await sys((tx) => runTagAudit(tx, brand, D(`2026-12-0${7 + i}T00:00:00Z`))));
    const [{ ads }] = await db()<{ ads: number }[]>`select count(*)::int as ads from meta_objects where brand_id = ${brand} and level = 'ad'`;
    const [{ rows }] = await db()<{ rows: number }[]>`select count(*)::int as rows from attr_tag_audit where brand_id = ${brand}`;
    expect(rows).toBe(ads);
    expect(Object.values(counts[0]).reduce((a, b) => a + b, 0)).toBe(ads);
    expect(counts[1]).toEqual(counts[0]);
    expect(counts[2]).toEqual(counts[0]);
    const [{ checked }] = await db()<{ checked: Date }[]>`select max(checked_at) as checked from attr_tag_audit where brand_id = ${brand}`;
    expect(checked).toEqual(D("2026-12-09T00:00:00Z"));
  });

  it("the two jobs read the database only, skip while the switch is off and enqueue nothing", async () => {
    const job = (kind: string, brandId: string): JobRow => ({ id: "00000000-0000-4000-8000-000000000004", tenant_id: null, brand_id: brandId, kind, lane: "pos", payload: {}, idempotency_key: kind, status: "running", is_write: false, attempts: 0, max_attempts: 3 });
    const [{ n: jobsBefore }] = await db()<{ n: number }[]>`select count(*)::int as n from jobs`;
    // brand "shop" never had the switch on
    expect(await HANDLERS.attr_snapshot(job("attr_snapshot", ids.brands.shop))).toEqual({ skipped: "off" });
    expect(await HANDLERS.attr_tag_audit(job("attr_tag_audit", ids.brands.shop))).toEqual({ skipped: "off" });
    expect(await HANDLERS.attr_snapshot(job("attr_snapshot", brand))).toEqual({ opened: 0, closed: 0 });
    expect(await HANDLERS.attr_tag_audit(job("attr_tag_audit", brand))).toMatchObject({ missing: expect.any(Number), unverifiable: expect.any(Number) });
    const [{ n: jobsAfter }] = await db()<{ n: number }[]>`select count(*)::int as n from jobs`;
    expect(jobsAfter).toBe(jobsBefore);
  });

  it("a Graph creative read without url_tags is \"Not tracked\" (T4-R2)", () => {
    // url_tags is always requested; Graph leaves an empty field out of its answer
    expect(toCreativeInfo("act_1", { id: "120210000000000906", name: "No tags" }).urlTags).toBeNull();
    expect(toCreativeInfo("act_1", { id: "120210000000000906", name: "Tagged", url_tags: "utm_content={{ad.id}}" }).urlTags).toBe("utm_content={{ad.id}}");
    expect(auditTags({ urlTags: toCreativeInfo("act_1", { id: "1", link_url: "https://shop.example/p" }).urlTags, linkUrl: "https://shop.example/p", adId: AD_A, otherAdIds: new Set() }).state).toBe("missing");
  });

  it("the library sync stores url_tags", async () => {
    await setNow(new Date());
    const { id } = await new DemoAdapter().createCreative(ACCT, {
      name: CR_TAGGED_NAME, pageId: "demo_page_rd", videoId: "lib_vid_t4_tagged", primaryText: "Test", headline: "Test", description: "", ctaType: "LEARN_MORE",
      linkUrl: "https://shop.example/t", urlTags: "utm_content={{ad.id}}", clientRef: "t4tag",
    });
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual", accounts: [ACCT] }));
    await drain(undefined, 200, LIB_KINDS);
    const tags = async (creative: string) => (await db()<{ url_tags: string | null }[]>`select url_tags from library_creatives where ad_account_meta_id = ${ACCT} and creative_meta_id = ${creative}`)[0]?.url_tags;
    expect(await tags(id)).toBe("utm_content={{ad.id}}");
    // read and empty is stored as empty (Not tracked), apart from "never read"
    expect(await tags("lib_cr_dark_1")).toBe("");
  });

  it("without 0019 the syncs behave as today", async () => {
    const c: CreativeInfo = {
      metaId: "120210000000000904", accountMetaId: ACCT, name: "Before 0019 (test)", status: "ACTIVE", objectType: "VIDEO", primaryText: null, headline: null, description: null,
      ctaType: null, linkUrl: "https://shop.example/b", objectStoryId: null, effectiveObjectStoryId: null, videoId: "lib_vid_t4_before", imageHash: null, thumbnailUrl: null,
      media: [{ kind: "video", key: "lib_vid_t4_before" }], isMultiAsset: false, urlTags: "utm_content={{ad.id}}",
    };
    let stored = 0;
    await without0019(async (tx) => {
      await storeCreatives(tx, brand, ACCT, [c]);
      stored = (await tx`select creative_meta_id from library_creatives where creative_meta_id = ${c.metaId}`).length;
    });
    expect(stored).toBe(1);
  });
});
