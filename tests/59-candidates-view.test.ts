import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed } from "./cycle-helpers";
import { ORGANIC_POST_DELETED } from "@/autopilot/discovery";
import { INSTAGRAM_OFF } from "@/reuse/instagram";
import {
  blocked, NEXT_TO_TEST, nextToTest, NO_PREVIEW, RETIRED_LABEL, REVIEW_CANDIDATE, SLOT_NEXT_PLAN, SLOT_WAITING, slotTonight, SOURCE_LABEL, sourceLine, STATUS, thumbAttrs,
} from "@/ui/candidates-data";

/**
 * Creatives opens with "Next to test" (Part 3, B2; decision D20): the stored candidates in the order the noon plan reads
 * them, each with its source, organic sentence, paid results, status and next slot. Read only. Demo data only: the local
 * test database, synthetic names and the example.test picture address.
 */
const D = "2026-12-12";
const IG_PIC = "https://scontent.example.test/ig/abc.jpg?oe=1";
const MEDIA = "demo_ig_media_59";
const PHP = (n: number) => BigInt(n * 100);
let brand: string;
let acct: string;
let offer: string;
let seed: ReturnType<typeof cycleSeed>;
let driveAsset: string;

/** An Instagram media as the organic sync stores it, and its candidate (key instagram:<media>:<offer>) as refreshCandidates stores it. */
async function instagramCandidate(o: { rank: number; caption?: string; status?: string; blockedReason?: string | null; thumbnail?: string | null }) {
  const [src] = await db()<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id, access, completeness)
    values (${brand}, 'instagram', 'demo_ig_rd', 'ok', 'complete') on conflict (brand_id, platform, owner_meta_id) do update set access = 'ok' returning id`;
  const caption = o.caption ?? "Three habits that changed my mornings";
  await db()`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, caption, thumbnail_url, published_at, eligible, fingerprint, first_seen_at, last_seen_at)
    values (${brand}, ${src.id}, 'instagram', 'demo_ig_rd', ${MEDIA}, 'image', ${caption}, ${o.thumbnail === undefined ? IG_PIC : o.thumbnail}, ${at("2026-12-10", "09:00")}, true, 'fp59', ${at(D, "00:00")}, ${at(D, "00:00")})`;
  const organic = { signal: null, standing: { route: "explore", reason: "No organic numbers yet" }, publishedAt: at("2026-12-10", "09:00").toISOString() };
  await db()`update autopilot_settings set creative_sources = array_append(creative_sources, 'instagram') where brand_id = ${brand} and not ('instagram' = any(creative_sources))`;
  await db()`insert into discovery_candidates (brand_id, key, source, post_id, offer_id, hook, rank, reasons, status, blocked_reason, organic)
    values (${brand}, ${`instagram:${MEDIA}:${offer}`}, 'instagram', ${MEDIA}, ${offer}, ${caption}, ${o.rank},
      ${db().json(["Existing Instagram post: the ad shows the post itself, with its likes and comments", "Organic: no numbers yet, so it is tried on the exploration route"])},
      ${o.status ?? "eligible"}, ${o.blockedReason ?? null}, ${db().json(organic)})`;
}

/** A published plan for the day with one launch of this candidate, approved, starting at `start`. */
async function plannedLaunch(key: string, start: Date, exec = "not_dispatched") {
  const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
    values (${brand}, ${acct}, ${D}, 1, 'review_closed', 'PHP', ${at(D, "20:00")}, ${at(D, "22:00")}, 'test') returning id`;
  await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, candidate_key, start_at, review_status, exec_status, hypothesis)
    values (${p.id}, ${brand}, ${acct}, 'launch_test', ${key}, ${start}, 'approved', ${exec}, 'Drive creative "Morning routine" can sell the masterclass at or below the cost per purchase limit when run on its own to a broad audience.')`;
}

const view = (now: Date, limit?: number) => sys((tx) => nextToTest(tx, brand, [acct], now, limit));

beforeEach(async () => {
  const w = await cycleBrand();
  brand = w.brand;
  acct = w.acct;
  offer = w.ids.offers.masterclass;
  seed = cycleSeed(brand, acct, w.ids, at(D, "06:00"));
  driveAsset = await seed.candidate("Morning routine", 90);
  await seed.postCandidate("Behind the scenes", 80, "demo_page_rd_59");
  await instagramCandidate({ rank: 70 });
});

afterEach(() => vi.restoreAllMocks());

describe("Next to test", () => {
  it("lists ranked candidates from Drive, Facebook and Instagram with their status and next slot", async () => {
    const rows = await view(at(D, "13:00"));
    expect(rows.map((r) => r.source)).toEqual(["drive", "facebook", "instagram"]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(rows[0]).toMatchObject({ name: "Morning routine", status: "Eligible", slot: "Next plan" });
    expect(rows.map((r) => r.status)).toEqual([STATUS.eligible, STATUS.eligible, STATUS.eligible]);
    // the organic sentence is the stored one (with its denominator, or why it has none); a Drive video has none, never 0
    expect(rows[0].organic).toBeNull();
    expect(rows[2].organic).toBe("Organic: no numbers yet, so it is tried on the exploration route");
    expect(rows[2].route).toBe("explore");
    // nothing was paid yet: absent, never "PHP 0 spent"
    expect(rows.map((r) => r.paid)).toEqual([null, null, null]);
    // no internal id or key is ever a name
    for (const r of rows) {
      expect(r.name).not.toContain(MEDIA);
      expect(r.name).not.toMatch(/instagram:|post:|cand:|demo_/);
    }
    expect([NEXT_TO_TEST, REVIEW_CANDIDATE, NO_PREVIEW, SLOT_NEXT_PLAN, SLOT_WAITING]).toEqual(["Next to test", "Review candidate", "No preview", "Next plan", "Waiting for a free slot"]);
    expect(SOURCE_LABEL).toEqual({ drive: "Drive video", facebook: "Facebook post", instagram: "Instagram post" });
  });

  it("follows the stored ranking, never a ranking of its own, and stops at the limit", async () => {
    await db()`update discovery_candidates set rank = 95 where key = ${`instagram:${MEDIA}:${offer}`}`;
    expect((await view(at(D, "13:00"))).map((r) => r.source)).toEqual(["instagram", "drive", "facebook"]);
    expect((await view(at(D, "13:00"), 2)).map((r) => r.source)).toEqual(["instagram", "drive"]);
  });

  it("a test scheduled tonight shows its start time", async () => {
    // the 10 PM run created the test, starting at 10:30 PM: the candidate is testing and the plan's launch ran
    await plannedLaunch(`cand:${driveAsset}`, at(D, "22:30"), "executed");
    const id = await seed.discoveryTest({ adset: "adset59_t", campaign: "camp59_t", state: "scheduled", daily: PHP(300), startedAt: at(D, "22:30"), key: "t59-tonight" });
    await db()`update discovery_tests set candidate_id = (select id from discovery_candidates where key = ${`cand:${driveAsset}`}) where id = ${id}`;
    await db()`update discovery_candidates set status = 'testing' where key = ${`cand:${driveAsset}`}`;
    const [row] = await view(at(D, "22:10"));
    expect(slotTonight(at(D, "22:30"))).toBe("Tonight 10:30 PM");
    expect(row).toMatchObject({ source: "drive", slot: "Tonight 10:30 PM", status: "Testing" });
    // the hypothesis stored on the test, never one made up again
    expect(row.hypothesis).toBe("A Drive creative can sell the masterclass at or below the limit");
  });

  it("a launch still waiting in tonight's reviewed plan shows the stored start, not a computed one", async () => {
    await plannedLaunch(`cand:${driveAsset}`, at(D, "23:15"));
    const [row] = await view(at(D, "21:00"));
    expect(row).toMatchObject({ status: "Eligible", slot: "Tonight 11:15 PM" });
    expect(row.hypothesis).toContain("Drive creative \"Morning routine\"");
  });

  it("a retired test reads 'Retired, not retried automatically'", async () => {
    const id = await seed.discoveryTest({ adset: "adset59_r", campaign: "camp59_r", state: "stopped", daily: PHP(300), startedAt: at("2026-12-08", "22:30"), key: "t59-retired" });
    await db()`update discovery_tests set candidate_id = (select id from discovery_candidates where key = ${`cand:${driveAsset}`}), paused_at = ${at("2026-12-11", "22:00")}, spend_minor = ${PHP(300)},
      evidence = ${db().json({ spendMinor: "30000", purchases: 2 })} where id = ${id}`;
    await db()`update discovery_candidates set status = 'tested' where key = ${`cand:${driveAsset}`}`;
    const row = (await view(at(D, "13:00"))).find((r) => r.source === "drive")!;
    expect(RETIRED_LABEL).toBe("Retired, not retried automatically");
    expect(row).toMatchObject({ status: RETIRED_LABEL, slot: null, paid: "PHP 300 spent, 2 purchases" });
  });

  it("paid results never print a figure that was not fetched", async () => {
    const id = await seed.discoveryTest({ adset: "adset59_p", campaign: "camp59_p", state: "testing", daily: PHP(300), startedAt: at("2026-12-11", "22:30"), key: "t59-paid" });
    await db()`update discovery_tests set candidate_id = (select id from discovery_candidates where key = ${`cand:${driveAsset}`}), spend_minor = ${PHP(120)} where id = ${id}`;
    await db()`update discovery_candidates set status = 'testing' where key = ${`cand:${driveAsset}`}`;
    const row = (await view(at(D, "13:00"))).find((r) => r.source === "drive")!;
    expect(row).toMatchObject({ status: "Testing", slot: null, paid: "PHP 120 spent" });
  });

  it("an ineligible post shows why", async () => {
    await db()`update organic_posts set eligible = false, ineligible_reason = ${ORGANIC_POST_DELETED} where source_id = ${MEDIA}`;
    await db()`update discovery_candidates set status = 'blocked', blocked_reason = ${ORGANIC_POST_DELETED} where key = ${"post:demo_page_rd_59:" + offer}`;
    const row = (await view(at(D, "13:00"))).find((r) => r.source === "facebook")!;
    expect(row).toMatchObject({ status: "Blocked: The post is no longer on the Page", slot: null });
    expect(blocked("x".repeat(300))).toHaveLength("Blocked: ".length + 120);
  });

  it("a creative whose source is switched off in Limits shows the stored reason, as the noon plan reads it", async () => {
    await db()`update discovery_candidates set status = 'blocked', blocked_reason = ${INSTAGRAM_OFF} where key = ${`instagram:${MEDIA}:${offer}`}`;
    await db()`update autopilot_settings set creative_sources = array_remove(creative_sources, 'posts') where brand_id = ${brand}`;
    const rows = await view(at(D, "13:00"));
    expect(rows.find((r) => r.source === "instagram")).toMatchObject({ status: blocked(INSTAGRAM_OFF), slot: null });
    // stored eligible before the next refresh, but its source is off: the plan does not offer it, and neither does the page
    expect(rows.find((r) => r.source === "facebook")?.status).toBe(blocked("\"Existing Page posts\" is switched off in Limits"));
  });

  it("when there is no free slot the row says so", async () => {
    for (const k of [1, 2, 3]) await seed.discoveryTest({ adset: `adset59_${k}`, campaign: `camp59_${k}`, state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "22:30"), key: `t59-full-${k}` });
    const rows = await view(at(D, "13:00"));
    expect(rows.map((r) => r.slot)).toEqual([SLOT_WAITING, SLOT_WAITING, SLOT_WAITING]);
  });

  it("an Instagram thumbnail is a plain image with no referrer", async () => {
    const ig = (await view(at(D, "13:00"))).find((r) => r.source === "instagram")!;
    expect(ig.thumb).toEqual({ kind: "meta", src: IG_PIC });
    expect(thumbAttrs(ig.thumb!.src)).toEqual({ src: ig.thumb!.src, referrerPolicy: "no-referrer", alt: "", loading: "lazy" });
  });

  it("an Instagram picture that is missing or not https is no picture", async () => {
    await db()`update organic_posts set thumbnail_url = 'javascript:alert(1)' where source_id = ${MEDIA}`;
    expect((await view(at(D, "13:00"))).find((r) => r.source === "instagram")!.thumb).toBeNull();
    await db()`update organic_posts set thumbnail_url = null where source_id = ${MEDIA}`;
    expect((await view(at(D, "13:00"))).find((r) => r.source === "instagram")!.thumb).toBeNull();
  });

  it("nothing is fetched or stored for a thumbnail", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const where = async () => {
      const tables = await db()<{ tablename: string }[]>`select tablename from pg_tables where schemaname = 'public' order by tablename`;
      const out: string[] = [];
      for (const t of tables) {
        const [r] = await db().unsafe<{ n: number }[]>(`select count(*)::int as n from "${t.tablename}" x where x::text like '%scontent.example.test%'`);
        if (r.n) out.push(`${t.tablename}:${r.n}`);
      }
      return out;
    };
    const before = await where();
    await view(at(D, "13:00"));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(before).toEqual(["organic_posts:1"]);
    expect(await where()).toEqual(before);
  });

  it("untrusted names and reasons are clipped and shown as text", async () => {
    await db()`delete from discovery_candidates where source = 'instagram'`;
    await db()`delete from organic_posts`;
    const caption = `<script>alert(1)</script> ${"so good ".repeat(70)}`;
    await instagramCandidate({ rank: 70, caption });
    await db()`update discovery_candidates set reasons = ${db().json([`<b>${"long reason ".repeat(40)}</b>`])} where source = 'instagram'`;
    const ig = (await view(at(D, "13:00"))).find((r) => r.source === "instagram")!;
    expect(caption.length).toBeGreaterThan(500);
    expect(ig.name.length).toBeLessThanOrEqual(80);
    // the one cleaner (lib/untrusted.ts) keeps the words as text and turns angle brackets into plain apostrophes
    expect(ig.name).toContain("script");
    expect(ig.name).not.toMatch(/[<>]/);
    expect(ig.why.length).toBeLessThanOrEqual(200);
    expect(ig.why).not.toMatch(/[<>]/);
    expect(ig.hypothesis ?? "").not.toMatch(/[<>]/);
  });

  it("a creative without a name of its own gets a neutral name, never an id", async () => {
    await db()`update discovery_candidates set hook = null where source = 'instagram'`;
    await db()`update library_assets set name = 'Video lib_vid_59' where id = ${driveAsset}`;
    await db()`update discovery_candidates set hook = null where asset_id = ${driveAsset}`;
    const rows = await view(at(D, "13:00"));
    expect(rows.find((r) => r.source === "instagram")!.name).toBe("an Instagram post from Dec 10, 2026");
    expect(rows.find((r) => r.source === "drive")!.name).toMatch(/^a video/);
  });

  it("the section names its data source and last sync", async () => {
    expect(sourceLine(at(D, "18:02"), D)).toBe("Meta and Google Drive, synced 6:02 PM");
    expect(sourceLine(null, D)).toBe("Meta and Google Drive, not synced yet");
  });
});
