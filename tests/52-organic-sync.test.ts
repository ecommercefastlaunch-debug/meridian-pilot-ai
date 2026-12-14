import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, sys } from "./helpers";
import { grantScopes, organicBrand, ORGANIC_KINDS } from "./organic-helpers";
import { countingFactory } from "./cycle-helpers";
import { withBrandScope } from "@/lib/db";
import { startLibrarySync, storePosts } from "@/library/sync";
import { ensureOrganicSource, markOrganicDeleted, NUMBERS_PERMISSION, organicFingerprint, organicSourceStates, organicSyncPage, storeOrganicNumbers, storeOrganicPosts, type OrganicPayload } from "@/library/organic";
import { libraryCoverage } from "@/library/query";
import { advanceSimClock } from "@/lib/clock";
import { MetaApiError } from "@/meta/errors";
import { requestedFeatures, scopesFor } from "@/server/meta-oauth";
import type { HistoryPage, MetaAdapter, OrganicPlatform, OrganicPost } from "@/meta/types";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import type { DemoIds } from "@/demo/seed";

/** The organic inventory (brief step 7, decision 4): each post is stored once per platform, owner and source id. */
const demo = () => new DemoAdapter();
const MIGRATIONS = path.join(process.cwd(), "migrations");
const LIB_KINDS = ["library_sync", "library_history", "library_thumbs", "media_download"];
const TABLES = ["organic_sources", "organic_posts", "organic_numbers"];
let brand: string;
let ids: DemoIds;

beforeEach(async () => {
  ({ brand, ids } = await organicBrand());
});

const source = (platform: OrganicPlatform, ownerId: string) =>
  sys((tx) => ensureOrganicSource(tx, brand, { platform, ownerId, pageId: platform === "facebook" ? ownerId : "demo_page_rd", connectionId: ids.connectionId }));
const store = (sourceRowId: string, items: OrganicPost[], seenAt = new Date()) => sys((tx) => storeOrganicPosts(tx, brand, sourceRowId, items, seenAt));

