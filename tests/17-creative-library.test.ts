import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { startLibrarySync } from "@/library/sync";
import { listLibrary, libraryCoverage, libraryDetail, sourcesNeedingAttention, type LibraryFilters } from "@/library/query";
import { ADS_POSTS_NOT_ACCEPTED, ADS_POSTS_NOT_LISTED } from "@/meta/page-posts";
import { ImportSourceStatus } from "@/ui/import-status";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appDataDir, openMedia, pauseDownloads, requestDownload, runDownload, setDownloadFaultForTests } from "@/library/media";
import { accountLocalDate } from "@/domain/executor";
const todayIn = (tz: string) => accountLocalDate(tz, new Date());
import path from "node:path";

const LIB_KINDS = ["library_sync", "library_history", "library_thumbs", "media_download"];
const PH = "act_demo_ph";
const US = "act_demo_us";

async function syncAll(brandId: string, accounts?: string[]) {
  const r = await sys((tx) => startLibrarySync(tx, brandId, { reason: "manual", accounts }));
  await drain(undefined, 200, LIB_KINDS);
  return r;
}

const filters = (accountIds: string[], over: Partial<LibraryFilters> = {}): LibraryFilters => ({
  accountIds, since: null, until: todayIn("Asia/Manila"), tab: "all", sort: "spend", dir: "desc", page: 1, pageSize: 100, ...over,
});

const list = (brandId: string, accountIds: string[], over: Partial<LibraryFilters> = {}) => sys((tx) => listLibrary(tx, brandId, filters(accountIds, over)));

/** Spend Meta reported for every ad in the account (ad level), straight from the stored daily rows. */
async function accountAdSpend(account: string): Promise<bigint> {
  const [r] = await db()<{ s: string | null }[]>`select sum(spend_minor)::text as s from insights_daily where ad_account_meta_id = ${account} and level = 'ad'`;
  return BigInt(r.s ?? "0");
}

/** The library brand: masterclass (PH) also gets the US account so "all accounts" has two currencies. */
async function setup(): Promise<DemoIds> {
  const ids = await freshDemo();
  await DemoAdapter.seedLibraryFixture(db(), PH);
  await DemoAdapter.seedLibraryFixture(db(), US);
  await db()`delete from asset_grants where brand_id = ${ids.brands.shop} and meta_id = ${US}`;
  await db()`insert into asset_grants (brand_id, asset_id, kind, meta_id, is_default, created_by)
    select ${ids.brands.masterclass}, id, kind, meta_id, false, ${ids.users.owner} from meta_assets where connection_id = ${ids.connectionId} and kind = 'ad_account' and meta_id = ${US}`;
  return ids;
}

