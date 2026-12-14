import { randomUUID } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import type { AssetKind, DiscoveredAsset, InsightRow, MetaAdapter, ObjectLevel, ReachWindow, WindowReachRow } from "@/meta/types";
import { enqueue, enqueueCoalesced } from "@/jobs/queue";
import { LaneDeferred, laneForAccount, laneForConnection } from "@/meta/lanes";
import { addDays, assertGrantActive, CLAIM_LEASE_MS, completeSince, dailyReport, LEVELS, missingDates } from "./coverage";
import { fetchDaily, storeInsightRows } from "./insights-fetch";
import { audit, raiseAlert, resolveAlert } from "./audit";
import { accountContext } from "./guards";
import { applySnapshot } from "./objects";
import { accountLocalDate, type AdapterFactory } from "./executor";

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

// ------------------------------------------------------------------------------- connection health

export async function checkConnection(connectionId: string, factory: AdapterFactory = defaultFactory): Promise<string> {
  const [c] = await withSystem((tx) => tx<{ tenant_id: string; status: string }[]>`select tenant_id, status from meta_connections where id = ${connectionId}`);
  if (!c || c.status === "disconnected") return "skipped";
  let info;
  try {
    const adapter = await factory(connectionId, "read");
    info = await adapter.debugToken();
  } catch (err) {
    if (err instanceof MetaApiError && err.errorClass === "auth") info = null;
    else throw err;
  }
  const status = !info || !info.valid ? "revoked" : info.expiresAt && info.expiresAt <= new Date() ? "expired" : "active";
  await withSystem(async (tx) => {
    await tx`update meta_connections set status = ${status}, scopes = ${info?.scopes ?? []}, expires_at = ${info?.expiresAt ?? null},
      data_access_expires_at = ${info?.dataAccessExpiresAt ?? null}, last_checked_at = now(),
      status_detail = ${status === "active" ? null : "Token invalid, expired or revoked by the user"} where id = ${connectionId}`;
    const brands = await tx<{ brand_id: string }[]>`select distinct ag.brand_id from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ma.connection_id = ${connectionId}`;
    for (const b of brands) {
      if (status !== "active") {
        await raiseAlert(tx, { brandId: b.brand_id, severity: "critical", kind: "reconnect", title: "Meta connection needs reconnecting", body: "Meta reports the access token as invalid, expired or revoked. All writes are blocked; reporting shows the last good data.", dedupeKey: "reconnect", link: "/connections", suggestedAction: "Reconnect in Connections." });
      } else {
        await resolveAlert(tx, b.brand_id, "reconnect");
        const soon = info?.expiresAt && info.expiresAt.getTime() - Date.now() < 7 * 86_400_000;
        if (soon) await raiseAlert(tx, { brandId: b.brand_id, severity: "warning", kind: "token_expiring", title: "Meta access expires within 7 days", body: `Expires ${info!.expiresAt!.toISOString().slice(0, 10)}. Reconnect to renew.`, dedupeKey: "token_expiring", link: "/connections" });
      }
    }
  });
  return status;
}

// ------------------------------------------------------------------------------- asset discovery

const DISCOVERY_ORDER: AssetKind[] = ["business", "ad_account", "page"];

/**
 * Paginated discovery with checkpoints: each page is upserted, then the next page is enqueued as
 * its own job (carrying the cursor), so a crash resumes from the last completed page.
 *
 * Every follow-up job carries the discovery run's id in its idempotency key. Meta returns the same
 * cursors each time an unchanged list is read, so a key built from the cursor alone matched the
 * previous run's job, was dropped as a duplicate, and a re-scan stopped after the first page.
 */
