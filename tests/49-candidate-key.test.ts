import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, launchMoveId, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, editAction, moveDisapprovedToday, publishPlans, reviewAction, submitPlan, toAction, PlanSubmission, type PlanActionRow } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { revalidatePlans } from "@/cycle/revalidate";
import { DemoAdapter } from "@/meta/demo-adapter";
import type { AdapterFactory } from "@/domain/executor";
import { LaneDeferred } from "@/meta/lanes";
import { MetaApiError } from "@/meta/errors";
import { advanceTests } from "@/autopilot/discovery";
import { postSource } from "@/reuse/post";

/**
 * One immutable candidate key (brief step 7; decisions 1 and 2): a launch move and its stored plan action carry the
 * candidate's own key, its source type and id, and the version of the creative it was planned on. Demo data only;
 * nothing here reads or writes Meta.
 */
const D = "2026-12-12";
const NEXT = "2026-12-13";
const NEXT2 = "2026-12-14";
const NOON = at(D, "12:00");
const PHP = (n: number) => BigInt(Math.round(n * 100));
const MIGRATIONS = path.join(process.cwd(), "migrations");

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };
let seed: ReturnType<typeof cycleSeed>;

beforeAll(async () => {
  ({ brand, acct, ids, owner } = await cycleBrand());
  await setNow(NOON);
  seed = cycleSeed(brand, acct, ids, at(D, "11:30"));
});