describe("creative library: import from Meta (read only)", () => {
  let ids: DemoIds;
  beforeAll(async () => {
    ids = await setup();
    DemoAdapter.historyPageSize = 2; // several pages per source
    await syncAll(ids.brands.masterclass);
  });
  afterEach(() => setDownloadFaultForTests(null));

  it("imports every source in pages and records coverage per account and source", async () => {
    const cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    const of = (key: string, kind: string) => cov.rows.find((r) => r.key === key && r.kind === kind)!;
    for (const kind of ["library_creatives", "library_ads", "library_images", "library_videos"]) {
      expect(of(PH, kind).lastSuccessAt).not.toBeNull();
      expect(of(PH, kind).complete).toBe(true);
    }
    expect(of(PH, "library_creatives").pages).toBeGreaterThan(1);
    expect(of("demo_page_rd", "library_posts").lastSuccessAt).not.toBeNull();
    // older results were fetched back to the oldest ad, window by window
    expect(of(PH, "library_history").complete).toBe(true);
    expect(cov.running).toBe(false);
  });

  it("shows one row per creative, with multi-asset ads as one row and nothing double counted", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const byName = (n: string) => page.rows.find((r) => r.name === n);
    // two creatives (two ads) using the same video are one row
    const ana = page.rows.filter((r) => r.name.startsWith("Ana") || r.name.startsWith("Testimonial"));
    expect(ana).toHaveLength(1);
    expect(ana[0].adCount).toBe(2);
    // the carousel is one group row; its cards are not "never run"
    const carousel = byName("Three cards")!;
    expect(carousel.kind).toBe("group");
    expect(carousel.spendMinor).toBeGreaterThan(0n);
    const card = byName("Card-2.png")!;
    expect(card.inGroup).toBe(true);
    expect(card.hasData).toBe(false);
    // every ad's spend lands on exactly one row (insights-only ads included)
    const total = page.rows.reduce((s, r) => s + (r.spendMinor ?? 0n), 0n);
    expect(total).toBe(await accountAdSpend(PH));
    expect(page.uniqueCreatives).toBe(page.rows.length);
  });

  it("puts each creative in the right tabs, and a row can be in several", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const names = (tab: keyof typeof page.counts) => page.rows.filter((r) => {
      const never = !r.everDelivered && !r.running && !r.inGroup; // scheduled but not yet delivered is still never run
      return tab === "running" ? r.running : tab === "never_run" ? never : tab === "previously_run" ? r.everDelivered && !r.running : tab === "scheduled" ? r.metaScheduled || r.localScheduled : true;
    }).map((r) => r.name);
    expect(names("running")).toEqual(expect.arrayContaining(["Three cards"]));
    expect(page.rows.find((r) => r.name === "Launch-teaser.mp4")?.metaScheduled).toBe(true);
    expect(names("never_run")).toEqual(expect.arrayContaining(["Unused-banner.png", "Launch-teaser.mp4"]));
    expect(names("previously_run")).toEqual(expect.arrayContaining(["Hook-test-2025.mp4"]));
    // tab counts come from the same rows
    const running = await list(ids.brands.masterclass, [PH], { tab: "running" });
    expect(running.total).toBe(page.counts.running);
    expect(running.rows.every((r) => r.running)).toBe(true);
    const sched = await list(ids.brands.masterclass, [PH], { tab: "scheduled" });
    expect(sched.rows.map((r) => r.name)).toContain("Launch-teaser.mp4");
  });

  it("keeps history, archived and deleted ads, and says what Meta no longer serves", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const old = page.rows.find((r) => r.name === "Hook-test-2025.mp4")!;
    expect(old.spendMinor).toBeGreaterThan(0n); // only reachable through the history backfill (ran ~300 days ago)
    const placeholder = page.rows.find((r) => r.name.includes("lib_ad_insights_only"))!;
    expect(placeholder.kind).toBe("unknown");
    expect(placeholder.availability).toBe("unavailable");
    expect(placeholder.spendMinor).toBeGreaterThan(0n);
    const gone = page.rows.find((r) => r.name === "Gone")!; // the file was never listed, so the creative's name is all there is
    expect(gone.availability).not.toBe("available");
    const post = page.rows.find((r) => r.kind === "post")!;
    expect(post.source).toBe("page_post");
  });

  it("uses '—' for no data and a real 0 for none, with weighted ratios", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const unused = page.rows.find((r) => r.name === "Unused-banner.png")!;
    expect(unused.hasData).toBe(false);
    expect(unused.spendMinor).toBeNull();
    expect(unused.purchases).toBeNull();
    const ana = page.rows.find((r) => r.adCount === 2)!;
    const [raw] = await db()<{ spend: string; impressions: string; link: string }[]>`select sum(spend_minor)::text as spend, sum(impressions)::text as impressions, sum(link_clicks)::text as link
      from insights_daily where level = 'ad' and object_meta_id in ('lib_ad_ana_running','lib_ad_ana_paused')`;
    expect(ana.spendMinor).toBe(BigInt(raw.spend));
    expect(ana.impressions).toBe(BigInt(raw.impressions));
    expect(ana.linkClicks).toBe(BigInt(raw.link));
    expect(ana.purchases).not.toBeNull(); // delivered: 0 is a real zero, never "—"
  });

  it("filters, searches, sorts and pages without losing rows", async () => {
    const vids = await list(ids.brands.masterclass, [PH], { kind: "image" });
    expect(vids.rows.every((r) => r.kind === "image")).toBe(true);
    const found = await list(ids.brands.masterclass, [PH], { q: "lib_ad_oldhook" });
    expect(found.rows.map((r) => r.name)).toEqual(["Hook-test-2025.mp4"]);
    const byFile = await list(ids.brands.masterclass, [PH], { q: "unused-BANNER" });
    expect(byFile.rows).toHaveLength(1);
    const all = await list(ids.brands.masterclass, [PH], { sort: "cpp", dir: "asc" });
    const nullsLast = all.rows.map((r) => r.spendMinor !== null && r.purchases ? 1 : 0);
    expect(nullsLast.join("")).toMatch(/^1*0*$/);
    const seen = new Set<string>();
    for (let p = 1; p <= Math.ceil(all.total / 3); p++) for (const r of (await list(ids.brands.masterclass, [PH], { pageSize: 3, page: p, sort: "name", dir: "asc" })).rows) seen.add(r.id);
    expect(seen.size).toBe(all.total);
  });

  it("switching accounts shows only that account's rows and money; both accounts are converted to PHP and labelled", async () => {
    const us = await list(ids.brands.masterclass, [US]);
    const usMeta = us.rows.filter((r) => r.accounts.length);
    expect(usMeta.every((r) => r.accounts.every((a) => a === US))).toBe(true);
    expect(us.currency).toBe("USD");
    const both = await list(ids.brands.masterclass, [PH, US]);
    expect(both.currency).toBe("PHP");
    expect(both.converted).toContain("PHP 65 = USD 1");
  });

  it("shows how far the import is: read so far out of Meta's total, per source, from 0 again on every run", async () => {
    const creatives = (await db()<{ n: number }[]>`select count(*)::int as n from demo_meta_state where account_meta_id = ${PH} and kind = 'creative' and not coalesce((data->>'unavailable')::boolean, false)`)[0].n;
    await sys((tx) => startLibrarySync(tx, ids.brands.masterclass, { reason: "manual", accounts: [PH] }));
    let cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    let row = cov.rows.find((r) => r.key === PH && r.kind === "library_creatives")!;
    expect([row.read, row.total, row.complete]).toEqual([0, null, false]); // a new run starts from zero
    await drain(undefined, 1, ["library_sync"]); // one page of creatives (2 per page in this test)
    cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    row = cov.rows.find((r) => r.key === PH && r.kind === "library_creatives")!;
    expect(cov.running).toBe(true);
    expect(row.read).toBe(2);
    expect(row.total).toBe(creatives);
    await drain(undefined, 200, LIB_KINDS);
    cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    row = cov.rows.find((r) => r.key === PH && r.kind === "library_creatives")!;
    expect([row.read, row.total, row.complete]).toEqual([creatives, creatives, true]);
    expect(cov.rows.find((r) => r.key === PH && r.kind === "library_ads")!.total).toBeGreaterThan(0);
  });

  it("a second refresh changes nothing and leaves no duplicates", async () => {
    const before = await list(ids.brands.masterclass, [PH, US]);
    await syncAll(ids.brands.masterclass);
    const after = await list(ids.brands.masterclass, [PH, US]);
    expect(after.total).toBe(before.total);
    expect(after.rows.map((r) => r.id).sort()).toEqual(before.rows.map((r) => r.id).sort());
  });

  it("downloads resume after an interruption and are verified; identical bytes in two accounts become one row", async () => {
    const both = await list(ids.brands.masterclass, [PH, US]);
    const ph = both.rows.find((r) => r.name === "Testimonial-Ana.mp4")!;
    const us = both.rows.find((r) => r.name === "ana_testimonial_final.mp4")!;
    expect(ph.id).not.toBe(us.id); // different names and ids: never merged on names

    setDownloadFaultForTests({ failAfterBytes: 3000 });
    const req = await sys((tx) => requestDownload(tx, ids.brands.masterclass, ph.id, "cache", ids.users.owner));
    expect(req.ok).toBe(true);
    const id = (req as { id: string }).id;
    await expect(runDownload(id)).rejects.toThrow(/dropped/);
    const [mid] = await db()<{ status: string; bytes_done: string }[]>`select status, bytes_done::text from media_downloads where id = ${id}`;
    expect(mid.status).toBe("queued");
    expect(Number(mid.bytes_done)).toBe(3000);
    expect(existsSync(path.join(appDataDir(), "downloads", `${id}.part`))).toBe(true);

    const done = await runDownload(id);
    expect(done.status).toBe("done");
    expect(done.resumedFrom).toBe(3000);
    expect(done.quality).toBe("rendition"); // Meta serves video renditions, labelled as such
    const whole = await openMedia("fixture://video/testimonial-ana");
    const h = createHash("sha256");
    for await (const c of whole.chunks) h.update(c);
    expect(done.sha256).toBe(h.digest("hex"));

    const req2 = await sys((tx) => requestDownload(tx, ids.brands.masterclass, us.id, "cache", ids.users.owner));
    await runDownload((req2 as { id: string }).id);
    const after = await list(ids.brands.masterclass, [PH, US]);
    const merged = after.rows.filter((r) => r.name === "Testimonial-Ana.mp4" || r.name === "ana_testimonial_final.mp4");
    expect(merged).toHaveLength(1);
    expect(merged[0].accounts.sort()).toEqual([PH, US]);
    expect(merged[0].adCount).toBe(3);
  });

  it("pausing stops a download; a file Meta no longer serves is marked, not retried forever", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const banner = page.rows.find((r) => r.name === "Unused-banner.png")!;
    const r = await sys((tx) => requestDownload(tx, ids.brands.masterclass, banner.id, "cache", ids.users.owner));
    await sys((tx) => pauseDownloads(tx, ids.brands.masterclass, [(r as { id: string }).id]));
    expect((await runDownload((r as { id: string }).id)).status).toBe("skipped");

    const gone = page.rows.find((x) => x.name === "Gone")!;
    const g = await sys((tx) => requestDownload(tx, ids.brands.masterclass, gone.id, "cache", ids.users.owner));
    if (g.ok) {
      expect((await runDownload(g.id)).status).toBe("unavailable");
    } else {
      expect(g.reason).toMatch(/no longer serves/);
    }
    const group = page.rows.find((x) => x.kind === "group")!;
    const refused = await sys((tx) => requestDownload(tx, ids.brands.masterclass, group.id, "cache", ids.users.owner));
    expect(refused.ok).toBe(false);
  });

  it("the detail lists every ad with its own results and the status history", async () => {
    const page = await list(ids.brands.masterclass, [PH]);
    const carousel = page.rows.find((r) => r.name === "Three cards")!;
    const d = await sys((tx) => libraryDetail(tx, ids.brands.masterclass, carousel.id, [PH], null, todayIn("Asia/Manila")));
    expect(d && "ads" in d).toBe(true);
    if (!d || !("ads" in d)) return;
    expect(d.ads).toHaveLength(1);
    expect(d.creatives![0].child_keys).toHaveLength(3);
    expect(d.creatives![0].headline).toBe("Pick your path");
  });
});

