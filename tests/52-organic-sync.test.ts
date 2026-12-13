import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, sys } from "./helpers";
import { organicBrand, ORGANIC_KINDS } from "./organic-helpers";
import { countingFactory } from "./cycle-helpers";
import { withBrandScope } from "@/lib/db";
import { startLibrarySync, storePosts } from "@/library/sync";
import { ensureOrganicSource, markOrganicDeleted, organicFingerprint, storeOrganicNumbers, storeOrganicPosts } from "@/library/organic";
import type { OrganicPlatform, OrganicPost } from "@/meta/types";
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

  it("a published post and the promotable listing share one library row and keep the promotable details", async () => {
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
});

describe("the organic sync inside the library refresh", () => {
  const sync = async (factory?: Parameters<typeof drain>[0]) => {
    await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
    return drain(factory, 200, ORGANIC_KINDS);
  };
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

  it("the promotable listing stays authoritative for the shared library row: the stored link never flip-flops", async () => {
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