describe("the candidate key", () => {
  it("one library row with two posts gives two launch moves, each with its own key", async () => {
    const assetId = await seed.postCandidate("Post one", 90, "demo_page_rd_901");
    await seed.postCandidate("Post two", 80, "demo_page_rd_902", { assetId }); // a second story on the same library row
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    const k = (post: string) => `post:${post}:${ids.offers.masterclass}`;
    expect(e.allowedMoves.filter((m) => m.kind === "launch_test").map((m) => m.moveId)).toEqual([`launch_test:${k("demo_page_rd_901")}`, `launch_test:${k("demo_page_rd_902")}`]);
  });

  it("the plan action stores the key, the source, its id and its version, and an edit carries them", async () => {
    const key = `post:demo_page_rd_902:${ids.offers.masterclass}`;
    const { plan } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Test one post.", actions: [{ move_id: launchMoveId(key) }] }, NOON, "test"));
    const [a] = await db()`select id, candidate_key, source_type, source_ref, asset_version, post_id from plan_actions where plan_id = ${plan.id}`;
    expect(a).toMatchObject({ candidate_key: key, source_type: "post", source_ref: "demo_page_rd_902", post_id: "demo_page_rd_902" });
    // its library row holds Post one too, so it has no details of its own: the unversioned marker of that row (a post alone on its row has its fingerprint)
    const [row] = await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_rd_902'`;
    expect(a.asset_version).toBe(`post:shared:${row.asset_id}`);
    await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
    const v2 = await sys((tx) => editAction(tx, brand, owner, a.id, { dailyBudgetMinor: PHP(250) }, at(D, "20:30")));
    const [b] = await db()`select candidate_key, asset_version from plan_actions where plan_id = ${v2.id}`;
    expect(b).toEqual({ candidate_key: key, asset_version: a.asset_version });
  });

  it("a real Drive key fits in a submission", () => {
    const u = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(() => PlanSubmission.parse({ account: acct, summary: "x", actions: [{ move_id: launchMoveId(`drive:${u}:${u}:${u}`) }] })).not.toThrow(); // 128 characters
  });

  it("a candidate whose post is no longer available is not offered", async () => {
    await db()`update library_assets set availability = 'unavailable' where id = (select asset_id from library_asset_keys where meta_key = 'demo_page_rd_901')`;
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:10")));
    expect(e.allowedMoves.some((m) => m.moveId.includes("demo_page_rd_901"))).toBe(false);
  });

  it("rollback of 0015 refuses while history uses it, and otherwise drops what 0015 added; both rollback files state their order", async () => {
    for (const f of ["0015_down.sql", "0016_down.sql"]) {
      const head = await readFile(path.join(MIGRATIONS, "rollback", f), "utf8");
      expect(head).toContain("Order: roll back newest first: ");
      expect(head).toContain("then 0014_down.sql. Run it once: it cannot be run");
    }
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0015_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const KEY = "select count(*)::int n from information_schema.columns where table_name = 'plan_actions' and column_name in ('candidate_key', 'source_type', 'source_ref', 'asset_version')";
    const VARIANT = "select count(*)::int n from information_schema.columns where table_name = 'discovery_candidates' and column_name = 'variant_id'";
    const END = "select count(*)::int n from information_schema.columns where table_name = 'plan_actions' and column_name = 'end_at'";
    const AUDIENCE = "select count(*)::int n from information_schema.columns where table_name = 'discovery_tests' and column_name in ('audience_ref', 'funnel')";
    expect((await db().unsafe<{ n: number }[]>(END))[0].n).toBe(1);
    expect((await db().unsafe<{ n: number }[]>(AUDIENCE))[0].n).toBe(2);
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    expect((await db().unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(1);
    class Rollback extends Error {}
    // M7: while a plan action carries a candidate key (the case above stored one), the rollback refuses and changes nothing
    expect((await db()`select count(*)::int as n from plan_actions where candidate_key is not null`)[0].n).toBeGreaterThan(0);
    {
      let refused: unknown = null;
      await expect(db().begin(async (tx) => {
        await tx.unsafe("savepoint m7");
        try { await tx.unsafe(down); } catch (e) { refused = e; await tx.unsafe("rollback to savepoint m7"); }
        throw new Rollback();
      })).rejects.toBeInstanceOf(Rollback);
      expect(String(refused)).toContain("Plan actions carry a candidate key or a stored calendar, or a test runs to an approved audience; this rollback would lose them. Keep migration 0015.");
    }
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    // so does a stored calendar alone, and a test to an approved audience alone
    const NONE = "update plan_actions set candidate_key = null, end_at = null, next_check_at = null, hypothesis = null, max_commitment_minor = null, audience_ref = null; update discovery_tests set audience_ref = 'broad'";
    const TEST_TO_AUDIENCE = `insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days, state, idempotency_key, created_by, audience_ref)
      values ('${brand}', '${ids.offers.masterclass}', '${acct}', 'PHP', 'post', 'demo_page_rd_901', 'A post can sell', 'test', 30000, 120000, 5, 'queued', 'm7:audience', 'test', 'interest:x')`;
    for (const only of [`${NONE}; update plan_actions set end_at = now() where id = (select id from plan_actions limit 1)`, `${NONE}; ${TEST_TO_AUDIENCE}`]) {
      // always rolled back, whatever happens: the shared database keeps 0015
      let refused: unknown = null;
      await expect(db().begin(async (tx) => {
        await tx.unsafe(only);
        await tx.unsafe("savepoint m7");
        try { await tx.unsafe(down); } catch (e) { refused = e; await tx.unsafe("rollback to savepoint m7"); }
        throw new Rollback();
      })).rejects.toBeInstanceOf(Rollback);
      expect(String(refused)).toMatch(/Keep migration 0015/);
    }
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    // with none of that history it removes what 0015 added
    await expect(db().begin(async (tx) => {
      await tx.unsafe(NONE);
      await tx.unsafe(down);
      expect((await tx.unsafe<{ n: number }[]>(KEY))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(END))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(AUDIENCE))[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    expect((await db().unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(1);
    expect((await db().unsafe<{ n: number }[]>(AUDIENCE))[0].n).toBe(2);
  });
});

// ------------------------------------------------------------------ the launch uses the planned candidate (A2)

/** Submitted at noon and published at 8 PM of `day` (one plan per account and Manila day). */
async function plan(moveIds: string[], day = D) {
  // an earlier case's cycle test is over, so its budget leaves room for this day's test
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and created_by = 'agent:cycle'`;
  await setNow(at(day, "12:00"));
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "A2 case", actions: moveIds.map((m) => ({ move_id: m })) }, at(day, "12:00"), "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
  const [p] = await sys((tx) => currentPlans(tx, brand, day));
  expect(p.status).toBe("published");
  return p;
}
/** A post candidate planned for launch on `day`: the plan action. */
async function planned(postId: string, day = D): Promise<Pick<PlanActionRow, "id" | "assetId" | "moveId" | "idempotencyKey">> {
  await seed.postCandidate(`Post ${postId}`, 95, postId);
  // the posts the cases above left offered were re-ranked by the real rule when a launch refreshed the candidates (the Page posts
  // source is ticked): they are set aside, so this post takes the day's open slot
  await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and status = 'eligible' and source = 'post' and key <> ${`post:${postId}:${ids.offers.masterclass}`}`;
  const p = await plan([launchMoveId(`post:${postId}:${ids.offers.masterclass}`)], day);
  const a = p.actions.find((x) => x.kind === "launch_test")!;
  return { id: a.id, assetId: a.assetId, moveId: a.moveId, idempotencyKey: a.idempotencyKey };
}
/** The 10 PM cutoff (fresh data stamped half an hour before). */
async function cutoff(now = at(D, "22:00"), factory?: AdapterFactory) {
  await stampSync(brand, acct, new Date(now.getTime() - 30 * 60_000));
  await setNow(now);
  return runCutoff(brand, now, { caller: "test", factory });
}
async function actionOf(id: string): Promise<PlanActionRow> {
  const [r] = await db()`select * from plan_actions where id = ${id}`;
  return toAction(r as never);
}
/** One more candidate row for a post already seeded: the same post for another offer. */
async function postCandidateRow(postId: string, name: string, offerId: string) {
  const [a] = await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = ${postId}`;
  await db()`insert into discovery_candidates (brand_id, key, source, asset_id, post_id, offer_id, ad_account_meta_id, hook, rank, reasons, status)
    values (${brand}, ${`post:${postId}:${offerId}`}, 'post', ${a.asset_id}, ${postId}, ${offerId}, ${acct}, ${name}, 50, ${db().json(["Strong hook"])}, 'eligible')`;
}

describe("the launch uses the planned candidate", () => {
  it("two posts on one library row: the planned post is the ad, never its sibling", async () => {
    // the row holding demo_page_rd_901 and _902 was marked unavailable above; it is listed again
    await db()`update library_assets set availability = 'available' where id = (select asset_id from library_asset_keys where meta_key = 'demo_page_rd_902')`;
    // the shared library row holds one set of details (Post one's) while Meta shows Post two's own text: the post is unversioned, never "changed"
    await plan([launchMoveId(`post:demo_page_rd_902:${ids.offers.masterclass}`)], NEXT);
    await cutoff(at(NEXT, "22:00"));
    const [t] = await db()`select t.source_ref, i.ad_meta_id from discovery_tests t join schedule_items i on i.batch_id = t.batch_id where t.brand_id = ${brand} and t.created_by = 'agent:cycle'`;
    expect(t.source_ref).toBe("demo_page_rd_902");
    // the creative of the ad the cycle made (the demo Meta also holds older creatives of other posts)
    const [cr] = await db()`select c.data->>'story_id' as story from demo_meta_state c join demo_meta_state ad on ad.kind = 'ad' and c.meta_id = ad.data->>'creative_id'
      where c.kind = 'creative' and ad.meta_id = ${t.ad_meta_id}`;
    expect(cr.story).toBe("demo_page_rd_902");
  });

  it("an action stored without a key runs only when exactly one candidate matches", async () => {
    // stored as before keys existed: no candidate key, source or version, and the old move id launch_test:<asset or post>
    const legacy = (a: { id: string }) => db()`update plan_actions set candidate_key = null, source_type = null, source_ref = null, asset_version = null, move_id = 'launch_test:' || coalesce(asset_id::text, post_id) where id = ${a.id}`;
    const one = await planned("demo_page_rd_903", NEXT2); await legacy(one);
    await cutoff(at(NEXT2, "22:00")); expect(await actionOf(one.id)).toMatchObject({ execStatus: "executed", skipReason: null });
    const DAY3 = "2026-12-15";
    const two = await planned("demo_page_rd_904", DAY3); await legacy(two);
    await postCandidateRow("demo_page_rd_904", "second offer", await seed.secondOffer("Offer B", PHP(600), PHP(200))); // same post, another offer
    const c = countingFactory(); await cutoff(at(DAY3, "22:00"), c.factory);
    expect(await actionOf(two.id)).toMatchObject({ execStatus: "skipped", skipReason: "This plan was made before creatives were tracked one by one; it will be offered again in the next plan" });
    expect(c.writes).toEqual([]);
  });

  it("a disapproved creative is not planned again that day under a sibling key, and a different creative is", async () => {
    const DAY = "2026-12-16";
    const asset = await seed.candidate("Drive sibling", 97);
    const k1 = `cand:${asset}`;
    const p = await plan([launchMoveId(k1)], DAY);
    await sys((tx) => reviewAction(tx, brand, owner, p.actions.find((x) => x.kind === "launch_test")!.id, "disapprove", "app", at(DAY, "21:00")));
    const launch = (candidateKey: string, assetId: string | null, postId: string | null = null) => ({ kind: "launch_test" as const, metaId: null, candidateKey, assetId, postId });
    const refused = (m: ReturnType<typeof launch>) => sys((tx) => moveDisapprovedToday(tx, brand, acct, m, DAY));
    expect(await refused(launch(k1, asset))).toBe(true);
    expect(await refused(launch(`${k1}:another-variant`, asset))).toBe(true); // another copy variant of the same creative
    expect(await refused(launch(`${k1}:another-offer`, asset))).toBe(true); // the same creative for another offer
    const other = await seed.candidate("Another creative", 60);
    expect(await refused(launch(`cand:${other}`, other))).toBe(false);
  });

  it("a post disapproved under the old id form blocks the new key for that post that day", async () => {
    const DAY = "2026-12-17";
    const a = await planned("demo_page_rd_905", DAY);
    // stored as before keys existed: launch_test:<asset or post>, no candidate key
    await db()`update plan_actions set candidate_key = null, source_type = null, source_ref = null, asset_version = null, move_id = 'launch_test:' || coalesce(asset_id::text, post_id) where id = ${a.id}`;
    await sys((tx) => reviewAction(tx, brand, owner, a.id, "disapprove", "app", at(DAY, "21:00")));
    const [{ asset_id: assetId }] = await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brand} and meta_key = 'demo_page_rd_905'`;
    // a post move carries no asset id (evidence builds it from the post alone)
    const move = { kind: "launch_test" as const, metaId: null, candidateKey: `post:demo_page_rd_905:${ids.offers.masterclass}`, assetId: null, postId: "demo_page_rd_905" };
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, move, DAY))).toBe(true);
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, { ...move, candidateKey: "post:demo_page_rd_906:x", postId: "demo_page_rd_906" }, DAY))).toBe(false);
    // another post on the same library row is a different creative: the match is by post id, not by the shared row
    await seed.postCandidate("Post on the same row", 10, "demo_page_rd_912", { assetId });
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, { ...move, candidateKey: `post:demo_page_rd_912:${ids.offers.masterclass}`, postId: "demo_page_rd_912" }, DAY))).toBe(false);
  });
});