describe("creative library: partial access and reconnecting", () => {
  it("records a missing permission per source and keeps everything else", async () => {
    const ids = await setup();
    DemoAdapter.historyPageSize = 50;
    await db()`update meta_connections set scopes = array_remove(scopes, 'pages_read_engagement') where id = ${ids.connectionId}`;
    await syncAll(ids.brands.masterclass, undefined);
    const cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    const posts = cov.rows.find((r) => r.kind === "library_posts")!;
    expect(posts.lastError).toMatch(/pages_read_engagement/);
    expect(cov.rows.find((r) => r.key === PH && r.kind === "library_ads")!.lastSuccessAt).not.toBeNull();
  });

  it("an expired token stops the import with a clear error; after reconnecting, Refresh completes", async () => {
    const ids = await setup();
    await DemoAdapter.injectFault(db(), "rev", { type: "token_revoked" });
    await syncAll(ids.brands.masterclass, [PH]);
    let cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    expect(cov.rows.find((r) => r.key === PH && r.kind === "library_creatives")!.lastError).toMatch(/access token/);
    expect((await list(ids.brands.masterclass, [PH])).rows.filter((r) => r.source === "meta")).toHaveLength(0);

    await db()`delete from demo_meta_state where kind = 'fault'`;
    await db()`update meta_connections set status = 'active' where id = ${ids.connectionId}`;
    await syncAll(ids.brands.masterclass, [PH]);
    cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    expect(cov.rows.find((r) => r.key === PH && r.kind === "library_videos")!.lastSuccessAt).not.toBeNull();
    expect((await list(ids.brands.masterclass, [PH])).total).toBeGreaterThan(5);
  });

  it("a throttled page is retried later and the run still finishes", async () => {
    const ids = await setup();
    await DemoAdapter.injectFault(db(), "thr", { type: "throttle", account: PH, times: 1, regainSeconds: 1 });
    await syncAll(ids.brands.masterclass, [PH]);
    // the throttled job waits in its lane; let time pass and drain again
    await db()`update jobs set run_after = now() where status = 'queued'`;
    await db()`delete from lane_state`.catch(() => undefined);
    await drain(undefined, 200, LIB_KINDS);
    const cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    expect(cov.rows.find((r) => r.key === PH && r.kind === "library_videos")?.lastSuccessAt).not.toBeNull();
  });
});

