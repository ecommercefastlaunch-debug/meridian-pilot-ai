import { describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, sys } from "./helpers";
import { grantScopes, ORGANIC_KINDS, secondPage } from "./organic-helpers";
import { at, cycleBrand, setNow, stampSync } from "./cycle-helpers";
import { exploreSlots, organicStanding, type OrganicSignal } from "@/autopilot/organic-rank";
import { candidateVersion, organicPostVersion, rankedCandidates, refreshCandidates, SHARED_POST } from "@/autopilot/discovery";
import { saveSettings } from "@/autopilot/settings";
import { startLibrarySync } from "@/library/sync";
import { decisionEvidence } from "@/cycle/evidence";
import { manilaDate } from "@/cycle/clock";
import { addDaysLocal } from "@/domain/slots";
import { currentPlans, publishPlans, submitPlan, toAction, type PlanActionRow } from "@/cycle/plans";
import { revalidatePlans } from "@/cycle/revalidate";
import { runCutoff } from "@/cycle/cutoff";

/**
 * Organic candidates, ranked fairly, with an exploration route (brief step 7; decision 6). A published post is compared
 * only with the brand's other posts of its format and age band, on rates per reach with a minimum reach; new or
 * unmeasured posts keep one test slot in three; organic signal earns a test at the account's test amount, never a budget.
 * Demo data only: the simulated adapter and the local test database.
 */

// ------------------------------------------------------------------------------------------------ pure

const sig = (reach: number, clicks: number | null, o: Partial<OrganicSignal> = {}): OrganicSignal => ({ format: "video", ageDays: 10, reach: BigInt(reach), engagements: null, saves: null, shares: null, clicks: clicks === null ? null : BigInt(clicks), ...o });

describe("organic standing (pure)", () => {
  it("posts are compared within the same format and age, on rates with a minimum reach", () => {
    const peers = [sig(1000, 10), sig(2000, 30), sig(5000, 100), sig(800, 40, { format: "image" }), sig(900, 50, { ageDays: 200 })];
    expect(organicStanding(sig(4200, 131), peers)).toMatchObject({ route: "ranked", peers: 3, band: "8–30 days", score: 100, clickRateBp: 311 });
    // huge reach and many more clicks than any peer, but 1.2% clicked: ahead of one of three, behind two (rates, never raw counts)
    expect(organicStanding(sig(1_000_000, 12_000), peers)).toMatchObject({ route: "ranked", score: 33 });
    expect(organicStanding(sig(400, 399), peers)).toEqual({ route: "explore", reason: "Reach under 500" });
    expect(organicStanding({ ...sig(0, null), reach: null }, peers)).toEqual({ route: "explore", reason: "No organic numbers yet" });
    expect(organicStanding(sig(4200, 131, { format: "carousel" }), peers)).toEqual({ route: "explore", reason: "Fewer than 3 comparable posts" });
  });

  it("exploration takes one slot in three and never more", () => {
    expect([0, 1, 2, 3, 6].map(exploreSlots)).toEqual([0, 0, 0, 1, 2]);
  });

  it("the score is the mean of the rates the post has, each compared only with peers that have it; a peer under the minimum reach is no peer", () => {
    const peers = [sig(1000, 10, { engagements: 100n }), sig(2000, 30, { engagements: 100n }), sig(5000, 100, { engagements: 100n }), sig(499, 0)];
    // clicks 5%: at least equal to all three (100); engagements 2%: equal to the 2% peer, behind the 5% and 10% ones (33)
    expect(organicStanding(sig(4000, 200, { engagements: 80n }), peers)).toMatchObject({ route: "ranked", peers: 3, score: 66, engageRateBp: 200 });
    // reach but no rate at all: nothing to compare, so it is explored
    expect(organicStanding(sig(4000, null), peers)).toEqual({ route: "explore", reason: "No organic numbers yet" });
  });
});

// ------------------------------------------------------------------------------------------------ database

