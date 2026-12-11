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
  library: 6 * 60 * MIN,
  watchedFolders: 60 * MIN,
  tracking: 15 * MIN,
  mediaBuyer: 60 * MIN,
  experiments: 60 * MIN,
  retention: 24 * 60 * MIN,
  driveChanges: 5 * MIN, // fallback poll; push notifications make it near-instant when configured
  driveReconcile: 6 * 60 * MIN,
  driveChannels: 12 * 60 * MIN,
  scheduleMonitor: 15 * MIN,
  mediaBuyerReview: 24 * 60 * MIN,
  autopilot: 30 * MIN,
  notion: 15 * MIN,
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
    // scheduled paid tests: watch Meta review, start/end, delivery and missed windows
    const sched = await tx<{ brand_id: string }[]>`select distinct brand_id from schedule_items where status in ('review_pending','queued','meta_scheduled','eligible','delivering','awaiting_capacity','paused_draft_verified')`;
    for (const s of sched) await add(tx, { kind: "schedule_monitor", lane: "agent", brandId: s.brand_id, priority: 25, payload: { brandId: s.brand_id }, idempotencyKey: `schedmon:${s.brand_id}:${bucket(now, INTERVALS.scheduleMonitor)}` });
    for (const b of brands) await add(tx, { kind: "media_buyer_review", lane: "agent", brandId: b.id, tenantId: b.tenant_id, priority: 90, payload: { brandId: b.id }, runAfter: new Date(now.getTime() + 20 * MIN), idempotencyKey: `mbreview:${b.id}:${bucket(now, INTERVALS.mediaBuyerReview)}` });

    const withRules = await tx<{ brand_id: string }[]>`select distinct brand_id from rules where enabled`;
    for (const r of withRules) await add(tx, { kind: "rules_evaluate", lane: "agent", brandId: r.brand_id, priority: 60, payload: { brandId: r.brand_id }, runAfter: new Date(now.getTime() + 15 * MIN), idempotencyKey: `rules:${r.brand_id}:${bucket(now, INTERVALS.insights)}` });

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

    // Autopilot: only brands whose owner started it; the cycle itself re-checks status and stop state
    const auto = await tx<{ brand_id: string; tenant_id: string }[]>`select a.brand_id, b.tenant_id from autopilot_settings a join brands b on b.id = a.brand_id where a.status = 'running'`;
    for (const a of auto) await add(tx, { kind: "autopilot_cycle", lane: "agent", brandId: a.brand_id, tenantId: a.tenant_id, priority: 35, payload: { brandId: a.brand_id }, idempotencyKey: `autopilot:${a.brand_id}:${bucket(now, INTERVALS.autopilot)}` });
    // Routines RD confirmed in chat (none exist until he does); one job per routine per due time
    const { dueRoutines } = await import("@/autopilot/routines");
    for (const r of await dueRoutines(tx)) await add(tx, { kind: "routine_run", lane: "agent", brandId: r.brand_id, tenantId: r.tenant_id, priority: 34, payload: { routineId: r.id }, idempotencyKey: `routine:${r.id}:${r.next_run_at.toISOString()}` });
    // Notion Brain: copy queued entries for brands that linked a page
    const notion = await tx<{ brand_id: string; tenant_id: string }[]>`select l.brand_id, b.tenant_id from notion_links l join brands b on b.id = l.brand_id
      where exists (select 1 from notion_outbox o where o.brand_id = l.brand_id and o.status = 'pending' and o.next_attempt_at <= ${now})`;
    for (const n of notion) await add(tx, { kind: "notion_sync", lane: "internal", brandId: n.brand_id, tenantId: n.tenant_id, priority: 150, payload: { brandId: n.brand_id }, idempotencyKey: `notion:${n.brand_id}:${bucket(now, INTERVALS.notion)}` });
    await add(tx, { kind: "retention", lane: "internal", priority: 200, idempotencyKey: `retention:${bucket(now, INTERVALS.retention)}` });
    return { enqueued, reaped };
  });
}
