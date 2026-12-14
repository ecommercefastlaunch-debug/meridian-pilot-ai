import { thumbImgAttrs } from "@/ui/thumb-img";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sys } from "./helpers";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { approvedAudience, at, cycleBrand, cycleSeed, secondAccount, setNow } from "./cycle-helpers";
import { jsonSafe } from "@/lib/json";
import { NextToTest } from "@/ui/candidates";
import { creativeRefusedReason, ORGANIC_ACCESS_LOST, ORGANIC_POST_DELETED } from "@/autopilot/discovery";
import { INSTAGRAM_OFF, said } from "@/reuse/instagram";
import { NO_LAST_DAY } from "@/cycle/calendar";
import { decisionEvidence, movesInputFor, offeredCandidates } from "@/cycle/evidence";
import { allowedMoves } from "@/cycle/moves";
import { buildCards, ask } from "@/autopilot/chat";
import { setAgentProvider } from "@/agents/llm";
import { resetEnvCache } from "@/lib/env";
import {
  blocked, candidateSources, EXPLORE_NOTE, NEXT_TO_TEST, nextToTest, nextToTestView, noNewTest, notSetUpFor, NO_PREVIEW, RETIRED_LABEL, REVIEW_CANDIDATE, SLOT_EDIT_WAITING, SLOT_NEXT_PLAN,
  SLOT_NOT_SET_UP, SLOT_WAITING, slotTonight, SOURCE_LABEL, sourceLine, STATUS, type CandidateRow,
} from "@/ui/candidates-data";

/**
 * Creatives opens with "Next to test" (Part 3, B2; decision D20): the stored candidates in the order the noon plan reads
 * them, each with its source, organic sentence, paid results, status and next slot. Read only. Demo data only: the local
 * test database, synthetic names and the example.test picture address.
 */
const D = "2026-12-12";
const IG_PIC = "https://scontent.cdninstagram.com/v/t51.demo/abc.jpg?oe=1";
const MEDIA = "demo_ig_media_59";
const PHP = (n: number) => BigInt(n * 100);
let brand: string;
let acct: string;
let offer: string;
let seed: ReturnType<typeof cycleSeed>;
let driveAsset: string;
let owner: { id: string; role: "owner" };

/** An Instagram media as the organic sync stores it, and its candidate (key instagram:<media>:<offer>) as refreshCandidates stores it. */
async function instagramCandidate(o: { rank: number; caption?: string; status?: string; blockedReason?: string | null; thumbnail?: string | null; media?: string; publishedAt?: Date }) {
  const media = o.media ?? MEDIA;
  const published = o.publishedAt ?? at("2026-12-10", "09:00");
  const [src] = await db()<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id, access, completeness)
    values (${brand}, 'instagram', 'demo_ig_rd', 'ok', 'complete') on conflict (brand_id, platform, owner_meta_id) do update set access = 'ok' returning id`;
  const caption = o.caption ?? "Three habits that changed my mornings";
  await db()`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, caption, thumbnail_url, published_at, eligible, fingerprint, first_seen_at, last_seen_at)
    values (${brand}, ${src.id}, 'instagram', 'demo_ig_rd', ${media}, 'image', ${caption}, ${o.thumbnail === undefined ? IG_PIC : o.thumbnail}, ${published}, true, ${`fp59:${media}`}, ${at(D, "00:00")}, ${at(D, "00:00")})`;
  const organic = { signal: null, standing: { route: "explore", reason: "No organic numbers yet" }, publishedAt: published.toISOString() };
  await db()`update autopilot_settings set creative_sources = array_append(creative_sources, 'instagram') where brand_id = ${brand} and not ('instagram' = any(creative_sources))`;
  await db()`insert into discovery_candidates (brand_id, key, source, post_id, offer_id, hook, rank, reasons, status, blocked_reason, organic)
    values (${brand}, ${`instagram:${media}:${offer}`}, 'instagram', ${media}, ${offer}, ${caption}, ${o.rank},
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
  owner = w.owner;
  seed = cycleSeed(brand, acct, w.ids, at(D, "06:00"));
  driveAsset = await seed.candidate("Morning routine", 90);
  await seed.postCandidate("Behind the scenes", 80, "demo_page_rd_59");
  await instagramCandidate({ rank: 70 });
});

