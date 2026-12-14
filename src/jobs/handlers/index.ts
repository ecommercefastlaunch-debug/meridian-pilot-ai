import { withSystem } from "@/lib/db";
import { MetaApiError } from "@/meta/errors";
import type { AssetKind } from "@/meta/types";
import { draftVariants } from "@/agents/copywriter";
import { runEmergencyPause } from "@/domain/emergency";
import { executeProposal, type AdapterFactory, type ExecOutcome } from "@/domain/executor";
import { evaluateAndRecord } from "@/domain/experiments";
import { activateLaunch, createPausedLaunch, prepareLaunch, VideoNotReadyError } from "@/domain/launch";
import { evaluateTrackingHealth, presetDef, type Preset } from "@/domain/measurement";
import type { Actor } from "@/domain/policy";
import { applyRetention } from "@/domain/retention";
import { checkConnection, discoverPage, insightsHistoryChunk, syncInsights, syncObject, syncStructure, verifyAccountGrant } from "@/domain/sync";
import { requestLaunchActivation } from "@/domain/workflow";
import { ensureCoverFrames, processVideo } from "@/media/process";
import { prepareBatch } from "@/agents/pipeline";
import { executeCancel, executeItem, monitorSchedules } from "@/domain/schedule";
import { autoBatch, ensureChannels, importVersion, processChanges, reconcileMapping } from "@/drive/inbox";
import { DriveError } from "@/drive/client";
import { libraryHistoryChunk, librarySyncPage, startLibrarySync, syncLocalAssets, type SyncPayload } from "@/library/sync";
import { cacheThumbnails, runDownload } from "@/library/media";
import { organicSyncPage, type OrganicPayload } from "@/library/organic";
import { fillCovers, rescanRemembered } from "@/launch/batch";
import { executeFolderBatch } from "@/launch/publish";
import { importFile, scanBatch, type FoundFile } from "@/launch/sources";
import { enqueue, NonRetryableError, type JobRow } from "../queue";

export type Handler = (job: JobRow, factory?: AdapterFactory) => Promise<unknown>;

const p = <T>(job: JobRow, k: string) => job.payload[k] as T;

/** Turn executor outcomes into queue semantics: retry -> throw (requeue), ambiguous -> blocked. */
function settle(o: ExecOutcome): ExecOutcome {
  if (o.status === "retry") throw o.error;
  if (o.status === "ambiguous") throw new MetaApiError("ambiguous", o.detail);
  return o;
}

const retired: Handler = async () => ({ skipped: "Replaced by the daily cycle" });

