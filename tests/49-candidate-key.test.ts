import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, launchMoveId, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";
import { currentPlans, editAction, moveDisapprovedToday, publishPlans, reviewAction, submitPlan, toAction, PlanSubmission, type PlanActionRow } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import type { AdapterFactory } from "@/domain/executor";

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
    expect(a.asset_version).toMatch(/^post:[0-9a-f]{64}$/);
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

  it("rollback drops what 0015 added", async () => {
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0015_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    const KEY = "select count(*)::int n from information_schema.columns where table_name = 'plan_actions' and column_name in ('candidate_key', 'source_type', 'source_ref', 'asset_version')";
    const VARIANT = "select count(*)::int n from information_schema.columns where table_name = 'discovery_candidates' and column_name = 'variant_id'";
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    expect((await db().unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(1);
    class Rollback extends Error {}
    await expect(db().begin(async (tx) => {
      await tx.unsafe(down);
      expect((await tx.unsafe<{ n: number }[]>(KEY))[0].n).toBe(0);
      expect((await tx.unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect((await db().unsafe<{ n: number }[]>(KEY))[0].n).toBe(4);
    expect((await db().unsafe<{ n: number }[]>(VARIANT))[0].n).toBe(1);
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
    const move = { kind: "launch_test" as const, metaId: null, candidateKey: `post:demo_page_rd_905:${ids.offers.masterclass}`, assetId, postId: "demo_page_rd_905" };
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, move, DAY))).toBe(true);
    expect(await sys((tx) => moveDisapprovedToday(tx, brand, acct, { ...move, candidateKey: "post:demo_page_rd_906:x", assetId: null, postId: "demo_page_rd_906" }, DAY))).toBe(false);
  });
});
