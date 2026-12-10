import { withSystem, sql } from "@/lib/db";
import { env } from "@/lib/env";
import { appNow, advanceSimClock } from "@/lib/clock";
import { addDaysLocal, localDate } from "@/domain/slots";
import { approveBatch, getItems, saveTemplate } from "@/domain/schedule";
import { importCrmEvents } from "@/domain/crm";
import { evaluateTrackingHealth } from "@/domain/measurement";
import { FixtureDriveClient } from "@/drive/fixture";
import { autoBatch, createGoogleConnection, createMapping, processChanges } from "@/drive/inbox";
import { DemoAdapter } from "@/meta/demo-adapter";
import { drain } from "@/worker/run";
import { makeDemoVideo, type DemoIds } from "./seed";

/**
 * The owner workflow end to end on simulated providers (APP_ENV=demo only): an editor drops three
 * hook videos into the brand's Drive inbox; Claude's roles (simulated fixtures here, labelled as
 * such) review them and place two in the two approved slots while the third waits for capacity;
 * an approver approves; the schedule is confirmed in the simulated Meta; simulated time moves past
 * the start; delivery is observed in Insights; then payment tracking breaks. No real money moves.
 */
export const ASH = { inbox: "inbox@ash-demo.iam.gserviceaccount.com", editor: "editor@ash-team.example", folder: "fld_ash_inbox", root: "fld_ash_root" };

const HOOKS = [
  { id: "ash_hook_1", name: "hook-1-chatgpt-raket.mp4", label: "A", transcript: [
    { start_ms: 0, end_ms: 2800, text: "Ginamit ko lang ang AI para tapusin ang client work ko in one hour." },
    { start_ms: 2800, end_ms: 6000, text: "Sa live workshop, ituturo ko ang 20 prompt templates. Mag-register na." },
  ] },
  { id: "ash_hook_2", name: "hook-2-mali-ka.mp4", label: "B", transcript: [
    { start_ms: 0, end_ms: 2500, text: "Mali ka kung akala mo kailangan mong marunong mag-code para gumamit ng AI." },
    { start_ms: 2500, end_ms: 6000, text: "Two hours lang, live, may Q&A. Link sa baba." },
  ] },
  { id: "ash_hook_3", name: "hook-3-screen-demo.mp4", label: "A", transcript: [
    { start_ms: 0, end_ms: 3000, text: "Panoorin mo: isang prompt, isang buong social media calendar." },
    { start_ms: 3000, end_ms: 6000, text: "Join the AI Side Hustle Masterclass." },
  ] },
];

export async function setupSideHustle(ids: DemoIds): Promise<{ templateId: string; mappingId: string; connectionId: string }> {
  if (env().APP_ENV !== "demo") throw new Error("The side hustle scenario runs only in demo mode");
  const brandId = ids.brands.sidehustle;
  // two approved weekly slots inside a template that expires in 6 days: room for exactly two tests
  const now = await withSystem((tx) => appNow(tx));
  const today = localDate("Asia/Manila", now);
  const wd = (n: number) => new Date(`${addDaysLocal(today, n)}T12:00:00Z`).getUTCDay();
  await FixtureDriveClient.folder(sql(), ASH.root, "AI Side Hustle", null, [ASH.inbox, ASH.editor]);
  await FixtureDriveClient.folder(sql(), ASH.folder, "Editor uploads", ASH.root, [ASH.inbox, ASH.editor]);
  const { templateId, connectionId } = await withSystem(async (tx) => {
    const t = await saveTemplate(tx, brandId, {
      offerId: ids.offers.sidehustle, name: "AI Side Hustle hook tests", adAccountId: "act_demo_ash", pageId: "demo_page_ash", destinationUrl: "https://rdmorales.example/ai-side-hustle",
      countries: ["PH"], testDailyBudgetMinor: 50_000n, slotRules: [{ weekday: wd(2), time: "19:00" }, { weekday: wd(4), time: "19:00" }], durationHours: 72, reviewLeadHours: 24,
      maxSimultaneousTests: 2, missedSlotBehavior: "hold", expiresAt: new Date(now.getTime() + 6 * 86_400_000),
    }, ids.users.owner);
    const connectionId = await createGoogleConnection(tx, ids.tenantId, { kind: "fixture", identityEmail: ASH.inbox }, ids.users.owner);
    return { templateId: t.id, connectionId };
  });
  const mappingId = await withSystem((tx) => createMapping(tx, { tenantId: ids.tenantId, brandId, offerId: ids.offers.sidehustle, connectionId, templateId, folderId: ASH.folder }, ids.users.owner));
  await drain(undefined, 10, ["drive_reconcile"]);
  return { templateId, mappingId, connectionId };
}