export const HANDLERS: Record<string, Handler> = {
  connection_check: (j, f) => checkConnection(p(j, "connectionId"), f),
  discover_assets: (j, f) => discoverPage(p(j, "connectionId"), p<AssetKind>(j, "kind"), p<string | null>(j, "cursor"), p<string | null>(j, "parent"), f, p<string | undefined>(j, "run") ?? null),
  verify_grant: (j, f) => verifyAccountGrant(p(j, "brandId"), p(j, "adAccountId"), f),
  // a scheduled sync right after a manual refresh would only download the same data again
  sync_structure: async (j, f) => (await freshEnough(j, "structure")) ? { skipped: "synced in the last 10 minutes" } : syncStructure(p(j, "brandId"), p(j, "adAccountId"), f),
  sync_insights: async (j, f) => (await freshEnough(j, "insights")) ? { skipped: "synced in the last 10 minutes" } : syncInsights(p(j, "brandId"), p(j, "adAccountId"), {}, f),

  // one object a verified webhook named: read back from Meta, stored; never a write, never marks the account fresh
  sync_object: (j, f) => syncObject(p(j, "brandId"), p(j, "adAccountId"), p<"campaign" | "adset" | "ad">(j, "level"), p(j, "metaId"), f),
  // older dashboard history: one batch of missing days per job, low priority, queues itself until nothing is missing
  insights_history: (j, f) => insightsHistoryChunk(p(j, "brandId"), p(j, "adAccountId"), p(j, "run"), Number(j.payload.step ?? 0), f),

  tracking_health: async (j) =>
    withSystem(async (tx) => {
      const brandId = p<string>(j, "brandId");
      const [b] = await tx<{ outcome_preset: Preset | null; secondary_events: string[] }[]>`select outcome_preset, secondary_events from brands where id = ${brandId}`;
      const def = presetDef(b?.outcome_preset ?? "ecommerce");
      const crmEvents = [def.primary, ...def.secondary].filter((e) => e.source === "crm").map((e) => e.event);
      const out: Record<string, string> = {};
      for (const ev of crmEvents) out[ev] = await evaluateTrackingHealth(tx, brandId, `crm:${ev}`, ev, 48);
      return out;
    }),

  process_video: (j) =>
    withSystem(async (tx) => {
      const r = await processVideo(tx, p(j, "videoId"));
      if (r.status === "ready" && j.payload.offerId) await draftVariants(tx, p(j, "videoId"), p(j, "offerId"), Number(j.payload.variantCount ?? 2));
      if (r.status === "ready" || r.status === "duplicate") await syncLocalAssets(tx, j.brand_id ?? (await tx<{ brand_id: string }[]>`select brand_id from videos where id = ${p<string>(j, "videoId")}`)[0].brand_id);
      return r;
    }),
  draft_variants: (j) => withSystem((tx) => draftVariants(tx, p(j, "videoId"), p(j, "offerId"), Number(j.payload.count ?? 2))),

  prepare_launch: async (j, f) => {
    const r = await prepareLaunch(p(j, "launchId"), f);
    // from the UI the paused build follows a passing check; tests drive each step explicitly
    if (r.status === "ready" && j.payload.autoCreate)
      await withSystem((tx) => enqueue(tx, { kind: "create_paused_launch", lane: j.lane, brandId: j.brand_id, tenantId: j.tenant_id, isWrite: true, priority: 30, payload: { launchId: p(j, "launchId") }, idempotencyKey: `create_paused_launch:${p(j, "launchId")}` }));
    return r;
  },
  create_paused_launch: async (j, f) => {
    try {
      const r = await createPausedLaunch(p(j, "launchId"), f);
      if (r.status === "created_paused") {
        const prop = await withSystem((tx) => requestLaunchActivation(tx, p(j, "launchId")));
        return { ...r, activationProposal: prop.id };
      }
      return r;
    } catch (err) {
      if (err instanceof VideoNotReadyError) throw new MetaApiError("transient", err.message);
      throw err;
    }
  },
  activate_launch: async (j, f) => settle(await activateLaunch(p(j, "proposalId"), p<Actor>(j, "actor"), f)),
  execute_proposal: async (j, f) => settle(await executeProposal(p(j, "proposalId"), p<Actor>(j, "actor"), f)),
  emergency_pause: (j, f) => runEmergencyPause(p(j, "runId"), f),

  evaluate_experiments: (j) =>
    withSystem(async (tx) => {
      const exps = await tx<{ id: string }[]>`select id from experiments where brand_id = ${p<string>(j, "brandId")} and status in ('running','evaluating')`;
      const out = [];
      for (const e of exps) out.push((await evaluateAndRecord(tx, e.id)).decision);
      return out;
    }),
  retention: () => withSystem((tx) => applyRetention(tx)),

  // scheduling paid delivery
  schedule_prepare: async (j) => {
    try {
      return await prepareBatch(p(j, "batchId"), (j.payload.when as string) ?? "next");
    } catch (err) {
      if (err instanceof Error && /still processing/.test(err.message)) throw new MetaApiError("transient", err.message);
      throw err;
    }
  },
  schedule_item_execute: (j, f) => executeItem(p(j, "itemId"), Number(j.payload.version), f),
  schedule_item_cancel: (j, f) => executeCancel(p(j, "itemId"), p(j, "reason"), p(j, "actor"), f),
  schedule_monitor: (j, f) => monitorSchedules(p(j, "brandId"), f),

  // Drive inbox. Quota and 5xx errors from Drive are retried by the queue; a permanent refusal is not.
  drive_reconcile: (j) => driveSettled(() => reconcileMapping(p(j, "mappingId"))),
  drive_changes: (j) => driveSettled(() => processChanges(p(j, "connectionId"), p(j, "driveKey"))),
  drive_import: (j) => driveSettled(() => importVersion(p(j, "versionId"))),
  drive_autobatch: (j) => autoBatch(p(j, "mappingId")),
  drive_channels: () => ensureChannels(),
  // creative library (read-only imports from Meta, downloads to our own storage)
  library_refresh: (j) => withSystem((tx) => startLibrarySync(tx, p(j, "brandId"), { reason: "scheduled" })),
  library_sync: (j, f) => librarySyncPage(j.payload as unknown as SyncPayload, f),
  // organic inventory: one page of published Page posts or Instagram media per job (read only)
  organic_sync: (j, f) => organicSyncPage(j.payload as unknown as OrganicPayload, f),
  library_history: (j, f) => libraryHistoryChunk(p(j, "brandId"), p(j, "adAccountId"), p(j, "run"), f),
  library_thumbs: async (j) => {
    const r = await cacheThumbnails(p(j, "brandId"));
    if (r.more && r.cached > 0)
      await withSystem((tx) => enqueue(tx, { kind: "library_thumbs", lane: "media", brandId: j.brand_id, tenantId: j.tenant_id, priority: 85, payload: j.payload, idempotencyKey: `${j.idempotency_key}:+` }));
    return r;
  },
  media_download: (j, f) => runDownload(p(j, "downloadId"), f),
  launch_scan: (j) => scanBatch(p(j, "batchId")),
  launch_covers: async (j) => {
    const covers = await withSystem((tx) => ensureCoverFrames(tx, p(j, "videoId")));
    await withSystem((tx) => fillCovers(tx, p(j, "itemId"), covers));
    return { covers: covers.length };
  },
  launch_import: (j) => importFile(p(j, "batchId"), p<FoundFile>(j, "file")),
  launch_batch_execute: (j, f) => executeFolderBatch(p(j, "batchId"), Number(j.payload.version), f),
  launch_watch: (j) => withSystem((tx) => rescanRemembered(tx, j.brand_id!)),
  reuse_check: async (j, f) => (await import("@/audience/research")).checkReusePost(p(j, "batchId"), f),
  audience_propose: async (j, f) => (await import("@/audience/research")).proposeAudiences(p(j, "batchId"), f, { fresh: (j.payload as { fresh?: boolean }).fresh === true }),
  study_video: async (j) => (await import("@/study/study")).runStudy(p(j, "videoId"), `worker:${(j as { locked_by?: string | null }).locked_by ?? "unknown"}`),
  notion_sync: async (j) => (await import("@/autopilot/notion-sync")).syncNotion(p(j, "brandId")),
  // Ask Ads Pilot on RD's Mac: needs the local claude CLI (fails with "Claude CLI is not installed on this Mac" elsewhere). Never a Meta write.
  chat_turn: async (j) => (await import("@/autopilot/chat")).chatTurn(p(j, "messageId")),
  // Retired: the daily cycle replaces these. Jobs already queued complete without running anything.
  autopilot_cycle: retired,
  media_buyer: retired,
  rules_evaluate: retired,
  media_buyer_review: retired,
  routine_run: retired,
};

