import { withSystem, type Db } from "@/lib/db";
import { log } from "@/lib/log";
import { laneForAccount, laneForConnection } from "@/meta/lanes";
import { enqueue, reapExpired } from "./queue";

/**
 * No longer called by a Vercel cron or by the worker: the daily cycle's refresh calls it (a later
 * task wires that). It only enqueues housekeeping and read-only work (connection checks, Drive
 * imports, library refresh, folder watch, retention and, for brands with sales attribution on, the current six-hour slot's
 * POS reconcile, snapshot and tag audit). Nothing here makes an AI decision, syncs Meta
 * data on a timer or changes ads. Idempotency keys use time buckets, so a tick that runs twice
 * enqueues each piece of work once per interval.
 */
/**
 * Runs fn in a savepoint of the caller's transaction (or a new transaction on the pool), so its failure rolls back only
 * itself. The same as `savepoint` in src/cycle/records.ts, kept here so tick does not load the cycle's records (final review M17).
 */
function savepoint<T>(db: Db, fn: (sp: Db) => Promise<T>): Promise<T> {
  return ("begin" in db ? db.begin((t) => fn(t as unknown as Db)) : (db as unknown as { savepoint: (f: (sp: Db) => Promise<T>) => Promise<T> }).savepoint(fn)) as Promise<T>;
}

const MIN = 60_000;
const bucket = (now: Date, everyMs: number) => Math.floor(now.getTime() / everyMs);

export const INTERVALS = {
  connectionCheck: 6 * 60 * MIN,
  verifyGrant: 15 * MIN,
  library: 6 * 60 * MIN,
  watchedFolders: 60 * MIN,
  tracking: 15 * MIN,
  retention: 24 * 60 * MIN,
  driveChanges: 5 * MIN, // fallback poll; push notifications make it near-instant when configured
  driveReconcile: 6 * 60 * MIN,
  driveChannels: 12 * 60 * MIN,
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
      if (g.verification_status !== "verified") await add(tx, { ...base, kind: "verify_grant", priority: 15, idempotencyKey: `verify:${g.brand_id}:${g.meta_id}:${bucket(now, INTERVALS.verifyGrant)}` });
    }

    const brands = await tx<{ id: string; tenant_id: string }[]>`select id, tenant_id from brands where status = 'active'`;
    for (const b of brands) {
      const base = { brandId: b.id, tenantId: b.tenant_id, payload: { brandId: b.id } };
      await add(tx, { ...base, kind: "tracking_health", lane: "internal", priority: 20, idempotencyKey: `tracking:${b.id}:${bucket(now, INTERVALS.tracking)}` });
    }
    // Drive inbox: changes feed per connection + Drive, periodic full reconciliation, channel renewal
    const pairs = await tx<{ connection_id: string; drive_key: string }[]>`select distinct connection_id, coalesce(drive_id, 'user') as drive_key from drive_mappings where status <> 'disabled'`;
    for (const pr of pairs) await add(tx, { kind: "drive_changes", lane: "drive", priority: 30, payload: { connectionId: pr.connection_id, driveKey: pr.drive_key, reason: "poll" }, idempotencyKey: `drive_changes:${pr.connection_id}:${pr.drive_key}:poll:${bucket(now, INTERVALS.driveChanges)}` });
    const maps = await tx<{ id: string; brand_id: string }[]>`select id, brand_id from drive_mappings where status <> 'disabled'`;
    for (const m of maps) await add(tx, { kind: "drive_reconcile", lane: "drive", brandId: m.brand_id, priority: 60, payload: { mappingId: m.id }, idempotencyKey: `drive_reconcile:${m.id}:${bucket(now, INTERVALS.driveReconcile)}` });
    if (pairs.length) await add(tx, { kind: "drive_channels", lane: "drive", priority: 50, idempotencyKey: `drive_channels:${bucket(now, INTERVALS.driveChannels)}` });

    // creative library: brands that imported once are refreshed every 6 hours (new ads, changed status, new files)
    const libs = await tx<{ brand_id: string; tenant_id: string }[]>`select distinct s.brand_id, b.tenant_id from sync_state s join brands b on b.id = s.brand_id
      where s.kind = 'library_creatives' and b.status = 'active'`;
    for (const l of libs) await add(tx, { kind: "library_refresh", lane: "internal", brandId: l.brand_id, tenantId: l.tenant_id, priority: 90, payload: { brandId: l.brand_id }, idempotencyKey: `library_refresh:${l.brand_id}:${bucket(now, INTERVALS.library)}` });
    // remembered launch folders: rescanned hourly; new files only ever become drafts awaiting review
    const watched = await tx<{ brand_id: string; tenant_id: string }[]>`select distinct s.brand_id, b.tenant_id from launch_sources s join brands b on b.id = s.brand_id where s.remember and s.status <> 'stopped'`;
    for (const w of watched) await add(tx, { kind: "launch_watch", lane: "internal", brandId: w.brand_id, tenantId: w.tenant_id, priority: 90, payload: {}, idempotencyKey: `launch_watch:${w.brand_id}:${bucket(now, INTERVALS.watchedFolders)}` });

    // sales attribution (migration 0019): the current slot's POS work, on its own savepoint so a failure there never aborts this tick
    enqueued += await savepoint(tx, async (sp) => (await import("@/pos/schedule")).enqueuePosWork(sp, now)).catch((e: unknown) => {
      const code = (e as { code?: unknown } | null)?.code; // the error's class only, never its message
      log.warn("tick: sales attribution work skipped", { error: typeof code === "string" ? code : ((e as object | null)?.constructor?.name ?? "unknown") });
      return 0;
    });

    await add(tx, { kind: "retention", lane: "internal", priority: 200, idempotencyKey: `retention:${bucket(now, INTERVALS.retention)}` });
    return { enqueued, reaped };
  });
}
