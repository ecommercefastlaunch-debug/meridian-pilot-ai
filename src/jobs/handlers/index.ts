import { withSystem } from "@/lib/db";
import { MetaApiError } from "@/meta/errors";
import type { AssetKind } from "@/meta/types";
import { draftVariants } from "@/agents/copywriter";
import { runMediaBuyer } from "@/agents/media-buyer";
import { runEmergencyPause } from "@/domain/emergency";
import { executeProposal, type AdapterFactory, type ExecOutcome } from "@/domain/executor";
import { evaluateAndRecord } from "@/domain/experiments";
import { activateLaunch, createPausedLaunch, prepareLaunch, VideoNotReadyError } from "@/domain/launch";
import { evaluateTrackingHealth, presetDef, type Preset } from "@/domain/measurement";
import type { Actor } from "@/domain/policy";
import { applyRetention } from "@/domain/retention";
import { checkConnection, discoverPage, syncInsights, syncStructure, verifyAccountGrant } from "@/domain/sync";
import { requestLaunchActivation } from "@/domain/workflow";
import { processVideo } from "@/media/process";
import { enqueue, NonRetryableError, type JobRow } from "../queue";

export type Handler = (job: JobRow, factory?: AdapterFactory) => Promise<unknown>;

const p = <T>(job: JobRow, k: string) => job.payload[k] as T;

/** Turn executor outcomes into queue semantics: retry -> throw (requeue), ambiguous -> blocked. */
function settle(o: ExecOutcome): ExecOutcome {
  if (o.status === "retry") throw o.error;
  if (o.status === "ambiguous") throw new MetaApiError("ambiguous", o.detail);
  return o;
}

export const HANDLERS: Record<string, Handler> = {
  connection_check: (j, f) => checkConnection(p(j, "connectionId"), f),
  discover_assets: (j, f) => discoverPage(p(j, "connectionId"), p<AssetKind>(j, "kind"), p<string | null>(j, "cursor"), p<string | null>(j, "parent"), f),
  verify_grant: (j, f) => verifyAccountGrant(p(j, "brandId"), p(j, "adAccountId"), f),
  sync_structure: (j, f) => syncStructure(p(j, "brandId"), p(j, "adAccountId"), f),
  sync_insights: (j, f) => syncInsights(p(j, "brandId"), p(j, "adAccountId"), {}, f),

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

  media_buyer: (j) => withSystem((tx) => runMediaBuyer(tx, p(j, "brandId"))),
  evaluate_experiments: (j) =>
    withSystem(async (tx) => {
      const exps = await tx<{ id: string }[]>`select id from experiments where brand_id = ${p<string>(j, "brandId")} and status in ('running','evaluating')`;
      const out = [];
      for (const e of exps) out.push((await evaluateAndRecord(tx, e.id)).decision);
      return out;
    }),
  retention: () => withSystem((tx) => applyRetention(tx)),
};

export async function runJob(job: JobRow, factory?: AdapterFactory): Promise<unknown> {
  const h = HANDLERS[job.kind];
  if (!h) throw new NonRetryableError(`Unknown job kind ${job.kind}`);
  return h(job, factory);
}