export async function discoverPage(connectionId: string, kind: AssetKind, cursor: string | null, parent: string | null, factory: AdapterFactory = defaultFactory, run: string | null = null): Promise<{ upserted: number; next: string | null }> {
  const runId = run ?? randomUUID();
  // Listing business portfolios needs business_management. When the person declined it, skip straight
  // to the ad accounts and Pages they are assigned to; their Business Manager then stays unknown.
  const [conn] = await withSystem((tx) => tx<{ scopes: string[] }[]>`select scopes from meta_connections where id = ${connectionId}`);
  const skipBusinesses = kind === "business" && !(conn?.scopes ?? []).includes("business_management");
  const page = skipBusinesses
    ? { items: [] as DiscoveredAsset[], nextCursor: null }
    : await (await factory(connectionId, "read")).discoverAssets(kind, cursor, parent ?? undefined);
  await withSystem(async (tx) => {
    const [c] = await tx<{ tenant_id: string }[]>`select tenant_id from meta_connections where id = ${connectionId}`;
    for (const a of page.items) {
      await tx`insert into meta_assets (tenant_id, connection_id, kind, meta_id, name, business_meta_id, parent_meta_id, relationship, currency, timezone_name,
          account_status, disable_reason, tasks, can_advertise, details)
        values (${c.tenant_id}, ${connectionId}, ${a.kind}, ${a.metaId}, ${a.name}, ${a.businessMetaId ?? null}, ${a.parentMetaId ?? null}, ${a.relationship ?? null},
          ${a.currency ?? null}, ${a.timezoneName ?? null}, ${a.accountStatus ?? null}, ${a.disableReason ?? null}, ${a.tasks ?? []}, ${a.canAdvertise ?? null},
          ${tx.json((a.details ?? {}) as never)})
        on conflict (connection_id, kind, meta_id) do update set name = excluded.name, currency = coalesce(excluded.currency, meta_assets.currency),
          timezone_name = coalesce(excluded.timezone_name, meta_assets.timezone_name), account_status = excluded.account_status,
          disable_reason = excluded.disable_reason, tasks = excluded.tasks, can_advertise = excluded.can_advertise, relationship = coalesce(excluded.relationship, meta_assets.relationship),
          details = excluded.details, last_seen_at = now()`;
    }
    if (page.nextCursor) {
      await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId: c.tenant_id, payload: { connectionId, kind, cursor: page.nextCursor, parent, run: runId }, idempotencyKey: `discover:${connectionId}:${kind}:${parent ?? "-"}:${runId}:${page.nextCursor}` });
    } else {
      // after the last page of a kind, discover the dependent kinds
      const i = DISCOVERY_ORDER.indexOf(kind);
      if (i >= 0 && i < DISCOVERY_ORDER.length - 1 && !parent) {
        const nextKind = DISCOVERY_ORDER[i + 1];
        await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId: c.tenant_id, payload: { connectionId, kind: nextKind, cursor: null, parent: null, run: runId }, idempotencyKey: `discover:${connectionId}:${nextKind}:-:${runId}:start` });
      }
      if (kind === "page") {
        // One call per Page each, so only when the connection holds the permission Meta requires:
        // without it Meta refuses every one of these calls, and refused calls count against the app.
        const scopes = conn?.scopes ?? [];
        const igOk = scopes.includes("instagram_basic");
        const formsOk = scopes.includes("pages_manage_ads");
        const pages = igOk || formsOk ? await tx<{ meta_id: string }[]>`select meta_id from meta_assets where connection_id = ${connectionId} and kind = 'page'` : [];
        for (const p of pages) {
          if (igOk) await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId: c.tenant_id, payload: { connectionId, kind: "ig_account", cursor: null, parent: p.meta_id, run: runId }, idempotencyKey: `discover:${connectionId}:ig:${p.meta_id}:${runId}` });
          if (formsOk) await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId: c.tenant_id, payload: { connectionId, kind: "lead_form", cursor: null, parent: p.meta_id, run: runId }, idempotencyKey: `discover:${connectionId}:forms:${p.meta_id}:${runId}` });
        }
      }
      if (kind === "ad_account") {
        const accts = await tx<{ meta_id: string }[]>`select meta_id from meta_assets where connection_id = ${connectionId} and kind = 'ad_account'`;
        for (const a of accts) await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId: c.tenant_id, payload: { connectionId, kind: "dataset", cursor: null, parent: a.meta_id, run: runId }, idempotencyKey: `discover:${connectionId}:ds:${a.meta_id}:${runId}` });
      }
    }
  });
  return { upserted: page.items.length, next: page.nextCursor };
}