const TODAY = manilaDate(new Date());
const NOON = at(TODAY, "12:00");
const DAY_MS = 86_400_000;
/** Three more published videos on the simulated Page, 9 to 20 days old, at 1%, 1.5% and 2% clicked: pub_1's peers. */
async function peerVideos() {
  for (const [i, days, reach, clicks] of [[1, 9, 1000, 10], [2, 15, 2000, 30], [3, 20, 5000, 100]] as const) {
    const o = { id: `demo_page_rd_peer_${i}`, account: "demo_page_rd", level: "post", name: `Peer video ${i}`, message: `Peer video ${i}`, media_type: "video", video_id: `org_vid_peer_${i}`,
      created_time: new Date(Date.now() - days * DAY_MS).toISOString(), organic: { reach, clicks } };
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('demo_page_rd', 'post', ${o.id}, ${db().json(o as never)}) on conflict do nothing`;
  }
}
async function sync(when = NOON) {
  await setNow(when);
  await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
  await drain(undefined, 200, ORGANIC_KINDS);
}
let brand: string;
let acct: string;
let offer: string;
/** A daily-cycle brand reading its published posts (creative source "posts"), synced at noon today. */
async function setup(o: { numbers?: boolean; peers?: boolean; before?: () => Promise<void> } = {}) {
  const c = await cycleBrand();
  brand = c.brand; acct = c.acct; offer = c.ids.offers.masterclass;
  await DemoAdapter.seedOrganicFixture(db());
  // only the organic fixture's posts on the Page (the audience fixture's hidden and ineligible posts are left out)
  await db()`delete from demo_meta_state where kind = 'post' and meta_id in ('demo_page_rd_hidden_1', 'demo_page_rd_ineligible_1')`;
  if (o.peers !== false) await peerVideos();
  await sys((tx) => saveSettings(tx, brand, { creativeSources: ["posts"] }, "test"));
  if (o.numbers !== false) await grantScopes("read_insights", "instagram_manage_insights");
  await o.before?.();
  await sync();
  await sys((tx) => refreshCandidates(tx, brand));
  await stampSync(brand, acct, new Date(NOON.getTime() - 30 * 60_000));
}
const evidence = (when = NOON) => sys((tx) => decisionEvidence(tx, brand, acct, when));
const key = (post: string) => `post:${post}:${offer}`;

describe("organic candidates in the daily cycle", () => {
  it("a published post with strong organic numbers earns a test at the test amount and nothing else", async () => {
    await setup();
    const e = await evidence();
    const m = e.allowedMoves.find((x) => x.proposed.sourceRef === "demo_page_rd_pub_1")!;
    expect(m).toMatchObject({ kind: "launch_test", proposed: { dailyBudgetMinor: "30000" }, metrics: { route: "ranked" } });
    expect(e.allowedMoves.filter((x) => x.kind !== "launch_test")).toEqual([]); // likes never raise a budget
    const c = e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_1:"))!;
    expect(c.why).toMatch(/Organic: .*reach 4,200/); expect(c.why).toMatch(/Never promoted/);
    // what the planner reads: route, score, reach and one sentence; the paid sentence stays apart
    expect(c).toMatchObject({ route: "ranked", organic: { score: 100, reach: "4200", summary: "Organic: ahead of 100% of 3 videos from the last 30 days (reach 4,200, 3.1% clicked)" } });
    expect(Object.keys(c.organic!).sort()).toEqual(["reach", "score", "summary"]);
    // up to 30 rank points from the organic score
    const [row] = await db()<{ rank: number; organic: { standing: { route: string; score: number } } }[]>`select rank::float as rank, organic from discovery_candidates where brand_id = ${brand} and key = ${key("demo_page_rd_pub_1")}`;
    expect(row.rank).toBe(40 + 15 + 30);
    expect(row.organic.standing).toMatchObject({ route: "ranked", score: 100 });
  });

  it("a post with no numbers is offered on the exploration route; one with no link stays visible with its reason", async () => {
    await setup();
    const e = await evidence();
    expect(e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_3:"))).toMatchObject({ route: "explore" });
    const [noLink] = await db()`select status, blocked_reason from discovery_candidates where post_id = 'demo_page_rd_pub_2'`;
    expect(noLink).toEqual({ status: "blocked", blocked_reason: "The post has no link button to send people to the offer" });
    // a missing figure is null, never 0
    expect(e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_3:"))!.organic).toEqual({ score: null, reach: null, summary: "Organic: no numbers yet, so it is tried on the exploration route" });
    // three open slots: one is kept for the exploration route; the one ranked post takes one, and the slot no other ranked
    // post can fill goes to the exploration route too (the new post, and the Page's dark post, never measured organically)
    expect(e.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => [m.proposed.sourceRef, m.metrics.route])).toEqual([["demo_page_rd_pub_1", "ranked"], ["demo_page_rd_dark_1", "explore"], ["demo_page_rd_pub_3", "explore"]]);
    // Instagram media are not launch candidates in this task
    expect((await db()`select count(*)::int as n from discovery_candidates where brand_id = ${brand} and post_id like 'demo_ig_%'`)[0].n).toBe(0);
    // the planner never sees a Meta address (permalink or thumbnail), and no caption field beyond the name and hook it already had
    const text = JSON.stringify(e);
    expect(text).not.toMatch(/facebook\.example|fixture:\/\/thumb|instagram\.example|permalink|thumbnail|caption/i);
  });

  it("two pages sharing a video are two candidates", async () => {
    await setup({ before: async () => { await secondPage(brand); } });
    const rows = await db()<{ post_id: string; asset_id: string }[]>`select post_id, asset_id from discovery_candidates where brand_id = ${brand} and post_id in ('demo_page_rd_pub_1', 'demo_page_shop_pub_1') order by post_id`;
    expect(rows.map((r) => r.post_id)).toEqual(["demo_page_rd_pub_1", "demo_page_shop_pub_1"]);
    expect(rows[0].asset_id).not.toBe(rows[1].asset_id);
  });

  it("revoked access blocks the source's candidates with the reason and keeps them listed", async () => {
    await setup();
    await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" });
    await sync(at(TODAY, "13:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    const rows = await db()<{ post_id: string; status: string; blocked_reason: string }[]>`select post_id, status, blocked_reason from discovery_candidates where brand_id = ${brand} and source = 'post' order by post_id`;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect([r.post_id, r.status, r.blocked_reason]).toEqual([r.post_id, "blocked", "Access to this Page was lost; reconnect Meta"]);
    const listed = await sys((tx) => rankedCandidates(tx, brand, 50));
    expect(listed.map((c) => c.post_id)).toEqual(expect.arrayContaining(["demo_page_rd_pub_1", "demo_page_rd_pub_3"]));
    expect((await evidence(at(TODAY, "13:30"))).allowedMoves.filter((m) => m.kind === "launch_test")).toEqual([]);
  });

  it("a source without the numbers permission, or mid-import, blocks nothing: its posts are explored with no numbers yet", async () => {
    await setup({ numbers: false });
    await db()`update organic_sources set completeness = 'partial' where brand_id = ${brand} and platform = 'facebook'`;
    await sys((tx) => refreshCandidates(tx, brand));
    const e = await evidence();
    const c = e.candidates.find((x) => x.key.startsWith("post:demo_page_rd_pub_1:"))!;
    expect(c).toMatchObject({ route: "explore", organic: { score: null, reach: null } });
    expect(c.why).toMatch(/Organic: no numbers yet, so it is tried on the exploration route/);
    expect(e.allowedMoves.find((m) => m.proposed.sourceRef === "demo_page_rd_pub_1")).toMatchObject({ metrics: { route: "explore" }, proposed: { dailyBudgetMinor: "30000" } });
  });

  it("a library name that carries Meta's id is never shown: the hook, else a neutral name", async () => {
    await setup();
    const [{ asset_id: asset }] = await db()<{ asset_id: string }[]>`select asset_id from discovery_candidates where brand_id = ${brand} and key = ${key("demo_page_rd_pub_1")}`;
    await db()`update library_assets set name = 'Video 1234567890123' where id = ${asset}`;
    const shown = async () => (await evidence()).candidates.find((x) => x.key === key("demo_page_rd_pub_1"))!;
    expect((await shown()).name).toBe("tatlong tanong bago ka bumili ng unang property mo.");
    await db()`update discovery_candidates set hook = null where brand_id = ${brand} and key = ${key("demo_page_rd_pub_1")}`;
    const c = await shown();
    expect(c.name).toMatch(/^a post from [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    const e = await evidence();
    expect(JSON.stringify(e)).not.toContain("1234567890123");
  });
});

// ------------------------------------------------------------------ a post's version comes from its own organic record

describe("a post sharing its library row is versioned by its own organic record", () => {
  /** pub_1's library row also holds the shop's post (a manual link): the row's details describe only one of them. */
  async function sharedRow() {
    await setup({ before: async () => { await secondPage(brand); } });
    const [{ asset_id: rd }] = await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_rd_pub_1'`;
    await db()`update library_asset_keys set asset_id = ${rd} where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_shop_pub_1'`;
    await sys((tx) => refreshCandidates(tx, brand));
  }
  async function planPub1(day: string): Promise<PlanActionRow> {
    await setNow(at(day, "12:00"));
    await stampSync(brand, acct, at(day, "11:30"));
    const e = await evidence(at(day, "12:00"));
    const m = e.allowedMoves.find((x) => x.proposed.sourceRef === "demo_page_rd_pub_1")!;
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Organic case", actions: [{ move_id: m.moveId }] }, at(day, "12:00"), "test"));
    expect(rejected).toEqual([]);
    const [p] = await sys((tx) => currentPlans(tx, brand, day));
    return p.actions.find((a) => a.kind === "launch_test")!;
  }
  const actionOf = async (id: string) => toAction((await db()`select * from plan_actions where id = ${id}`)[0] as never);
  const recheck = async (day: string) => { await setNow(at(day, "18:00")); return sys((tx) => revalidatePlans(tx, brand, at(day, "18:00"))); };
  async function cutoff(day: string) {
    await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
    await stampSync(brand, acct, at(day, "21:30"));
    await setNow(at(day, "22:00"));
    return runCutoff(brand, at(day, "22:00"), { caller: "test" });
  }

  it("the version is the post's own fingerprint, mapped as the 10 PM live read maps it", async () => {
    await sharedRow();
    const [o] = await db()<{ format: "video"; media_ref: string | null; caption: string | null; cta_type: string | null; cta_link: string | null }[]>`
      select format, media_ref, caption, cta_type, cta_link from organic_posts where brand_id = ${brand} and source_id = 'demo_page_rd_pub_1'`;
    const c = { source: "post" as const, asset_id: null, video_id: null, variant_id: null, post_id: "demo_page_rd_pub_1" };
    const v = await sys((tx) => candidateVersion(tx, brand, c));
    expect(v).toBe(organicPostVersion(o));
    expect(v!.startsWith(SHARED_POST)).toBe(false);
    // the other post on the row has its own, different version
    expect(await sys((tx) => candidateVersion(tx, brand, { ...c, post_id: "demo_page_shop_pub_1" }))).not.toBe(v);
  });

  it("unchanged: kept at 6 PM and launched at 10 PM", async () => {
    await sharedRow();
    const a = await planPub1(TODAY);
    expect(a.assetVersion!.startsWith("post:")).toBe(true);
    expect(a.assetVersion!.startsWith(SHARED_POST)).toBe(false);
    expect((await recheck(TODAY)).removed).toEqual([]);
    await cutoff(TODAY);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "executed", skipReason: null });
  });

  it("its caption edited on Meta after noon: removed at 6 PM once the refresh read it, and skipped at 10 PM when it was not read", async () => {
    await sharedRow();
    const edit = () => db()`update demo_meta_state set data = jsonb_set(data, '{message}', '"An edited caption"') where kind = 'post' and meta_id = 'demo_page_rd_pub_1'`;
    // the refresh before 6 PM read the edit: the re-check removes the launch
    const a = await planPub1(TODAY);
    await edit();
    await sync(at(TODAY, "17:00"));
    const { removed } = await recheck(TODAY);
    expect(removed).toEqual([{ actionId: a.id, reason: expect.stringContaining("The creative changed after the plan") }]);
    // the next day (the organic record not refreshed since): the 10 PM live read sees the edit and skips it
    const day = addDaysLocal(TODAY, 1);
    await db()`update demo_meta_state set data = jsonb_set(data, '{message}', '"Tatlong tanong bago ka bumili ng unang property mo."') where kind = 'post' and meta_id = 'demo_page_rd_pub_1'`;
    await sync(at(day, "09:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    const b = await planPub1(day);
    expect((await recheck(day)).removed).toEqual([]);
    await edit();
    await cutoff(day);
    expect(await actionOf(b.id)).toMatchObject({ execStatus: "skipped", skipReason: "The creative changed after the plan" });
  });
});
