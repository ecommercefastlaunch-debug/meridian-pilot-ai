import { beforeAll, describe, expect, it } from "vitest";
import { db, drain, freshDemo, sys, DemoAdapter } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { proposeLaunch } from "@/agents/strategist";
import { enqueue } from "@/jobs/queue";
import { reviewScreening } from "@/domain/workflow";

let ids: DemoIds;
let variantIds: string[];

async function launchFor(over: Partial<Parameters<typeof proposeLaunch>[1]> = {}) {
  const r = await sys((tx) => proposeLaunch(tx, { brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, variantIds, dailyBudgetMinor: 100_000n, createdBy: "agent:strategist", ...over }));
  return r.launchId;
}
async function runLaunchJob(kind: "prepare_launch" | "create_paused_launch", launchId: string, key = "") {
  await sys((tx) => enqueue(tx, { kind, lane: "meta:act_demo_ph", brandId: ids.brands.masterclass, isWrite: kind === "create_paused_launch", payload: { launchId }, idempotencyKey: `${kind}:${launchId}${key}` }));
  return drain(undefined, 20, [kind]);
}
const launchRow = async (id: string) => (await db()<{ status: string; check_results: Array<{ key: string; ok: boolean; detail: string }>; missing_input: string | null; proposal_id: string | null }[]>`select * from launches where id = ${id}`)[0];
const demoCount = async (kind: string) => Number((await db()<{ n: bigint }[]>`select count(*)::bigint as n from demo_meta_state where kind = ${kind} and account_meta_id = 'act_demo_ph'`)[0].n);

beforeAll(async () => {
  ids = await freshDemo();
  variantIds = (await db()<{ id: string }[]>`select id from variants where brand_id = ${ids.brands.masterclass} order by created_at`).map((v) => v.id);
});

describe("internal screening", () => {
  it("routes financial wording to human review, which an approver clears with a note", async () => {
    const flagged = await db()<{ id: string; screening: { findings: Array<{ id: string }> } }[]>`select id, screening from variants where internal_screening = 'needs_review'`;
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged[0].screening.findings.map((f) => f.id)).toContain("restricted_goods");
    await expect(sys((tx) => reviewScreening(tx, flagged[0].id, { id: ids.users.operator, role: "operator" }, "passed", "ok"))).rejects.toThrow(/owners and approvers/);
    for (const f of flagged) await sys((tx) => reviewScreening(tx, f.id, { id: ids.users.approver, role: "approver" }, "passed", "Education about evaluating property deals; no financial product offered (DEMO review)."));
  });
});