describe("creative library: Page posts come from published_posts and ads_posts (never promotable_posts)", () => {
  const PAGE = "demo_page_rd";
  /** The Page's library rows by post id, with what was stored about each. */
  /** Whether the Page posts import listed this post (an ad's creative can also give a post a library row, without these details). */
  const listedPost = async (k: string) => ((await storedPosts()).find((r) => r.meta_key === k)?.d ?? {}).is_published !== undefined;
  async function storedPosts() {
    const rows = await db()<{ meta_key: string; d: Record<string, unknown> }[]>`select k.meta_key, a.details as d from library_asset_keys k join library_assets a on a.id = k.asset_id
      where k.key_kind = 'story' and k.ad_account_meta_id = ${PAGE} order by k.meta_key`;
    return rows;
  }
  const postsRow = async (brandId: string) => (await sys((tx) => libraryCoverage(tx, brandId))).rows.find((r) => r.key === PAGE && r.kind === "library_posts")!;
  async function pageSetup() {
    const ids = await setup();
    await DemoAdapter.seedAudienceFixture(db()); // a dark post, a hidden post, an ineligible one and a deleted one
    // a published post Meta also returns among the posts made for ads
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${PAGE}, 'post', ${`${PAGE}_both_1`},
      ${db().json({ id: `${PAGE}_both_1`, account: PAGE, level: "post", name: "Boosted post", message: "Published and used in an ad.", media_type: "image", created_time: new Date().toISOString(), is_published: true, ads_post: true } as never)})`;
    DemoAdapter.historyPageSize = 2; // several pages on each edge
    return ids;
  }
  afterEach(async () => { await DemoAdapter.clearFaults(db()); DemoAdapter.historyPageSize = 50; });

  it("the import of a Page's posts succeeds end to end: published posts and dark posts, a post on both edges stored once", async () => {
    const ids = await pageSetup();
    await syncAll(ids.brands.masterclass);
    const row = await postsRow(ids.brands.masterclass);
    expect(row).toMatchObject({ lastError: null, attention: null, complete: true });
    expect(row.lastSuccessAt).not.toBeNull();
    expect(row.pages).toBeGreaterThan(2);
    const stored = await storedPosts();
    const ids_ = stored.map((r) => r.meta_key);
    expect(ids_.filter((k) => k === `${PAGE}_both_1`)).toHaveLength(1);
    expect(new Set(ids_).size).toBe(ids_.length);
    expect(ids_).toEqual(expect.arrayContaining([`${PAGE}_post_1`, `${PAGE}_hidden_1`, `${PAGE}_dark_1`, `${PAGE}_both_1`]));
    expect(ids_).not.toContain(`${PAGE}_deleted_1`);
    const of = (k: string) => stored.find((r) => r.meta_key === k)!.d;
    expect(of(`${PAGE}_dark_1`)).toMatchObject({ is_published: false, dark: true });
    expect(of(`${PAGE}_both_1`)).toMatchObject({ is_published: true, dark: false });
    expect(of(`${PAGE}_hidden_1`)).toMatchObject({ is_published: true, dark: false, is_hidden: true });
    expect(sourcesNeedingAttention([row])).toHaveLength(0);
  });

  it("a permission refusal of ads_posts: the published posts are imported, the import succeeds, and the fixed reason is recorded and shown", async () => {
    const ids = await pageSetup();
    await DemoAdapter.injectFault(db(), "no-ads-mgmt", { type: "permission_missing", permission: "ads_management" });
    await syncAll(ids.brands.masterclass);
    const row = await postsRow(ids.brands.masterclass);
    // not a failed import: no error, complete, a success recorded
    expect(row).toMatchObject({ lastError: null, complete: true, attention: ADS_POSTS_NOT_LISTED });
    expect(row.lastSuccessAt).not.toBeNull();
    for (const k of [`${PAGE}_post_1`, `${PAGE}_hidden_1`, `${PAGE}_both_1`]) expect(await listedPost(k)).toBe(true);
    expect(await listedPost(`${PAGE}_dark_1`)).toBe(false);
    // shown where the source's state is shown: counted in "need attention", and in Details next to "Complete"
    const cov = await sys((tx) => libraryCoverage(tx, ids.brands.masterclass));
    expect(sourcesNeedingAttention(cov.rows).map((r) => [r.key, r.kind])).toEqual([[PAGE, "library_posts"]]);
    const html = renderToStaticMarkup(createElement(ImportSourceStatus, { row }));
    expect(html).toContain("Complete");
    expect(html).toContain("Posts made inside ads are not listed: Meta needs campaign management allowed for that.");
    expect(html).not.toMatch(/#200|DEMO|Requires/);
    // a later run with the permission clears the reason
    await DemoAdapter.clearFaults(db());
    await syncAll(ids.brands.masterclass);
    expect(await postsRow(ids.brands.masterclass)).toMatchObject({ lastError: null, attention: null, complete: true });
    expect(await listedPost(`${PAGE}_dark_1`)).toBe(true);
  });

  it("Meta's invalid-request refusal (code 100) of ads_posts: the published posts are imported and the import completes with its own reason", async () => {
    const ids = await pageSetup();
    await DemoAdapter.injectFault(db(), "ads-100", { type: "read_invalid", path: `${PAGE}/ads_posts`, times: 10 });
    await syncAll(ids.brands.masterclass);
    const row = await postsRow(ids.brands.masterclass);
    expect(row).toMatchObject({ lastError: null, complete: true, attention: ADS_POSTS_NOT_ACCEPTED });
    expect(row.lastSuccessAt).not.toBeNull();
    for (const k of [`${PAGE}_post_1`, `${PAGE}_hidden_1`, `${PAGE}_both_1`]) expect(await listedPost(k)).toBe(true);
    expect(await listedPost(`${PAGE}_dark_1`)).toBe(false);
    expect(renderToStaticMarkup(createElement(ImportSourceStatus, { row }))).not.toMatch(/#100|nonexisting|DEMO/);
  });

  it("Meta's invalid-request refusal (code 100) of published_posts still fails the import: no success, no reason", async () => {
    const ids = await pageSetup();
    await DemoAdapter.injectFault(db(), "pub-100", { type: "read_invalid", path: `${PAGE}/published_posts`, times: 10 });
    await syncAll(ids.brands.masterclass);
    const row = await postsRow(ids.brands.masterclass);
    expect(row.lastSuccessAt).toBeNull();
    expect(row.complete).toBe(false);
    expect(row.attention).toBeNull();
    expect(row.lastError).toMatch(/#100/);
  });

  it("a throttle on ads_posts is a deferral, never a silent success; the retried run then lists the ads posts", async () => {
    const ids = await pageSetup();
    await DemoAdapter.injectFault(db(), "thr-ads", { type: "throttle", path: `${PAGE}/ads_posts`, times: 1, regainSeconds: 1 });
    await syncAll(ids.brands.masterclass);
    let row = await postsRow(ids.brands.masterclass);
    expect(row.lastSuccessAt).toBeNull();
    expect(row.complete).toBe(false);
    expect(row.attention).toBeNull();
    expect(await listedPost(`${PAGE}_post_1`)).toBe(true); // the published posts already read stay stored
    expect(await listedPost(`${PAGE}_dark_1`)).toBe(false);
    const [queued] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'library_sync' and status = 'queued' and payload->>'source' = 'posts'`;
    expect(queued.n).toBe(1);
    // the throttled job waits in its lane; let time pass and drain again
    await db()`update jobs set run_after = now() where status = 'queued'`;
    await db()`delete from lane_state`.catch(() => undefined);
    await drain(undefined, 200, LIB_KINDS);
    row = await postsRow(ids.brands.masterclass);
    expect(row).toMatchObject({ lastError: null, attention: null, complete: true });
    expect(row.lastSuccessAt).not.toBeNull();
    expect(await listedPost(`${PAGE}_dark_1`)).toBe(true);
  });

  it("the simulated Page gates on published_posts and ads_posts, never promotable_posts", async () => {
    await pageSetup();
    const paths: string[] = [];
    const demo = new DemoAdapter({ beforeRequest: async (_m: string, path: string) => { paths.push(path); } } as never);
    let cursor: string | null = null;
    do { cursor = (await demo.listPagePosts(PAGE, cursor)).nextCursor; } while (cursor !== null);
    expect(paths).toContain(`${PAGE}/published_posts`);
    expect(paths).toContain(`${PAGE}/ads_posts`);
    expect(paths.some((p) => p.includes("promotable_posts"))).toBe(false);
  });
});