afterEach(() => vi.restoreAllMocks());

/** Counts the plan's candidate selection calls (the real function runs). */
const evidenceSpy = vi.fn();
vi.mock("@/cycle/evidence", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/cycle/evidence")>();
  return { ...m, offeredCandidates: async (...a: Parameters<typeof m.offeredCandidates>) => { evidenceSpy(...a); return m.offeredCandidates(...a); } };
});
beforeEach(() => evidenceSpy.mockClear());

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

  it("follows the stored ranking, never a ranking of its own, and never cuts what the open slots take", async () => {
    await db()`update discovery_candidates set rank = 95 where key = ${`instagram:${MEDIA}:${offer}`}`;
    expect((await view(at(D, "13:00"))).map((r) => r.source)).toEqual(["instagram", "drive", "facebook"]);
    // three open slots take all three: a limit of 2 still shows them
    expect((await view(at(D, "13:00"), 2)).map((r) => r.slot)).toEqual([SLOT_NEXT_PLAN, SLOT_NEXT_PLAN, SLOT_NEXT_PLAN]);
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
    // the attributes the screens' own picture component puts on it (F18: the test reads what the screens use)
    expect(thumbImgAttrs(ig.thumb!.src)).toEqual({ src: ig.thumb!.src, referrerPolicy: "no-referrer", alt: "" });
  });

  it("an Instagram picture that is missing, not https or not on Meta's picture hosts is no picture", async () => {
    for (const bad of ["https://scontent.example.test/ig/abc.jpg", "http://scontent.cdninstagram.com/abc.jpg", "https://cdninstagram.com.evil.test/abc.jpg"]) {
      await db()`update organic_posts set thumbnail_url = ${bad} where source_id = ${MEDIA}`;
      expect((await view(at(D, "13:00"))).find((r) => r.source === "instagram")!.thumb).toBeNull();
    }
    await db()`update organic_posts set thumbnail_url = 'https://scontent-mnl1-1.xx.fbcdn.net/v/abc.jpg' where source_id = ${MEDIA}`;
    expect((await view(at(D, "13:00"))).find((r) => r.source === "instagram")!.thumb).toEqual({ kind: "meta", src: "https://scontent-mnl1-1.xx.fbcdn.net/v/abc.jpg" });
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
        const [r] = await db().unsafe<{ n: number }[]>(`select count(*)::int as n from "${t.tablename}" x where x::text like '%scontent.cdninstagram.com%'`);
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

  it("the section names each source it uses with its own last read, and a lost one says so", async () => {
    // cycleBrand uses Drive; the seed adds Facebook posts and Instagram
    const [t] = await db()<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brand}`;
    const [g] = await db()<{ id: string }[]>`insert into google_connections (tenant_id, kind, environment, identity_email, status) values (${t.tenant_id}, 'fixture', 'demo', 'drive59@example.test', 'active') returning id`;
    const [tpl] = await db()<{ id: string }[]>`insert into launch_templates (brand_id, offer_id, name, objective, optimization_goal, custom_event_type, conversion_event, ad_account_meta_id, page_meta_id,
      destination_url, test_daily_budget_minor, currency, timezone) values (${brand}, ${offer}, 'Demo template 59', 'OUTCOME_SALES', 'OFFSITE_CONVERSIONS', 'PURCHASE', 'purchase', ${acct}, 'demo_page_rd',
      'https://rdmorales.example/masterclass', ${PHP(300)}, 'PHP', 'Asia/Manila') returning id`;
    await db()`insert into drive_mappings (tenant_id, brand_id, offer_id, connection_id, template_id, folder_id, status, created_at)
      values (${t.tenant_id}, ${brand}, ${offer}, ${g.id}, ${tpl.id}, 'fld59', 'active', ${at("2026-12-10", "09:00")})`;
    // mapping the folder creates its cursor in the same transaction, before any page is read: not a sync
    await db()`insert into drive_cursors (connection_id, drive_key, page_token, updated_at) values (${g.id}, 'user', 'tok59', ${at("2026-12-10", "09:00")})`;
    expect((await sys((tx) => candidateSources(tx, brand, D)))[0]).toEqual({ label: "Drive", text: "not read yet" });
    // the first page applied moves the cursor: now it is a read
    await db()`update drive_cursors set page_token = 'tok59b', updated_at = ${at(D, "18:02")} where connection_id = ${g.id}`;
    await db()`insert into organic_sources (brand_id, platform, owner_meta_id, access, completeness, last_success_at) values (${brand}, 'facebook', 'demo_page_rd', 'ok', 'complete', ${at("2026-12-11", "12:01")})`;
    await db()`update organic_sources set access = 'revoked', last_success_at = ${at(D, "18:30")} where brand_id = ${brand} and platform = 'instagram'`;
    const line = sourceLine(await sys((tx) => candidateSources(tx, brand, D)));
    expect(line).toBe("Drive: synced 6:02 PM · Facebook posts: synced yesterday 12:01 PM · Instagram: needs reconnecting");
    // a source the brand does not use is not named
    await db()`update autopilot_settings set creative_sources = array['drive'] where brand_id = ${brand}`;
    expect(sourceLine(await sys((tx) => candidateSources(tx, brand, D)))).toBe("Drive: synced 6:02 PM");
  });

  it("no standing authorization: the offered rows say testing is not set up", async () => {
    await db()`update cycle_authorizations set revoked_at = ${at("2026-12-11", "09:00")} where brand_id = ${brand}`;
    const rows = await view(at(D, "13:00"));
    expect(rows.filter((r) => r.group === "offered").map((r) => r.slot)).toEqual([SLOT_NOT_SET_UP, SLOT_NOT_SET_UP, SLOT_NOT_SET_UP]);
    expect(SLOT_NOT_SET_UP).toBe("Testing is not set up for this account yet");
    expect(rows.some((r) => r.slot === SLOT_NEXT_PLAN)).toBe(false);
    // the plan's candidate selection is not run for an account with no standing authorization
    expect(evidenceSpy).not.toHaveBeenCalled();
  });

  it("with one account authorized and another not, the other is named once by its name, never its id", async () => {
    const ash = await secondAccount(brand);
    const v = await sys((tx) => nextToTestView(tx, brand, [acct, ash], at(D, "13:00")));
    expect(v.notSetUp).toMatch(/^Testing is not set up for: /);
    expect(v.notSetUp).not.toContain("act_");
    expect(notSetUpFor(["Account 2"])).toBe("Testing is not set up for: Account 2");
    const html = renderToStaticMarkup(createElement(NextToTest, { rows: v.rows, source: "x", notSetUp: v.notSetUp }));
    expect(html.split(v.notSetUp!).length - 1).toBe(1);
    // one account alone: its rows already say it, so no separate line
    expect((await sys((tx) => nextToTestView(tx, brand, [acct], at(D, "13:00")))).notSetUp).toBeNull();
  });

  it("a launch with a material edit still waiting for the owner never reads 'Tonight'", async () => {
    await plannedLaunch(`cand:${driveAsset}`, at(D, "22:30"));
    await db()`update plan_actions set material_edit = true, review_status = 'pending' where candidate_key = ${`cand:${driveAsset}`}`;
    const rows = await view(at(D, "21:00"));
    expect(rows.some((r) => (r.slot ?? "").startsWith("Tonight"))).toBe(false);
    // it does not disappear: it is listed with what it waits for
    expect(rows.find((r) => r.key === `cand:${driveAsset}`)).toMatchObject({ group: "tonight", slot: SLOT_EDIT_WAITING });
    expect(SLOT_EDIT_WAITING).toBe("Waiting for your approval of the edited launch");
  });

  it("a creative already testing that the plan offers a second audience for says so, never 'Eligible'", async () => {
    await db()`update cycle_authorizations set actions = array_append(actions, 'test_audience') where brand_id = ${brand} and revoked_at is null and not ('test_audience' = any(actions))`;
    const id = await seed.discoveryTest({ adset: "adset59_aud", campaign: "camp59_aud", state: "testing", daily: PHP(300), startedAt: at("2026-12-10", "22:30"), key: "t59-aud" });
    await db()`update discovery_tests set candidate_id = (select id from discovery_candidates where key = ${`cand:${driveAsset}`}), audience_ref = 'broad' where id = ${id}`;
    await db()`update discovery_candidates set status = 'testing' where key = ${`cand:${driveAsset}`}`;
    await approvedAudience(brand, acct, { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance", targeting: { geo_locations: { countries: ["PH"] } } });
    const plan = await sys((tx) => offeredCandidates(tx, brand, acct, at(D, "13:00")));
    expect(plan.lines.find((l) => l.key === `cand:${driveAsset}`)?.audienceRef).toBe("interest:interest");
    const row = (await view(at(D, "13:00"))).find((r) => r.key === `cand:${driveAsset}`)!;
    expect(row).toMatchObject({ group: "offered", status: "Testing: a second audience can be tried" });
    expect(STATUS.secondAudience).toBe("Testing: a second audience can be tried");
  });

  it("the risky blocked cases read their stored reasons", async () => {
    const refusedAt = at("2026-12-11", "22:05");
    await db()`update discovery_candidates set status = 'blocked', blocked_reason = ${creativeRefusedReason(refusedAt)} where key = ${`cand:${driveAsset}`}`;
    await db()`update discovery_candidates set status = 'blocked', blocked_reason = ${ORGANIC_ACCESS_LOST} where key = ${"post:demo_page_rd_59:" + offer}`;
    const carousel = `Meta says this Instagram post can't be promoted: ${said("This carousel has a product tag that can't be used in an ad (DEMO)")}`;
    await db()`update discovery_candidates set status = 'blocked', blocked_reason = ${carousel} where source = 'instagram'`;
    const rows = await view(at(D, "13:00"));
    expect(rows.map((r) => [r.source, r.group, r.slot])).toEqual([["drive", "blocked", null], ["facebook", "blocked", null], ["instagram", "blocked", null]]);
    expect(rows[0].status).toBe(blocked(creativeRefusedReason(refusedAt)));
    expect(rows[0].status).toMatch(/^Blocked: Meta refused this creative on Dec 11, 2026/);
    expect(rows[1].status).toBe("Blocked: Access to this Page was lost; reconnect Meta");
    expect(rows[2].status).toMatch(/^Blocked: Meta says this Instagram post can't be promoted: This carousel has a product tag/);
    expect(rows[2].status.length).toBeLessThanOrEqual("Blocked: ".length + 120);
  });

  it("why it ranks here never repeats the organic and paid sentences shown above it", async () => {
    await db()`update discovery_candidates set reasons = ${db().json(["Existing Page post: reusing it keeps its likes and comments", "Earlier ads with this post: 2 purchase(s) at about PHP 150.00 each", "Organic: ahead of 80% of 12 videos from the last 30 days (reach 4,200, 3.1% clicked)"])}
      where key = ${"post:demo_page_rd_59:" + offer}`;
    const fb = (await view(at(D, "13:00"))).find((r) => r.source === "facebook")!;
    expect(fb.why).toBe("Existing Page post: reusing it keeps its likes and comments");
    expect(fb.paid).toBe("Earlier ads with this post: 2 purchase(s) at about PHP 150.00 each");
  });

  it("the section shows the route in plain words and every picture with no referrer", async () => {
    const rows = await view(at(D, "13:00"));
    const html = renderToStaticMarkup(createElement(NextToTest, { rows, source: "Drive: synced 6:02 PM" }));
    expect(html).toContain(EXPLORE_NOTE);
    expect(EXPLORE_NOTE).toBe("New or unmeasured post: tried in a reserved slot");
    expect(html.match(/<img /g)?.length).toBe(1);
    expect(html).toMatch(/<img[^>]*referrerPolicy="no-referrer"|<img[^>]*referrerpolicy="no-referrer"/);
    expect(html).toContain(NO_PREVIEW);
    expect(html).toContain("Drive: synced 6:02 PM");
    expect(html).not.toMatch(/cand:|post:demo|instagram:demo/);
  });

  it("the Instagram picture address reaches no connector reply and no chat fact", async () => {
    await setNow(at(D, "13:00"));
    const evidence = JSON.stringify(jsonSafe(await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "13:00")))));
    expect(evidence).toContain(`instagram:${MEDIA}:${offer}`); // the post is in the evidence, its picture is not
    expect(evidence).not.toContain("cdninstagram");
    const cards = JSON.stringify(jsonSafe(await sys((tx) => buildCards(tx, brand, "candidates", { account: acct }))));
    expect(cards).not.toContain("cdninstagram");
    process.env.CHAT_PROVIDER = "api";
    resetEnvCache();
    let seen = "";
    setAgentProvider({ name: "anthropic", run: async <T,>(req: unknown) => { seen = JSON.stringify(jsonSafe(req)); return { reply: "ok", question: null, actions: [] } as T; } });
    try {
      await ask(brand, owner, { threadId: null, clientId: "client-59-ig-picture-0001", text: "What will you test next?", selection: null });
    } finally {
      setAgentProvider(null);
      delete process.env.CHAT_PROVIDER;
      resetEnvCache();
    }
    expect(seen).toContain("facts");
    expect(seen).not.toContain("cdninstagram");
  });
});