async function driveSettled<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DriveError && !err.retryable && err.status >= 400 && err.status < 500 && err.status !== 409) throw new NonRetryableError(err.message);
    throw err;
  }
}

export async function runJob(job: JobRow, factory?: AdapterFactory): Promise<unknown> {
  const h = HANDLERS[job.kind];
  if (!h) throw new NonRetryableError(`Unknown job kind ${job.kind}`);
  return h(job, factory);
}

const FRESH_ENOUGH_MS = 10 * 60_000;
/** True for a scheduled (not manual) sync whose data was downloaded successfully in the last 10 minutes. */
async function freshEnough(j: JobRow, kind: "structure" | "insights"): Promise<boolean> {
  // only the hourly/15-minute schedule's own jobs (keys "insights:…" / "structure:…") are skipped
  if (j.payload.reason === "manual" || !j.idempotency_key.startsWith(`${kind}:`)) return false;
  const [r] = await withSystem((tx) => tx<{ last_success_at: Date | null }[]>`select last_success_at from sync_state
    where brand_id = ${p<string>(j, "brandId")} and ad_account_meta_id = ${p<string>(j, "adAccountId")} and kind = ${kind}`);
  return !!r?.last_success_at && Date.now() - r.last_success_at.getTime() < FRESH_ENOUGH_MS;
}
