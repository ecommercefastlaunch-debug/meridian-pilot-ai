import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, launchMoveId, setNow } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { decisionEvidence } from "@/cycle/evidence";
import { editAction, publishPlans, submitPlan, PlanSubmission } from "@/cycle/plans";

/**
 * One immutable candidate key (brief step 7; decisions 1 and 2): a launch move and its stored plan action carry the
 * candidate's own key, its source type and id, and the version of the creative it was planned on. Demo data only;
 * nothing here reads or writes Meta.
 */
const D = "2026-12-12";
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