/** The editor uploads three hooks to the brand's Drive inbox; the worker imports and processes them. */
export async function editorUploadsThreeHooks(connectionId: string, prefix = ""): Promise<void> {
  for (const h of HOOKS) {
    const bytes = await makeDemoVideo(6, h.label, 720, 1280);
    // make each file's bytes distinct so they are three versions, not duplicates
    await FixtureDriveClient.putFile(sql(), { fileId: `${prefix}${h.id}`, parentId: ASH.folder, name: `${prefix}${h.name}`, bytes: Buffer.concat([bytes, Buffer.from(prefix + h.id)]), owner: ASH.editor, visibleTo: [ASH.inbox, ASH.editor], transcript: h.transcript });
  }
  await processChanges(connectionId, "user");
  await drain(undefined, 30, ["drive_import", "process_video"]);
}

/** The editor uploads three hooks; the inbox imports them and Claude prepares one batch. */
export async function editorDropsThreeHooks(connectionId: string, mappingId: string): Promise<string> {
  await editorUploadsThreeHooks(connectionId);
  // the worker groups files that arrive together after a short quiet period; run that step now
  const b = await autoBatch(mappingId).then((r) => ({ id: r.batchId }));
  if (!b.id) throw new Error("No batch was created from the Drive inbox");
  await drain(undefined, 20, ["schedule_prepare"]);
  return b.id!;
}

export async function approverApproves(ids: DemoIds, batchId: string, exclude: string[] = []) {
  const [b] = await sql()<{ version: number }[]>`select version from schedule_batches where id = ${batchId}`;
  await withSystem((tx) => approveBatch(tx, batchId, b.version, { id: ids.users.approver, role: "approver" }, exclude, "Looks good (DEMO)"));
  await drain(undefined, 30, ["schedule_item_execute"]);
  return withSystem((tx) => getItems(tx, batchId));
}

/** Move simulated time past the first start, sync Insights and let the monitor observe delivery. */
export async function timePassesAndAdsDeliver(ids: DemoIds, hours: number) {
  await advanceSimClock(sql(), hours * 3_600_000);
  await withSystem(async (tx) => {
    const { enqueue } = await import("@/jobs/queue");
    await enqueue(tx, { kind: "sync_structure", lane: "meta:act_demo_ash", brandId: ids.brands.sidehustle, payload: { brandId: ids.brands.sidehustle, adAccountId: "act_demo_ash" }, idempotencyKey: `ash_struct:${Date.now()}` });
    await enqueue(tx, { kind: "sync_insights", lane: "meta:act_demo_ash", brandId: ids.brands.sidehustle, payload: { brandId: ids.brands.sidehustle, adAccountId: "act_demo_ash" }, idempotencyKey: `ash_ins:${Date.now()}` });
    await enqueue(tx, { kind: "schedule_monitor", lane: "agent", brandId: ids.brands.sidehustle, payload: { brandId: ids.brands.sidehustle }, idempotencyKey: `ash_mon:${Date.now()}` });
  });
  await drain(undefined, 20, ["sync_structure", "sync_insights"]);
  await drain(undefined, 10, ["schedule_monitor"]);
}

/** Payments arrived for a while, then stopped while ads kept spending. */
export async function paymentTrackingBreaks(ids: DemoIds, adMetaId: string | null) {
  const now = await withSystem((tx) => appNow(tx));
  await withSystem((tx) => importCrmEvents(tx, ids.brands.sidehustle, { source: "paymongo-demo", events: [
    { external_id: "ash-pay-1", event_type: "paid_enrollment", occurred_at: new Date(now.getTime() - 60 * 3_600_000).toISOString(), value: "997.00", currency: "PHP", ad_id: adMetaId ?? undefined },
  ] }));
  return withSystem((tx) => evaluateTrackingHealth(tx, ids.brands.sidehustle, "crm:paid_enrollment", "paid_enrollment", 24, now));
}

export { DemoAdapter };
