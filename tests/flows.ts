import { db, drain, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { proposeLaunch } from "@/agents/strategist";
import { enqueue } from "@/jobs/queue";
import { reviewScreening } from "@/domain/workflow";

/** Review flagged copy, plan, check and create a paused two-hook launch. Returns launch + proposal ids. */
export async function makePausedLaunch(ids: DemoIds, dailyBudgetMinor = 100_000n): Promise<{ launchId: string; proposalId: string; variantIds: string[] }> {
  const variantIds = (await db()<{ id: string }[]>`select id from variants where brand_id = ${ids.brands.masterclass} order by created_at`).map((v) => v.id);
  const flagged = await db()<{ id: string }[]>`select id from variants where internal_screening = 'needs_review' and brand_id = ${ids.brands.masterclass}`;
  for (const f of flagged) await sys((tx) => reviewScreening(tx, f.id, { id: ids.users.approver, role: "approver" }, "passed", "Reviewed (test)."));
  const { launchId } = await sys((tx) => proposeLaunch(tx, { brandId: ids.brands.masterclass, offerId: ids.offers.masterclass, variantIds, dailyBudgetMinor, createdBy: "agent:strategist" }));
  for (const kind of ["prepare_launch", "create_paused_launch"] as const) {
    await sys((tx) => enqueue(tx, { kind, lane: "meta:act_demo_ph", brandId: ids.brands.masterclass, isWrite: kind === "create_paused_launch", payload: { launchId }, idempotencyKey: `${kind}:${launchId}` }));
    await drain(undefined, 20, [kind]);
  }
  const [l] = await db()<{ status: string; proposal_id: string; check_results: unknown }[]>`select status, proposal_id, check_results from launches where id = ${launchId}`;
  if (l.status !== "created_paused") throw new Error(`launch ${l.status}: ${JSON.stringify(l.check_results)}`);
  return { launchId, proposalId: l.proposal_id, variantIds };
}

export async function proposalStatus(id: string) {
  const [p] = await db()<{ status: string; status_reason: string | null; input_hash: string }[]>`select status, status_reason, input_hash from proposals where id = ${id}`;
  return p;
}

import { decideAndQueue } from "@/domain/workflow";
import { syncInsights, syncStructure } from "@/domain/sync";
import { DemoAdapter } from "@/meta/demo-adapter";

/** Paused launch -> approved -> active, with each hook's ad delivering for `days` days. */
export async function makeRunningExperiment(ids: DemoIds, days = 6) {
  const l = await makePausedLaunch(ids);
  const [p] = await db()<{ input_hash: string }[]>`select input_hash from proposals where id = ${l.proposalId}`;
  await sys((tx) => decideAndQueue(tx, l.proposalId, { id: ids.users.approver, role: "approver" }, "approve", p.input_hash));
  await drain(undefined, 10, ["activate_launch"]);
  const ads = await db()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${l.launchId} and step_key like 'ad:%'`;
  const adFor = (variantId: string) => ads.find((a) => a.step_key === `ad:${variantId}`)!.meta_id;
  const [exp] = await db()<{ id: string }[]>`select experiment_id as id from launches where id = ${l.launchId}`;
  for (const a of ads) await DemoAdapter.backdateDelivery(db(), a.meta_id, days);
  await db()`update experiments set started_at = now() - make_interval(days => ${days}), ends_at = now() + interval '1 day' where id = ${exp.id}`;
  return { ...l, experimentId: exp.id, adA: adFor(l.variantIds[0]), adB: adFor(l.variantIds[1]) };
}

export async function resync(ids: DemoIds) {
  await syncStructure(ids.brands.masterclass, "act_demo_ph");
  await syncInsights(ids.brands.masterclass, "act_demo_ph", { refetchDays: 14 });
}