// ------------------------------------------------------------------ a changed or missing source removes the launch (A3)

describe("a changed or missing source removes the launch", () => {
  // one plan per account and Manila day, and each post id seeds one candidate: days and posts the cases above did not use
  const DAY6 = "2026-12-18";
  const DAY7 = "2026-12-19";
  const DAY8 = "2026-12-20";
  // the candidates the cases above left eligible outrank a new one for the testing room: they were tested
  beforeEach(async () => {
    await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and status = 'eligible'`;
  });

  it("a changed call to action removes the launch at 6 PM", async () => {
    const a = await planned("demo_page_rd_908", DAY6);
    // a post action stores no asset id: the library row is found by the post's story key
    await db()`update library_assets set details = details || '{"cta_link":"https://elsewhere.example/x"}'::jsonb
      where id = (select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_rd_908')`;
    const r = await sys((tx) => revalidatePlans(tx, brand, at(DAY6, "18:00")));
    expect(r.removed).toEqual([{ actionId: a.id, reason: expect.stringContaining("The creative changed after the plan") }]);
  });

  it("a call to action changed on Meta after 6 PM is caught at 10 PM: nothing is created", async () => {
    const a = await planned("demo_page_rd_906", DAY7);
    await DemoAdapter.humanEdit(db(), "demo_page_rd_906", { cta_type: "SHOP_NOW" });
    const c = countingFactory(); await cutoff(at(DAY7, "22:00"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The creative changed after the plan" });
    expect(c.writes).toEqual([]);
  });

  it("a post deleted after the plan is not sent and nothing replaces it", async () => {
    const a = await planned("demo_page_rd_907", DAY8);
    await DemoAdapter.humanEdit(db(), "demo_page_rd_907", { unavailable: true });
    const c = countingFactory(); await cutoff(at(DAY8, "22:00"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The post is no longer available" });
    expect(c.writes).toEqual([]);
  });

  it("a post whose text changed after the plan is removed before 10 PM and nothing is sent", async () => {
    const DAY = "2026-12-21";
    const a = await planned("demo_page_rd_909", DAY);
    // the post's text was edited after noon, and the library's sync picked it up
    await DemoAdapter.humanEdit(db(), "demo_page_rd_909", { message: "A different text" });
    await db()`update library_assets set details = details || '{"message":"A different text"}'::jsonb
      where id = (select asset_id from library_asset_keys where brand_id = ${brand} and key_kind = 'story' and meta_key = 'demo_page_rd_909')`;
    const c = countingFactory(); await cutoff(at(DAY, "22:00"), c.factory);
    const row = await actionOf(a.id);
    expect({ review: row.reviewStatus, exec: row.execStatus }).toEqual({ review: "invalidated", exec: "skipped" });
    expect(row.skipReason).toContain("The creative changed after the plan");
    expect(c.writes).toEqual([]);
  });

  it("a post launch deferred after its test was made, whose post is then deleted, is skipped and its test withdrawn", async () => {
    const DAY = "2026-12-22";
    const a = await planned("demo_page_rd_910", DAY);
    // Meta's lane is busy when the test is about to be created: the test and its batch exist, nothing reached Meta
    const lane = countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    await cutoff(at(DAY, "22:00"), lane.factory);
    expect((await actionOf(a.id)).execStatus).toBe("deferred");
    const [t] = await db()<{ id: string; batch_id: string; state: string }[]>`select id, batch_id, state from discovery_tests where brand_id = ${brand} and idempotency_key = ${a.idempotencyKey}`;
    expect(t.batch_id).toBeTruthy();
    // the post is deleted before the next call
    await DemoAdapter.humanEdit(db(), "demo_page_rd_910", { unavailable: true });
    const c = countingFactory(); await cutoff(at(DAY, "22:10"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The post is no longer available" });
    const [after] = await db()<{ state: string; batch: string; proposal: string; committed: boolean }[]>`
      select t.state, b.status as batch, p.status as proposal, t.state = any(${["launching", "testing", "unknown", "queued"]}) as committed
      from discovery_tests t join schedule_batches b on b.id = t.batch_id join proposals p on p.id = b.proposal_id where t.id = ${t.id}`;
    expect(after).toEqual({ state: "cancelled", batch: "cancelled", proposal: "cancelled", committed: false }); // its money is no longer held
    // nor is any reservation of its batch's proposal (the deferred attempt released it before anything reached Meta)
    expect((await db()`select count(*)::int as n from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id
      where b.id = ${t.batch_id} and r.status = 'held'`)[0].n).toBe(0);
    expect(c.writes).toEqual([]);
  });

  it("Part 2 final M11: a refused post read on a retry whose test is partly on Meta settles as unconfirmed, never skipped", async () => {
    const lane = () => countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    const DAY = "2026-12-31";
    const a = await planned("demo_page_rd_931", DAY);
    await cutoff(at(DAY, "22:00"), lane().factory);
    expect((await actionOf(a.id)).execStatus).toBe("deferred");
    const [u] = await db()<{ id: string; batch_id: string; proposal_id: string; launch_id: string; tenant_id: string }[]>`
      select t.id, t.batch_id, b.proposal_id, b.launch_id, br.tenant_id from discovery_tests t join schedule_batches b on b.id = t.batch_id join brands br on br.id = b.brand_id
      where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
    // an earlier attempt's campaign is on Meta, recorded with its money
    await db()`insert into launch_steps (launch_id, brand_id, step_key, status, meta_id, client_ref) values (${u.launch_id}, ${brand}, 'campaign', 'done', 'demo_c_m11', 'seed')`;
    await db()`insert into budget_reservations (brand_id, tenant_id, proposal_id, ad_account_meta_id, currency, daily_delta_minor, account_date, status)
      values (${brand}, ${u.tenant_id}, ${u.proposal_id}, ${acct}, 'PHP', ${PHP(300)}, ${DAY}, 'held')`;
    const refused = countingFactory({ fail: { demo_page_rd: () => new MetaApiError("permission", "(#10) Raw Meta text", { code: 10 }) } });
    await cutoff(at(DAY, "22:05"), refused.factory);
    const after = await actionOf(a.id);
    expect(after).toMatchObject({ execStatus: "ambiguous", skipReason: "The post could not be checked with Meta after part of this test was created (demo_c_m11); it will not be sent again. Check it in Ads Manager." });
    expect(after.receipt).toMatchObject({ outcome: "ambiguous", detail: expect.stringContaining("Raw Meta text") });
    const [t] = await db()<{ state: string }[]>`select state from discovery_tests where id = ${u.id}`;
    expect(t.state).not.toBe("cancelled");
    expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${u.proposal_id} and status = 'held'`)[0].n).toBe(1);
    expect(refused.writes).toEqual([]);
  });

  it("a launch that fails on its retry with nothing on Meta has its prepared test withdrawn; with something on Meta it is kept and its money held", async () => {
    const lane = () => countingFactory({ fail: { [acct]: () => new LaneDeferred(`meta:${acct}`, Date.now() + 60_000, "Meta asked us to wait") } });
    // an error of ours (not Meta's answer) on the retry's post read: the action fails
    const bug = () => countingFactory({ fail: { demo_page_rd: () => new Error("a bug of ours") } });
    const testOf = async (key: string | null) => (await db()<{ id: string; state: string; batch_id: string; batch: string; proposal_id: string }[]>`
      select t.id, t.state, t.batch_id, b.status as batch, b.proposal_id from discovery_tests t join schedule_batches b on b.id = t.batch_id where t.brand_id = ${brand} and t.idempotency_key = ${key}`)[0];

    // nothing on Meta: the test, its batch and its approval are withdrawn like a skipped launch's, and no money is held
    const DAY = "2026-12-26";
    const a = await planned("demo_page_rd_916", DAY);
    await cutoff(at(DAY, "22:00"), lane().factory);
    expect((await actionOf(a.id)).execStatus).toBe("deferred");
    const c = bug(); await cutoff(at(DAY, "22:05"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "failed", skipReason: "a bug of ours" });
    const t = await testOf(a.idempotencyKey);
    expect({ state: t.state, batch: t.batch }).toEqual({ state: "cancelled", batch: "cancelled" });
    expect((await db()`select status from proposals where id = ${t.proposal_id}`)[0].status).toBe("cancelled");
    expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${t.proposal_id} and status = 'held'`)[0].n).toBe(0);
    expect(c.writes).toEqual([]);

    // part of it on Meta (an earlier attempt's campaign, recorded with its money): Part 1's rule, it stays followed and held
    const DAY2 = "2026-12-27";
    const b = await planned("demo_page_rd_917", DAY2);
    await cutoff(at(DAY2, "22:00"), lane().factory);
    const u = await testOf(b.idempotencyKey);
    const [launch] = await db()<{ launch_id: string; tenant_id: string }[]>`select b.launch_id, br.tenant_id from schedule_batches b join brands br on br.id = b.brand_id where b.id = ${u.batch_id}`;
    await db()`insert into launch_steps (launch_id, brand_id, step_key, status, meta_id, client_ref) values (${launch.launch_id}, ${brand}, 'campaign', 'done', 'demo_c_partial', 'seed')`;
    await db()`insert into budget_reservations (brand_id, tenant_id, proposal_id, ad_account_meta_id, currency, daily_delta_minor, account_date, status)
      values (${brand}, ${launch.tenant_id}, ${u.proposal_id}, ${acct}, 'PHP', ${PHP(300)}, ${DAY2}, 'held')`;
    await cutoff(at(DAY2, "22:05"), bug().factory);
    expect((await actionOf(b.id)).execStatus).toBe("failed");
    const kept = await testOf(b.idempotencyKey);
    expect(kept.state).not.toBe("cancelled");
    expect(kept.batch).not.toBe("cancelled");
    expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${u.proposal_id} and status = 'held'`)[0].n).toBe(1);

    // the test's state is unknown (an earlier attempt may have reached Meta): a failed retry never withdraws it, money stays held
    const DAY3 = "2026-12-28";
    const d = await planned("demo_page_rd_918", DAY3);
    await cutoff(at(DAY3, "22:00"), lane().factory);
    expect((await actionOf(d.id)).execStatus).toBe("deferred");
    const w = await testOf(d.idempotencyKey);
    const [l3] = await db()<{ launch_id: string; tenant_id: string }[]>`select b.launch_id, br.tenant_id from schedule_batches b join brands br on br.id = b.brand_id where b.id = ${w.batch_id}`;
    // what makes a test unknown: an earlier attempt's write whose answer was lost (its campaign may be on Meta)
    await db()`update discovery_tests set state = 'unknown', state_reason = 'seeded: an earlier attempt may be on Meta' where id = ${w.id}`;
    await db()`insert into launch_steps (launch_id, brand_id, step_key, status, meta_id, client_ref) values (${l3.launch_id}, ${brand}, 'campaign', 'done', 'demo_c_unknown', 'seed')`;
    await db()`insert into budget_reservations (brand_id, tenant_id, proposal_id, ad_account_meta_id, currency, daily_delta_minor, account_date, status)
      values (${brand}, ${l3.tenant_id}, ${w.proposal_id}, ${acct}, 'PHP', ${PHP(300)}, ${DAY3}, 'held')`;
    await cutoff(at(DAY3, "22:05"), bug().factory);
    expect((await actionOf(d.id)).execStatus).toBe("failed");
    const unknown = await testOf(d.idempotencyKey);
    expect({ state: unknown.state, batch: unknown.batch }).toEqual({ state: "unknown", batch: w.batch });
    expect((await db()`select status from proposals where id = ${w.proposal_id}`)[0].status).not.toBe("cancelled");
    expect((await db()`select count(*)::int as n from budget_reservations where proposal_id = ${w.proposal_id} and status = 'held'`)[0].n).toBe(1);
  });

  it("a queued post test whose post left its library row fails with the reason, not a crash", async () => {
    const assetId = await seed.postCandidate("Queued post", 5, "demo_page_rd_911");
    const [cand] = await db()<{ id: string }[]>`select id from discovery_candidates where brand_id = ${brand} and key = ${`post:demo_page_rd_911:${ids.offers.masterclass}`}`;
    await db()`delete from library_asset_keys where brand_id = ${brand} and asset_id = ${assetId} and meta_key = 'demo_page_rd_911'`;
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`;
    const [q] = await db()<{ id: string }[]>`
      insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, candidate_id, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days, state, idempotency_key, created_by)
      values (${brand}, ${ids.offers.masterclass}, ${acct}, 'PHP', 'post', 'demo_page_rd_911', ${cand.id}, 'A post can sell', 'test', ${PHP(300)}, ${PHP(1200)}, 5, 'queued', 'a3:queued-post', 'test')
      returning id`;
    await sys((tx) => advanceTests(tx, brand));
    const [row] = await db()<{ state: string; state_reason: string }[]>`select state, state_reason from discovery_tests where id = ${q.id}`;
    expect(row).toEqual({ state: "failed", state_reason: "The post behind this creative can no longer be found" });
  });
});

// ------------------------------------------------------------------ posts sharing a library row (A3 review)

describe("a library row read in a fixed order (M8)", () => {
  it("a row with two stories, with no story asked for, always gives the same post (keys read in order)", async () => {
    const [row] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id, page_meta_id, details)
      values (${brand}, 'post', 'page_post', 'Order case', ${acct}, 'demo_page_rd', ${db().json({ page_id: "demo_page_rd", message: "Order case" })}) returning id`;
    // inserted last-first, so a read without an order returns the later story first
    for (const story of ["demo_page_rd_z_order", "demo_page_rd_a_order"]) {
      await db()`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${brand}, 'demo_page_rd', 'story', ${story}, ${row.id})`;
    }
    const src = await sys((tx) => postSource(tx, brand, row.id));
    expect(src?.postId).toBe("demo_page_rd_a_order");
  });
});

describe("posts sharing a library row", () => {
  beforeEach(async () => {
    await db()`update discovery_candidates set status = 'tested' where brand_id = ${brand} and status = 'eligible'`;
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state <> 'cancelled'`; // the earlier cases' tests are over
  });

  it("two posts with different captions on one row: each launches its own story, neither is judged changed; a deleted one is skipped", async () => {
    const key = (post: string) => `post:${post}:${ids.offers.masterclass}`;
    const row = await seed.postCandidate("Caption one", 95, "demo_page_rd_913");
    await seed.postCandidate("Caption two, a different text", 94, "demo_page_rd_914", { assetId: row }); // the row keeps Caption one's details
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-23", "12:00")));
    expect(e.allowedMoves.map((m) => m.moveId)).toEqual(expect.arrayContaining([launchMoveId(key("demo_page_rd_913")), launchMoveId(key("demo_page_rd_914"))]));
    for (const [post, day] of [["demo_page_rd_913", "2026-12-23"], ["demo_page_rd_914", "2026-12-24"]]) {
      // the previous day's test is over: its money is no longer held
      await db()`update budget_reservations set status = 'released' where brand_id = ${brand} and status in ('held', 'committed')`;
      await db()`update schedule_items set status = 'completed' where brand_id = ${brand} and status in ('meta_scheduled', 'eligible', 'delivering')`;
      const p = await plan([launchMoveId(key(post))], day);
      const a = p.actions.find((x) => x.kind === "launch_test")!;
      expect((await sys((tx) => revalidatePlans(tx, brand, at(day, "18:00")))).removed).toEqual([]);
      await cutoff(at(day, "22:00"));
      expect(await actionOf(a.id)).toMatchObject({ execStatus: "executed", skipReason: null });
      const [t] = await db()`select t.source_ref, i.ad_meta_id from discovery_tests t join schedule_items i on i.batch_id = t.batch_id where t.brand_id = ${brand} and t.idempotency_key = ${a.idempotencyKey}`;
      const [cr] = await db()`select c.data->>'story_id' as story from demo_meta_state c join demo_meta_state ad on ad.kind = 'ad' and c.meta_id = ad.data->>'creative_id'
        where c.kind = 'creative' and ad.meta_id = ${t.ad_meta_id}`;
      expect({ ref: t.source_ref, story: cr.story }).toEqual({ ref: post, story: post });
    }
    // a third post on the row, deleted on Meta after the plan: skipped as gone, nothing sent
    await seed.postCandidate("Caption three", 93, "demo_page_rd_915", { assetId: row });
    const p = await plan([launchMoveId(key("demo_page_rd_915"))], "2026-12-25");
    const a = p.actions.find((x) => x.kind === "launch_test")!;
    await DemoAdapter.humanEdit(db(), "demo_page_rd_915", { unavailable: true });
    const c = countingFactory(); await cutoff(at("2026-12-25", "22:00"), c.factory);
    expect(await actionOf(a.id)).toMatchObject({ execStatus: "skipped", skipReason: "The post is no longer available" });
    expect(c.writes).toEqual([]);
  });
});

// ------------------------------------------------------------------ an upgrade from 0014 (Part 2 final M7)

describe("an upgrade from 0014", () => {
  /**
   * The shared test database cannot be rolled back to 0014 (the rollbacks rightly refuse while earlier files' rows use 0015
   * and 0016), so the rows are made in the shape 0014 stored them (every 0015 column empty or at its default, the old move id),
   * and 0015 then 0016 are applied over them as an upgrade runs them.
   */
  it("rows stored before 0015 and 0016 keep working once both are applied: noon, 6 PM and 10 PM, and nothing is lost", async () => {
    const DAY = "2027-01-04";
    // a pending launch as 0014 stored it: no key, source, version, calendar, hypothesis or audience, and the old move id
    const a = await planned("demo_page_rd_960", DAY);
    await db()`update plan_actions set candidate_key = null, source_type = null, source_ref = null, asset_version = null, end_at = null, max_commitment_minor = null,
      next_check_at = null, hypothesis = null, audience_ref = null, move_id = 'launch_test:' || coalesce(asset_id::text, post_id) where id = ${a.id}`;
    // an open test from before (its audience and funnel at the defaults 0015 gives every earlier test), and Drive
    // candidates without the variant column 0015 fills from their key
    const [cand] = await db()<{ id: string }[]>`select id from discovery_candidates where brand_id = ${brand} and key = ${`post:demo_page_rd_960:${ids.offers.masterclass}`}`;
    const [open] = await db()<{ id: string }[]>`
      insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, candidate_id, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days, state, idempotency_key, created_by)
      values (${brand}, ${ids.offers.masterclass}, ${acct}, 'PHP', 'post', 'demo_page_rd_901', null, 'A post can sell', 'test', ${PHP(300)}, ${PHP(1200)}, 5, 'queued', 'm7:upgrade-open', 'test') returning id`;
    const variants = await db()<{ id: string; variant_id: string | null }[]>`select id, variant_id from discovery_candidates where source = 'drive' and key like 'drive:%' order by id`;
    await db()`update discovery_candidates set variant_id = null where source = 'drive' and key like 'drive:%'`;
    const counts = async () => (await db()<{ n: string }[]>`select (select count(*) from plan_actions)::text || '/' || (select count(*) from discovery_tests)::text || '/' ||
      (select count(*) from discovery_candidates)::text || '/' || (select count(*) from budget_reservations)::text || '/' || (select count(*) from daily_plans)::text as n`)[0].n;
    const before = await counts();

    // the upgrade: 0015, then 0016
    for (const f of ["0015_candidate_calendar.sql", "0016_organic_inventory.sql"]) await db().unsafe(await readFile(path.join(MIGRATIONS, f), "utf8"));
    expect(await counts()).toBe(before);
    expect(await db()<{ id: string; variant_id: string | null }[]>`select id, variant_id from discovery_candidates where source = 'drive' and key like 'drive:%' order by id`).toEqual(variants);
    expect(await db()`select state, audience_ref, funnel from discovery_tests where id = ${open.id}`).toEqual([{ state: "queued", audience_ref: "broad", funnel: "prospecting" }]);
    expect(await actionOf(a.id)).toMatchObject({ candidateKey: null, endAt: null, execStatus: "not_dispatched" });

    // noon of the next day reads the old rows without failing; 6 PM leaves the old launch to the 10 PM run; 10 PM sends it under
    // the old-row rules (exactly one candidate matches), with its end from its start and today's authorization
    await expect(sys((tx) => decisionEvidence(tx, brand, acct, at(DAY, "12:30")))).resolves.toBeTruthy();
    await setNow(at(DAY, "18:00"));
    expect((await sys((tx) => revalidatePlans(tx, brand, at(DAY, "18:00")))).removed).toEqual([]);
    await db()`update discovery_tests set state = 'cancelled' where id = ${open.id}`; // its slot is not this case's subject
    await cutoff(at(DAY, "22:00"));
    const done = await actionOf(a.id);
    expect(done).toMatchObject({ execStatus: "executed", skipReason: null });
    const r = done.receipt as { start: string; end: string };
    expect([r.start, r.end]).toEqual([at(DAY, "22:30").toISOString(), at("2027-01-09", "22:30").toISOString()]);
  });
});