describe("slice 2: video to verified paused campaign", () => {
  let launchId: string;

  it("plans a two-hook experiment and passes every pre-launch check", async () => {
    launchId = await launchFor();
    await runLaunchJob("prepare_launch", launchId);
    const l = await launchRow(launchId);
    expect(l.check_results.filter((c) => !c.ok)).toEqual([]);
    expect(l.status).toBe("ready");
  });

  it("creates everything paused, reads it back and proposes activation (Approval Required)", async () => {
    await runLaunchJob("create_paused_launch", launchId);
    const l = await launchRow(launchId);
    expect(l.status).toBe("created_paused");
    const objs = await db()<{ level: string; status: string; management: string }[]>`select level, status, management from meta_objects where meta_id in (select meta_id from launch_steps where launch_id = ${launchId} and step_key not like 'video:%' and step_key not like 'creative:%')`;
    expect(objs.length).toBe(5); // 1 campaign + 2 ad sets + 2 ads
    expect(objs.every((o) => o.status === "PAUSED" && o.management === "managed")).toBe(true);
    const [p] = await db()<{ action: string; status: string }[]>`select action, status from proposals where id = ${l.proposal_id}`;
    expect(p).toMatchObject({ action: "launch_test", status: "pending" });
  });

  it("uploads each video once per ad account", async () => {
    const ups = await db()<{ n: bigint }[]>`select count(*)::bigint as n from meta_video_uploads where ad_account_meta_id = 'act_demo_ph'`;
    expect(Number(ups[0].n)).toBe(2);
    expect(await demoCount("video")).toBe(2);
  });

  it("a duplicated job cannot create a duplicate ad", async () => {
    const before = await demoCount("ad");
    // same idempotency key: collapses onto the same job
    const again = await sys((tx) => enqueue(tx, { kind: "create_paused_launch", lane: "meta:act_demo_ph", payload: { launchId }, idempotencyKey: `create_paused_launch:${launchId}` }));
    expect(again.created).toBe(false);
    // a different job for the same launch: the launch saga refuses to run twice
    await runLaunchJob("create_paused_launch", launchId, ":dup");
    expect(await demoCount("ad")).toBe(before);
  });

  it("recovers a partial launch after a timeout that did apply, without duplicates", async () => {
    await DemoAdapter.injectFault(db(), "t1", { type: "write_timeout_after_apply", op: "createAd", times: 1 });
    const id = await launchFor({ dailyBudgetMinor: 80_000n });
    await runLaunchJob("prepare_launch", id);
    const adsBefore = await demoCount("ad");
    await runLaunchJob("create_paused_launch", id);
    expect((await launchRow(id)).status).toBe("created_paused");
    expect(await demoCount("ad")).toBe(adsBefore + 2);
  });

  it("blocks replay when a write outcome stays unknown, then resumes without duplicating", async () => {
    await DemoAdapter.injectFault(db(), "t2", { type: "write_timeout_before_apply", op: "createAdSet", times: 1 });
    const id = await launchFor({ dailyBudgetMinor: 60_000n });
    await runLaunchJob("prepare_launch", id);
    const res = await runLaunchJob("create_paused_launch", id);
    expect(res.find((r) => r.kind === "create_paused_launch")?.outcome).toBe("blocked");
    expect((await launchRow(id)).status).toBe("blocked");
    const alert = await db()`select 1 from alerts where kind = 'ambiguous_write' and status = 'open'`;
    expect(alert.length).toBeGreaterThan(0);
    // operator confirms in Ads Manager and retries: completed steps are reused
    const campaignsBefore = await demoCount("campaign");
    await db()`update launches set status = 'ready' where id = ${id}`;
    await runLaunchJob("create_paused_launch", id, ":retry");
    expect((await launchRow(id)).status).toBe("created_paused");
    expect(await demoCount("campaign")).toBe(campaignsBefore);
  });

  it("surfaces Meta video processing failures with a reason", async () => {
    // a third video so a new Meta upload is needed
    await DemoAdapter.injectFault(db(), "vf", { type: "video_processing_error", times: 1 });
    await db()`delete from meta_video_uploads`;
    const id = await launchFor({ dailyBudgetMinor: 50_000n });
    await runLaunchJob("prepare_launch", id);
    const res = await runLaunchJob("create_paused_launch", id);
    expect(res.find((r) => r.kind === "create_paused_launch")?.outcome).toBe("failed");
    const [a] = await db()<{ body: string }[]>`select body from alerts where kind = 'launch_failed' and dedupe_key = ${`launch-fail:${id}`}`;
    expect(a.body).toMatch(/could not process the video/i);
  });

  it("rejects a wrong Page / ad account pair", async () => {
    const id = await launchFor({ pageId: "demo_page_client", dailyBudgetMinor: 40_000n });
    await runLaunchJob("prepare_launch", id);
    const l = await launchRow(id);
    expect(l.status).toBe("blocked");
    const failed = l.check_results.filter((c) => !c.ok).map((c) => c.key);
    expect(failed).toContain("page_mapping");
    expect(failed).toContain("identity");
  });

  it("asks for exactly one missing input instead of guessing", async () => {
    const r = await sys((tx) => proposeLaunch(tx, { brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, variantIds, dailyBudgetMinor: null, createdBy: "user:x" }));
    // brand policy has an experiment allocation, so budget comes from the owner's setting
    await runLaunchJob("prepare_launch", r.launchId);
    expect((await launchRow(r.launchId)).status).not.toBe("needs_input");
    await db()`update launches set destination_url = null, status = 'draft' where id = ${r.launchId}`;
    await runLaunchJob("prepare_launch", r.launchId, ":2");
    const l = await launchRow(r.launchId);
    expect(l.status).toBe("needs_input");
    expect(l.missing_input).toMatch(/landing page URL/);
  });
});