export const DISCOVERY_COOLDOWN_MS = 10 * 60_000;

/**
 * Start a full asset scan for a connection, at most one at a time and at most one per 10 minutes:
 * a scan costs a call per Business Manager, Page list page and ad account, so repeated reconnects must
 * not stack scans. A reconnect that changed the granted permissions may scan again at once, since new
 * permissions can show new assets.
 */
export async function startDiscovery(tx: Db, connectionId: string, tenantId: string, opts: { permissionsChanged?: boolean; now?: Date } = {}): Promise<"started" | "running" | "recent"> {
  const now = opts.now ?? new Date();
  const [busy] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'discover_assets' and status in ('queued','running') and payload->>'connectionId' = ${connectionId}`;
  if (busy.n > 0) return "running";
  if (!opts.permissionsChanged) {
    const [recent] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'discover_assets' and payload->>'connectionId' = ${connectionId}
      and created_at > ${new Date(now.getTime() - DISCOVERY_COOLDOWN_MS)}`;
    if (recent.n > 0) return "recent";
  }
  await enqueue(tx, { kind: "discover_assets", lane: laneForConnection(connectionId), tenantId, priority: 20, payload: { connectionId, kind: "business", cursor: null, parent: null }, idempotencyKey: `discover:${connectionId}:${now.getTime()}` });
  return "started";
}

// ------------------------------------------------------------------------------- brand mapping verification

/** Verify a brand's ad account mapping against Meta before it can be used for writes. */
export async function verifyAccountGrant(brandId: string, adAccountId: string, factory: AdapterFactory = defaultFactory): Promise<{ ok: boolean; detail: string }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx) return { ok: false, detail: "Not mapped" };
  let ok = false;
  let detail = "";
  try {
    const adapter = await factory(ctx.connectionId, "read");
    const acct = await adapter.getAccount(adAccountId);
    ok = acct.accountStatus === 1 && !!acct.currency;
    detail = ok ? `Active, ${acct.currency}, ${acct.timezoneName}` : `Account status ${acct.accountStatus}`;
    await withSystem((tx) => tx`update meta_assets set currency = ${acct.currency}, timezone_name = ${acct.timezoneName}, account_status = ${acct.accountStatus} where meta_id = ${adAccountId} and kind = 'ad_account'`);
  } catch (err) {
    detail = (err as Error).message;
  }
  await withSystem(async (tx) => {
    await tx`update asset_grants set verification_status = ${ok ? "verified" : "failed"}, verification_detail = ${detail}, verified_at = now() where brand_id = ${brandId} and kind = 'ad_account' and meta_id = ${adAccountId}`;
    await audit(tx, { brandId, actor: "system:sync", action: "grant.verified", target: adAccountId, detail: { ok, detail } });
  });
  return { ok, detail };
}

// ------------------------------------------------------------------------------- structure