describe("Next to test is the plan's own answer", () => {
  /**
   * 14 Drive creatives ranked 100..87, two Instagram posts on the exploration route ranked far below them (the newer one is the
   * one the plan's exploration slot takes), a creative whose broad test already ran (taken), one whose file is gone (no
   * version) and a Facebook post whose source is switched off. Three open slots, one kept for exploration.
   */
  let drives: string[];
  beforeEach(async () => {
    await db()`delete from discovery_candidates where brand_id = ${brand}`;
    await db()`delete from organic_posts where brand_id = ${brand}`;
    drives = [];
    for (let k = 0; k < 14; k++) drives.push(await seed.candidate(`Hook ${String(k + 1).padStart(2, "0")}`, 100 - k));
    await instagramCandidate({ rank: 40, media: "demo_ig_media_59_old", publishedAt: at("2026-12-01", "09:00") });
    await instagramCandidate({ rank: 35, media: "demo_ig_media_59_new", publishedAt: at("2026-12-11", "09:00") });
    // taken: its broad test ran and was judged (no slot held)
    const t = await seed.discoveryTest({ adset: "adset59_tk", campaign: "camp59_tk", state: "inconclusive", daily: PHP(300), startedAt: at("2026-12-05", "22:30"), key: "t59-taken" });
    await db()`update discovery_tests set candidate_id = (select id from discovery_candidates where asset_id = ${drives[1]}) where id = ${t}`;
    // no version: its file is no longer available
    await db()`update library_assets set availability = 'unavailable' where id = ${drives[2]}`;
    // a Facebook post whose source is switched off after it was stored eligible
    await seed.postCandidate("Switched off", 99, "demo_page_rd_59_off");
    await db()`update autopilot_settings set creative_sources = array['drive', 'instagram'] where brand_id = ${brand}`;
  });

  it("parity: the offered rows are the plan's offered lines, same keys, same order, and 'Next plan' is exactly what the plan launches", async () => {
    const now = at(D, "13:00");
    await setNow(now);
    const rows = await view(now, 100);
    const offered = rows.filter((r) => r.group === "offered");
    const plan = await sys((tx) => offeredCandidates(tx, brand, acct, now));
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, now));
    const order = (k: string) => plan.lines.findIndex((l) => l.key === k);
    expect(offered.map((r) => r.key)).toEqual(plan.lines.map((l) => l.key));
    expect(offered.map((r) => r.key)).toEqual(ev.candidates.map((c) => c.key));
    expect(offered.length).toBeGreaterThan(12);
    // the plan's exclusions hold on the page: taken, no version and the switched-off source are not offered
    for (const k of [`cand:${drives[1]}`, `cand:${drives[2]}`, `post:demo_page_rd_59_off:${offer}`]) expect(offered.map((r) => r.key)).not.toContain(k);
    expect(rows.find((r) => r.key === `post:demo_page_rd_59_off:${offer}`)?.status).toBe(blocked("\"Existing Page posts\" is switched off in Limits"));
    // "Next plan" on exactly the plan's launchKeys (candidate and audience), the same as the moves it launches today; the rest waits
    const launches = allowedMoves(await sys((tx) => movesInputFor(tx, brand, acct, now))).moves.filter((m) => m.kind === "launch_test").map((m) => m.candidateKey);
    expect(plan.openSlots).toBe(3);
    expect(plan.launchKeys.map((k) => k.candidateKey).sort()).toEqual([...launches].sort());
    const audienceOf = new Map(plan.lines.map((l) => [l.key, l.audienceRef]));
    expect(offered.filter((r) => r.slot === SLOT_NEXT_PLAN).map((r) => ({ candidateKey: r.key, audienceRef: audienceOf.get(r.key) })))
      .toEqual(plan.launchKeys.map((k) => ({ candidateKey: k.candidateKey, audienceRef: k.audienceRef })).sort((a, b) => order(a.candidateKey) - order(b.candidateKey)));
    expect(launches).toContain(`instagram:demo_ig_media_59_new:${offer}`);
    expect(offered.filter((r) => r.slot !== SLOT_NEXT_PLAN).every((r) => r.slot === SLOT_WAITING)).toBe(true);
  });

  it("when the plan would launch nothing, no row says 'Next plan' and the reason is shown once above the list", async () => {
    const now = at(D, "13:00");
    await db()`update cycle_authorizations set expires_at = null where brand_id = ${brand} and revoked_at is null`;
    const plan = await sys((tx) => offeredCandidates(tx, brand, acct, now));
    expect(plan.openSlots).toBeGreaterThan(0);
    expect(plan.launchKeys).toEqual([]);
    expect(plan.launchHold).toBe(NO_LAST_DAY);
    const v = await sys((tx) => nextToTestView(tx, brand, [acct], now));
    expect(v.rows.some((r) => r.slot === SLOT_NEXT_PLAN)).toBe(false);
    expect(v.rows.filter((r) => r.group === "offered").every((r) => r.slot === SLOT_WAITING)).toBe(true);
    expect(v.hold).toBe(NO_LAST_DAY);
    const html = renderToStaticMarkup(createElement(NextToTest, { rows: v.rows, source: "Drive: synced 6:02 PM", hold: v.hold }));
    const text = noNewTest(NO_LAST_DAY);
    expect(text).toBe("No new test can start right now: A new test needs the last day of your authorization, so it ends on time. Set one in Setup");
    expect(html.split(text).length - 1).toBe(1);
    expect(html.indexOf(text)).toBeLessThan(html.indexOf("<ol"));
    // with a launch offered, no reason is shown
    await db()`update cycle_authorizations set expires_at = ${at("2027-02-28", "00:00")} where brand_id = ${brand} and revoked_at is null`;
    expect((await sys((tx) => nextToTestView(tx, brand, [acct], now))).hold).toBeNull();
  });

  it("the default list keeps the exploration post the plan picks, though it ranks below the top 12", async () => {
    const now = at(D, "13:00");
    const rows = await view(now);
    const offered = rows.filter((r) => r.group === "offered");
    const plan = await sys((tx) => offeredCandidates(tx, brand, acct, now));
    const pick = rows.find((r) => r.key === `instagram:demo_ig_media_59_new:${offer}`)!;
    expect(pick).toMatchObject({ slot: SLOT_NEXT_PLAN, route: "explore" });
    expect(plan.lines.findIndex((l) => l.key === pick.key)).toBeGreaterThanOrEqual(12);
    expect(rows).toHaveLength(12);
    // still the plan's order: the rows shown are the plan's lines with the unpicked tail left out
    const order = plan.lines.map((l) => l.key);
    expect(offered.map((r) => order.indexOf(r.key))).toEqual([...offered.map((r) => order.indexOf(r.key))].sort((a, b) => a - b));
    expect(rows.find((r) => r.key === `instagram:demo_ig_media_59_old:${offer}`)).toBeUndefined();
  });

  it("testing, blocked and retired rows come after the offered rows and never push them out", async () => {
    for (let k = 0; k < 20; k++) {
      await db()`insert into discovery_candidates (brand_id, key, source, asset_id, offer_id, hook, rank, reasons, status, blocked_reason)
        values (${brand}, ${`cand:blocked59:${k}`}, 'drive', null, ${offer}, ${`Blocked ${k}`}, ${500 + k}, '[]', ${k % 2 ? "blocked" : "tested"}, 'Not approved yet')`;
    }
    const rows = await view(at(D, "13:00"));
    expect(rows.slice(0, 11).every((r) => r.group === "offered")).toBe(true);
    expect(rows.filter((r) => r.slot === SLOT_NEXT_PLAN)).toHaveLength(3);
    const groups = (await view(at(D, "13:00"), 40)).map((r: CandidateRow) => r.group);
    expect(groups.indexOf("blocked")).toBeGreaterThan(groups.lastIndexOf("offered"));
  });
});
