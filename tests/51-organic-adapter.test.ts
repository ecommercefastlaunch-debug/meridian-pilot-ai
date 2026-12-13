import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter } from "./helpers";
import { grantScopes, organicBrand, secondPage } from "./organic-helpers";
import { GraphAdapter, IG_MEDIA_FIELDS, PUBLISHED_POST_FIELDS } from "@/meta/graph-adapter";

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
