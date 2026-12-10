import { withSystem } from "@/lib/db";
import { laneForAccount, laneForConnection } from "@/meta/lanes";
import { enqueue, reapExpired } from "./queue";

/**
 * Called by the Vercel cron (every 5 minutes) and optionally by the worker. It only enqueues;
 * all Meta calls happen in the worker. Idempotency keys use time buckets, so a tick that runs
 * twice (retries, two schedulers) enqueues each piece of work once per interval.
 */
const MIN = 60_000;
const bucket = (now: Date, everyMs: number) => Math.floor(now.getTime() / everyMs);

export const INTERVALS = {
  connectionCheck: 6 * 60 * MIN,
  structure: 15 * MIN,
  insights: 60 * MIN,
  tracking: 15 * MIN,
  mediaBuyer: 60 * MIN,
  experiments: 60 * MIN,
  retention: 24 * 60 * MIN,
};

export async function tick(now = new Date()): Promise<{ enqueued: number; reaped: number }> {
  return withSystem(async (tx) => {
    let enqueued = 0;
    const add = async (...args: Parameters<typeof enqueue>) => {
      const r = await enqueue(...args);
      if (r.created) enqueued += 1;
    };
    const reaped = await reapExpired(tx);

    const conns = await tx<{ id: string; tenant_id: string }[]>`select id, tenant_id from meta_connections where status in ('active','expired','error')`;
    for (const c of conns) {
      await add(tx, { kind: "connection_check", lane: laneForConnection(c.id), tenantId: c.tenant_id, priority: 10, payload: { connectionId: c.id }, idempotencyKey: `conncheck:${c.id}:${bucket(now, INTERVALS.connectionCheck)}` });
    }

    const grants = await tx<{ brand_id: string; tenant_id: string; meta_id: string; verification_status: string; status: string }[]>`
      select ag.brand_id, b.tenant_id, ag.meta_id, ag.verification_status, mc.status
      from asset_grants ag join brands b on b.id = ag.brand_id join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
      where ag.kind = 'ad_account' and b.status <> 'archived'`;
    for (const g of grants) {
      if (g.status !== "active") continue; // reporting keeps the last good data; reconnect alert is raised by connection_check
      const lane = laneForAccount(g.meta_id);
      const base = { lane, brandId: g.brand_id, tenantId: g.tenant_id, payload: { brandId: g.brand_id, adAccountId: g.meta_id } };
      if (g.verification_status !== "verified") await add(tx, { ...base, kind: "verify_grant", priority: 15, idempotencyKey: `verify:${g.brand_id}:${g.meta_id}:${bucket(now, INTERVALS.structure)}` });
      await add(tx, { ...base, kind: "sync_structure", priority: 30, idempotencyKey: `structure:${g.meta_id}:${bucket(now, INTERVALS.structure)}` });
      await add(tx, { ...base, kind: "sync_insights", priority: 40, idempotencyKey: `insights:${g.meta_id}:${bucket(now, INTERVALS.insights)}` });
    }

    const brands = await tx<{ id: string; tenant_id: string }[]>`select id, tenant_id from brands where status = 'active'`;
    for (const b of brands) {
      const base = { brandId: b.id, tenantId: b.tenant_id, payload: { brandId: b.id } };
      await add(tx, { ...base, kind: "tracking_health", lane: "internal", priority: 20, idempotencyKey: `tracking:${b.id}:${bucket(now, INTERVALS.tracking)}` });
      // runs after the hour's syncs: same bucket, later run_after
      await add(tx, { ...base, kind: "media_buyer", lane: "agent", priority: 80, runAfter: new Date(now.getTime() + 10 * MIN), idempotencyKey: `mediabuyer:${b.id}:${bucket(now, INTERVALS.mediaBuyer)}` });
      await add(tx, { ...base, kind: "evaluate_experiments", lane: "agent", priority: 70, runAfter: new Date(now.getTime() + 10 * MIN), idempotencyKey: `experiments:${b.id}:${bucket(now, INTERVALS.experiments)}` });
    }
    await add(tx, { kind: "retention", lane: "internal", priority: 200, idempotencyKey: `retention:${bucket(now, INTERVALS.retention)}` });
    return { enqueued, reaped };
  });
}