export async function syncStructure(brandId: string, adAccountId: string, factory: AdapterFactory = defaultFactory): Promise<{ objects: number; external: number }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx) throw new MetaApiError("permission", "Ad account is not mapped to this brand");
  await markAttempt(brandId, adAccountId, "structure");
  const adapter: MetaAdapter = await factory(ctx.connectionId, "read");
  let objects = 0;
  let external = 0;
  try {
    for (const level of ["campaign", "adset", "ad"] as ObjectLevel[]) {
      let cursor: string | null = null;
      do {
        const page = await adapter.listObjects(adAccountId, level, cursor);
        await withSystem(async (tx) => {
          const now = await appNow(tx);
          for (const s of page.items) {
            const r = await applySnapshot(tx, brandId, s, { kind: "sync" }, now);
            objects += 1;
            if (r.external) external += 1;
          }
        });
        cursor = page.nextCursor;
      } while (cursor);
    }
    await markSuccess(brandId, adAccountId, "structure");
  } catch (err) {
    await markError(brandId, adAccountId, "structure", err);
    throw err;
  }
  // after every successful, complete structure sync (a scheduled refresh, "Refresh now", any job): the money a launch held
  // while it may have been live is settled from what this sync saw (database only, never a write to Meta). Its own
  // transactions: a failure there is logged and never fails the sync.
  const { settleHeldLaunches } = await import("@/cycle/unknown-writes");
  await settleHeldLaunches(brandId, adAccountId, await withSystem((tx) => appNow(tx))).catch((e) =>
    log.warn("syncStructure: held launches not settled", { brandId, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" }));
  return { objects, external };
}

/**
 * Read one campaign, ad set or ad back from Meta and store what Meta says (a verified webhook asked for it). The read is
 * the truth, not the event: the object must belong to the granted ad account, and a readback older than what is stored
 * is dropped, so duplicate or out-of-order events end on the latest state. It never writes to Meta and never stamps the
 * account's structure as fresh: one object cannot certify an account.
 */
export async function syncObject(brandId: string, adAccountId: string, level: "campaign" | "adset" | "ad", metaId: string, factory: AdapterFactory = defaultFactory): Promise<{ status: "stored" | "stale" | "skipped" | "scan_queued"; detail?: string }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx || ctx.connectionStatus !== "active") return { status: "skipped", detail: "the ad account is not connected" };
  const adapter = await factory(ctx.connectionId, "read");
  let snap;
  try {
    snap = await adapter.getObject(level, metaId);
  } catch (err) {
    // an object Meta no longer returns: the next full structure read settles it; a partial read never marks anything deleted
    if (err instanceof MetaApiError && err.errorClass === "not_found") return { status: "skipped", detail: "Meta does not return this object" };
    throw err;
  }
  const norm = (id: string) => (id.startsWith("act_") ? id : `act_${id}`);
  if (!snap.accountMetaId || norm(snap.accountMetaId) !== norm(adAccountId)) return { status: "skipped", detail: "the object belongs to another ad account" };
  return withSystem(async (tx) => {
    await assertGrantActive(tx, brandId, adAccountId);
    const [prev] = await tx<{ meta_updated_time: Date | null }[]>`select meta_updated_time from meta_objects where meta_id = ${metaId} for update`;
    if (prev?.meta_updated_time && snap.updatedTime && new Date(snap.updatedTime).getTime() < prev.meta_updated_time.getTime()) return { status: "stale" as const };
    const parent = snap.parentMetaId ?? null;
    if (parent && !(await tx`select 1 from meta_objects where meta_id = ${parent}`).length) {
      // its parent is not mirrored yet (a new campaign or ad set): one structure read of the account brings both
      await enqueueCoalesced(tx, `webhook:${brandId}:${adAccountId}:structure`, { kind: "sync_structure", lane: laneForAccount(adAccountId), brandId, tenantId: ctx.tenantId, priority: 25,
        payload: { brandId, adAccountId }, idempotencyKey: `webhook-structure:${adAccountId}:parent:${metaId}:${randomUUID()}` });
      return { status: "scan_queued" as const };
    }
    await applySnapshot(tx, brandId, { ...snap, accountMetaId: adAccountId }, { kind: "sync" }, await appNow(tx));
    return { status: "stored" as const };
  });
}

// ------------------------------------------------------------------------------- insights

