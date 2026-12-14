import { randomUUID } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import type { AssetKind, DiscoveredAsset, InsightRow, MetaAdapter, ObjectLevel } from "@/meta/types";
import { enqueue } from "@/jobs/queue";
import { LaneDeferred, laneForConnection } from "@/meta/lanes";
import { audit, raiseAlert, resolveAlert } from "./audit";
import { accountContext } from "./guards";
import { applySnapshot } from "./objects";
import { accountLocalDate, type AdapterFactory } from "./executor";

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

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
          // sales attribution (0019): the ad sets' audiences, dated. Off, not installed or failing: the sync is exactly as before
          if (level === "adset") {
            const { attributionOn } = await import("@/attribution/settings");
            const { recordAudience } = await import("@/attribution/history");
            const { savepoint } = await import("@/cycle/records");
            if (await attributionOn(tx, brandId))
              await savepoint(tx, async (sp) => {
                for (const s of page.items) await recordAudience(sp, brandId, adAccountId, s.metaId, s.targeting ?? null, s.updatedTime ?? null, now);
              }).catch((e) => log.warn("syncStructure: audience history not recorded", { brandId, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" }));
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

// ------------------------------------------------------------------------------- insights

/**
 * Pull daily insights for all levels. Recent days are always re-fetched because conversions
 * arrive late (attribution); older days stop changing after 28 days.
 */
export async function syncInsights(brandId: string, adAccountId: string, opts: { refetchDays?: number; backfillDays?: number; skipHistory?: boolean } = {}, factory: AdapterFactory = defaultFactory): Promise<{ rows: number }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx) throw new MetaApiError("permission", "Ad account is not mapped to this brand");
  if (!ctx.currency) throw new MetaApiError("invalid", "Account currency unknown; verify the account first");
  await markAttempt(brandId, adAccountId, "insights");
  const adapter = await factory(ctx.connectionId, "read");
  const today = accountLocalDate(ctx.timezone, await withSystem((tx) => appNow(tx))); // real time outside demo
  const [state] = await withSystem((tx) => tx<{ last_success_at: Date | null; history_since: string | null; oldest: string | null }[]>`
    select s.last_success_at, s.cursor->>'historySince' as history_since,
      (select min(date)::text from insights_daily d where d.brand_id = s.brand_id and d.ad_account_meta_id = s.ad_account_meta_id and d.level = 'account') as oldest
    from sync_state s where s.brand_id = ${brandId} and s.ad_account_meta_id = ${adAccountId} and s.kind = 'insights'`);
  const since = addDays(today, -(state?.last_success_at ? (opts.refetchDays ?? 7) : (opts.backfillDays ?? 30)));
  // Older days are added one chunk per run, so a long range fills in over a few hours without a burst of calls.
  // skipHistory (the cutoff's bounded sync): recent days only; the chunk waits for the next regular refresh, historySince unchanged
  const plan = opts.skipHistory ? { chunk: null, historySince: null } : historyPlan(today, since, state?.last_success_at ? (state.history_since ?? state.oldest ?? since) : null);
  let rows = 0;
  try {
    for (const [from, to] of [[since, today] as const, ...(plan.chunk ? [plan.chunk] : [])]) for (const level of ["account", "campaign", "adset", "ad"] as const) {
      const data = await adapter.getInsightsDaily(adAccountId, level, from, to);
      await withSystem(async (tx) => {
        const fetchedAt = await appNow(tx);
        for (const r of data) {
          if (r.currency && r.currency !== ctx.currency) throw new MetaApiError("invalid", `Insights currency ${r.currency} differs from account currency ${ctx.currency}`);
          await storeInsightRow(tx, brandId, adAccountId, ctx.currency!, r, fetchedAt);
          rows += 1;
        }
      });
    }
    // deduplicated reach for the standard windows, fetched per level (never summed)
    for (const [wSince, wUntil] of [[addDays(today, -6), today], [addDays(today, -29), today], [addDays(today, -13), addDays(today, -7)]] as const) {
      for (const level of ["account", "campaign", "ad"] as const) {
        const reach = await adapter.getWindowReach(adAccountId, level, wSince, wUntil);
        await withSystem(async (tx) => {
          const fetchedAt = await appNow(tx);
          for (const w of reach) {
            await tx`insert into insights_window (brand_id, ad_account_meta_id, level, object_meta_id, since, until, reach, frequency_milli, fetched_at)
              values (${brandId}, ${adAccountId}, ${level}, ${w.objectMetaId}, ${wSince}, ${wUntil}, ${w.reach}, ${w.frequencyMilli}, ${fetchedAt})
              on conflict (ad_account_meta_id, level, object_meta_id, since, until) do update set reach = excluded.reach, frequency_milli = excluded.frequency_milli, fetched_at = excluded.fetched_at`;
          }
        });
      }
    }
    await markSuccess(brandId, adAccountId, "insights");
    if (!opts.skipHistory) {
      await withSystem((tx) => tx`update sync_state set cursor = coalesce(cursor, '{}'::jsonb) || ${tx.json({ historySince: plan.historySince })}
        where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'insights'`);
    }
  } catch (err) {
    await markError(brandId, adAccountId, "insights", err);
    throw err;
  }
  return { rows };
}

/** Upsert one daily insights row (any level). Late attribution means recent days are written again. */
export async function storeInsightRow(tx: Db, brandId: string, adAccountId: string, currency: string, r: InsightRow, fetchedAt: Date) {
  await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, reach, outbound_clicks,
      link_clicks, clicks, landing_page_views, video_3s_plays, video_thruplays, video_p25, video_p50, video_p75, video_p95, video_p100, actions, action_values, unavailable, fetched_at)
    values (${brandId}, ${adAccountId}, ${r.level}, ${r.objectMetaId}, ${r.date}, ${currency}, ${r.spendMinor}, ${r.impressions}, ${r.reach}, ${r.outboundClicks},
      ${r.linkClicks}, ${r.clicks ?? null}, ${r.landingPageViews}, ${r.video3sPlays}, ${r.videoThruplays}, ${r.videoP25}, ${r.videoP50}, ${r.videoP75}, ${r.videoP95}, ${r.videoP100},
      ${tx.json(r.actions as never)}, ${tx.json(r.actionValuesMinor as never)}, ${r.unavailable}, ${fetchedAt})
    on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update set
      spend_minor = excluded.spend_minor, impressions = excluded.impressions, reach = excluded.reach, outbound_clicks = excluded.outbound_clicks,
      link_clicks = excluded.link_clicks, clicks = excluded.clicks, landing_page_views = excluded.landing_page_views, video_3s_plays = excluded.video_3s_plays,
      video_thruplays = excluded.video_thruplays, video_p25 = excluded.video_p25, video_p50 = excluded.video_p50, video_p75 = excluded.video_p75,
      video_p95 = excluded.video_p95, video_p100 = excluded.video_p100, actions = excluded.actions, action_values = excluded.action_values,
      unavailable = excluded.unavailable, fetched_at = excluded.fetched_at`;
}

/** How far back daily insights are kept downloaded: 3 months plus the 3 months before them, for comparisons. */
export const HISTORY_DAYS = 180;
/** Older days fetched per insights run (one run an hour), so history fills in gently. */
export const HISTORY_CHUNK_DAYS = 30;

/**
 * Which older days this run also fetches. `stored` is the oldest day already downloaded (null on the
 * first run, which only fetches the recent window). Returns the chunk to fetch, if any, and the oldest
 * day that will be stored once this run succeeds.
 */
export function historyPlan(today: string, since: string, stored: string | null): { chunk: readonly [string, string] | null; historySince: string } {
  const goal = addDays(today, -(HISTORY_DAYS - 1));
  const have = stored && stored < since ? stored : since;
  if (stored === null || have <= goal) return { chunk: null, historySince: have };
  const to = addDays(have, -1);
  const from = addDays(have, -HISTORY_CHUNK_DAYS) < goal ? goal : addDays(have, -HISTORY_CHUNK_DAYS);
  return { chunk: [from, to] as const, historySince: from };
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
