import { withSystem, type Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { adapterForConnection } from "@/meta";
import { adsManagerUrl } from "@/meta/types";
import { cancelQueuedWrites } from "@/jobs/queue";
import { audit, raiseAlert } from "./audit";
import { accountContext } from "./guards";
import { applySnapshot } from "./objects";
import type { AdapterFactory } from "./executor";
import { invalidateAllPending } from "@/cycle/invalidate";

/**
 * Two distinct controls:
 *   Stop automation        -> cancels queued writes and blocks new automated ones. Touches nothing at Meta.
 *   Pause managed delivery -> also asks Meta to pause every managed campaign, then reads each one back.
 *                             Delivery is only reported as stopped for objects Meta confirms PAUSED.
 */

export async function stopAutomation(db: Db, brandId: string, userId: string, reason: string): Promise<{ cancelled: number; inFlight: number }> {
  await db`insert into automation_controls (brand_id, automation_stopped, stopped_by, stopped_at, reason) values (${brandId}, true, ${userId}, now(), ${reason})
    on conflict (brand_id) do update set automation_stopped = true, stopped_by = excluded.stopped_by, stopped_at = now(), reason = excluded.reason`;
  const cancelled = await cancelQueuedWrites(db, brandId);
  await db`update proposals set status = 'cancelled', status_reason = 'Automation stopped' where brand_id = ${brandId} and status = 'pending' and proposed_by like 'agent:%'`;
  // nothing in tonight's plan runs after a stop (RD's disapprovals and actions already sent are left as they are)
  await invalidateAllPending(db, brandId, "Automation stopped");
  const [inflight] = await db<{ n: bigint }[]>`select count(*)::bigint as n from jobs where brand_id = ${brandId} and is_write and status = 'running'`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "control.stop_automation", detail: { reason, cancelled_jobs: cancelled, in_flight: Number(inflight.n) } });
  return { cancelled, inFlight: Number(inflight.n) };
}

export async function resumeAutomation(db: Db, brandId: string, userId: string): Promise<void> {
  await db`update automation_controls set automation_stopped = false, reason = null where brand_id = ${brandId}`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "control.resume_automation" });
}

export interface EmergencyResult {
  metaId: string;
  name: string;
  adAccountId: string;
  requested: boolean;
  confirmedStatus: string | null;
  confirmed: boolean;
  error: string | null;
  adsManagerUrl: string;
}

export async function startEmergencyPause(db: Db, brandId: string, userId: string): Promise<string> {
  await stopAutomation(db, brandId, userId, "Pause managed delivery requested");
  const [run] = await db<{ id: string }[]>`insert into emergency_runs (brand_id, requested_by) values (${brandId}, ${userId}) returning id`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "control.emergency_pause_requested", target: run.id });
  return run.id;
}

export async function runEmergencyPause(runId: string, factory: AdapterFactory = (id, p) => adapterForConnection(id, p)): Promise<{ status: string; results: EmergencyResult[] }> {
  const { run, campaigns } = await withSystem(async (tx) => {
    const [run] = await tx<{ id: string; brand_id: string; requested_by: string }[]>`select id, brand_id, requested_by from emergency_runs where id = ${runId}`;
    const campaigns = await tx<{ meta_id: string; name: string; ad_account_meta_id: string; status: string | null }[]>`
      select meta_id, name, ad_account_meta_id, status from meta_objects
      where brand_id = ${run.brand_id} and level = 'campaign' and management = 'managed' and coalesce(status, '') <> 'PAUSED' and coalesce(status,'') not in ('DELETED','ARCHIVED')`;
    return { run, campaigns };
  });
  const results: EmergencyResult[] = [];
  for (const c of campaigns) {
    const r: EmergencyResult = { metaId: c.meta_id, name: c.name, adAccountId: c.ad_account_meta_id, requested: false, confirmedStatus: null, confirmed: false, error: null, adsManagerUrl: adsManagerUrl(c.ad_account_meta_id, "campaign", c.meta_id) };
    try {
      const ctx = await withSystem((tx) => accountContext(tx, run.brand_id, c.ad_account_meta_id));
      if (!ctx) throw new Error("Ad account no longer mapped");
      const adapter = await factory(ctx.connectionId, "critical");
      try {
        await adapter.setStatus("campaign", c.meta_id, "PAUSED");
        r.requested = true;
      } catch (err) {
        r.requested = true;
        r.error = (err as Error).message;
      }
      // read back regardless of the write result: only Meta's effective state counts
      const snap = await adapter.getObject("campaign", c.meta_id);
      r.confirmedStatus = snap.status;
      r.confirmed = snap.status === "PAUSED";
      if (r.confirmed) r.error = null;
      await withSystem(async (tx) => {
        await applySnapshot(tx, run.brand_id, snap, { kind: "own_write", proposalId: null });
        if (r.confirmed) await tx`update meta_objects set pause_reason = 'emergency' where meta_id = ${c.meta_id}`;
      });
    } catch (err) {
      r.error = r.error ?? (err as Error).message;
    }
    results.push(r);
  }
  const failures = results.filter((r) => !r.confirmed);
  const status = campaigns.length === 0 ? "confirmed" : failures.length === 0 ? "confirmed" : failures.length === results.length ? "failed" : "partial";
  await withSystem(async (tx) => {
    await tx`update emergency_runs set status = ${status}, results = ${tx.json(jsonSafe(results) as never)}, finished_at = now() where id = ${runId}`;
    await audit(tx, { brandId: run.brand_id, actor: `user:${run.requested_by}`, action: "control.emergency_pause_finished", target: runId, detail: { status, confirmed: results.filter((r) => r.confirmed).length, failed: failures.length } });
    if (failures.length) {
      await raiseAlert(tx, {
        brandId: run.brand_id,
        severity: "critical",
        kind: "emergency_pause_failed",
        title: `${failures.length} campaign(s) NOT confirmed paused`,
        body: `Delivery may still be running for: ${failures.map((f) => `${f.name} (${f.error ?? f.confirmedStatus})`).join("; ")}. Pause them directly in Ads Manager.`,
        dedupeKey: `emergency:${runId}`,
        evidence: { failures: jsonSafe(failures) as Record<string, unknown> },
        link: failures[0].adsManagerUrl,
        suggestedAction: "Open each Ads Manager link and pause manually.",
      });
    }
  });
  return { status, results };
}