describe("storing organic posts", () => {
  it("two pages sharing a video stay two posts and two library rows", async () => {
    const rd = await source("facebook", "demo_page_rd"); const shop = await source("facebook", "demo_page_shop");
    await store(rd, (await demo().listPublishedPosts("demo_page_rd", null)).items);
    await store(shop, (await demo().listPublishedPosts("demo_page_shop", null)).items);
    const rows = await db()`select owner_meta_id, source_id, asset_id from organic_posts where brand_id = ${brand} and media_ref = 'org_vid_shared' order by source_id`;
    expect(rows.map((r) => [r.owner_meta_id, r.source_id])).toEqual([["demo_page_rd", "demo_page_rd_pub_1"], ["demo_page_shop", "demo_page_shop_pub_1"]]);
    expect(rows[0].asset_id).not.toBe(rows[1].asset_id);
    expect((await db()`select count(*)::int as n from library_assets where id = any(${rows.map((r) => r.asset_id)}) and merged_into is null`)[0].n).toBe(2);
  });

  it("the same post stored twice is one row; an Instagram id is its own row and gets no library row", async () => {
    const rd = await source("facebook", "demo_page_rd"); const ig = await source("instagram", "demo_ig_rd");
    const posts = (await demo().listPublishedPosts("demo_page_rd", null)).items;
    await store(rd, posts); await store(rd, posts);
    await store(ig, (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items);
    expect((await db()`select count(*)::int as n from organic_posts where source_row_id = ${rd}`)[0].n).toBe(posts.length);
    expect(await db()`select count(*)::int as n, count(asset_id)::int as with_asset from organic_posts where platform = 'instagram'`).toEqual([{ n: 3, with_asset: 0 }]);
  });

  it("a published post and the library's Page posts listing share one library row and keep that listing's details", async () => {
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    await drain(undefined, 200, LIB_KINDS);
    const key = () => db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_rd_pub_1'`;
    const [before] = await key();
    expect(before).toBeDefined();
    // the published listing knows nothing of these: it must not erase them
    await db()`update library_assets set details = details || '{"promotable_id": "demo_page_rd_pub_1", "is_hidden": false}'::jsonb where id = ${before.asset_id}`;
    const posts = (await demo().listPublishedPosts("demo_page_rd", null)).items.map((p) => (p.sourceId === "demo_page_rd_pub_1" ? { ...p, eligibleForPromotion: null, permalink: null } : p));
    const r = await store(await source("facebook", "demo_page_rd"), posts);
    expect(r).toEqual({ inserted: posts.length, updated: 0 });
    const keys = await key();
    expect(keys).toEqual([{ asset_id: before.asset_id }]);
    const [post] = await db()`select asset_id from organic_posts where brand_id = ${brand} and source_id = 'demo_page_rd_pub_1'`;
    expect(post.asset_id).toBe(before.asset_id);
    const [a] = await db()<{ details: Record<string, unknown> }[]>`select details from library_assets where id = ${before.asset_id}`;
    expect(a.details).toMatchObject({ eligible: true, promotable_id: "demo_page_rd_pub_1", is_hidden: false, permalink: "https://facebook.example/demo_page_rd_pub_1",
      cta_link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" });
  });

  it("a second pass updates, never inserts; a post the pass did not see is marked deleted, and comes back if seen again", async () => {
    const rd = await source("facebook", "demo_page_rd");
    const posts = (await demo().listPublishedPosts("demo_page_rd", null)).items;
    const t0 = new Date("2026-12-10T00:00:00Z"); const t1 = new Date("2026-12-11T00:00:00Z");
    expect(await store(rd, posts, t0)).toEqual({ inserted: posts.length, updated: 0 });
    const run = new Date("2026-12-11T00:00:00Z");
    expect(await store(rd, posts.slice(1), t1)).toEqual({ inserted: 0, updated: posts.length - 1 });
    expect(await sys((tx) => markOrganicDeleted(tx, brand, rd, run, new Date("2026-12-11T01:00:00Z")))).toBe(1);
    const gone = await db()`select source_id, deleted_at, first_seen_at from organic_posts where source_row_id = ${rd} and deleted_at is not null`;
    expect(gone.map((g) => g.source_id)).toEqual([posts[0].sourceId]);
    // another source's rows are never touched
    const ig = await source("instagram", "demo_ig_rd");
    await store(ig, (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items, t0);
    expect(await sys((tx) => markOrganicDeleted(tx, brand, rd, run, new Date()))).toBe(0);
    expect((await db()`select count(*)::int as n from organic_posts where source_row_id = ${ig} and deleted_at is not null`)[0].n).toBe(0);
    await store(rd, posts, new Date("2026-12-12T00:00:00Z"));
    const [back] = await db()`select deleted_at, first_seen_at, last_seen_at from organic_posts where source_row_id = ${rd} and source_id = ${posts[0].sourceId}`;
    expect(back.deleted_at).toBeNull();
    expect(back.first_seen_at).toEqual(t0);
    expect(back.last_seen_at).toEqual(new Date("2026-12-12T00:00:00Z"));
  });

  it("a post can only be stored under its own source's platform and owner", async () => {
    const rd = await source("facebook", "demo_page_rd");
    const ig = (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items;
    await expect(store(rd, ig)).rejects.toThrow(/does not belong/);
    expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand}`)[0].n).toBe(0);
  });

  it("a source is one row per brand, platform and owner; the connection and Page are refreshed", async () => {
    const a = await source("instagram", "demo_ig_rd");
    const b = await sys((tx) => ensureOrganicSource(tx, brand, { platform: "instagram", ownerId: "demo_ig_rd", pageId: "demo_page_other", connectionId: ids.connectionId }));
    expect(b).toBe(a);
    expect(await db()`select access, numbers_access, completeness, cursor, checkpoint, retry_count, page_meta_id from organic_sources where id = ${a}`).toEqual([
      { access: "ok", numbers_access: "unknown", completeness: "never", cursor: null, checkpoint: {}, retry_count: 0, page_meta_id: "demo_page_other" }]);
  });

  it("the fingerprint covers CTA, link, format, media and the first 2,000 caption characters", () => {
    const base = { ctaType: "LEARN_MORE", ctaLink: "https://x.example", format: "video" as const, mediaRef: "v1", caption: "a".repeat(2000) };
    expect(organicFingerprint(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(organicFingerprint({ ...base, caption: `${"a".repeat(2000)}tail` })).toBe(organicFingerprint(base));
    for (const change of [{ ctaType: null }, { ctaLink: "https://y.example" }, { format: "image" as const }, { mediaRef: null }, { caption: "b" }]) {
      expect(organicFingerprint({ ...base, ...change })).not.toBe(organicFingerprint(base));
    }
    // two distinct stories that show the same media keep the same fingerprint but stay two rows (test 1)
  });

  it("numbers are stored as returned: nulls stay null, with the unavailable figures named", async () => {
    const ig = await source("instagram", "demo_ig_rd");
    await store(ig, (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items);
    const [row] = await db()<{ id: string }[]>`select id from organic_posts where brand_id = ${brand} and source_id = 'demo_ig_rd_reel_1'`;
    const n = await demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "video");
    const fetched = new Date("2026-12-12T00:00:00Z");
    await sys((tx) => storeOrganicNumbers(tx, brand, row.id, n, fetched));
    await sys((tx) => storeOrganicNumbers(tx, brand, row.id, n, fetched));
    expect(await db()`select reach, views, engagements, saves, shares, clicks, unavailable, fetched_at from organic_numbers where post_id = ${row.id}`).toEqual([
      { reach: 8000n, views: 15000n, engagements: 640n, saves: 210n, shares: 95n, clicks: null, unavailable: ["clicks"], fetched_at: fetched }]);
    // another brand's call cannot write numbers for this brand's post
    await expect(sys((tx) => storeOrganicNumbers(tx, ids.brands.shop, row.id, n, fetched))).rejects.toThrow(/not found/);
  });

  it("the three tables are isolated by brand, and rollback drops them", async () => {
    const pol = await db()`select tablename from pg_policies where policyname = 'brand_isolation' and tablename = any(${TABLES}) order by tablename`;
    expect(pol.map((p) => p.tablename)).toEqual(["organic_numbers", "organic_posts", "organic_sources"]);
    const rls = await db()`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any(${TABLES}) order by relname`;
    expect(rls.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
    const ig = await source("instagram", "demo_ig_rd");
    await store(ig, (await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items);
    const [row] = await db()<{ id: string }[]>`select id from organic_posts where brand_id = ${brand} limit 1`;
    await sys((tx) => storeOrganicNumbers(tx, brand, row.id, { sourceId: "x", reach: 1n, views: null, engagements: null, saves: null, shares: null, clicks: null, unavailable: [] }, new Date()));
    const count = (b: string) => withBrandScope([b], async (tx) => Promise.all(TABLES.map(async (t) => (await tx.unsafe<{ n: number }[]>(`select count(*)::int as n from ${t}`))[0].n)));
    expect(await count(ids.brands.shop)).toEqual([0, 0, 0]);
    expect(await count(brand)).toEqual([1, 3, 1]);

    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0016_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const PRESENT = `select count(*)::int as n from pg_class where relname in ('organic_sources', 'organic_posts', 'organic_numbers') and relkind = 'r'`;
    const APPLIED = `select count(*)::int as n from schema_migrations where name = '0016_organic_inventory.sql'`;
    expect((await db().unsafe<{ n: number }[]>(PRESENT))[0].n).toBe(3);
    expect((await db().unsafe<{ n: number }[]>(APPLIED))[0].n).toBe(1);
    class Rollback extends Error {}
    await expect(db().begin(async (tx) => {
      await tx.unsafe(down);
      expect((await tx.unsafe<{ n: number }[]>(PRESENT))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(APPLIED))[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect((await db().unsafe<{ n: number }[]>(PRESENT))[0].n).toBe(3);
  });

  it("rollback of 0016: with no Instagram history it removes the candidates and restores the narrow checks; with an Instagram test it refuses and changes nothing", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0016_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const CHECKS = `select conname, pg_get_constraintdef(oid) as def from pg_constraint where conname in
      ('autopilot_settings_creative_sources_check', 'discovery_candidates_source_check', 'discovery_tests_source_check', 'schedule_items_media_source') order by conname`;
    const IG_COLUMN = `select count(*)::int as n from information_schema.columns where table_name = 'schedule_items' and column_name = 'source_ig_media_id'`;
    const wide = await db().unsafe<{ conname: string; def: string }[]>(CHECKS);
    expect(wide.map((c) => c.def.includes("instagram") || c.def.includes("source_ig_media_id"))).toEqual([true, true, true, true]);
    // an owner switched Instagram on and the refresh stored one candidate (no test yet)
    await db()`insert into autopilot_settings (brand_id, creative_sources) values (${brand}, '{drive,posts,instagram}')
      on conflict (brand_id) do update set creative_sources = '{drive,posts,instagram}'`;
    const [cand] = await db()<{ id: string }[]>`insert into discovery_candidates (brand_id, key, source, post_id, status)
      values (${brand}, ${`instagram:demo_ig_rd_reel_1:${ids.offers.masterclass}`}, 'instagram', 'demo_ig_rd_reel_1', 'eligible') returning id`;
    class Rollback extends Error {}
    await expect(db().begin(async (tx) => {
      await tx.unsafe(down);
      const narrow = await tx.unsafe<{ conname: string; def: string }[]>(CHECKS);
      expect(narrow).toHaveLength(4);
      expect(narrow.some((c) => c.def.includes("instagram") || c.def.includes("source_ig_media_id"))).toBe(false);
      expect((await tx.unsafe<{ n: number }[]>(IG_COLUMN))[0].n).toBe(0);
      expect(await tx`select creative_sources from autopilot_settings where brand_id = ${brand}`).toEqual([{ creative_sources: ["drive", "posts"] }]);
      expect(await tx`select count(*)::int as n from discovery_candidates where id = ${cand.id}`).toEqual([{ n: 0 }]);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect(await db().unsafe<{ conname: string; def: string }[]>(CHECKS)).toEqual(wide);

    // one Instagram test (with its schedule item and its events): the rollback refuses with a plain message and changes nothing
    const [batch] = await db()<{ id: string }[]>`insert into schedule_batches (brand_id, source, requested_by, idempotency_key, kind, purpose)
      values (${brand}, 'agent', 'test', 'rb16-batch', 'reuse', 'discovery') returning id`;
    const [item] = await db()<{ id: string }[]>`insert into schedule_items (batch_id, brand_id, timezone, daily_budget_minor, currency, max_commitment_minor, source_ig_media_id, status)
      values (${batch.id}, ${brand}, 'Asia/Manila', 50000, 'PHP', 350000, 'demo_ig_rd_reel_1', 'completed') returning id`;
    await db()`insert into schedule_events (item_id, brand_id, to_status, version, reason, actor) values (${item.id}, ${brand}, 'completed', 1, 'test', 'test')`;
    const [test] = await db()<{ id: string }[]>`insert into discovery_tests (brand_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason,
        daily_budget_minor, max_spend_minor, max_days, state, idempotency_key, created_by, candidate_id, schedule_item_id, spend_minor)
      values (${brand}, 'act_rb16', 'PHP', 'instagram', 'demo_ig_rd_reel_1', 'h', 'slot', 50000, 350000, 7, 'inconclusive', 'rb16-test', 'test', ${cand.id}, ${item.id}, 120000) returning id`;
    await expect(db().begin((tx) => tx.unsafe(down))).rejects.toThrow("Instagram tests exist; this rollback would lose their history. Keep migration 0016.");
    expect(await db().unsafe<{ conname: string; def: string }[]>(CHECKS)).toEqual(wide);
    expect((await db().unsafe<{ n: number }[]>(IG_COLUMN))[0].n).toBe(1);
    expect(await db()`select
        (select count(*)::int from discovery_tests where id = ${test.id} and spend_minor = 120000) as tests,
        (select count(*)::int from schedule_items where id = ${item.id}) as items,
        (select count(*)::int from schedule_events where item_id = ${item.id}) as events,
        (select count(*)::int from discovery_candidates where id = ${cand.id}) as candidates,
        (select count(*)::int from autopilot_settings where brand_id = ${brand} and 'instagram' = any(creative_sources)) as settings`)
      .toEqual([{ tests: 1, items: 1, events: 1, candidates: 1, settings: 1 }]);
  });
});

describe("the organic sync inside the library refresh", () => {
  const sync = async (factory?: Parameters<typeof drain>[0]) => {
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    return drain(factory, 200, ORGANIC_KINDS);
  };
  /** A regular refresh within 7 days of a complete pass is incremental (no sweep); a week later the next one is complete. */
  const weekLater = () => advanceSimClock(db(), 7 * 86_400_000 + 60_000);
  beforeEach(async () => {
    // only the organic fixture's three published posts on the Page: the audience fixture's hidden and shared-link
    // posts (also published) would add a page to every count below
    await db()`delete from demo_meta_state where kind = 'post' and meta_id in ('demo_page_rd_hidden_1', 'demo_page_rd_ineligible_1')`;
  });
  afterEach(() => {
    DemoAdapter.historyPageSize = 50;
  });

  it("published posts and Instagram media are imported in pages, each source with its own checkpoint", async () => {
    DemoAdapter.historyPageSize = 2;
    await sync();
    const s = await db()`select platform, owner_meta_id, completeness, access, cursor, (checkpoint->>'pages')::int as pages, last_success_at is not null as ok from organic_sources where brand_id = ${brand} order by platform`;
    expect(s).toEqual([{ platform: "facebook", owner_meta_id: "demo_page_rd", completeness: "complete", access: "ok", cursor: null, pages: 2, ok: true },
      { platform: "instagram", owner_meta_id: "demo_ig_rd", completeness: "complete", access: "ok", cursor: null, pages: 2, ok: true }]);
    expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand} and deleted_at is null`)[0].n).toBe(6);
  });

  it("duplicate pagination: an overlapping page doubles nothing, and a repeated cursor stops as partial without deleting", async () => {
    DemoAdapter.historyPageSize = 2;
    await DemoAdapter.injectFault(db(), "dup", { type: "duplicate_page", edge: "published_posts", mode: "overlap", times: 1 });
    await sync();
    expect((await db()`select count(*)::int as n, count(distinct source_id)::int as d from organic_posts where platform = 'facebook'`)[0]).toEqual({ n: 3, d: 3 });
    await DemoAdapter.injectFault(db(), "loop", { type: "duplicate_page", edge: "ig_media", mode: "same_cursor", times: 1 });
    await weekLater();
    await sync();
    const [ig] = await db()`select completeness, last_error from organic_sources where platform = 'instagram'`;
    expect(ig).toEqual({ completeness: "partial", last_error: "Meta returned the same page twice; it continues at the next refresh" });
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'instagram' and deleted_at is not null`)[0].n).toBe(0);
    await sync(); // resumes from the stored cursor
    expect((await db()`select completeness from organic_sources where platform = 'instagram'`)[0].completeness).toBe("complete");
  });

  it("a post gone from Meta is marked deleted only after a complete pass", async () => {
    await sync();
    await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_2", { unavailable: true });
    await DemoAdapter.injectFault(db(), "t", { type: "throttle", times: 50, regainSeconds: 1 });
    await weekLater();
    await sync().catch(() => undefined);
    expect((await db()`select deleted_at from organic_posts where source_id = 'demo_page_rd_pub_2'`)[0].deleted_at).toBeNull();
    const [fb] = await db()`select retry_count, next_retry_at is not null as waits from organic_sources where platform = 'facebook'`;
    expect(fb).toEqual({ retry_count: 1, waits: true });
    await DemoAdapter.clearFaults(db());
    // the throttled jobs wait in their lane (as in tests/17); let that time pass
    await db()`update jobs set run_after = now() where status = 'queued'`;
    await db()`delete from lane_state`;
    await sync();
    expect((await db()`select deleted_at from organic_posts where source_id = 'demo_page_rd_pub_2'`)[0].deleted_at).not.toBeNull();
    expect((await db()`select retry_count, next_retry_at from organic_sources where platform = 'facebook'`)[0]).toEqual({ retry_count: 0, next_retry_at: null });
  });

  it("the sync only reads Meta", async () => {
    const c = countingFactory();
    await sync(c.factory);
    expect(c.writes).toEqual([]);
    expect(c.reads).toEqual(expect.arrayContaining(["listPublishedPosts:demo_page_rd", "listInstagramMedia:demo_ig_rd"]));
  });

  it("a deleted post keeps its library row, shown as unavailable, and is available again when Meta lists it again", async () => {
    await sync();
    const [p] = await db()<{ asset_id: string }[]>`select asset_id from organic_posts where source_id = 'demo_page_rd_pub_2'`;
    await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_2", { unavailable: true });
    await weekLater();
    await sync();
    const gone = await db()`select availability, availability_detail from library_assets where id = ${p.asset_id}`;
    expect(gone).toEqual([{ availability: "unavailable", availability_detail: "Meta no longer lists this post on the Page; its preview and details are kept" }]);
    await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_2", { unavailable: false });
    await sync();
    expect((await db()`select deleted_at from organic_posts where source_id = 'demo_page_rd_pub_2'`)[0].deleted_at).toBeNull();
    expect((await db()`select availability from library_assets where id = ${p.asset_id}`)[0].availability).toBe("available");
  });

  it("a missing permission or revoked access is a state on the source: every stored post is kept and nothing is marked deleted", async () => {
    DemoAdapter.historyPageSize = 2;
    await sync();
    await DemoAdapter.injectFault(db(), "perm", { type: "permission_missing", permission: "instagram_basic" });
    await sync();
    const [ig] = await db()`select access, missing_permission, completeness, last_success_at is not null as ok from organic_sources where platform = 'instagram'`;
    expect(ig).toEqual({ access: "missing_permission", missing_permission: "instagram_basic", completeness: "complete", ok: true });
    expect((await db()`select access from organic_sources where platform = 'facebook'`)[0].access).toBe("ok");
    expect(await db()`select count(*)::int as n, count(deleted_at)::int as gone from organic_posts where platform = 'instagram'`).toEqual([{ n: 3, gone: 0 }]);
    expect((await db()`select count(*)::int as n from jobs where kind = 'organic_sync' and status = 'queued'`)[0].n).toBe(0);

    await DemoAdapter.clearFaults(db());
    await sync();
    expect((await db()`select access, missing_permission from organic_sources where platform = 'instagram'`)[0]).toEqual({ access: "ok", missing_permission: null });

    await DemoAdapter.injectFault(db(), "rev", { type: "token_revoked" });
    await sync();
    expect((await db()`select access from organic_sources where platform = 'instagram'`)[0].access).toBe("revoked");
    expect((await db()`select count(*)::int as n, count(deleted_at)::int as gone from organic_posts where brand_id = ${brand}`)[0]).toEqual({ n: 6, gone: 0 });
  });

  it("an Instagram account without a linked Page is not_linked and no job is queued for it", async () => {
    await db()`update meta_assets set parent_meta_id = null where kind = 'ig_account' and meta_id = 'demo_ig_rd'`;
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    expect(await db()`select access, completeness from organic_sources where platform = 'instagram'`).toEqual([{ access: "not_linked", completeness: "never" }]);
    const jobs = await db()<{ owner: string }[]>`select s.owner_meta_id as owner from jobs j join organic_sources s on s.id = (j.payload->>'sourceRowId')::uuid where j.kind = 'organic_sync'`;
    expect(jobs.map((j) => j.owner)).toEqual(["demo_page_rd"]);
  });

  it("an older retried page never moves last_seen_at back, and an older sighting never undoes a later deletion", async () => {
    const rd = await source("facebook", "demo_page_rd");
    const posts = (await demo().listPublishedPosts("demo_page_rd", null)).items;
    const t = (h: number) => new Date(Date.UTC(2026, 11, 10, h));
    await store(rd, posts, t(2));
    await store(rd, posts, t(1)); // a retried page of an earlier pass
    expect((await db()`select distinct last_seen_at from organic_posts where source_row_id = ${rd}`).map((r) => r.last_seen_at)).toEqual([t(2)]);
    expect(await sys((tx) => markOrganicDeleted(tx, brand, rd, t(2), t(3)))).toBe(0);
    await store(rd, posts.slice(1), t(4));
    expect(await sys((tx) => markOrganicDeleted(tx, brand, rd, t(4), t(5)))).toBe(1);
    await store(rd, posts, t(3)); // a page from an overlapping, older pass
    expect((await db()`select deleted_at from organic_posts where source_id = ${posts[0].sourceId}`)[0].deleted_at).toEqual(t(5));
    await store(rd, posts, t(6));
    expect((await db()`select deleted_at from organic_posts where source_id = ${posts[0].sourceId}`)[0].deleted_at).toBeNull();
    // another brand's call marks nothing
    expect(await sys((tx) => markOrganicDeleted(tx, ids.brands.shop, rd, t(9), t(9)))).toBe(0);
  });

  it("the library's Page posts listing stays authoritative for the shared library row: the stored link never flip-flops", async () => {
    const promotable = (await demo().listPagePosts("demo_page_rd", null)).items.filter((p) => p.id === "demo_page_rd_pub_1").map((p) => ({ ...p, ctaLink: null, message: "Promotable text" }));
    const published = (await demo().listPublishedPosts("demo_page_rd", null)).items.filter((p) => p.sourceId === "demo_page_rd_pub_1").map((p) => ({ ...p, caption: "Published text" }));
    expect(published[0].ctaLink).not.toBeNull();
    const rd = await source("facebook", "demo_page_rd");
    const details = async () => (await db()<{ name: string; d: Record<string, unknown> }[]>`select a.name, a.details as d from library_assets a join library_asset_keys k on k.asset_id = a.id
      where k.brand_id = ${brand} and k.key_kind = 'story' and k.meta_key = 'demo_page_rd_pub_1'`)[0];
    const pick = (r: { name: string; d: Record<string, unknown> }) => ({ name: r.name, link: r.d.cta_link ?? null, message: r.d.message });
    const runs = { promotable: () => sys((tx) => storePosts(tx, brand, promotable)), published: () => store(rd, published) };
    for (const order of [["promotable", "published"], ["published", "promotable"]] as const) {
      await db()`delete from library_assets where brand_id = ${brand} and source = 'page_post'`;
      const seen = [];
      for (let i = 0; i < 3; i++) {
        for (const k of order) await runs[k]();
        seen.push(pick(await details()));
      }
      expect(seen).toEqual(Array(3).fill({ name: "Promotable text", link: null, message: "Promotable text" }));
    }
  });
});

describe("organic numbers, permissions and source states", () => {
  const sync = async (factory?: Parameters<typeof drain>[0]) => {
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    return drain(factory, 200, ORGANIC_KINDS);
  };
  const DAY = 86_400_000;
  beforeEach(async () => {
    // only the organic fixture's three published posts on the Page (as in the describe above)
    await db()`delete from demo_meta_state where kind = 'post' and meta_id in ('demo_page_rd_hidden_1', 'demo_page_rd_ineligible_1')`;
  });
  afterEach(() => {
    DemoAdapter.historyPageSize = 50;
  });
  /** Old published posts on the simulated Page, listed after the fixture's (the simulator lists in id order). */
  const oldPosts = async (n: number, days = 120) => {
    for (let i = 1; i <= n; i++) {
      const o = { id: `demo_page_rd_zold_${i}`, account: "demo_page_rd", level: "post", name: `Old post ${i}`, message: `Old post ${i}`, media_type: "image", created_time: new Date(Date.now() - days * DAY).toISOString(), organic: { reach: 100 } };
      await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('demo_page_rd', 'post', ${o.id}, ${db().json(o as never)})`;
    }
  };
  type Listing = (pageId: string, cursor: string | null) => Promise<HistoryPage<OrganicPost>>;
  /** The simulated adapter with its published-posts listing replaced. */
  const listing = (fn: (real: Listing, pageId: string, cursor: string | null) => Promise<HistoryPage<OrganicPost>>): AdapterFactory => async (id, pr) => {
    const a = await adapterForConnection(id, pr);
    return new Proxy(a, { get(t, prop, r) {
      const v = Reflect.get(t, prop, r);
      if (prop === "listPublishedPosts") return (pageId: string, cursor: string | null) => fn((pg, cu) => a.listPublishedPosts(pg, cu), pageId, cursor);
      return typeof v === "function" ? v.bind(t) : v;
    } });
  };
  type Numbers = MetaAdapter["getOrganicNumbers"];
  /** The simulated adapter with its organic numbers read replaced. */
  const numbersRead = (fn: (real: Numbers, ...args: Parameters<Numbers>) => ReturnType<Numbers>): AdapterFactory => async (id, pr) => {
    const a = await adapterForConnection(id, pr);
    return new Proxy(a, { get(t, prop, r) {
      const v = Reflect.get(t, prop, r);
      if (prop === "getOrganicNumbers") return (...args: Parameters<Numbers>) => fn((...x) => a.getOrganicNumbers(...x), ...args);
      return typeof v === "function" ? v.bind(t) : v;
    } });
  };
  const sourceRow = (platform: OrganicPlatform) => db()`select * from organic_sources where brand_id = ${brand} and platform = ${platform}`.then((r) => r[0]);

  it("without the insights permissions, posts are imported and the source says which permission is missing", async () => {
    await sync(); // the demo connection has no read_insights or instagram_manage_insights
    const states = await sys((tx) => organicSourceStates(tx, brand));
    expect(states.map((s) => [s.platform, s.posts, s.withNumbers, s.note])).toEqual([
      ["facebook", 3, 0, "Organic numbers need the read_insights permission"], ["instagram", 3, 0, "Organic numbers need the instagram_manage_insights permission"]]);
    expect(await db()`select numbers_access, numbers_missing_permission from organic_sources order by platform`).toEqual([
      { numbers_access: "missing_permission", numbers_missing_permission: "read_insights" }, { numbers_access: "missing_permission", numbers_missing_permission: "instagram_manage_insights" }]);
    // granting them later just works: the next refresh tries again
    await grantScopes("read_insights", "instagram_manage_insights");
    await sync();
    expect((await sys((tx) => organicSourceStates(tx, brand))).map((s) => [s.platform, s.withNumbers, s.note])).toEqual([["facebook", 3, null], ["instagram", 3, null]]);
  });

  it("with them, numbers are stored with their denominators, and a missing figure stays null", async () => {
    await grantScopes("read_insights", "instagram_manage_insights"); await sync();
    const [reel] = await db()`select n.reach, n.saves, n.clicks, n.unavailable from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_ig_rd_reel_1'`;
    expect(reel).toEqual({ reach: 8000n, saves: 210n, clicks: null, unavailable: ["clicks"] });
    expect((await db()`select count(*)::int as n from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_page_rd_pub_3'`)[0].n).toBe(1); // stored, every figure null
    const [pub3] = await db()`select n.reach, n.views, n.engagements, n.saves, n.shares, n.clicks from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_page_rd_pub_3'`;
    expect(Object.values(pub3).every((v) => v === null)).toBe(true);
    expect(await db()`select numbers_access from organic_sources order by platform`).toEqual([{ numbers_access: "ok" }, { numbers_access: "ok" }]);
  });

  it("a permission refused late keeps what was imported and never reads as an empty library", async () => {
    await grantScopes("read_insights", "instagram_manage_insights"); await sync();
    await DemoAdapter.injectFault(db(), "p", { type: "permission_missing", permission: "instagram_basic" });
    await sync();
    const [ig] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "instagram");
    expect(ig).toMatchObject({ access: "missing_permission", posts: 3, withNumbers: 3, note: "Posts need the instagram_basic permission. Reconnect Meta and allow it." });
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'instagram' and deleted_at is not null`)[0].n).toBe(0);
  });

  it("an insights permission refused by Meta keeps the numbers already stored", async () => {
    await grantScopes("read_insights", "instagram_manage_insights"); await sync();
    await DemoAdapter.injectFault(db(), "p", { type: "permission_missing", permission: "instagram_manage_insights" });
    await sync();
    const [ig] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "instagram");
    expect(ig).toMatchObject({ access: "ok", posts: 3, withNumbers: 3, note: "Organic numbers need the instagram_manage_insights permission" });
    expect((await db()`select reach from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id = 'demo_ig_rd_reel_1'`)[0].reach).toBe(8000n);
  });

  it("revoked access: the sources say so, the last success stays, and nothing is deleted", async () => {
    await sync(); const before = await db()`select last_success_at from organic_sources order by platform`;
    await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" }); await sync();
    expect((await sys((tx) => organicSourceStates(tx, brand))).map((s) => [s.access, s.posts, s.note])).toEqual([
      ["revoked", 3, "Access was lost; reconnect Meta. What was imported is kept."], ["revoked", 3, "Access was lost; reconnect Meta. What was imported is kept."]]);
    expect(await db()`select last_success_at from organic_sources order by platform`).toEqual(before);
  });

  it("a connection that is no longer active marks its sources revoked, keeping what was imported", async () => {
    await sync();
    await db()`update meta_connections set status = 'revoked'`;
    await sync();
    expect(await db()`select access, completeness, last_error from organic_sources order by platform`).toEqual([
      { access: "revoked", completeness: "complete", last_error: "The Meta connection for this source is not active; reconnect Meta" },
      { access: "revoked", completeness: "complete", last_error: "The Meta connection for this source is not active; reconnect Meta" }]);
    expect(await db()`select count(*)::int as n, count(deleted_at)::int as gone from organic_posts where brand_id = ${brand}`).toEqual([{ n: 6, gone: 0 }]);
  });

  it("a Page Meta no longer returns is unavailable, not ok, and keeps its posts", async () => {
    await sync();
    const c = countingFactory({ fail: { demo_page_rd: () => new MetaApiError("not_found", "Object demo_page_rd does not exist (DEMO)", { code: 100 }) } });
    await sync(c.factory);
    const [fb] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "facebook");
    expect(fb).toMatchObject({ access: "unavailable", posts: 3, note: "Meta no longer returns this Page or account. What was imported is kept." });
  });

  it("a stale job of an older refresh changes nothing on the source when it is refused or throttled", async () => {
    await sync();
    const [fb] = await db()<{ id: string; checkpoint: { run: string; startedAt: string } }[]>`select id, checkpoint from organic_sources where platform = 'facebook'`;
    const state = async () => (await db()`select access, missing_permission, last_error, retry_count, next_retry_at, completeness, cursor from organic_sources where id = ${fb.id}`)[0];
    const before = await state();
    for (const err of [new MetaApiError("auth", "revoked (DEMO)"), new MetaApiError("permission", "(#200) Requires pages_read_engagement permission (DEMO)"),
      new MetaApiError("not_found", "gone (DEMO)"), new MetaApiError("throttled", "limit (DEMO)"), new MetaApiError("invalid", "bad (DEMO)")]) {
      await db()`update organic_sources set checkpoint = ${db().json(fb.checkpoint as never)} where id = ${fb.id}`;
      const job: OrganicPayload = { brandId: brand, sourceRowId: fb.id, step: "posts", cursor: null, run: fb.checkpoint.run, startedAt: fb.checkpoint.startedAt, mode: "incremental" };
      // a newer refresh takes the source over while this job's call is with Meta
      const f = listing(async () => {
        await db()`update organic_sources set checkpoint = checkpoint || '{"run": "a-newer-run"}'::jsonb where id = ${fb.id}`;
        throw err;
      });
      await organicSyncPage(job, f).catch(() => undefined);
      expect(await state()).toEqual(before);
    }
  });

  it("after a complete pass a regular refresh reads only the newest pages, sweeps nothing, and the weekly complete pass sweeps", async () => {
    DemoAdapter.historyPageSize = 2;
    await oldPosts(6); // 9 posts on the Page: 5 pages of 2
    const first = countingFactory();
    await sync(first.factory);
    expect(first.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(5);
    const complete = await sourceRow("facebook");
    expect(complete).toMatchObject({ completeness: "complete", last_incremental_at: null });
    expect(complete.last_complete_at).not.toBeNull();

    await DemoAdapter.humanEdit(db(), "demo_page_rd_zold_4", { unavailable: true });
    await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_1", { unavailable: true });
    const o = { id: "demo_page_rd_new_1", account: "demo_page_rd", level: "post", name: "New", message: "Brand new post", media_type: "image", created_time: new Date().toISOString() };
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('demo_page_rd', 'post', ${o.id}, ${db().json(o as never)})`;
    const second = countingFactory();
    await sync(second.factory);
    // page 1: new_1, pub_2; page 2: pub_3 and zold_1 (one old post among recent ones does not stop the pass);
    // page 3: zold_2, zold_3 (every post older than 90 days): stop there, 3 of 4 pages
    expect(second.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(3);
    const inc = await sourceRow("facebook");
    expect(inc).toMatchObject({ completeness: "complete", cursor: null, last_complete_at: complete.last_complete_at });
    expect(inc.last_incremental_at).not.toBeNull();
    expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand} and deleted_at is not null`)[0].n).toBe(0);
    expect((await db()`select count(*)::int as n from organic_posts where source_id = 'demo_page_rd_new_1'`)[0].n).toBe(1);
    const [st] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "facebook");
    expect(st).toMatchObject({ completeness: "complete", lastCompleteAt: complete.last_complete_at, lastIncrementalAt: inc.last_incremental_at });

    // still within 7 days: incremental again
    await advanceSimClock(db(), 6 * DAY);
    const third = countingFactory();
    await sync(third.factory);
    expect(third.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(3);
    expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand} and deleted_at is not null`)[0].n).toBe(0);

    await advanceSimClock(db(), 1 * DAY + 60_000);
    const fourth = countingFactory();
    await sync(fourth.factory);
    expect(fourth.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(4); // the 8 still listed: a complete pass from page 1
    expect((await db()`select source_id from organic_posts where brand_id = ${brand} and deleted_at is not null order by source_id`).map((r) => r.source_id)).toEqual(["demo_page_rd_pub_1", "demo_page_rd_zold_4"]);
    expect((await sourceRow("facebook")).last_complete_at.getTime()).toBeGreaterThan(complete.last_complete_at.getTime());
  });

  it("a complete pass interrupted part-way resumes from its cursor and sweeps only once it has truly finished", async () => {
    DemoAdapter.historyPageSize = 2;
    await oldPosts(4);
    await sync();
    await DemoAdapter.humanEdit(db(), "demo_page_rd_zold_4", { unavailable: true });
    await advanceSimClock(db(), 8 * DAY);
    // page 2 of the weekly complete pass is throttled this refresh
    const throttling = countingFactory({ inner: listing(async (real, pageId, cursor) => {
      if (cursor) throw new MetaApiError("throttled", "limit (DEMO)");
      return real(pageId, cursor);
    }) });
    await sync(throttling.factory).catch(() => undefined);
    const mid = await sourceRow("facebook");
    expect(mid.completeness).toBe("partial");
    expect(mid.cursor).toBe("2");
    expect((await db()`select count(*)::int as n from organic_posts where deleted_at is not null`)[0].n).toBe(0);
    // the throttled job is abandoned (a crash); the library's own jobs that waited in the lane finish first
    await db()`update jobs set status = 'failed' where kind = 'organic_sync' and status in ('queued', 'running')`;
    await db()`update jobs set run_after = now() where status = 'queued'`;
    await db()`delete from lane_state`;
    await drain(undefined, 200, ORGANIC_KINDS);
    // the next refresh resumes the complete pass where it stopped
    const next = countingFactory();
    await sync(next.factory);
    expect(next.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(2); // pages 2 and 3 of 6 posts
    expect((await db()`select source_id from organic_posts where deleted_at is not null`).map((r) => r.source_id)).toEqual(["demo_page_rd_zold_4"]);
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", cursor: null });
  });

  /** A complete pass due (8 days on), with zold_4 gone on Meta, stopped by a throttle at page 2; its jobs abandoned. */
  const interruptedPass = async () => {
    DemoAdapter.historyPageSize = 2;
    await oldPosts(4); // 7 posts listed: 4 pages, then 6 posts once zold_4 is gone
    await sync();
    await DemoAdapter.humanEdit(db(), "demo_page_rd_zold_4", { unavailable: true });
    await advanceSimClock(db(), 8 * DAY);
    await sync(listing(async (real, pageId, cursor) => {
      if (cursor) throw new MetaApiError("throttled", "limit (DEMO)");
      return real(pageId, cursor);
    })).catch(() => undefined);
    await abandonOrganicJobs();
    const mid = await sourceRow("facebook");
    expect(mid).toMatchObject({ completeness: "partial", cursor: "2" });
    return mid.checkpoint.startedAt as string;
  };
  const abandonOrganicJobs = async () => {
    await db()`update jobs set status = 'failed' where kind = 'organic_sync' and status in ('queued', 'running')`;
    await db()`update jobs set run_after = now() where status = 'queued'`;
    await db()`delete from lane_state`;
    await drain(undefined, 200, ORGANIC_KINDS);
  };
  /** Numbers steps queued for the Page in this test: one per finished complete pass (only a finish sweeps). */
  const finishes = async () => (await db()`select count(*)::int as n from jobs where kind = 'organic_sync' and payload->>'step' = 'numbers'
    and payload->>'sourceRowId' = ${(await sourceRow("facebook")).id}`)[0].n as number;

  it("a resumed read Meta rejects as invalid restarts the pass from the first page with a new start time; it sweeps once, when it truly finishes", async () => {
    const oldStart = await interruptedPass();
    const before = await finishes();
    let rejected = 0;
    const reads: Array<string | null> = [];
    // the stored cursor is rejected; the restarted pass is then throttled at page 2 (so its state can be seen)
    await sync(listing(async (real, pageId, cursor) => {
      reads.push(cursor);
      if (cursor === "2" && rejected++ === 0) throw new MetaApiError("invalid", "Invalid cursor (DEMO)", { code: 100 });
      if (cursor) throw new MetaApiError("throttled", "limit (DEMO)");
      return real(pageId, cursor);
    })).catch(() => undefined);
    expect(reads).toEqual(["2", null, "2"]);
    const mid = await sourceRow("facebook");
    expect(mid).toMatchObject({ completeness: "partial", cursor: "2" });
    expect(new Date(mid.checkpoint.startedAt).getTime()).toBeGreaterThan(new Date(oldStart).getTime());
    expect((await db()`select count(*)::int as n from organic_posts where deleted_at is not null`)[0].n).toBe(0);
    const [st] = (await sys((tx) => organicSourceStates(tx, brand))).filter((x) => x.platform === "facebook");
    expect(st.note).toBe("Partly imported (7 so far). Meta rejected the saved position in the listing, so the import started again from the first page; it continues at the next refresh.");
    await abandonOrganicJobs();
    // the restarted pass continues where it stopped, finishes and sweeps once
    const next = countingFactory();
    await sync(next.factory);
    expect(next.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(2);
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", cursor: null, last_error: null });
    expect((await db()`select source_id from organic_posts where deleted_at is not null`).map((r) => r.source_id)).toEqual(["demo_page_rd_zold_4"]);
    expect(await finishes()).toBe(before + 1);
  });

  it("a cursor Meta repeats twice running restarts the pass from the first page; the restarted pass completes and sweeps once", async () => {
    DemoAdapter.historyPageSize = 2;
    await oldPosts(4);
    await sync();
    await DemoAdapter.humanEdit(db(), "demo_page_rd_zold_4", { unavailable: true });
    await advanceSimClock(db(), 8 * DAY);
    const before = await finishes();
    await DemoAdapter.injectFault(db(), "loop", { type: "duplicate_page", edge: "published_posts", mode: "same_cursor", times: 2 });
    await sync(); // page 2 comes back with its own cursor: partial, resumed next time
    const first = await sourceRow("facebook");
    expect(first).toMatchObject({ completeness: "partial", cursor: "2", last_error: "Meta returned the same page twice; it continues at the next refresh" });
    const c = countingFactory();
    await sync(c.factory); // the same again on the resumed read: the pass starts again from page 1 and finishes
    expect(c.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(1 + 3); // the stuck page, then all 3 pages of 6 posts
    const done = await sourceRow("facebook");
    expect(done).toMatchObject({ completeness: "complete", cursor: null, last_error: null });
    expect(new Date(done.checkpoint.startedAt).getTime()).toBeGreaterThan(new Date(first.checkpoint.startedAt).getTime());
    expect((await db()`select source_id from organic_posts where deleted_at is not null`).map((r) => r.source_id)).toEqual(["demo_page_rd_zold_4"]);
    expect(await finishes()).toBe(before + 1);
  });

  it("a partial pass whose checkpoint is older than 7 days starts again from the first page with a new start time", async () => {
    const oldStart = await interruptedPass();
    const before = await finishes();
    await advanceSimClock(db(), 7 * DAY + 60_000);
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    const fresh = await sourceRow("facebook");
    expect(fresh).toMatchObject({ completeness: "partial", cursor: null,
      last_error: "The interrupted import was more than 7 days old, so it started again from the first page" });
    expect(new Date(fresh.checkpoint.startedAt).getTime()).toBeGreaterThan(new Date(oldStart).getTime() + 7 * DAY);
    const [st] = (await sys((tx) => organicSourceStates(tx, brand))).filter((x) => x.platform === "facebook");
    expect(st.note).toBe("Partly imported (7 so far). The interrupted import was more than 7 days old, so it started again from the first page; it continues at the next refresh.");
    const c = countingFactory();
    await drain(c.factory, 200, ORGANIC_KINDS);
    expect(c.reads.filter((r) => r === "listPublishedPosts:demo_page_rd")).toHaveLength(3); // every page of 6 posts, from the first
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", cursor: null, last_error: null });
    expect((await db()`select source_id from organic_posts where deleted_at is not null`).map((r) => r.source_id)).toEqual(["demo_page_rd_zold_4"]);
    expect(await finishes()).toBe(before + 1);
  });

  it("numbers are read only for posts that can matter, once per refresh, and a throttle stops them cleanly without zeros", async () => {
    await grantScopes("read_insights", "instagram_manage_insights");
    await oldPosts(2);
    const c = countingFactory();
    await sync(c.factory);
    // 3 recent Page posts and 3 recent Instagram media; never the posts older than 90 days
    expect(c.reads.filter((r) => r.startsWith("getOrganicNumbers:"))).toHaveLength(6);
    expect((await db()`select count(*)::int as n from organic_numbers n join organic_posts p on p.id = n.post_id where p.source_id like 'demo_page_rd_zold_%'`)[0].n).toBe(0);
    // a deleted post is not read either (gone from Meta and marked deleted)
    await DemoAdapter.humanEdit(db(), "demo_page_rd_pub_2", { unavailable: true });
    await db()`update organic_posts set deleted_at = now() where source_id = 'demo_page_rd_pub_2'`;
    await db()`delete from organic_numbers`;
    const t = countingFactory({ fail: { instagram: () => new MetaApiError("throttled", "User request limit reached (DEMO)") } });
    const results = await sync(t.factory);
    expect(t.reads.filter((r) => r.startsWith("getOrganicNumbers:facebook"))).toHaveLength(2);
    expect(t.reads.filter((r) => r.startsWith("getOrganicNumbers:instagram"))).toHaveLength(1); // stopped at the first throttle
    expect(results.filter((r) => r.kind === "organic_sync" && r.outcome !== "succeeded")).toEqual([]);
    expect((await db()`select count(*)::int as n from organic_numbers where brand_id = ${brand}`)[0].n).toBe(2); // never a 0 for a figure not fetched
    const ig = await sourceRow("instagram");
    expect(ig.retry_count).toBe(1);
    expect(ig.next_retry_at).not.toBeNull();
    await sync();
    expect((await db()`select count(*)::int as n from organic_numbers n join organic_posts p on p.id = n.post_id where p.platform = 'instagram'`)[0].n).toBe(3);
  });

  it("the organic sync queues the preview cache for the library rows it touched", async () => {
    await sync();
    const jobs = await db()`select idempotency_key from jobs where kind = 'library_thumbs' and idempotency_key like ${`libthumbs:${brand}:%:organic:%`}`;
    expect(jobs).toHaveLength(1); // the Facebook source; Instagram media have no library row
  });

  it("the library's coverage lists each organic source with its posts and its note", async () => {
    await sync();
    const cov = await sys((tx) => libraryCoverage(tx, brand));
    expect(cov.rows.filter((r) => r.kind.startsWith("organic_")).map((r) => [r.kind, r.key, r.items, r.note])).toEqual([
      ["organic_facebook", "demo_page_rd", 3, "Organic numbers need the read_insights permission"],
      ["organic_instagram", "demo_ig_rd", 3, "Organic numbers need the instagram_manage_insights permission"]]);
  });

  it("a permission granted later clears the stale note even when no post is young enough to read", async () => {
    await sync();
    expect((await sys((tx) => organicSourceStates(tx, brand))).map((s) => s.note)).toEqual([
      "Organic numbers need the read_insights permission", "Organic numbers need the instagram_manage_insights permission"]);
    await advanceSimClock(db(), 100 * DAY); // every post is now older than 90 days
    await grantScopes("read_insights", "instagram_manage_insights");
    const c = countingFactory();
    await sync(c.factory);
    expect(c.reads.filter((r) => r.startsWith("getOrganicNumbers:"))).toEqual([]);
    expect((await sys((tx) => organicSourceStates(tx, brand))).map((s) => [s.note, s.numbersAccess])).toEqual([[null, "unknown"], [null, "unknown"]]);
    expect(await db()`select numbers_missing_permission from organic_sources order by platform`).toEqual([{ numbers_missing_permission: null }, { numbers_missing_permission: null }]);
  });

  it("on the Creatives coverage, lost access needs attention and an incremental pass never reads as a recent complete one", async () => {
    await sync();
    const [fbComplete] = await db()`select last_complete_at from organic_sources where platform = 'facebook'`;
    await advanceSimClock(db(), 3 * DAY);
    await sync(); // incremental
    const [fb] = await db()`select last_complete_at, last_incremental_at from organic_sources where platform = 'facebook'`;
    expect(fb.last_incremental_at.getTime()).toBeGreaterThan(fb.last_complete_at.getTime());
    let row = (await sys((tx) => libraryCoverage(tx, brand))).rows.find((r) => r.kind === "organic_facebook")!;
    expect(row).toMatchObject({ lastSuccessAt: fbComplete.last_complete_at, complete: true, lastError: null });
    await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" });
    await sync();
    row = (await sys((tx) => libraryCoverage(tx, brand))).rows.find((r) => r.kind === "organic_facebook")!;
    expect(row).toMatchObject({ lastError: "Access was lost; reconnect Meta. What was imported is kept.", note: null, items: 3 });
  });

  it("a repeated cursor in an incremental pass keeps the paging fault and records no clean pass", async () => {
    DemoAdapter.historyPageSize = 2;
    await sync();
    await DemoAdapter.injectFault(db(), "loop", { type: "duplicate_page", edge: "ig_media", mode: "same_cursor", times: 1 });
    await sync(); // incremental
    expect(await sourceRow("instagram")).toMatchObject({ completeness: "complete", cursor: null, last_incremental_at: null, last_error: "Meta returned the same page twice; it continues at the next refresh" });
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'instagram' and deleted_at is null`)[0].n).toBe(3);
  });

  it("a page with a next link but no cursor stops the complete pass as partial with a paging fault; nothing is marked deleted", async () => {
    DemoAdapter.historyPageSize = 2;
    await oldPosts(2);
    await sync();
    await DemoAdapter.humanEdit(db(), "demo_page_rd_zold_2", { unavailable: true }); // 4 posts listed: 2 pages
    await advanceSimClock(db(), 7 * DAY + 60_000);
    await DemoAdapter.injectFault(db(), "nocur", { type: "paging_fault", edge: "published_posts", at: "2", times: 1 });
    await sync();
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "partial", cursor: "2",
      last_error: "Meta said there were more posts but gave no position to continue from; it continues at the next refresh" });
    expect((await db()`select count(*)::int as n from organic_posts where deleted_at is not null`)[0].n).toBe(0);
    const [st] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "facebook");
    expect(st.note).toBe("Partly imported (5 so far). Meta said there were more posts but gave no position to continue from; it continues at the next refresh.");
    await sync(); // the next refresh continues from the stored position, finishes and sweeps
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", cursor: null, last_error: null });
    expect((await db()`select source_id from organic_posts where deleted_at is not null`).map((r) => r.source_id)).toEqual(["demo_page_rd_zold_2"]);
  });

  it("a complete pass that reads nothing while the source holds posts stays partial and sweeps nothing; a new empty Page is complete and empty", async () => {
    // rule: a COMPLETE pass that ends with zero items read while the source has live posts stored is never a finish
    const empty = listing(async () => ({ items: [], nextCursor: null }));
    await sync(empty); // a Page with nothing on it yet: a real, complete, empty listing
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", last_error: null });
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'facebook'`)[0].n).toBe(0);
    await advanceSimClock(db(), 7 * DAY + 60_000);
    await sync(); // now it holds the fixture's three posts
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'facebook' and deleted_at is null`)[0].n).toBe(3);
    const before = (await sourceRow("facebook")).last_complete_at;
    await advanceSimClock(db(), 7 * DAY + 60_000);
    await sync(empty); // Meta answers 200 with an empty list
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "partial", last_complete_at: before,
      last_error: "Meta listed no posts although this source holds some; nothing was marked deleted, and it reads again at the next refresh" });
    expect((await db()`select count(*)::int as n from organic_posts where platform = 'facebook' and deleted_at is not null`)[0].n).toBe(0);
    expect((await db()`select count(*)::int as n from library_assets where availability_detail like 'Meta no longer lists this post%'`)[0].n).toBe(0);
    const [st] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "facebook");
    expect(st.note).toBe("Partly imported (3 so far). Meta listed no posts although this source holds some; nothing was marked deleted, and it reads again at the next refresh.");
    await sync(); // a normal answer finishes the pass
    expect(await sourceRow("facebook")).toMatchObject({ completeness: "complete", last_error: null });
  });

  it("a Page Meta refuses on policy grounds is refused, not ok", async () => {
    await sync();
    await sync(countingFactory({ fail: { demo_page_rd: () => new MetaApiError("policy", "Blocked by policy (DEMO)") } }).factory);
    const [fb] = (await sys((tx) => organicSourceStates(tx, brand))).filter((s) => s.platform === "facebook");
    expect(fb).toMatchObject({ access: "refused", posts: 3, note: "Meta refused to list this source's posts. What was imported is kept." });
  });

  it("the retry time is set from the application clock, for posts and for numbers", async () => {
    await grantScopes("read_insights", "instagram_manage_insights");
    await advanceSimClock(db(), 30 * DAY);
    const appNow = () => Date.now() + 30 * DAY;
    // numbers, with no wait from Meta: the same backoff as the posts step (at least 15 s for a first retry), never "now"
    const t0 = appNow();
    await sync(numbersRead(async () => { throw new MetaApiError("throttled", "limit (DEMO)"); }));
    const igRetry = (await sourceRow("instagram")).next_retry_at.getTime();
    expect(igRetry).toBeGreaterThanOrEqual(t0 + 15_000);
    expect(igRetry).toBeLessThanOrEqual(appNow() + 60 * 60_000);
    // posts, with Meta's own wait
    const before = appNow();
    await sync(countingFactory({ inner: listing(async () => { throw new MetaApiError("throttled", "limit (DEMO)", { retryAfterMs: 60_000 }); }) }).factory);
    const fbRetry = (await sourceRow("facebook")).next_retry_at.getTime();
    expect(fbRetry).toBeGreaterThanOrEqual(before + 60_000);
    expect(fbRetry).toBeLessThanOrEqual(appNow() + 60_000);
  });

  it("after a throttle, the next refresh reads the posts not yet read first", async () => {
    await grantScopes("read_insights", "instagram_manage_insights");
    let igReads = 0;
    await sync(numbersRead(async (real, ...args) => {
      if (args[0] === "instagram" && ++igReads > 1) throw new MetaApiError("throttled", "limit (DEMO)", { retryAfterMs: 1000 });
      return real(...args);
    }));
    // newest first on a first read: the reel (6 days) was read, then the throttle
    expect((await db()`select p.source_id from organic_numbers n join organic_posts p on p.id = n.post_id where p.platform = 'instagram'`).map((r) => r.source_id)).toEqual(["demo_ig_rd_reel_1"]);
    const order: string[] = [];
    await sync(numbersRead(async (real, ...args) => {
      if (args[0] === "instagram") order.push(args[3]);
      return real(...args);
    }));
    expect(order).toEqual(["demo_ig_rd_image_1", "demo_ig_rd_carousel_1", "demo_ig_rd_reel_1"]);
    expect(await sourceRow("instagram")).toMatchObject({ retry_count: 0, next_retry_at: null, last_error: null, numbers_access: "ok" });
  });

  it("a stale numbers job of an older refresh changes nothing on the source", async () => {
    await grantScopes("read_insights", "instagram_manage_insights");
    await sync();
    const [ig] = await db()<{ id: string; checkpoint: { run: string; startedAt: string } }[]>`select id, checkpoint from organic_sources where platform = 'instagram'`;
    await db()`delete from organic_numbers`;
    const state = async () => (await db()`select access, numbers_access, numbers_missing_permission, last_error, retry_count, next_retry_at from organic_sources where id = ${ig.id}`)[0];
    const before = await state();
    for (const err of [new MetaApiError("permission", "(#200) Requires instagram_manage_insights permission (DEMO)"), new MetaApiError("auth", "revoked (DEMO)"),
      new MetaApiError("throttled", "limit (DEMO)"), new MetaApiError("policy", "no (DEMO)")]) {
      await db()`update organic_sources set checkpoint = ${db().json(ig.checkpoint as never)} where id = ${ig.id}`;
      const job: OrganicPayload = { brandId: brand, sourceRowId: ig.id, step: "numbers", cursor: null, run: ig.checkpoint.run, startedAt: ig.checkpoint.startedAt, mode: "complete" };
      await organicSyncPage(job, numbersRead(async () => {
        await db()`update organic_sources set checkpoint = checkpoint || '{"run": "a-newer-run"}'::jsonb where id = ${ig.id}`;
        throw err;
      }));
      expect(await state()).toEqual(before);
    }
    // a read that succeeds after the takeover is not stored either
    await db()`update organic_sources set checkpoint = ${db().json(ig.checkpoint as never)} where id = ${ig.id}`;
    const job: OrganicPayload = { brandId: brand, sourceRowId: ig.id, step: "numbers", cursor: null, run: ig.checkpoint.run, startedAt: ig.checkpoint.startedAt, mode: "complete" };
    await organicSyncPage(job, numbersRead(async (real, ...args) => {
      await db()`update organic_sources set checkpoint = checkpoint || '{"run": "a-newer-run"}'::jsonb where id = ${ig.id}`;
      return real(...args);
    }));
    expect((await db()`select count(*)::int as n from organic_numbers`)[0].n).toBe(0);
    expect(await state()).toEqual(before);
  });

  it("the extra permissions are asked for only on purpose", () => {
    expect(scopesFor([])).not.toContain("read_insights");
    expect(scopesFor(["manage"])).not.toContain("instagram_manage_insights");
    expect(scopesFor(["organic"])).toEqual(expect.arrayContaining(["read_insights", "instagram_manage_insights"]));
    expect(requestedFeatures("organic")).toEqual(["organic"]);
    expect(requestedFeatures("organic,bogus,manage")).toEqual(["organic", "manage"]);
    expect(requestedFeatures(null)).toEqual([]);
    expect(Object.values(NUMBERS_PERMISSION).sort()).toEqual(["instagram_manage_insights", "read_insights"]);
  });
});
