/**
 * Full no-spend workflow on the simulated Meta adapter, narrated step by step:
 * video -> copy -> screening review -> plan -> checks -> paused build -> approval -> activation
 * -> simulated delivery -> payment tracking outage -> evidence incomplete, scaling blocked
 * -> tracking repaired -> pre-registered rule evaluated -> emergency pause confirmed.
 *
 * It refuses to run unless APP_ENV is demo and every connection in the database is a demo one,
 * so it can never touch a real ad account or spend money.
 */
import { closeDb, sql, withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { DEMO_USERS, seedDemo, type DemoIds } from "@/demo/seed";
import { DemoAdapter } from "@/meta/demo-adapter";
import { enqueue } from "@/jobs/queue";
import { drain } from "@/worker/run";
import { proposeLaunch } from "@/agents/strategist";
import { runMediaBuyer } from "@/agents/media-buyer";
import { decideAndQueue, manualAction, reviewScreening } from "@/domain/workflow";
import { importCrmEvents } from "@/domain/crm";
import { evaluateTrackingHealth } from "@/domain/measurement";
import { evaluateAndRecord } from "@/domain/experiments";
import { startEmergencyPause } from "@/domain/emergency";
import { syncInsights, syncStructure } from "@/domain/sync";
import { formatMoney } from "@/lib/money";
import { editorDropsThreeHooks, setupSideHustle } from "@/demo/side-hustle";

const step = (n: number, s: string) => console.log(`\n${n}. ${s}`);
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

async function ensureDemo(): Promise<DemoIds> {
  if (env().APP_ENV !== "demo") throw new Error("demo-workflow runs only with APP_ENV=demo");
  const live = await sql()`select 1 from meta_connections where adapter <> 'demo' limit 1`;
  if (live.length) throw new Error("A live Meta connection exists in this database; refusing to run the demo workflow here");
  const [u] = await sql()<{ id: string }[]>`select id from users where email = ${DEMO_USERS.owner}`;
  if (!u) return seedDemo();
  throw new Error("Demo data already exists. Run `npx tsx scripts/migrate.ts --reset` first, then `npm run demo:workflow`.");
}

async function main() {
  const ids = await ensureDemo();
  const B = ids.brands.masterclass;
  const approver = { id: ids.users.approver, role: "approver" as const };

  step(1, "Two Taglish videos were uploaded, validated, thumbnailed, transcribed and tagged; copy was drafted from approved claims only.");
  const vars = await sql()<{ id: string; label: string; internal_screening: string; primary_text: string }[]>`select id, label, internal_screening, primary_text from variants where brand_id = ${B} order by created_at`;
  for (const v of vars) console.log(`   ${v.label}: screening ${v.internal_screening} :: ${v.primary_text.slice(0, 80)}…`);

  step(2, "An approver reviews copy the checklist flagged (internal screening is separate from Meta review).");
  for (const v of vars.filter((x) => x.internal_screening === "needs_review")) {
    await withSystem((tx) => reviewScreening(tx, v.id, approver, "passed", "Investment wording is educational; no return promised."));
    console.log(`   ${v.label}: passed by approver`);
  }

  step(3, "Strategist plans a PHP 1,000/day directional test of the two hooks, judged on cost per paid enrollment.");
  const { launchId, experimentId } = await withSystem((tx) => proposeLaunch(tx, { brandId: B, offerId: ids.offers.masterclass, variantIds: vars.map((v) => v.id), dailyBudgetMinor: 100_000n, createdBy: "agent:strategist" }));
  console.log(`   launch ${launchId.slice(0, 8)}, experiment ${experimentId?.slice(0, 8)}`);

  step(4, "Checks run, then every object is created PAUSED and read back.");
  await withSystem((tx) => enqueue(tx, { kind: "prepare_launch", lane: "meta:act_demo_ph", brandId: B, payload: { launchId, autoCreate: true }, idempotencyKey: `prepare_launch:${launchId}` }));
  await drain(undefined, 30, ["prepare_launch", "create_paused_launch"]);
  const [l] = await sql()<{ status: string; proposal_id: string; check_results: Array<{ ok: boolean; detail: string }> }[]>`select status, proposal_id, check_results from launches where id = ${launchId}`;
  for (const c of l.check_results) console.log(`   ${c.ok ? "ok  " : "FAIL"} ${c.detail}`);
  console.log(`   status: ${l.status}`);
  if (l.status !== "created_paused") throw new Error("Launch did not reach created_paused");

  step(5, "Brand is in Approval mode: the activation proposal waits for a person. The approver approves this exact version.");
  const [p] = await sql()<{ input_hash: string; version: number }[]>`select input_hash, version from proposals where id = ${l.proposal_id}`;
  await withSystem((tx) => decideAndQueue(tx, l.proposal_id, approver, "approve", p.input_hash, "Approved for the 7-day test"));
  await drain(undefined, 10, ["activate_launch"]);
  console.log(`   launch: ${(await sql()<{ status: string }[]>`select status from launches where id = ${launchId}`)[0].status}`);

  step(6, "Seven days of simulated delivery: Hook A wins clicks, Hook B wins registrations.");
  const ads = await sql()<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${launchId} and step_key like 'ad:%' order by step_key`;
  const hookA = vars.find((v) => v.label.startsWith("hook-a"))!;
  const hookB = vars.find((v) => v.label.startsWith("hook-b"))!;
  const adA = ads.find((a) => a.step_key === `ad:${hookA.id}`)!.meta_id;
  const adB = ads.find((a) => a.step_key === `ad:${hookB.id}`)!.meta_id;
  for (const a of ads) await DemoAdapter.backdateDelivery(sql(), a.meta_id, 7);
  await DemoAdapter.setAdProfile(sql(), adA, { ctrBp: 260, regRateBp: 700 });
  await DemoAdapter.setAdProfile(sql(), adB, { ctrBp: 110, regRateBp: 3800 });
  await sql()`update experiments set started_at = now() - interval '7 days', ends_at = now() + interval '1 day' where id = ${experimentId}`;
  await syncStructure(B, "act_demo_ph");
  await syncInsights(B, "act_demo_ph", { refetchDays: 14 });

  step(7, "Payments stopped arriving 4 days ago (only one early payment was imported).");
  await withSystem((tx) => importCrmEvents(tx, B, { source: "payments-demo", events: [{ external_id: "pay-1", event_type: "paid_enrollment", occurred_at: daysAgo(6.5), value: "1997.00", currency: "PHP", ad_id: adB }] }));
  console.log(`   payment tracking: ${await withSystem((tx) => evaluateTrackingHealth(tx, B, "crm:paid_enrollment", "paid_enrollment", 48))}`);

  step(8, "Experiment analyst: both observations shown, evidence marked incomplete, alert raised.");
  const a1 = await withSystem((tx) => evaluateAndRecord(tx, experimentId!));
  console.log(`   decision: ${a1.decision}`);
  for (const n of a1.narrative) console.log(`   - ${n}`);

  step(9, "Scaling is blocked: the media buyer proposes nothing, and an owner's manual increase is refused at execution.");
  const mb = await withSystem((tx) => runMediaBuyer(tx, B));
  for (const n of mb.notes.slice(0, 4)) console.log(`   - ${n}`);
  const [adset] = await sql()<{ meta_id: string; daily_budget_minor: bigint }[]>`select meta_id, daily_budget_minor from meta_objects where meta_id = (select parent_meta_id from meta_objects where meta_id = ${adB})`;
  const r = await withSystem((tx) => manualAction(tx, { id: ids.users.owner, role: "owner" }, B, "change_budget", { metaId: adset.meta_id, level: "adset", adAccountId: "act_demo_ph" }, { new_daily_budget_minor: (adset.daily_budget_minor + 10_000n).toString() }, "Try to scale B"));
  await drain(undefined, 5, ["execute_proposal"]);
  const [rp] = await sql()<{ status: string; status_reason: string }[]>`select status, status_reason from proposals where id = ${r.proposal.id}`;
  console.log(`   +${formatMoney(10_000n, "PHP")} on Hook B: ${rp.status} (${rp.status_reason})`);

  step(10, "Tracking repaired; the payment backlog arrives and matures. Before the end date the rule keeps collecting; after it, the same rule decides once.");
  await withSystem((tx) => importCrmEvents(tx, B, { source: "payments-demo", events: [
    ...Array.from({ length: 9 }, (_, i) => ({ external_id: `b-${i}`, event_type: "paid_enrollment" as const, occurred_at: daysAgo(4 + (i % 3) * 0.3), value: "1997.00", currency: "PHP", ad_id: adB })),
    { external_id: "a-1", event_type: "paid_enrollment" as const, occurred_at: daysAgo(4.2), value: "1997.00", currency: "PHP", ad_id: adA },
    { external_id: "today-1", event_type: "paid_enrollment" as const, occurred_at: daysAgo(0.1), value: "1997.00", currency: "PHP", ad_id: adB },
  ] }));
  await withSystem((tx) => evaluateTrackingHealth(tx, B, "crm:paid_enrollment", "paid_enrollment", 48));
  console.log(`   before end: ${(await withSystem((tx) => evaluateAndRecord(tx, experimentId!))).decision}`);
  await sql()`update experiments set ends_at = now() - interval '1 hour' where id = ${experimentId}`;
  const a3 = await withSystem((tx) => evaluateAndRecord(tx, experimentId!));
  console.log(`   at end: ${a3.decision}`);
  for (const o of a3.observations) console.log(`   ${o.label}: clicks ${o.outboundClicks}, registrations ${o.registrations}, paid ${o.paidEnrollments}, cost/paid ${o.costPerSuccessMinor ? formatMoney(Math.round(o.costPerSuccessMinor), "PHP") : "n/a"}`);

  step(11, "Emergency: pause managed delivery, confirmed per campaign against Meta.");
  const runId = await withSystem(async (tx) => {
    const id = await startEmergencyPause(tx, B, ids.users.owner);
    await enqueue(tx, { kind: "emergency_pause", lane: `emergency:${B}`, brandId: B, isWrite: true, priority: 0, payload: { runId: id }, idempotencyKey: `emergency:${id}` });
    return id;
  });
  await drain(undefined, 5, ["emergency_pause"]);
  const [run] = await sql()<{ status: string; results: Array<{ name: string; confirmed: boolean }> }[]>`select status, results from emergency_runs where id = ${runId}`;
  console.log(`   run: ${run.status}`);
  for (const x of run.results) console.log(`   ${x.name}: ${x.confirmed ? "paused (confirmed)" : "NOT confirmed"}`);

  step(13, "AI Side Hustle Masterclass: an editor drops 3 hooks into the Drive inbox; Claude's roles (simulated) prepare a batch");
  const ash = await setupSideHustle(ids);
  const batchId = await editorDropsThreeHooks(ash.connectionId, ash.mappingId);
  const its = await sql()<{ status: string; slot_start: Date | null }[]>`select status, slot_start from schedule_items where batch_id = ${batchId} order by slot_start nulls last`;
  for (const i of its) console.log(`   ${i.status}${i.slot_start ? ` at ${i.slot_start.toISOString()}` : ""}`);
  console.log(`   batch ${batchId.slice(0, 8)} waits for an approver in the dashboard (Schedule screen)`);

  const [{ n }] = await sql()<{ n: bigint }[]>`select count(*)::bigint as n from audit_log where brand_id = ${B}`;
  console.log(`\nDone. ${n} audit entries recorded. No real money was spent: every call went to the simulated adapter.`);
}

main()
  .catch((e) => {
    console.error("\nDemo workflow stopped:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