/** How far back daily insights are kept downloaded: 3 months plus the 3 months before them, for comparisons. */
export const HISTORY_DAYS = 180;
/** Older days fetched per history job and level, so history fills in gently. */
export const HISTORY_CHUNK_DAYS = 30;
/** The correction window: today plus this many earlier account-local days are read again at every refresh. */
export const REFETCH_DAYS = 7;
/** How long the refresh waits for another import that is already reading the same days, before it yields. */
const HELD_WAIT_MS = 3_000;
const HELD_WAITS = 20;

export interface SyncInsightsOptions {
  refetchDays?: number;
  backfillDays?: number;
  /** The bounded read (the cutoff's own refresh): recent daily results only. No reach windows, no older history queued. */
  skipHistory?: boolean;
}

/**
 * Pull the recent daily results for all four levels. Recent days are always read again because conversions arrive late
 * (results are reported on the day of the impression, so a later purchase changes an earlier day); a day that has left the
 * correction window is not read again by the refresh.
 *
 * The data's freshness ('insights') is stamped as soon as every level's recent days are stored and complete: that is what
 * decisions need. Exact-window reach has its own freshness record ('insights_window') and never holds it back, and older
 * history is left to a low-priority job ('insights_history') that reads only the days the shared coverage record lacks.
 */
