import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { localDate, addDaysLocal } from "@/domain/slots";
import { startLibrarySync } from "@/library/sync";
import { approvalSummary, approveFolderBatch, saveFolderSettings, type FolderSettings } from "@/launch/batch";
import { createReuseBatch } from "@/reuse/post";
import { editAudience, setAudienceIncluded } from "@/audience/edit";
import { rulesPlan } from "@/audience/research";
import { validatePlan, type PlanFacts, type PlanStrategy } from "@/audience/plan";
import { loadMediaBuyerSkill } from "@/audience/skill";
import { audienceTests, ctr, decide, totalsOf, type AudienceResult } from "@/audience/monitor";
import { syncInsights } from "@/domain/sync";

/**
 * Existing-post reuse and audience tests against simulated Meta (APP_ENV=demo). Nothing spends: the
 * demo adapter records objects only and staging never activates.
 */
const PAGE = "demo_page_rd";
const DARK = `${PAGE}_dark_1`;
const HIDDEN = `${PAGE}_hidden_1`;
const INELIGIBLE = `${PAGE}_ineligible_1`;
const LIB_KINDS = ["library_sync", "library_history", "library_thumbs", "media_download"];
const REUSE_KINDS = ["reuse_check", "audience_propose"];
let ids: DemoIds;
let owner: { id: string; role: string };

