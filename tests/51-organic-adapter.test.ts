import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter, sys } from "./helpers";
import { grantScopes, organicBrand, secondPage } from "./organic-helpers";
import { GraphAdapter, IG_MEDIA_FIELDS, IG_MEDIA_SINGLE_FIELDS, metricValue, PUBLISHED_POST_FIELDS } from "@/meta/graph-adapter";
import { PagingFault } from "@/meta/errors";
import { ADS_POSTS_NOT_ACCEPTED, ADS_POSTS_NOT_LISTED, pagePostsCursor } from "@/meta/page-posts";
import { GraphClient } from "@/meta/graph-client";
import { ensureOrganicSource, storeOrganicPosts } from "@/library/organic";
import type { OrganicFormat, OrganicPlatform } from "@/meta/types";

/** Organic inventory reads (brief step 7): published Page posts, Instagram media and their numbers. Reads only. */
const demo = () => new DemoAdapter();
let brand: string;

beforeAll(async () => {
  ({ brand } = await organicBrand());
});
afterEach(async () => {
  await DemoAdapter.clearFaults(db());
  DemoAdapter.historyPageSize = 50;
});

describe("organic reads (simulated)", () => {
  it("the simulated Page lists its published posts, never its dark or deleted ones", async () => {
    await DemoAdapter.seedAudienceFixture(db()); // adds a dark, a hidden and a deleted post
    const r = await demo().listPublishedPosts("demo_page_rd", null);
    expect(r.items.map((p) => p.sourceId).sort()).toEqual(["demo_page_rd_hidden_1", "demo_page_rd_ineligible_1", "demo_page_rd_pub_1", "demo_page_rd_pub_2", "demo_page_rd_pub_3"]);
    expect(r.items.find((p) => p.sourceId === "demo_page_rd_pub_1")).toMatchObject({ platform: "facebook", ownerId: "demo_page_rd", format: "video", mediaRef: "org_vid_shared", ctaLink: "https://rdmorales.example/masterclass" });
  });

  it("the simulated Instagram account lists a reel, an image and a carousel that Meta will not promote", async () => {
    const r = await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null);
    expect(r.items.map((m) => [m.sourceId, m.format, m.productType, m.eligibleForPromotion])).toEqual([
      ["demo_ig_rd_carousel_1", "carousel", "FEED", false], ["demo_ig_rd_image_1", "image", "FEED", true], ["demo_ig_rd_reel_1", "video", "REELS", true]]);
    expect(r.items[0].children).toHaveLength(3);
    expect(r.items.every((m) => m.platform === "instagram" && m.ownerId === "demo_ig_rd" && !m.sourceId.includes("demo_page"))).toBe(true);
  });

  it("numbers come with their denominator; a missing permission is an error, never zeros", async () => {
    expect(await demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "video")).toEqual({ sourceId: "demo_ig_rd_reel_1", reach: 8000n, views: 15000n, engagements: 640n, saves: 210n, shares: 95n, clicks: null, unavailable: ["clicks"] });
    await DemoAdapter.injectFault(db(), "perm", { type: "permission_missing", permission: "instagram_manage_insights" });
    await expect(demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "video")).rejects.toMatchObject({ errorClass: "permission" });
  });

  it("a post with no numbers says every figure is unavailable; Facebook numbers need read_insights", async () => {
    expect(await demo().getOrganicNumbers("facebook", "demo_page_rd", "demo_page_rd", "demo_page_rd_pub_3", "video")).toEqual({
      sourceId: "demo_page_rd_pub_3", reach: null, views: null, engagements: null, saves: null, shares: null, clicks: null,
      unavailable: ["reach", "views", "engagements", "saves", "shares", "clicks"] });
    expect(await demo().getOrganicNumbers("facebook", "demo_page_rd", "demo_page_rd", "demo_page_rd_pub_2", "image")).toMatchObject({ reach: 900n, engagements: 30n, views: null });
    await DemoAdapter.injectFault(db(), "perm", { type: "permission_missing", permission: "read_insights" });
    // sticky: every call fails until the fault is cleared, and the posts themselves stay readable
    for (let i = 0; i < 2; i++) {
      await expect(demo().getOrganicNumbers("facebook", "demo_page_rd", "demo_page_rd", "demo_page_rd_pub_1", "video")).rejects.toMatchObject({ errorClass: "permission", message: "(#200) Requires read_insights permission (DEMO)" });
    }
    expect((await demo().listPublishedPosts("demo_page_rd", null)).items.length).toBeGreaterThan(0);
  });

  it("missing post or Instagram permissions stop the read with the permission's name", async () => {
    await DemoAdapter.injectFault(db(), "perm-fb", { type: "permission_missing", permission: "pages_read_engagement" });
    await expect(demo().listPublishedPosts("demo_page_rd", null)).rejects.toMatchObject({ errorClass: "permission", message: expect.stringContaining("pages_read_engagement") });
    await DemoAdapter.clearFaults(db());
    await DemoAdapter.injectFault(db(), "perm-ig", { type: "permission_missing", permission: "instagram_basic" });
    await expect(demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).rejects.toMatchObject({ errorClass: "permission" });
    await expect(demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1")).rejects.toMatchObject({ errorClass: "permission" });
  });

  it("one Instagram media is read back, and a deleted one is reported gone", async () => {
    expect(await demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1")).toMatchObject({ sourceId: "demo_ig_rd_reel_1", productType: "REELS", format: "video" });
    await DemoAdapter.humanEdit(db(), "demo_ig_rd_image_1", { unavailable: true });
    expect(await demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_rd_image_1")).toMatchObject({ missing: "deleted" });
    expect((await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).items.map((m) => m.sourceId)).not.toContain("demo_ig_rd_image_1");
    await DemoAdapter.humanEdit(db(), "demo_ig_rd_image_1", { unavailable: false });
  });

  it("two Pages can share one video and stay two posts", async () => {
    await secondPage(brand);
    const shop = await demo().listPublishedPosts("demo_page_shop", null);
    expect(shop.items).toEqual([expect.objectContaining({ sourceId: "demo_page_shop_pub_1", ownerId: "demo_page_shop", mediaRef: "org_vid_shared" })]);
  });

  it("duplicate pagination: an overlapping page repeats the last item, a stuck cursor repeats itself", async () => {
    DemoAdapter.historyPageSize = 2;
    await DemoAdapter.injectFault(db(), "dup", { type: "duplicate_page", edge: "ig_media", mode: "overlap", times: 1 });
    const p1 = await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null);
    const p2 = await demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", p1.nextCursor);
    expect(p2.items[0].sourceId).toBe(p1.items[p1.items.length - 1].sourceId);
    expect(p2.nextCursor).toBeNull();
    await DemoAdapter.injectFault(db(), "stuck", { type: "duplicate_page", edge: "published_posts", mode: "same_cursor", times: 1 });
    const f1 = await demo().listPublishedPosts("demo_page_rd", null);
    const f2 = await demo().listPublishedPosts("demo_page_rd", f1.nextCursor);
    expect(f2.nextCursor).toBe(f1.nextCursor);
    const f3 = await demo().listPublishedPosts("demo_page_rd", f2.nextCursor); // the fault is used up
    expect(f3.items.map((p) => p.sourceId)).toEqual(f2.items.map((p) => p.sourceId));
  });

  it("the simulator reports only the figures the live adapter asks for (Facebook has no saves or shares)", async () => {
    expect(await demo().getOrganicNumbers("facebook", "demo_page_rd", "demo_page_rd", "demo_page_rd_pub_1", "video")).toEqual({
      sourceId: "demo_page_rd_pub_1", reach: 4200n, views: 6100n, engagements: 310n, saves: null, shares: null, clicks: 131n, unavailable: ["saves", "shares"] });
    // views are asked for videos only
    expect((await demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1", "image")).unavailable).toEqual(["views", "clicks"]);
  });

  it("ownership: another account's media, another owner's post or an unlinked account is a permission error, never data", async () => {
    await expect(demo().listInstagramMedia("demo_ig_rd", "demo_page_shop", null)).rejects.toMatchObject({ errorClass: "permission" });
    await expect(demo().getInstagramMedia("demo_ig_rd", "demo_page_shop", "demo_ig_rd_reel_1")).rejects.toMatchObject({ errorClass: "permission" });
    await DemoAdapter.seedOrganicFixture(db());
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('demo_ig_other', 'ig_media', 'demo_ig_other_1', ${db().json({ id: "demo_ig_other_1", account: "demo_ig_other", level: "ig_media", media_type: "IMAGE" } as never)}) on conflict do nothing`;
    await expect(demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_other_1")).rejects.toMatchObject({ errorClass: "permission" });
    await expect(demo().getOrganicNumbers("facebook", "demo_page_rd", "demo_page_rd", "demo_page_shop_pub_1", "video")).rejects.toMatchObject({ errorClass: "permission" });
    await expect(demo().getOrganicNumbers("facebook", "demo_page_shop", "demo_page_rd", "demo_page_shop_pub_1", "video")).rejects.toMatchObject({ errorClass: "permission" });
    await expect(demo().getOrganicNumbers("instagram", "demo_ig_rd", "demo_page_shop", "demo_ig_rd_reel_1", "video")).rejects.toMatchObject({ errorClass: "permission" });
  });

  it("seeding twice changes nothing, and granting scopes adds to the connection", async () => {
    const before = await db()`select kind, meta_id, data from demo_meta_state where kind in ('post', 'ig_media') order by kind, meta_id`;
    await DemoAdapter.seedOrganicFixture(db());
    expect(await db()`select kind, meta_id, data from demo_meta_state where kind in ('post', 'ig_media') order by kind, meta_id`).toEqual(before);
    await grantScopes("read_insights", "instagram_manage_insights");
    const [c] = await db()<{ scopes: string[] }[]>`select scopes from meta_connections limit 1`;
    expect(c.scopes).toEqual(expect.arrayContaining(["read_insights", "instagram_manage_insights", "pages_read_engagement"]));
  });
});

describe("organic reads (live adapter, injected fetch)", () => {
  it("the live adapter asks the pinned version with explicit fields and maps a reel", async () => {
    const seen: URL[] = [];
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
      return new Response(JSON.stringify(url.pathname.endsWith("/media") ? { data: [{ id: "17900000000000001", media_type: "VIDEO", media_product_type: "REELS", caption: "Hi", timestamp: "2026-12-01T00:00:00+0000", boost_eligibility_info: { eligible_to_boost: true } }] } : { access_token: "PAGE" })); });
    const r = await g.listInstagramMedia("17841400000000000", "1000", null);
    const media = seen.find((u) => u.pathname.endsWith("/media"))!;
    expect(media.pathname).toBe("/v27.0/17841400000000000/media");
    expect(media.searchParams.get("fields")).toBe(IG_MEDIA_FIELDS);
    expect(r.items[0]).toMatchObject({ platform: "instagram", sourceId: "17900000000000001", ownerId: "17841400000000000", format: "video", productType: "REELS", eligibleForPromotion: true });
    expect(JSON.stringify(r)).not.toContain("PAGE");
  });

  it("published posts are read with the Page token and mapped; the paging URL never comes back", async () => {
    const seen: URL[] = [];
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
      if (url.pathname.endsWith("/published_posts")) {
        return new Response(JSON.stringify({ data: [{ id: "1000_2000", message: "Hello", created_time: "2026-12-01T00:00:00+0000", permalink_url: "https://www.facebook.com/1000/posts/2000", is_published: true,
          from: { id: "1000", name: "RD" }, call_to_action: { type: "LEARN_MORE", value: { link: "https://rdmorales.example/masterclass" } }, attachments: { data: [{ media_type: "video", target: { id: "3000" } }] } }],
          paging: { cursors: { after: "AFTER1" }, next: "https://graph.facebook.com/v27.0/1000/published_posts?access_token=PAGE&after=AFTER1" } }));
      }
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    const r = await g.listPublishedPosts("1000", null);
    const call = seen.find((u) => u.pathname.endsWith("/published_posts"))!;
    expect(call.pathname).toBe("/v27.0/1000/published_posts");
    expect(call.searchParams.get("fields")).toBe(PUBLISHED_POST_FIELDS);
    expect(call.searchParams.get("limit")).toBe("50");
    expect(r.nextCursor).toBe("AFTER1");
    expect(r.items[0]).toMatchObject({ platform: "facebook", sourceId: "1000_2000", ownerId: "1000", ownerName: "RD", format: "video", mediaRef: "3000", ctaType: "LEARN_MORE", ctaLink: "https://rdmorales.example/masterclass", isPublished: true });
    expect(JSON.stringify(r)).not.toContain("PAGE");
  });

  it("an unparseable timestamp maps to no time (never an Invalid Date), and that item is stored with its page", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u));
      if (url.pathname.endsWith("/published_posts")) {
        return new Response(JSON.stringify({ data: [
          { id: "1000_1", message: "Bad time", created_time: "not a time", updated_time: "also bad", is_published: true },
          { id: "1000_2", message: "Good time", created_time: "2026-12-01T00:00:00+0000", is_published: true }] }));
      }
      if (url.pathname.endsWith("/media")) return new Response(JSON.stringify({ data: [{ id: "1790", media_type: "IMAGE", timestamp: "yesterday-ish" }] }));
      if (url.pathname.endsWith("/ads_posts")) return new Response(JSON.stringify({ data: [{ id: "1000_3", created_time: "soon" }] }));
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    const fb = await g.listPublishedPosts("1000", null);
    expect(fb.items.map((p) => [p.sourceId, p.publishedAt, p.updatedAt])).toEqual([["1000_1", null, null], ["1000_2", new Date("2026-12-01T00:00:00Z"), null]]);
    const ig = await g.listInstagramMedia("1784", "1000", null);
    expect(ig.items[0].publishedAt).toBeNull();
    expect((await g.listPagePosts("1000", null)).items[0].createdTime).toBeNull(); // the Page posts listing's mapping too
    expect((await g.listPagePosts("1000", pagePostsCursor("ads_posts", null))).items[0].createdTime).toBeNull(); // and its ads_posts edge's
    // the whole page stores: the bad item with no time, so it is never ranked by age
    const [conn] = await db()<{ id: string }[]>`select id from meta_connections limit 1`;
    const src = await sys((tx) => ensureOrganicSource(tx, brand, { platform: "facebook", ownerId: "1000", pageId: "1000", connectionId: conn.id }));
    expect(await sys((tx) => storeOrganicPosts(tx, brand, src, fb.items, new Date()))).toEqual({ inserted: 2, updated: 0 });
    expect(await db()`select source_id, published_at from organic_posts where source_row_id = ${src} order by source_id`).toEqual([
      { source_id: "1000_1", published_at: null }, { source_id: "1000_2", published_at: new Date("2026-12-01T00:00:00Z") }]);
  });

  it("a page that says there is a next page but gives no cursor is a paging fault, never the last page (both edges, both twins)", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u));
      if (url.pathname.endsWith("/published_posts") || url.pathname.endsWith("/media")) {
        return new Response(JSON.stringify({ data: [{ id: "1000_1", timestamp: "2026-12-01T00:00:00+0000" }], paging: { next: "https://graph.facebook.com/v27.0/1000/published_posts?after=" } }));
      }
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    const fault = { errorClass: "invalid", name: "PagingFault", message: "Meta said the listing has a next page but gave no position to continue from" };
    await expect(g.listPublishedPosts("1000", null)).rejects.toMatchObject(fault);
    await expect(g.listInstagramMedia("1784", "1000", "AFTER1")).rejects.toMatchObject(fault);
    // the simulated twin produces the same shape on the page it is told to
    DemoAdapter.historyPageSize = 2;
    await DemoAdapter.injectFault(db(), "nocur", { type: "paging_fault", edge: "published_posts", at: "2", times: 1 });
    const p1 = await demo().listPublishedPosts("demo_page_rd", null);
    expect(p1.nextCursor).toBe("2");
    await expect(demo().listPublishedPosts("demo_page_rd", "2")).rejects.toMatchObject(fault);
    expect((await demo().listPublishedPosts("demo_page_rd", "2")).items.length).toBeGreaterThan(0); // used up
    await DemoAdapter.injectFault(db(), "nocur-ig", { type: "paging_fault", edge: "ig_media", times: 1 });
    await expect(demo().listInstagramMedia("demo_ig_rd", "demo_page_rd", null)).rejects.toMatchObject(fault);
  });

  it("insights map Meta's metric names and list what Meta left out", async () => {
    const seen: URL[] = [];
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
      if (url.pathname.endsWith("/insights")) return new Response(JSON.stringify({ data: [{ name: "reach", period: "lifetime", values: [{ value: 8000 }] }, { name: "saved", values: [{ value: 210 }] }, { name: "total_interactions", total_value: { value: 640 } }] }));
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    const n = await g.getOrganicNumbers("instagram", "17841400000000000", "1000", "17900000000000001", "video");
    const call = seen.find((u) => u.pathname.endsWith("/insights"))!;
    expect(call.pathname).toBe("/v27.0/17900000000000001/insights");
    expect(n).toEqual({ sourceId: "17900000000000001", reach: 8000n, views: null, engagements: 640n, saves: 210n, shares: null, clicks: null, unavailable: ["views", "shares", "clicks"] });
  });

  /** A live adapter whose insights answer every metric it was asked for (reactions as a breakdown). */
  function answeringAdapter(seen: URL[] = []) {
    return new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
      if (url.pathname.endsWith("/insights")) {
        return new Response(JSON.stringify({ data: (url.searchParams.get("metric") ?? "").split(",").map((name) => ({ name, values: [{ value: name === "post_reactions_by_type_total" ? { like: 3, love: 1 } : 7 }] })) }));
      }
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
  }

  it("the twins agree on which figures exist: a Facebook video, an Instagram reel and an Instagram image", async () => {
    const cases: Array<[OrganicPlatform, string, string, OrganicFormat]> = [
      ["facebook", "demo_page_rd", "demo_page_rd_pub_1", "video"], ["instagram", "demo_ig_rd", "demo_ig_rd_reel_1", "video"], ["instagram", "demo_ig_rd", "demo_ig_rd_image_1", "image"]];
    for (const [platform, owner, id, format] of cases) {
      const sim = await demo().getOrganicNumbers(platform, owner, "demo_page_rd", id, format);
      const live = await answeringAdapter().getOrganicNumbers(platform, platform === "facebook" ? "1000" : "1784", "1000", platform === "facebook" ? "1000_1" : "1790", format);
      expect([platform, format, sim.unavailable]).toEqual([platform, format, live.unavailable]);
    }
  });

  it("pins the metric= query: views only for videos, no saves or shares on Facebook", async () => {
    const seen: URL[] = [];
    const g = answeringAdapter(seen);
    const fb = await g.getOrganicNumbers("facebook", "1000", "1000", "1000_1", "video");
    await g.getOrganicNumbers("instagram", "1784", "1000", "1790", "image");
    await g.getOrganicNumbers("instagram", "1784", "1000", "1791", "video");
    expect(seen.filter((u) => u.pathname.endsWith("/insights")).map((u) => [u.pathname, u.searchParams.get("metric")])).toEqual([
      ["/v27.0/1000_1/insights", "post_impressions_unique,post_video_views,post_reactions_by_type_total,post_clicks"],
      ["/v27.0/1790/insights", "reach,total_interactions,saved,shares"],
      ["/v27.0/1791/insights", "reach,views,total_interactions,saved,shares"]]);
    expect(fb.engagements).toBe(4n); // the reactions breakdown summed
  });

  it("one adapter (one job) asks for a Page's token once, however many posts it reads numbers for", async () => {
    const seen: URL[] = [];
    const g = answeringAdapter(seen);
    for (const id of ["1000_1", "1000_2", "1000_3"]) await g.getOrganicNumbers("facebook", "1000", "1000", id, "image");
    expect(seen.filter((u) => u.pathname === "/v27.0/1000")).toHaveLength(1);
    expect(seen).toHaveLength(4);
    // a failed token read is not kept: the next call asks again
    let fail = true;
    const f = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u));
      if (url.pathname === "/v27.0/1000" && fail) { fail = false; return new Response(JSON.stringify({ error: { message: "Temporary", code: 2 } }), { status: 500 }); }
      if (url.pathname.endsWith("/insights")) return new Response(JSON.stringify({ data: [] }));
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    await expect(f.getOrganicNumbers("facebook", "1000", "1000", "1000_1", "image")).rejects.toBeTruthy();
    await expect(f.getOrganicNumbers("facebook", "1000", "1000", "1000_1", "image")).resolves.toMatchObject({ reach: null });
  });

  it("an empty breakdown is a real zero", () => {
    expect(metricValue({})).toBe(0n);
    expect(metricValue({ like: 2, wow: "3" })).toBe(5n);
    expect(metricValue({ like: "x" })).toBeNull();
    expect(metricValue(undefined)).toBeNull();
  });

  it("refuses ids that are not numeric Graph ids before any call, without echoing them", async () => {
    let calls = 0;
    const g = new GraphAdapter("TOKEN", undefined, async () => { calls++; return new Response(JSON.stringify({ access_token: "PAGE" })); });
    for (const bad of ["https://evil.example/x", "123/../me/accounts", "me", ""]) {
      const attempts = [
        () => g.listPublishedPosts(bad, null), () => g.listInstagramMedia(bad, "1000", null), () => g.listInstagramMedia("1784", bad, null),
        () => g.getInstagramMedia("1784", "1000", bad), () => g.getInstagramMedia(bad, "1000", "1790"),
        () => g.getOrganicNumbers("instagram", "1784", "1000", bad, "image"), () => g.getOrganicNumbers("facebook", "1000", bad, "1000_1", "video"),
      ];
      for (const a of attempts) {
        const err = await a().catch((e) => e);
        expect(err).toMatchObject({ errorClass: "invalid" });
        if (bad.length > 2) expect(String(err.message)).not.toContain(bad); // "me" is a word of the message itself
      }
    }
    expect(calls).toBe(0);
  });

  it("the Graph client sends its token only to Meta's Graph host", async () => {
    const seen: string[] = [];
    const c = new GraphClient({ accessToken: "TOKEN", fetchImpl: async (u) => { seen.push(String(u)); return new Response(JSON.stringify({ ok: true })); } });
    for (const bad of ["https://evil.example/v27.0/me", "http://graph.facebook.com/v27.0/me", "https://graph.facebook.com.evil.example/x", "https://user:pw@graph.facebook.com/x", "//evil.example/x", "javascript:alert(1)"]) {
      const err = await c.get(bad).catch((e: Error) => e);
      expect(err).toMatchObject({ errorClass: "invalid" });
      expect(String((err as Error).message)).not.toMatch(/TOKEN|evil/);
      await expect(c.post(bad, {})).rejects.toMatchObject({ errorClass: "invalid" });
    }
    expect(seen).toEqual([]);
    expect(await c.get("https://graph.facebook.com/v27.0/1000/published_posts?after=A")).toEqual({ ok: true });
    expect(await c.get("1000")).toEqual({ ok: true });
    expect(seen.map((u) => new URL(u).host)).toEqual(["graph.facebook.com", "graph.facebook.com"]);
  });

  it("a permission error from Meta stays an error and carries no token", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async (u) => {
      const url = new URL(String(u));
      if (url.pathname.endsWith("/insights")) return new Response(JSON.stringify({ error: { code: 10, message: "(#10) Requires instagram_manage_insights permission" } }), { status: 400 });
      return new Response(JSON.stringify({ access_token: "PAGE" }));
    });
    const err = await g.getOrganicNumbers("instagram", "1784", "1000", "1790", "image").catch((e) => e);
    expect(err).toMatchObject({ errorClass: "permission" });
    expect(String(err.message)).not.toMatch(/TOKEN|PAGE/);
  });
});

describe("the live single-post read: the Page token read keeps its own failure", () => {
  /** A live adapter whose Page token read answers `token`; the post read answers a video post. */
  const withToken = (token: () => Response) => new GraphAdapter("TOKEN", undefined, async (u) => {
    const url = new URL(String(u));
    if (url.pathname === "/v27.0/1000") return token();
    return new Response(JSON.stringify({ id: "1000_1", message: "Hi", attachments: { data: [{ media_type: "video", target: { id: "77" } }] } }));
  });
  const err = (status: number, code: number, message: string) => () => new Response(JSON.stringify({ error: { message, code } }), { status });

  it("a throttle or an outage on the token read is that error, never a gone post; a refusal is inaccessible with Meta's words in detail only", async () => {
    await expect(withToken(err(400, 4, "Application request limit reached")).getPost("1000", "1000_1")).rejects.toMatchObject({ errorClass: "throttled" });
    await expect(withToken(err(500, 2, "Service temporarily unavailable")).getPost("1000", "1000_1")).rejects.toMatchObject({ errorClass: "transient" });
    const refused = await withToken(err(403, 10, "(#10) The user has no role on this Page")).getPost("1000", "1000_1");
    expect(refused).toEqual({ missing: "inaccessible", detail: "No Page access: the connected Meta user needs a role on this Page (Meta: (#10) The user has no role on this Page)" });
    expect(JSON.stringify(refused)).not.toMatch(/TOKEN|PAGE_TOKEN/);
    expect(await withToken(() => new Response(JSON.stringify({}))).getPost("1000", "1000_1")).toMatchObject({ missing: "inaccessible" });
    // the token read answers: the post maps through the one shared mapping (a video with its video id)
    expect(await withToken(() => new Response(JSON.stringify({ access_token: "PAGE_TOKEN" }))).getPost("1000", "1000_1")).toMatchObject({ mediaType: "video", videoId: "77" });
  });
});

describe("Page posts for the library (live adapter, injected fetch): published_posts, then ads_posts; never promotable_posts", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const metaError = (status: number, code: number, message: string) => json({ error: { code, message, type: "OAuthException" } }, status);
  /** A live adapter whose Page token read answers, published_posts gives two pages and ads_posts answers with `ads`. */
  function pagePostsAdapter(seen: URL[], ads: (url: URL) => Response) {
    return new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u)); seen.push(url);
      if (url.pathname.endsWith("/published_posts")) {
        return url.searchParams.get("after") === "P1"
          ? json({ data: [{ id: "1000_2", message: "Second", is_published: true, created_time: "2026-12-02T00:00:00+0000" }, { id: "1000_9", message: "Also in ads", is_published: true }] })
          : json({ data: [{ id: "1000_1", message: "First", is_published: true, is_eligible_for_promotion: true, attachments: { data: [{ media_type: "video", target: { id: "77" } }] } }],
            paging: { cursors: { after: "P1" }, next: "https://graph.facebook.com/v27.0/1000/published_posts?access_token=PAGE&after=P1" } });
      }
      if (url.pathname.endsWith("/ads_posts")) return ads(url);
      if (url.pathname.endsWith("/promotable_posts")) return metaError(400, 100, "(#100) Tried accessing nonexisting field (promotable_posts)");
      return json({ access_token: "PAGE" });
    });
  }
  async function listAll(g: GraphAdapter) {
    const pages: Array<Awaited<ReturnType<GraphAdapter["listPagePosts"]>>> = [];
    let cursor: string | null = null;
    do {
      const r: Awaited<ReturnType<GraphAdapter["listPagePosts"]>> = await g.listPagePosts("1000", cursor);
      pages.push(r);
      cursor = r.nextCursor;
    } while (cursor !== null && pages.length < 10);
    return pages;
  }

  it("lists the published posts, then the posts made inside ads, as one listing across pages; promotable_posts is never asked for", async () => {
    const seen: URL[] = [];
    const g = pagePostsAdapter(seen, (url) => url.searchParams.get("after") === "A1"
      ? json({ data: [{ id: "1000_8", message: "Inline ad post", is_published: false }, { id: "1000_9", message: "Also in ads", is_published: true }] })
      : json({ data: [{ id: "1000_7", message: "Dark post" }], paging: { cursors: { after: "A1" }, next: "https://graph.facebook.com/v27.0/1000/ads_posts?access_token=PAGE&after=A1" } }));
    const pages = await listAll(g);
    expect(seen.some((u) => u.pathname.endsWith("/promotable_posts"))).toBe(false);
    expect(pages).toHaveLength(4);
    expect(pages.flatMap((p) => p.items.map((i) => [i.id, i.isPublished]))).toEqual([
      ["1000_1", true], ["1000_2", true], ["1000_9", true], ["1000_7", false], ["1000_8", false], ["1000_9", true]]);
    expect(pages.at(-1)!.nextCursor).toBeNull();
    expect(pages.every((p) => !p.attention)).toBe(true);
    // the Page's own token, the same fields on both edges, Meta's own cursor per edge, posts made inside ads included
    const pub = seen.filter((u) => u.pathname.endsWith("/published_posts"));
    const ads = seen.filter((u) => u.pathname.endsWith("/ads_posts"));
    expect(pub.map((u) => u.pathname)).toEqual(["/v27.0/1000/published_posts", "/v27.0/1000/published_posts"]);
    expect(pub.map((u) => u.searchParams.get("after"))).toEqual([null, "P1"]);
    expect(ads.map((u) => u.searchParams.get("after"))).toEqual([null, "A1"]);
    expect(ads.every((u) => u.searchParams.get("include_inline_create") === "true")).toBe(true);
    expect(ads.every((u) => u.searchParams.get("exclude_dynamic_ads") === "true")).toBe(true); // posts generated by catalog ads are left out
    expect([...pub, ...ads].every((u) => u.searchParams.get("access_token") === "PAGE")).toBe(true);
    expect(new Set([...pub, ...ads].map((u) => u.searchParams.get("fields"))).size).toBe(1);
    expect(pub[0].searchParams.get("fields")).toContain("is_eligible_for_promotion");
    expect(pages[0].items[0]).toMatchObject({ pageMetaId: "1000", mediaType: "video", videoId: "77", eligibleForPromotion: true });
    // the composite cursor carries only the edge and Meta's cursor: never a paging URL or a token
    expect(JSON.stringify(pages.map((p) => p.nextCursor))).not.toMatch(/PAGE|TOKEN|graph\.facebook/);
  });

  it("a permission refusal of ads_posts keeps the published posts and ends the listing cleanly with the fixed reason, never Meta's text", async () => {
    const seen: URL[] = [];
    const g = pagePostsAdapter(seen, () => metaError(403, 200, "(#200) Requires pages_manage_ads permission to manage the object"));
    const pages = await listAll(g);
    expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(["1000_1", "1000_2", "1000_9"]);
    const last = pages.at(-1)!;
    expect(last).toMatchObject({ items: [], nextCursor: null, attention: ADS_POSTS_NOT_LISTED });
    expect(ADS_POSTS_NOT_LISTED).toBe("Posts made inside ads are not listed: Meta needs campaign management allowed for that.");
    expect(JSON.stringify(pages)).not.toMatch(/#200|pages_manage_ads/);
    expect(seen.some((u) => u.pathname.endsWith("/promotable_posts"))).toBe(false);
  });

  it("Meta's invalid-request refusal (code 100) of ads_posts ends the listing with its own fixed reason, never Meta's text; on published_posts it stays the error", async () => {
    const nonexisting = () => metaError(400, 100, "(#100) Tried accessing nonexisting field (promotable_id) on node type (PagePost)");
    const pages = await listAll(pagePostsAdapter([], nonexisting));
    expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(["1000_1", "1000_2", "1000_9"]);
    expect(pages.at(-1)).toMatchObject({ items: [], nextCursor: null, attention: ADS_POSTS_NOT_ACCEPTED });
    expect(ADS_POSTS_NOT_ACCEPTED).toBe("Posts made inside ads are not listed: Meta did not accept the request for them.");
    expect(JSON.stringify(pages)).not.toMatch(/#100|nonexisting|promotable_id/);
    // the same answer on the published edge, or on the Page token read, fails the listing as before
    const onPublished = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u));
      if (url.pathname.endsWith("/published_posts")) return nonexisting();
      return json({ access_token: "PAGE" });
    });
    await expect(onPublished.listPagePosts("1000", null)).rejects.toMatchObject({ errorClass: "invalid", info: { code: 100 } });
    const onToken = new GraphAdapter("TOKEN", undefined, async () => nonexisting());
    await expect(onToken.listPagePosts("1000", pagePostsCursor("ads_posts", null))).rejects.toMatchObject({ errorClass: "invalid", info: { code: 100 } });
  });

  it("any other error on ads_posts stays the error it is (throttle, outage, expired sign-in)", async () => {
    const fromAds = pagePostsCursor("ads_posts", null);
    await expect(pagePostsAdapter([], () => metaError(400, 4, "Application request limit reached")).listPagePosts("1000", fromAds)).rejects.toMatchObject({ errorClass: "throttled" });
    await expect(pagePostsAdapter([], () => metaError(500, 2, "Service temporarily unavailable")).listPagePosts("1000", fromAds)).rejects.toMatchObject({ errorClass: "transient" });
    await expect(pagePostsAdapter([], () => metaError(400, 190, "Error validating access token")).listPagePosts("1000", fromAds)).rejects.toMatchObject({ errorClass: "auth" });
  });

  it("a cursor kept from the retired listing starts again at the first page of published_posts (a read: nothing is lost)", async () => {
    const seen: URL[] = [];
    const r = await pagePostsAdapter(seen, () => json({ data: [] })).listPagePosts("1000", "QVFIUOLDPROMOTABLE");
    expect(r.items[0].id).toBe("1000_1");
    expect(seen.filter((u) => u.pathname.endsWith("/published_posts")).map((u) => u.searchParams.get("after"))).toEqual([null]);
  });

  it("a refusal of the published posts is still the error it is (the Page itself is refused, not only the ads posts)", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async (u) => { const url = new URL(String(u));
      if (url.pathname.endsWith("/published_posts")) return metaError(403, 10, "(#10) The user has no role on this Page");
      return json({ access_token: "PAGE" });
    });
    await expect(g.listPagePosts("1000", null)).rejects.toMatchObject({ errorClass: "permission" });
  });
});

describe("every older live listing: a next page without a cursor is a paging fault, never the end", () => {
  /** Every list answer says there is more and gives no cursor; a Page token read gets a token. */
  const seen: string[] = [];
  const g = new GraphAdapter("TOKEN", undefined, async (u) => {
    const url = new URL(String(u));
    seen.push(url.pathname);
    if (url.pathname === "/v27.0/1000" && url.searchParams.get("fields") === "access_token") return new Response(JSON.stringify({ access_token: "PAGE" }));
    return new Response(JSON.stringify({ data: [{ id: "5", name: "Other", hash: "h", title: "t" }], paging: { next: "https://graph.facebook.com/v27.0/x?after=" } }));
  });
  const listings: Array<[string, () => Promise<unknown>]> = [
    ["businesses", () => g.discoverAssets("business", null)],
    ["my ad accounts", () => g.discoverAssets("ad_account", null)],
    ["a business's owned ad accounts", () => g.discoverAssets("ad_account", null, "77")],
    ["my Pages", () => g.discoverAssets("page", null)],
    ["a business's owned Pages", () => g.discoverAssets("page", null, "77")],
    ["datasets", () => g.discoverAssets("dataset", null, "act_1")],
    ["lead forms", () => g.discoverAssets("lead_form", null, "1000")],
    ["promotable Pages (identity check)", () => g.verifyIdentity("act_1", "999")],
    ["structure", () => g.listObjects("act_1", "adset", null)],
    ["the client-reference search", () => g.findByClientRef("act_1", "adset", "ref-missing")],
    ["deduplicated reach", () => g.getWindowReach("act_1", "adset", "2026-12-01", "2026-12-07")],
    ["ad history", () => g.listAdsHistory("act_1", null)],
    ["creatives", () => g.listCreatives("act_1", null)],
    ["images", () => g.listAdImages("act_1", null)],
    ["videos", () => g.listAdVideos("act_1", null)],
    ["Page posts (published posts)", () => g.listPagePosts("1000", null)],
    ["Page posts (posts made inside ads)", () => g.listPagePosts("1000", pagePostsCursor("ads_posts", null))],
    ["custom audiences", () => g.listCustomAudiences("act_1", null)],
    ["the audience client-reference search", () => g.findAudienceByClientRef("act_1", "ref-missing")],
  ];
  for (const [name, call] of listings) {
    it(name, async () => {
      await expect(call()).rejects.toBeInstanceOf(PagingFault);
    });
  }

  it("the ad history does not mistake a paging fault for a refused filter (no second read without deleted ads)", async () => {
    seen.length = 0;
    await expect(g.listAdsHistory("act_1", null)).rejects.toBeInstanceOf(PagingFault);
    expect(seen.filter((p) => p.endsWith("/ads"))).toHaveLength(1);
  });

  it("a page with neither next nor cursor is still the end", async () => {
    const end = new GraphAdapter("TOKEN", undefined, async () => new Response(JSON.stringify({ data: [{ id: "5", name: "x" }] })));
    expect((await end.listObjects("act_1", "campaign", null)).nextCursor).toBeNull();
    expect((await end.discoverAssets("ad_account", null, "77")).nextCursor).toBe("client_ad_accounts|");
    expect(await end.findByClientRef("act_1", "campaign", "nope")).toBeNull();
  });
});

describe("the single Instagram media read reports Meta's own owner", () => {
  it("asks for the owner on the single read only, and keeps ownerId as the account asked for", async () => {
    const seen: URL[] = [];
    const reply = (owner: unknown) => new GraphAdapter("TOKEN", undefined, async (u) => {
      const url = new URL(String(u));
      seen.push(url);
      if (url.pathname === "/v27.0/1000") return new Response(JSON.stringify({ access_token: "PAGE" }));
      return new Response(JSON.stringify({ id: "1790", media_type: "IMAGE", ...(owner === undefined ? {} : { owner }) }));
    });
    const m = await reply({ id: "1785" }).getInstagramMedia("1784", "1000", "1790");
    expect(seen.at(-1)!.searchParams.get("fields")).toBe(IG_MEDIA_SINGLE_FIELDS);
    expect(IG_MEDIA_SINGLE_FIELDS).toBe(`${IG_MEDIA_FIELDS},owner{id}`);
    expect(IG_MEDIA_FIELDS).not.toContain("owner");
    expect(m).toMatchObject({ sourceId: "1790", ownerId: "1784", metaOwnerId: "1785" });
    expect(await reply(undefined).getInstagramMedia("1784", "1000", "1790")).toMatchObject({ ownerId: "1784", metaOwnerId: null });
    expect(await reply({ id: { nested: true } }).getInstagramMedia("1784", "1000", "1790")).toMatchObject({ metaOwnerId: null });
  });

  it("the simulated twin returns it too", async () => {
    expect(await demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1")).toMatchObject({ ownerId: "demo_ig_rd", metaOwnerId: "demo_ig_rd" });
    await DemoAdapter.humanEdit(db(), "demo_ig_rd_reel_1", { owner: "demo_ig_someone_else" });
    expect(await demo().getInstagramMedia("demo_ig_rd", "demo_page_rd", "demo_ig_rd_reel_1")).toMatchObject({ ownerId: "demo_ig_rd", metaOwnerId: "demo_ig_someone_else" });
    await db()`update demo_meta_state set data = data - 'owner' where meta_id = 'demo_ig_rd_reel_1' and kind = 'ig_media'`;
  });
});