export async function syncInsights(brandId: string, adAccountId: string, opts: SyncInsightsOptions = {}, factory: AdapterFactory = defaultFactory): Promise<{ rows: number; reach: "ok" | "failed" | "skipped" }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx) throw new MetaApiError("permission", "Ad account is not mapped to this brand");
  if (!ctx.currency) throw new MetaApiError("invalid", "Account currency unknown; verify the account first");
  const currency = ctx.currency;
  await markAttempt(brandId, adAccountId, "insights");
  const adapter = await factory(ctx.connectionId, "read");
  const startedAt = await withSystem((tx) => appNow(tx)); // real time outside demo
  const startedWall = Date.now();
  const today = accountLocalDate(ctx.timezone, startedAt);
  const [state] = await withSystem((tx) => tx<{ last_success_at: Date | null }[]>`
    select last_success_at from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'insights'`);
  // first connection: the recent month first; everything older goes through the history job
  const since = addDays(today, -(state?.last_success_at ? (opts.refetchDays ?? REFETCH_DAYS) : (opts.backfillDays ?? 30)));
  let rows = 0;
  try {
    for (const level of LEVELS) {
      let from = since;
      let to = today;
      // A result another import asked of Meta after this refresh started is as fresh as our own: it is used, not asked
      // again. Anything older is read again, also on a retry: the recent days are what decisions rest on, so a refresh
      // never trusts an earlier read of them.
      let reuseSince: Date | null = new Date(startedWall);
      for (let wait = 0; ; wait++) {
        const r = await fetchDaily({ brandId, adAccountId, currency, adapter, level, from, to, reopen: true, reuseSince });
        rows += r.rows;
        if (!r.held.length) break;
        // another import is reading some of these days right now: its result serves both. Wait for it, then take only
        // what it did not finish; a result it asked of Meta while this refresh was running is as fresh as our own.
        if (wait >= HELD_WAITS) throw new LaneDeferred(laneForAccount(adAccountId), Date.now() + 60_000, "another import is reading the same days");
        await new Promise((res) => setTimeout(res, HELD_WAIT_MS));
        from = r.held[0];
        to = r.held.at(-1)!;
        reuseSince = new Date(Math.min(reuseSince?.getTime() ?? Infinity, startedWall - CLAIM_LEASE_MS));
      }
    }
    await markSuccess(brandId, adAccountId, "insights");
  } catch (err) {
    await markError(brandId, adAccountId, "insights", err);
    throw err;
  }
  await recordHistorySince(brandId, adAccountId, currency);
  if (opts.skipHistory) return { rows, reach: "skipped" };

  // deduplicated reach for the standard windows, fetched per level (never summed); its own freshness record
  let reach: "ok" | "failed" = "ok";
  await markAttempt(brandId, adAccountId, "insights_window");
  try {
    await syncWindowReach(brandId, adAccountId, adapter, today);
    await markSuccess(brandId, adAccountId, "insights_window");
  } catch (err) {
    reach = "failed";
    await markError(brandId, adAccountId, "insights_window", err);
    log.warn("syncInsights: reach windows not refreshed", { brandId, error: err instanceof Error ? err.message.slice(0, 200) : "unknown" });
  }
  await withSystem((tx) => queueHistory(tx, brandId, adAccountId, ctx.tenantId, currency, today)).catch((e) =>
    log.warn("syncInsights: history import not queued", { brandId, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" }));
  return { rows, reach };
}

/** The three exact reach windows the screens read: last 7 days, last 30 days, and the 7 days before the last 7. */
export function reachWindows(today: string): ReachWindow[] {
  return [
    { since: addDays(today, -6), until: today },
    { since: addDays(today, -29), until: today },
    { since: addDays(today, -13), until: addDays(today, -7) },
  ];
}

/**
 * Exact-window reach and frequency, one query per level for all three windows. Reach is de-duplicated by Meta only within
 * the window asked for, so the windows are never built from daily reach. A single window is asked on its own only when
 * Meta refuses the combined query, or when the combined answer has no row for a window in which the stored daily results
 * show delivery.
 */
async function syncWindowReach(brandId: string, adAccountId: string, adapter: MetaAdapter, today: string) {
  const windows = reachWindows(today);
  for (const level of ["account", "campaign", "ad"] as const) {
    const requestedAt = await withSystem((tx) => appNow(tx));
    let rows: WindowReachRow[];
    let alone: ReachWindow[] = [];
    try {
      rows = await adapter.getWindowReachMulti(adAccountId, level, windows);
      const got = new Set(rows.map((r) => `${r.since}|${r.until}`));
      const absent = windows.filter((w) => !got.has(`${w.since}|${w.until}`));
      if (absent.length) {
        alone = await withSystem(async (tx) => {
          const out: ReachWindow[] = [];
          for (const w of absent) {
            const [d] = await tx<{ n: number }[]>`select count(*)::int as n from insights_daily where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}
              and level = ${level} and date between ${w.since}::date and ${w.until}::date and coalesce(impressions, 0) > 0`;
            if (d.n > 0) out.push(w);
          }
          return out;
        });
      }
    } catch (err) {
      // Meta refused the combined query as a request (not a throttle, not a missing permission): one window at a time
      if (!(err instanceof MetaApiError) || err.errorClass !== "invalid") throw err;
      rows = [];
      alone = windows;
    }
    for (const w of alone) for (const r of await adapter.getWindowReach(adAccountId, level, w.since, w.until)) rows.push({ ...r, since: w.since, until: w.until });
    await withSystem(async (tx) => {
      await assertGrantActive(tx, brandId, adAccountId);
      for (let at = 0; at < rows.length; at += 400) {
        const batch = rows.slice(at, at + 400).map((w) => ({
          brand_id: brandId, ad_account_meta_id: adAccountId, level, object_meta_id: w.objectMetaId, since: w.since, until: w.until,
          reach: w.reach === null ? null : w.reach.toString(), frequency_milli: w.frequencyMilli === null ? null : w.frequencyMilli.toString(), fetched_at: requestedAt,
        }));
        await tx`insert into insights_window ${tx(batch as never, "brand_id", "ad_account_meta_id", "level", "object_meta_id", "since", "until", "reach", "frequency_milli", "fetched_at")}
          on conflict (ad_account_meta_id, level, object_meta_id, since, until) do update set reach = excluded.reach, frequency_milli = excluded.frequency_milli, fetched_at = excluded.fetched_at`;
      }
    });
  }
}

/** Upsert one daily insights row (any level). Late attribution means recent days are written again. */
export async function storeInsightRow(tx: Db, brandId: string, adAccountId: string, currency: string, r: InsightRow, fetchedAt: Date) {
  await storeInsightRows(tx, brandId, adAccountId, currency, [r], fetchedAt);
}

/** The oldest day the dashboard keeps downloaded: 180 days back, never past the brand's retention. */
async function historyGoal(tx: Db, brandId: string, today: string): Promise<string> {
  const [b] = await tx<{ insights_retention_days: number }[]>`select insights_retention_days from brands where id = ${brandId}`;
  return addDays(today, -(Math.min(HISTORY_DAYS, b?.insights_retention_days ?? HISTORY_DAYS) - 1));
}

/** Queue the older-history import when a day inside the dashboard's 180 days is missing and no such job is waiting. */
async function queueHistory(tx: Db, brandId: string, adAccountId: string, tenantId: string, currency: string, today: string): Promise<boolean> {
  const goal = await historyGoal(tx, brandId, today);
  const report = dailyReport(currency);
  let missing = false;
  for (const level of LEVELS) {
    if ((await missingDates(tx, { brandId, adAccountId, level, report }, goal, addDays(today, -(REFETCH_DAYS + 1)))).length) { missing = true; break; }
  }
  if (!missing) return false;
  const [busy] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where kind = 'insights_history' and status in ('queued','running')
    and brand_id = ${brandId} and payload->>'adAccountId' = ${adAccountId}`;
  if (busy.n > 0) return false;
  const run = randomUUID();
  // priority 95: behind every refresh, structure read, write and critical operation in the same lane
  await enqueue(tx, { kind: "insights_history", lane: laneForAccount(adAccountId), brandId, tenantId, priority: 95, payload: { brandId, adAccountId, run, step: 0 }, idempotencyKey: `inshist:${brandId}:${adAccountId}:${run}:0` });
  return true;
}

/**
 * One batch of older history: for each level, the newest 30 missing days inside the dashboard's 180 days. Only days the
 * shared coverage record lacks are asked of Meta, so days the Creative Library already stored at ad level are reused, and
 * a day with no activity is recorded as complete instead of being asked again. Queues itself until nothing is missing.
 */
export async function insightsHistoryChunk(brandId: string, adAccountId: string, run: string, step = 0, factory: AdapterFactory = defaultFactory): Promise<{ rows: number; fetched: number; complete: boolean; skipped?: string }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx || ctx.connectionStatus !== "active" || !ctx.currency) return { rows: 0, fetched: 0, complete: true, skipped: "the ad account is not connected" };
  const currency = ctx.currency;
  const { today, goal } = await withSystem(async (tx) => {
    const t = accountLocalDate(ctx.timezone, await appNow(tx));
    return { today: t, goal: await historyGoal(tx, brandId, t) };
  });
  const to = addDays(today, -(REFETCH_DAYS + 1)); // newer days belong to the refresh
  await markAttempt(brandId, adAccountId, "insights_history");
  let rows = 0;
  let fetched = 0;
  let held = false;
  let more = false;
  try {
    const adapter = await factory(ctx.connectionId, "read");
    for (const level of LEVELS) {
      const r = await fetchDaily({ brandId, adAccountId, currency, adapter, level, from: goal, to, limitDays: HISTORY_CHUNK_DAYS });
      rows += r.rows;
      fetched += r.fetched.length;
      if (r.held.length) held = true;
      if (r.remaining.length) more = true;
    }
  } catch (err) {
    await markError(brandId, adAccountId, "insights_history", err);
    throw err;
  }
  await recordHistorySince(brandId, adAccountId, currency);
  // days another import is reading are consumed from its result: look again shortly, without counting an attempt
  if (held) throw new LaneDeferred(laneForAccount(adAccountId), Date.now() + 60_000, "another import is reading the same days");
  if (more) {
    await withSystem((tx) => enqueue(tx, { kind: "insights_history", lane: laneForAccount(adAccountId), brandId, tenantId: ctx.tenantId, priority: 95,
      payload: { brandId, adAccountId, run, step: step + 1 }, idempotencyKey: `inshist:${brandId}:${adAccountId}:${run}:${step + 1}` }));
  } else {
    await markSuccess(brandId, adAccountId, "insights_history");
  }
  return { rows, fetched, complete: !more };
}

/**
 * Keep "history available since" for the screens: the first day from which every level is complete without a hole, up
 * to the newest complete day. Unchanged when no level has a complete day yet.
 */
async function recordHistorySince(brandId: string, adAccountId: string, currency: string) {
  await withSystem(async (tx) => {
    const report = dailyReport(currency);
    const starts: string[] = [];
    for (const level of LEVELS) {
      const since = await completeSince(tx, { brandId, adAccountId, level, report });
      if (!since) return;
      starts.push(since);
    }
    await tx`update sync_state set cursor = coalesce(cursor, '{}'::jsonb) || ${tx.json({ historySince: starts.sort().at(-1)! })}
      where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'insights'`;
  });
}

/**
 * The oldest day downloaded for every one of these ad accounts (the latest of their starts), or null if any has none.
 * Accounts synced before this was recorded fall back to their oldest stored day, which can only be later.
 */
export async function historyFrom(tx: Db, brandId: string, adAccountIds: string[]): Promise<string | null> {
  if (adAccountIds.length === 0) return null;
  const rows = await tx<{ ad_account_meta_id: string; history_since: string | null }[]>`
    select s.ad_account_meta_id, coalesce(s.cursor->>'historySince',
        (select min(date)::text from insights_daily d where d.brand_id = s.brand_id and d.ad_account_meta_id = s.ad_account_meta_id and d.level = 'account')) as history_since
    from sync_state s
    where s.brand_id = ${brandId} and s.kind = 'insights' and s.ad_account_meta_id = any(${adAccountIds}) and s.last_success_at is not null`;
  if (rows.length < new Set(adAccountIds).size || rows.some((r) => !r.history_since)) return null;
  return rows.map((r) => r.history_since!).sort().at(-1)!;
}

export async function markAttempt(brandId: string, adAccountId: string, kind: string) {
  await withSystem(async (tx) => {
    const now = await appNow(tx);
    await tx`insert into sync_state (brand_id, ad_account_meta_id, kind, last_attempt_at) values (${brandId}, ${adAccountId}, ${kind}, ${now})
      on conflict (brand_id, ad_account_meta_id, kind) do update set last_attempt_at = excluded.last_attempt_at`;
  });
}
export async function markSuccess(brandId: string, adAccountId: string, kind: string) {
  await withSystem(async (tx) => {
    await tx`update sync_state set last_success_at = ${await appNow(tx)}, last_error = null where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = ${kind}`;
    await resolveAlert(tx, brandId, `sync:${adAccountId}:${kind}`);
  });
}
export async function markError(brandId: string, adAccountId: string, kind: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  await withSystem(async (tx) => {
    await tx`update sync_state set last_error = ${msg} where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = ${kind}`;
    if (!(err instanceof LaneDeferred) && !(err instanceof MetaApiError && err.errorClass === "throttled")) {
      await raiseAlert(tx, { brandId, severity: "warning", kind: "sync_failed", title: `${kind} sync failing for ${adAccountId}`, body: `${msg}. The dashboard shows the last good data, marked stale.`, dedupeKey: `sync:${adAccountId}:${kind}`, adAccountMetaId: adAccountId, link: "/connections" });
    }
  });
}

export function isStale(lastSuccess: Date | null, maxAgeMinutes: number, now = new Date()): boolean {
  return !lastSuccess || now.getTime() - lastSuccess.getTime() > maxAgeMinutes * 60_000;
}

export type { Db };