const demoObjs = (level: string) => db()<{ meta_id: string; data: Record<string, unknown> }[]>`select meta_id, data from demo_meta_state where kind = ${level} order by meta_id`;
const assetFor = async (postId: string) => (await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where key_kind = 'story' and meta_key = ${postId}`)[0]?.asset_id;
const batchRow = async (id: string) => (await db()<{ status: string; version: number; plan_id: string | null }[]>`select status, version, plan_id from schedule_batches where id = ${id}`)[0];
const rows = (batchId: string) => db()<{ id: string; status: string; status_reason: string | null; eligibility: { ok: boolean; reasons: string[]; notes: string[]; live: unknown; reuseCreativeId: string | null; variationSuggested: boolean } | null; result: Record<string, string | null> | null; adset_meta_id: string | null; audience_row_id: string | null; version: number }[]>`
  select id, status, status_reason, eligibility, result, adset_meta_id, audience_row_id, version from schedule_items where batch_id = ${batchId} order by created_at`;
const audiences = (batchId: string) => db()<{ id: string; key: string; strategy: string; funnel: string; included: boolean; status: string; targeting: Record<string, unknown>; resolved: Array<{ kind: string; id: string }>; estimate: Record<string, unknown> | null; controls: Record<string, unknown>; expansion: string; effective_targeting: Record<string, unknown> | null; readback: { lines: string[] } | null; adset_meta_id: string | null; version: number }[]>`
  select * from launch_audiences where batch_id = ${batchId} and status <> 'removed' order by created_at`;

async function settings(over: Partial<FolderSettings> = {}): Promise<FolderSettings> {
  const today = localDate("Asia/Manila", new Date());
  return {
    adAccountId: "act_demo_ph", pageId: PAGE, destinationUrl: "https://rdmorales.example/masterclass", countries: ["PH"], ageMin: 21, ageMax: 55, placements: "advantage",
    budgetBasis: "daily", budgetMinor: 50_000n, startDate: addDaysLocal(today, 2), startTime: "09:00", endDate: addDaysLocal(today, 9), endTime: "21:00", campaignMode: "new", ...over,
  };
}

async function reuseBatch(postId: string, purpose: "reuse_post" | "audience_test", over: Partial<FolderSettings> = {}) {
  const assetId = await assetFor(postId);
  const batchId = await sys((tx) => createReuseBatch(tx, { brandId: ids.brands.masterclass, userId: ids.users.owner, offerId: ids.offers.masterclass, assetId, purpose }));
  const s = await settings(over);
  await sys((tx) => saveFolderSettings(tx, ids.brands.masterclass, batchId, s, ids.users.owner));
  await drain(undefined, 20, REUSE_KINDS);
  return batchId;
}

beforeAll(async () => {
  ids = await freshDemo();
  owner = { id: ids.users.owner, role: "owner" };
  await sys((tx) => startLibrarySync(tx, ids.brands.masterclass, { reason: "manual" }));
  await drain(undefined, 200, LIB_KINDS);
});

// each case starts with the experiment allocation free again (earlier cases' ad sets count as ended)
beforeEach(async () => {
  await db()`update budget_reservations set status = 'released' where status in ('held','committed')`;
  await db()`update meta_objects set end_time = now() - interval '1 day' where level = 'adset'`;
  await db()`update schedule_items set status = 'completed' where status in ('meta_scheduled','eligible','delivering','paused_draft_verified')`;
});

describe("existing posts", () => {
  it("imports Page posts (published_posts, then ads_posts), dark and hidden ones included; a post Meta no longer returns is not listed", async () => {
    const posts = await db()<{ meta_key: string; details: Record<string, unknown> }[]>`select k.meta_key, a.details from library_asset_keys k join library_assets a on a.id = k.asset_id where k.key_kind = 'story' and a.kind = 'post'`;
    const by = new Map(posts.map((p) => [p.meta_key, p.details]));
    expect(by.get(DARK)?.dark).toBe(true);
    expect(by.get(HIDDEN)?.is_hidden).toBe(true);
    expect(by.get(INELIGIBLE)?.eligible).toBe(false);
    expect(by.has(`${PAGE}_deleted_1`)).toBe(false);
  });

  it("one library row per post: the creative that shows the dark post and the Page's post list share it (I9)", async () => {
    const rowsFor = await db()<{ asset_id: string; ad_account_meta_id: string }[]>`select k.asset_id, k.ad_account_meta_id from library_asset_keys k join library_assets a on a.id = k.asset_id
      where k.key_kind = 'story' and k.meta_key = ${DARK} and a.merged_into is null`;
    expect(rowsFor).toEqual([{ asset_id: expect.any(String), ad_account_meta_id: PAGE }]);
    const [c] = await db()<{ asset_id: string }[]>`select asset_id from library_creatives where creative_meta_id = 'lib_cr_dark_1'`;
    expect(c.asset_id).toBe(rowsFor[0].asset_id);
  });

  it("dark post reuse: the earlier creative is reused, the ad points at the same post, no new post is made", async () => {
    const postsBefore = (await demoObjs("post")).length;
    const batchId = await reuseBatch(DARK, "reuse_post");
    const [r] = await rows(batchId);
    expect(r.status).toBe("review_pending");
    expect(r.eligibility?.ok).toBe(true);
    expect(r.eligibility?.live).toBeTruthy();
    expect(r.eligibility?.reuseCreativeId).toBe("lib_cr_dark_1");
    expect(r.eligibility?.notes.join(" ")).toContain("dark post");
    const b = await batchRow(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    await drain(undefined, 20, ["launch_batch_execute"]);
    expect((await batchRow(batchId)).status).toBe("scheduled");
    const [done] = await rows(batchId);
    expect(done.result?.creative).toBe("lib_cr_dark_1");
    expect(done.result?.post).toBe(DARK);
    const ad = (await demoObjs("ad")).find((a) => a.meta_id === done.result?.ad)!;
    expect(ad.data.creative_id ?? ad.data.creative).toBe("lib_cr_dark_1");
    expect((await demoObjs("post")).length).toBe(postsBefore);
  });

  it("a hidden post can run; its creative is made from the same post id and read back", async () => {
    const batchId = await reuseBatch(HIDDEN, "reuse_post");
    const [r] = await rows(batchId);
    expect(r.status).toBe("review_pending");
    expect(r.eligibility?.notes.join(" ")).toContain("hidden");
    const b = await batchRow(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    await drain(undefined, 20, ["launch_batch_execute"]);
    const [done] = await rows(batchId);
    const creative = (await demoObjs("creative")).find((c) => c.meta_id === done.result?.creative)!;
    expect(creative.data.story_id).toBe(HIDDEN);
    expect(done.result?.post).toBe(HIDDEN);
  });

  it("unsupported and ineligible posts are refused with the reason; nothing can be approved", async () => {
    const batchId = await reuseBatch(INELIGIBLE, "reuse_post");
    const [r] = await rows(batchId);
    expect(r.status).toBe("draft");
    expect(r.status_reason).toContain("not eligible for promotion");
    expect(r.status_reason).toContain("Text-only and shared posts");
    const sum = await sys((tx) => approvalSummary(tx, batchId));
    expect(sum.blockers.join(" ")).toContain("No row is ready");
  });

  it("a post that links elsewhere is not silently changed: the reason says to make a new variation", async () => {
    await db()`update demo_meta_state set data = data || '{"cta_link":"https://other.example/page"}' where meta_id = ${HIDDEN} and kind = 'post'`;
    try {
      const batchId = await reuseBatch(HIDDEN, "reuse_post");
      const [r] = await rows(batchId);
      expect(r.status).toBe("draft");
      expect(r.eligibility?.variationSuggested).toBe(true);
      expect(r.status_reason).toContain("make a new variation");
    } finally {
      await db()`update demo_meta_state set data = data || '{"cta_link":"https://rdmorales.example/masterclass"}' where meta_id = ${HIDDEN} and kind = 'post'`;
    }
  });

  it("a post deleted after approval fails with that reason at send time; nothing is recreated", async () => {
    const batchId = await reuseBatch(HIDDEN, "reuse_post");
    const b = await batchRow(batchId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, batchId, b.version, owner));
    await db()`update demo_meta_state set data = data || '{"unavailable":true}' where meta_id = ${HIDDEN} and kind = 'post'`;
    try {
      const postsBefore = (await demoObjs("post")).length;
      await drain(undefined, 20, ["launch_batch_execute"]);
      expect((await batchRow(batchId)).status).toBe("failed");
      const [r] = await rows(batchId);
      expect(r.status).toBe("failed");
      expect(r.status_reason).toContain("no longer exists");
      expect((await demoObjs("post")).length).toBe(postsBefore);
    } finally {
      await db()`update demo_meta_state set data = data - 'unavailable' where meta_id = ${HIDDEN} and kind = 'post'`;
    }
  });
});

let testId: string;
describe("audience tests", () => {

  it("proposes audiences from the account's real audiences and Targeting Search, explains omissions, never uses the customer list", async () => {
    testId = await reuseBatch(DARK, "audience_test", { targetCpaMinor: 20_000n, budgetMinor: 30_000n });
    const list = await audiences(testId);
    const strategies = list.map((a) => a.strategy);
    expect(strategies).toEqual(expect.arrayContaining(["broad", "interest", "lookalike", "retargeting"]));
    const all = JSON.stringify(list.map((a) => a.targeting));
    expect(all).not.toContain("demo_aud_crm");
    expect(all).not.toContain("demo_aud_tiny_seed");
    // interest ids only from Meta's Targeting Search
    const interest = list.find((a) => a.strategy === "interest")!;
    expect(interest.resolved.filter((r) => r.kind === "interest").every((r) => r.id.startsWith("demo_int_"))).toBe(true);
    // prospecting excludes people who already converted; retargeting is separate and left out by default
    for (const a of list.filter((x) => x.funnel === "prospecting")) expect(JSON.stringify(a.targeting.excluded_custom_audiences)).toContain("demo_aud_buyers_180");
    expect(list.find((a) => a.strategy === "retargeting")!.included).toBe(false);
    // Advantage+ disclosed on broad; estimates only where Meta gave one
    const broad = list.find((a) => a.strategy === "broad")!;
    expect(broad.expansion).toBe("advantage_audience");
    expect(String(broad.controls.expansion)).toContain("Advantage+ audience is on");
    expect(broad.estimate).toBeTruthy();
    const [plan] = await db()<{ skill_version: string; skill_sha256: string; source: string; plan: { flags: string[] } }[]>`select * from media_plans where id = ${(await batchRow(testId)).plan_id}`;
    expect(plan.skill_version).toBe(loadMediaBuyerSkill().version);
    expect(plan.skill_sha256).toBe(loadMediaBuyerSkill().sha256);
    expect(plan.source).toBe("rules"); // fixture mode: never labelled as Claude's output
    const ready = (await rows(testId)).filter((r) => r.status === "review_pending");
    expect(ready.length).toBe(3);
  });

  it("changing the test settings proposes again with the new budget and keeps the person's ticks and names; 'Propose again' starts fresh", async () => {
    const lal = (await audiences(testId)).find((a) => a.strategy === "lookalike")!;
    await sys((tx) => setAudienceIncluded(tx, ids.brands.masterclass, lal.id, false, ids.users.owner));
    const broad = (await audiences(testId)).find((a) => a.strategy === "broad")!;
    await sys((tx) => editAudience(tx, ids.brands.masterclass, broad.id, { name: "Broad control", budgetMinor: 30_000n, dropIds: [] }, ids.users.owner));
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, testId, await settings({ targetCpaMinor: 20_000n, budgetMinor: 25_000n }), ids.users.owner));
    await drain(undefined, 20, REUSE_KINDS);
    const after = await audiences(testId);
    expect(after.every((a) => (a as unknown as { budget_minor: bigint }).budget_minor === 25_000n)).toBe(true);
    expect(after.find((a) => a.strategy === "lookalike")!.included).toBe(false);
    expect((after.find((a) => a.strategy === "broad") as unknown as { name: string }).name).toBe("Broad control");
    expect((await rows(testId)).find((r) => r.audience_row_id === after.find((a) => a.strategy === "lookalike")!.id)!.status).toBe("excluded");
    // back to the earlier test state for the cases below: fresh proposals at the earlier budget
    await sys(async (tx) => saveFolderSettings(tx, ids.brands.masterclass, testId, await settings({ targetCpaMinor: 20_000n, budgetMinor: 30_000n }), ids.users.owner));
    await drain(undefined, 20, REUSE_KINDS);
    const { regenerateAudiences } = await import("@/audience/edit");
    await sys((tx) => regenerateAudiences(tx, ids.brands.masterclass, testId, ids.users.owner));
    await drain(undefined, 20, REUSE_KINDS);
    const fresh = await audiences(testId);
    expect(fresh.find((a) => a.strategy === "lookalike")!.included).toBe(true);
    expect((fresh.find((a) => a.strategy === "broad") as unknown as { name: string }).name).not.toBe("Broad control");
    expect((await rows(testId)).filter((r) => r.status === "review_pending").length).toBe(3);
  });

  it("an edit after approval voids it; the stale job sends nothing", async () => {
    const b = await batchRow(testId);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, testId, b.version, owner));
    const interest = (await audiences(testId)).find((a) => a.strategy === "interest")!;
    const drop = interest.resolved[0].id;
    await sys((tx) => editAudience(tx, ids.brands.masterclass, interest.id, { name: "Interests (edited)", budgetMinor: 30_000n, dropIds: [drop] }, ids.users.owner));
    expect((await batchRow(testId)).status).toBe("awaiting_approval");
    await drain(undefined, 20, ["launch_batch_execute"]);
    expect((await demoObjs("adset")).some((a) => String(a.data.name).includes("Interests (edited)"))).toBe(false);
    const after = (await audiences(testId)).find((a) => a.id === interest.id)!;
    expect(JSON.stringify(after.targeting)).not.toContain(drop);
  });

  it("one approval creates one paused ad set per audience with the same post, and reads back the effective targeting", async () => {
    const before = (await demoObjs("adset")).length;
    const b = await batchRow(testId);
    const r = await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, testId, b.version, owner));
    expect(r.ads).toBe(3);
    await drain(undefined, 30, ["launch_batch_execute"]);
    expect((await batchRow(testId)).status).toBe("scheduled");
    const sent = (await rows(testId)).filter((x) => x.status !== "excluded");
    expect(new Set(sent.map((x) => x.adset_meta_id)).size).toBe(3);
    expect(new Set(sent.map((x) => x.result?.creative)).size).toBe(1); // the same post creative in every ad set
    expect(sent.every((x) => x.result?.post === DARK)).toBe(true);
    expect((await demoObjs("adset")).length).toBe(before + 3);
    for (const a of (await audiences(testId)).filter((x) => x.included)) {
      expect(a.status).toBe("created");
      expect(a.readback?.lines.length).toBeGreaterThan(0);
      expect(JSON.stringify(a.effective_targeting)).toContain("geo_locations");
      const adset = (await demoObjs("adset")).find((x) => x.meta_id === a.adset_meta_id)!;
      expect(adset.data.daily_budget).toBe("30000");
    }
  });

  it("a lookalike from a seed is created once after approval and the test waits until Meta has filled it", async () => {
    await db()`delete from demo_meta_state where meta_id = 'demo_aud_lal_buyers'`;
    const id = await reuseBatch(DARK, "audience_test");
    const lal = (await audiences(id)).find((a) => a.strategy === "lookalike")!;
    expect(JSON.stringify(lal.targeting)).toContain("$requires:0");
    for (const a of (await audiences(id)).filter((x) => x.strategy !== "lookalike" && x.included)) await sys((tx) => setAudienceIncluded(tx, ids.brands.masterclass, a.id, false, ids.users.owner));
    const b = await batchRow(id);
    await sys((tx) => approveFolderBatch(tx, ids.brands.masterclass, id, b.version, owner));
    await drain(undefined, 5, ["launch_batch_execute"]);
    await db()`update jobs set run_after = now() where kind = 'launch_batch_execute' and status = 'queued'`;
    await drain(undefined, 5, ["launch_batch_execute"]);
    const created = await db()<{ status: string; meta_id: string }[]>`select status, meta_id from created_audiences where kind = 'lookalike'`;
    expect(created.length).toBe(1);
    expect(created[0].status).toBe("populating");
    expect((await batchRow(id)).status).toBe("approved");
    // Meta finishes filling it two hours later
    await db()`insert into sim_clock (id, offset_ms) values (1, ${3 * 3_600_000}) on conflict (id) do update set offset_ms = ${3 * 3_600_000}`;
    try {
      await stampSync(ids.brands.masterclass, "act_demo_ph", new Date(Date.now() + 3 * 3_600_000)); // a refresh ran after the clock moved
      await db()`update jobs set run_after = now() where kind = 'launch_batch_execute' and status = 'queued'`;
      await drain(undefined, 5, ["launch_batch_execute"]);
      expect((await batchRow(id)).status).toBe("scheduled");
      const lalAfter = (await audiences(id)).find((a) => a.strategy === "lookalike")!;
      expect(JSON.stringify(lalAfter.effective_targeting)).toContain(created[0].meta_id);
      expect((await db()`select 1 from created_audiences where kind = 'lookalike'`).length).toBe(1);
    } finally {
      await db()`delete from sim_clock`;
    }
  });

  it("audiences are scoped to their brand", async () => {
    const other = await withBrandScope([ids.brands.shop], (tx) => tx`select id from launch_audiences`);
    expect(other.length).toBe(0);
    const own = await withBrandScope([ids.brands.masterclass], (tx) => tx`select id from launch_audiences`);
    expect(own.length).toBeGreaterThan(0);
  });
});

describe("audience test monitoring", () => {
  it("shows each audience's synced numbers side by side, judged on the test's own event, with weighted totals", async () => {
    const today = localDate("Asia/Manila", new Date());
    await db()`insert into sim_clock (id, offset_ms) values (1, ${10 * 86_400_000}) on conflict (id) do update set offset_ms = ${10 * 86_400_000}`;
    try {
      await syncInsights(ids.brands.masterclass, "act_demo_ph", { refetchDays: 14 });
      const groups = await sys((tx) => audienceTests(tx, ids.brands.masterclass, { accountIds: ["act_demo_ph"], since: today, until: addDaysLocal(today, 10), attribution: "account_default", now: new Date(Date.now() + 10 * 86_400_000) }));
      const g = groups.find((x) => x.batchId === testId)!;
      expect(g.postId).toBe(DARK);
      expect(g.event).toBe("registration"); // the offer converts on registrations, so that is the result column
      expect(g.prospecting.map((r) => r.strategy).sort()).toEqual(["broad", "interest", "lookalike"]);
      expect(g.retargeting.length).toBe(0); // left out of this test
      for (const r of g.prospecting) {
        expect(r.days).toBeGreaterThanOrEqual(7);
        expect(r.spend).toBeGreaterThan(0n);
        expect(r.readback?.lines.length).toBeGreaterThan(0);
        expect(r.decision.label).not.toBe("");
      }
      const [t] = g.totals;
      expect(g.totals.length).toBe(1);
      expect(t.spend).toBe(g.prospecting.reduce((s, r) => s + r.spend, 0n));
      // weighted: the total CTR comes from summed clicks and impressions, not an average of the rows
      expect(ctr(t.linkClicks, t.impressions)).toBeCloseTo(Number(g.prospecting.reduce((s, r) => s + r.linkClicks, 0n)) / Number(g.prospecting.reduce((s, r) => s + r.impressions, 0n)), 10);
      // a learning is versioned per brand, keeps only ad set aggregates, and never changes afterwards
      const { recordLearning } = await import("@/audience/learn");
      const l1 = await sys((tx) => recordLearning(tx, ids.brands.masterclass, testId, ids.users.owner, ["act_demo_ph"]));
      const l2 = await sys((tx) => recordLearning(tx, ids.brands.masterclass, testId, ids.users.owner, ["act_demo_ph"]));
      expect([l1.version, l2.version]).toEqual([1, 2]);
      expect(l1.finding).toContain(DARK);
      const [rec] = await db()<{ evidence: { audiences: Array<Record<string, unknown>> }; skill_version: string }[]>`select evidence, skill_version from media_learnings where brand_id = ${ids.brands.masterclass} and version = 1`;
      expect(rec.skill_version).toBe(loadMediaBuyerSkill().version);
      expect(Object.keys(rec.evidence.audiences[0]).sort()).toEqual(["adset_id", "currency", "days", "decision", "impressions", "link_clicks", "name", "results", "spend_minor", "strategy"]);
      // another brand sees none of it
      expect((await withBrandScope([ids.brands.shop], (tx) => audienceTests(tx, ids.brands.shop, { accountIds: ["act_demo_ph"], since: today, until: addDaysLocal(today, 10), attribution: "account_default" }))).length).toBe(0);
    } finally {
      await db()`delete from sim_clock`;
    }
  });

  const row = (over: Partial<AudienceResult>): AudienceResult => ({
    audienceId: "x", name: "x", strategy: "interest", funnel: "prospecting", adsetId: "1", status: "ACTIVE", currency: "PHP", adAccountId: "act", spend: 0n, impressions: 0n, linkClicks: 0n,
    purchases: 0n, value: 0n, days: 7, readback: null, effective: null, controls: {}, decision: { label: "", tone: "neutral", why: "" }, ...over,
  });

  it("decision rules: too early, pause candidate needs approval, retargeting read alone, no leader without a clear gap", () => {
    const o = { targetCpaMinor: 20_000n, best: false, ended: false, event: "purchase" };
    expect(decide(row({ days: 3, spend: 10_000n }), o).label).toBe("Too early (3 of 7 days)");
    const pause = decide(row({ days: 3, spend: 50_000n }), o);
    expect(pause.label).toBe("Pause candidate");
    expect(pause.why).toContain("approval");
    expect(decide(row({ funnel: "retargeting", spend: 90_000n }), o).label).toBe("Read on its own");
    expect(decide(row({ purchases: 6n, spend: 60_000n }), { ...o, unclear: true }).label).toBe("No clear difference yet");
    expect(decide(row({ purchases: 6n, spend: 60_000n }), { ...o, best: true }).label).toBe("Lowest cost per purchase");
    expect(decide(row({ purchases: 6n }), { ...o, event: "registration", best: true }).label).toBe("Lowest cost per registration");
  });

  it("totals never add amounts across currencies", () => {
    const t = totalsOf([row({ currency: "PHP", spend: 100_000n, impressions: 10n }), row({ currency: "USD", spend: 5_000n, impressions: 5n }), row({ currency: "PHP", spend: 50_000n, impressions: 2n })]);
    expect(t).toEqual(expect.arrayContaining([expect.objectContaining({ currency: "PHP", spend: 150_000n, impressions: 12n }), expect.objectContaining({ currency: "USD", spend: 5_000n })]));
    expect(t.length).toBe(2);
  });
});

describe("media-buyer evaluation fixture", () => {
  const evalFile = JSON.parse(readFileSync(path.join(process.cwd(), "skills/media-buyer/evals/cases.json"), "utf8")) as {
    base_facts: Record<string, unknown>;
    cases: Array<{ name: string; facts: Record<string, unknown>; account?: string; plan_strategies: string[]; expect: { valid: boolean; kept?: string[]; omitted?: string[]; flags?: string[]; expansion?: Record<string, string>; issues_contain: string[] } }>;
  };
  const toFacts = (over: Record<string, unknown>): PlanFacts => {
    const f = { ...evalFile.base_facts, ...over } as Record<string, unknown>;
    return { ...(f as unknown as PlanFacts), daily_budget_minor: BigInt(String(f.daily_budget_minor)), target_cpa_minor: f.target_cpa_minor ? BigInt(String(f.target_cpa_minor)) : null };
  };
  const strategy = (spec: string): PlanStrategy => {
    const [kind, arg] = spec.split(":");
    const base = { interest_ids: [], audience_ids: [], exclude_audience_ids: [], create: [], unresolved: [], expansion: "none" as const, evidence: [], reasoning: "eval" };
    if (kind === "broad") return { ...base, key: "broad", strategy: "broad", funnel: "prospecting", name: "Broad" };
    if (kind === "interest") return { ...base, key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest", interest_ids: arg.split(",") };
    if (kind === "lookalike_create") return { ...base, key: "lookalike", strategy: "lookalike", funnel: "prospecting", name: "Lookalike", create: [{ kind: "lookalike", seed_audience_id: arg, ratio: 0.01 }] };
    if (kind === "retargeting") return { ...base, key: "retargeting", strategy: "retargeting", funnel: "retargeting", name: "Retargeting", audience_ids: arg.split(",") };
    return { ...base, key: "retargeting", strategy: "retargeting", funnel: "retargeting", name: "Retargeting", create: [{ kind: "website", retention_days: Number(arg), event: null }] };
  };

  for (const c of evalFile.cases) {
    it(`evaluation: ${c.name}`, () => {
      const facts = toFacts(c.facts);
      const plan = { ...rulesPlan(facts, { objective: "OUTCOME_LEADS", conversionEvent: "registration", postId: "p_1" }), account_id: c.account ?? facts.account_id, strategies: c.plan_strategies.map(strategy), omitted: [] };
      const { plan: out, issues } = validatePlan(plan, facts);
      expect(out !== null).toBe(c.expect.valid);
      const text = issues.map((i) => i.message).join(" | ");
      for (const s of c.expect.issues_contain) expect(text).toContain(s);
      if (!out) return;
      if (c.expect.kept) expect(out.strategies.map((s) => s.strategy)).toEqual(c.expect.kept);
      if (c.expect.omitted) expect(out.omitted.map((o) => o.strategy)).toEqual(expect.arrayContaining(c.expect.omitted));
      for (const f of c.expect.flags ?? []) expect(out.flags).toContain(f);
      for (const [k, v] of Object.entries(c.expect.expansion ?? {})) expect(out.strategies.find((s) => s.key === k)?.expansion).toBe(v);
      expect(BigInt(out.budget.max_exposure_minor)).toBe(facts.daily_budget_minor * BigInt(out.strategies.length) * BigInt(facts.days));
    });
  }

  it("evaluation: the rules plan for a special ad category proposes broad only and says why", () => {
    const facts = toFacts({ special_ad_category: "EMPLOYMENT" });
    const p = rulesPlan(facts, { objective: "OUTCOME_LEADS", conversionEvent: "registration", postId: null });
    expect(p.strategies.filter((s) => s.funnel === "prospecting").map((s) => s.strategy)).toEqual(["broad"]);
    expect(p.omitted.map((o) => o.strategy)).toEqual(expect.arrayContaining(["interest", "lookalike"]));
  });
});
