import { createHash } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { adapterForConnection } from "@/meta";
import { MetaApiError, PagingFault } from "@/meta/errors";
import { LaneDeferred, laneForConnection } from "@/meta/lanes";
import { backoffMs } from "@/meta/usage";
import type { HistoryPage, OrganicFormat, OrganicNumbers, OrganicPlatform, OrganicPost } from "@/meta/types";
import { enqueue } from "@/jobs/queue";
import type { AdapterFactory } from "@/domain/executor";
import { ensureAsset, isRefusal } from "@/library/sync";

/**
 * The organic inventory (brief step 7, decision 4): every published Page post and Instagram media of a brand's
 * sources, stored once per platform, owner and Meta's immutable source id. Two stories that show the same media
 * stay two rows. Captions, links and names are untrusted text: stored as data, never interpreted.
 */

/** What makes two stories look alike for reuse: CTA, link, format, media and the first 2,000 caption characters. */
export function organicFingerprint(p: Pick<OrganicPost, "ctaType" | "ctaLink" | "format" | "mediaRef" | "caption">): string {
  const parts = [p.ctaType ?? null, p.ctaLink ?? null, p.format, p.mediaRef ?? null, p.caption?.slice(0, 2000) ?? null];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The source row of one Page or Instagram account of a brand, created on first sight; its Page and connection are refreshed. */
export async function ensureOrganicSource(tx: Db, brandId: string, s: { platform: OrganicPlatform; ownerId: string; pageId: string | null; connectionId: string }): Promise<string> {
  const [row] = await tx<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id, page_meta_id, connection_id)
    values (${brandId}, ${s.platform}, ${s.ownerId}, ${s.pageId}, ${s.connectionId})
    on conflict (brand_id, platform, owner_meta_id) do update set page_meta_id = excluded.page_meta_id, connection_id = excluded.connection_id
    returning id`;
  return row.id;
}

/** The library's name for a story, as the library's Page posts listing derives it. */
function storyName(p: OrganicPost) {
  return p.caption ? p.caption.replace(/\s+/g, " ").slice(0, 80) : `Page post ${p.publishedAt?.toISOString().slice(0, 10) ?? p.sourceId}`;
}

/**
 * Store one page of a source's listing: insert new posts, refresh known ones, and mark each as seen now (a post seen
 * again is no longer deleted). A Facebook post is also the story's library row; its details are merged without nulls,
 * so this listing never erases what the library's Page posts listing stored, and eligibility and dark/hidden state stay the
 * library's Page posts listing's. An Instagram media gets no library row (it has no Facebook story id).
 */
export async function storeOrganicPosts(tx: Db, brandId: string, sourceRowId: string, items: OrganicPost[], seenAt: Date): Promise<{ inserted: number; updated: number }> {
  const [src] = await tx<{ platform: OrganicPlatform; owner_meta_id: string }[]>`select platform, owner_meta_id from organic_sources where id = ${sourceRowId} and brand_id = ${brandId}`;
  if (!src) throw new Error(`organic source ${sourceRowId} not found for this brand`);
  const stranger = items.find((p) => p.platform !== src.platform || p.ownerId !== src.owner_meta_id);
  if (stranger) throw new Error(`post ${stranger.sourceId} (${stranger.platform} ${stranger.ownerId}) does not belong to source ${src.platform} ${src.owner_meta_id}`);
  let inserted = 0;
  let updated = 0;
  for (const p of items) {
    let assetId: string | null = null;
    if (p.platform === "facebook") {
      // not `listed`: the library's Page posts listing owns the row's name and preview; this only names a row it creates and
      // fills a missing preview (Meta's own CDN URL, cached by library_thumbs like the library's Page posts listing's)
      assetId = await ensureAsset(tx, brandId, p.ownerId, "story", p.sourceId, {
        kind: "post", source: "page_post", name: storyName(p), thumbnailUrl: p.thumbnailUrl, createdAt: p.publishedAt,
      });
      const details = {
        permalink: p.permalink, page_id: p.ownerId, message: p.caption?.slice(0, 2000) ?? null,
        // the library's Page posts listing's vocabulary has no carousel: leave its value as it is
        media_type: p.format === "carousel" ? null : p.format, page_video_id: p.format === "video" ? p.mediaRef : null,
        cta_type: p.ctaType, cta_link: p.ctaLink,
      };
      // only keys the row does not have yet: the library's Page posts listing stays authoritative, so the two never flip-flop a value
      await tx`update library_assets set details = jsonb_strip_nulls(${tx.json(details as never)}::jsonb) || details, updated_at = now()
        where id = ${assetId} and brand_id = ${brandId}`;
    }
    const [r] = await tx<{ inserted: boolean; live: boolean }[]>`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, product_type, caption,
        permalink, thumbnail_url, media_ref, children, published_at, source_updated_at, is_published, cta_type, cta_link, eligible, ineligible_reason, fingerprint,
        asset_id, first_seen_at, last_seen_at)
      values (${brandId}, ${sourceRowId}, ${p.platform}, ${p.ownerId}, ${p.sourceId}, ${p.format}, ${p.productType}, ${p.caption},
        ${p.permalink}, ${p.thumbnailUrl}, ${p.mediaRef}, ${tx.json(p.children as never)}, ${p.publishedAt}, ${p.updatedAt}, ${p.isPublished}, ${p.ctaType}, ${p.ctaLink},
        ${p.eligibleForPromotion}, ${p.ineligibleReason}, ${organicFingerprint(p)}, ${assetId}, ${seenAt}, ${seenAt})
      on conflict (brand_id, platform, owner_meta_id, source_id) do update set
        source_row_id = excluded.source_row_id, format = excluded.format, product_type = excluded.product_type, caption = excluded.caption,
        permalink = excluded.permalink, thumbnail_url = excluded.thumbnail_url, media_ref = excluded.media_ref, children = excluded.children,
        published_at = excluded.published_at, source_updated_at = excluded.source_updated_at, is_published = excluded.is_published,
        cta_type = excluded.cta_type, cta_link = excluded.cta_link, eligible = excluded.eligible, ineligible_reason = excluded.ineligible_reason,
        fingerprint = excluded.fingerprint, asset_id = coalesce(excluded.asset_id, organic_posts.asset_id),
        last_seen_at = greatest(organic_posts.last_seen_at, excluded.last_seen_at),
        deleted_at = case when organic_posts.deleted_at is null or excluded.last_seen_at >= organic_posts.deleted_at then null else organic_posts.deleted_at end
      returning (xmax = 0) as inserted, deleted_at is null as live`;
    // a post Meta lists again is available again (only if this sync was what marked it unavailable)
    if (assetId && r.live) {
      await tx`update library_assets set availability = 'available', availability_detail = null, updated_at = now()
        where id = ${assetId} and brand_id = ${brandId} and availability = 'unavailable' and availability_detail = ${POST_GONE}`;
    }
    if (r.inserted) inserted += 1;
    else updated += 1;
  }
  return { inserted, updated };
}

const POST_GONE = "Meta no longer lists this post on the Page; its preview and details are kept";

/**
 * After a COMPLETE pass over a source (every page read without error): the source's posts that pass did not see
 * (last seen before it started) are gone on Meta. Their rows stay. A Facebook post's library row stays too, shown
 * as unavailable, unless the library's Page posts listing has listed it since the pass started (it is still on Meta then).
 */
export async function markOrganicDeleted(tx: Db, brandId: string, sourceRowId: string, runStartedAt: Date, now: Date): Promise<number> {
  const rows = await tx<{ id: string }[]>`update organic_posts set deleted_at = ${now}
    where brand_id = ${brandId} and source_row_id = ${sourceRowId} and last_seen_at < ${runStartedAt} and deleted_at is null
    returning id`;
  if (rows.length > 0) {
    // through the story key, so a row merged into another marks the row that is shown
    await tx`update library_assets a set availability = 'unavailable', availability_detail = ${POST_GONE}, updated_at = now()
      from organic_posts p join library_asset_keys k on k.brand_id = p.brand_id and k.ad_account_meta_id = p.owner_meta_id and k.key_kind = 'story' and k.meta_key = p.source_id
      where p.id = any(${rows.map((r) => r.id)}::uuid[]) and p.platform = 'facebook' and a.id = k.asset_id and a.brand_id = ${brandId}
        and a.availability = 'available' and (a.listed_at is null or a.listed_at < ${runStartedAt})`;
  }
  return rows.length;
}

/** A post's organic numbers as the adapter returned them: null stays null (never 0), with the unavailable figures named. */
export async function storeOrganicNumbers(tx: Db, brandId: string, postRowId: string, n: OrganicNumbers, fetchedAt: Date): Promise<void> {
  const rows = await tx`insert into organic_numbers (post_id, brand_id, reach, views, engagements, saves, shares, clicks, unavailable, fetched_at)
    select p.id, p.brand_id, ${n.reach}, ${n.views}, ${n.engagements}, ${n.saves}, ${n.shares}, ${n.clicks}, ${n.unavailable}::text[], ${fetchedAt}
    from organic_posts p where p.id = ${postRowId} and p.brand_id = ${brandId}
    on conflict (post_id) do update set reach = excluded.reach, views = excluded.views, engagements = excluded.engagements, saves = excluded.saves,
      shares = excluded.shares, clicks = excluded.clicks, unavailable = excluded.unavailable, fetched_at = excluded.fetched_at
    returning post_id`;
  if (rows.length === 0) throw new Error(`organic post ${postRowId} not found for this brand`);
}

// ------------------------------------------------------------------------------- the sync (inside the library refresh)

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);
/** Pages after the first queue just behind the ad library's own pages (55). */
const PAGE_PRIORITY = 60;
const DAY_MS = 86_400_000;
/** The oldest ranking age band: an incremental pass reads back to here, and only posts this young get numbers. */
export const ORGANIC_WINDOW_DAYS = 90;
/** A complete pass (every page, then the deletion sweep) runs at most this often per source. */
export const COMPLETE_PASS_EVERY_DAYS = 7;
/** Organic numbers: the newest posts of a source, read this many per job (one insights read each). */
const NUMBERS_MAX_POSTS = 200;
const NUMBERS_PER_JOB = 25;
const SAME_PAGE_TWICE = "Meta returned the same page twice; it continues at the next refresh";
const PAGING_FAULT = "Meta said there were more posts but gave no position to continue from; it continues at the next refresh";
/**
 * The end of a listing is never inferred from an empty answer. Rule: a COMPLETE pass that ends having read zero items
 * while the source still holds live posts is not a finish: it stays partial with this note and sweeps nothing.
 */
const EMPTY_READ = "Meta listed no posts although this source holds some; nothing was marked deleted, and it reads again at the next refresh";
/**
 * A complete pass never resumes from a bad position forever: it starts again from the first page, with a new start
 * time (so its sweep's "seen in this pass" boundary is fresh), when Meta rejects the stored cursor as invalid, when
 * the same cursor comes back twice running, or when the interrupted pass started 7 days ago or more. The abandoned
 * pass sweeps nothing. A pass restarts at most once per refresh (a cursor Meta gave moments ago that fails again waits).
 */
const RESTART_REJECTED = "Meta rejected the saved position in the listing, so the import started again from the first page";
const RESTART_REPEATED = "Meta returned the same page twice running, so the import started again from the first page";
const RESTART_OLD = "The interrupted import was more than 7 days old, so it started again from the first page";
/** Fixed notes about a pass that did not finish cleanly: the screen shows them with a partial source (never Meta's raw text). */
const PASS_NOTES = new Set([SAME_PAGE_TWICE, PAGING_FAULT, EMPTY_READ, RESTART_REJECTED, RESTART_REPEATED, RESTART_OLD]);
const NOT_LINKED = "This Instagram account is not linked to a Facebook Page the brand can read; link it to a Page in Meta to import its media";
const INACTIVE = "The Meta connection for this source is not active; reconnect Meta";

/**
 * The permission each platform's organic numbers (insights) need, in one place. UNVERIFIED against Meta
 * (docs/meta-capabilities.md section 9). The OAuth scope set `organic` in src/server/meta-oauth.ts asks for the same two.
 */
export const NUMBERS_PERMISSION: Record<OrganicPlatform, string> = { facebook: "read_insights", instagram: "instagram_manage_insights" };
/** The permission a listing needs, named when Meta's refusal names none (the read scope set asks for both). */
const POSTS_PERMISSION: Record<OrganicPlatform, string> = { facebook: "pages_read_engagement", instagram: "instagram_basic" };

export type OrganicPassMode = "complete" | "incremental";

export interface OrganicPayload {
  brandId: string;
  sourceRowId: string;
  step: "posts" | "numbers";
  cursor: string | null;
  run: string;
  startedAt: string;
  /** complete: every page, then the deletion sweep. incremental: the newest pages back to 90 days, never a sweep. */
  mode?: OrganicPassMode;
  /** Numbers step: posts this refresh skipped (Meta no longer returns them), so a later job of the step does not ask again. */
  skip?: string[];
  /** A pass this refresh started again from the first page: its jobs are keyed apart from the abandoned pass's. */
  restarted?: boolean;
}

interface Checkpoint {
  run?: string;
  /** When this pass started (a resumed complete pass keeps its first start, so its sweep covers every page). */
  startedAt?: string;
  /** When this refresh started: numbers fetched since then are not read again in it. */
  runAt?: string;
  mode?: OrganicPassMode;
  pages?: number;
  items?: number;
  /** Reads in a row of this pass that came back with the cursor they asked for. */
  stuck?: number;
  /** Why this pass started again from the first page (kept until it finishes, for the screen). */
  restarted?: string;
  /** The refresh that restarted it: at most one restart per refresh. */
  restartedRun?: string;
}

const jobKey = (p: Pick<OrganicPayload, "brandId" | "sourceRowId" | "run" | "step" | "cursor" | "restarted">) =>
  `organic:${p.brandId}:${p.sourceRowId}:${p.run}:${p.step}:${p.cursor ?? "start"}${p.restarted ? ":restarted" : ""}`;

/**
 * Called by the library refresh (no second scheduler): one source per granted Page and per granted Instagram account
 * (read through its linked Page), each on an active connection, and one `organic_sync` job per source.
 * - A source that never finished a complete pass, or whose last one is 7 days old, gets a COMPLETE pass. A complete
 *   pass left `partial` resumes from its stored cursor and keeps its start time, so its sweep still covers the pages
 *   read before the interruption, unless it started 7 days ago or more: then it starts again from the first page.
 * - Otherwise the pass is INCREMENTAL: the newest pages back to 90 days, no sweep, and it never leaves the source
 *   `partial` (an incremental pass's position is never stored, so a later complete pass starts from the first page).
 * An Instagram account with no linked Page is `not_linked`; a source whose connection is no longer active is `revoked`.
 */
export async function startOrganicSync(tx: Db, brandId: string, run: string, startedAt: Date, priority: number): Promise<{ sources: number }> {
  const grants = await tx<{ kind: string; meta_id: string; parent_meta_id: string | null; connection_id: string; status: string; tenant_id: string }[]>`
    select ag.kind, ag.meta_id, ma.parent_meta_id, ma.connection_id, mc.status, b.tenant_id from asset_grants ag
    join brands b on b.id = ag.brand_id join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
    where ag.brand_id = ${brandId} and ag.kind in ('page', 'ig_account', 'instagram')
    order by ag.kind, ag.meta_id`;
  const platformOf = (kind: string): OrganicPlatform => (kind === "page" ? "facebook" : "instagram");
  const activeOwners = new Set(grants.filter((g) => g.status === "active").map((g) => `${platformOf(g.kind)}:${g.meta_id}`));
  let sources = 0;
  for (const g of grants) {
    const platform = platformOf(g.kind);
    if (g.status !== "active") {
      // lost access is a state of the source (what was imported, its completeness and cursor are kept), never `ok`
      if (!activeOwners.has(`${platform}:${g.meta_id}`)) {
        await tx`update organic_sources set access = 'revoked', last_error = ${INACTIVE}, last_attempt_at = ${startedAt}
          where brand_id = ${brandId} and platform = ${platform} and owner_meta_id = ${g.meta_id}`;
      }
      continue;
    }
    const pageId = platform === "facebook" ? g.meta_id : g.parent_meta_id;
    const id = await ensureOrganicSource(tx, brandId, { platform, ownerId: g.meta_id, pageId, connectionId: g.connection_id });
    sources += 1;
    if (!pageId) {
      await tx`update organic_sources set access = 'not_linked', last_error = ${NOT_LINKED}, last_attempt_at = ${startedAt} where id = ${id}`;
      continue;
    }
    const [s] = await tx<{ completeness: string; cursor: string | null; checkpoint: Checkpoint; last_complete_at: Date | null }[]>`
      select completeness, cursor, checkpoint, last_complete_at from organic_sources where id = ${id} for update`;
    const unfinished = s.completeness === "partial" && !!s.checkpoint.startedAt && (s.checkpoint.mode ?? "complete") === "complete";
    const tooOld = unfinished && startedAt.getTime() - new Date(s.checkpoint.startedAt!).getTime() >= COMPLETE_PASS_EVERY_DAYS * DAY_MS;
    const resume = unfinished && !tooOld;
    const completeDue = !s.last_complete_at || startedAt.getTime() - s.last_complete_at.getTime() >= COMPLETE_PASS_EVERY_DAYS * DAY_MS;
    const mode: OrganicPassMode = unfinished || completeDue ? "complete" : "incremental";
    const runAt = startedAt.toISOString();
    const checkpoint: Checkpoint = resume
      ? { run, mode, runAt, startedAt: s.checkpoint.startedAt, pages: s.checkpoint.pages ?? 0, items: s.checkpoint.items ?? 0,
          stuck: s.checkpoint.stuck ?? 0, ...(s.checkpoint.restarted ? { restarted: s.checkpoint.restarted } : {}) }
      : { run, mode, runAt, startedAt: runAt, pages: 0, items: 0, ...(tooOld ? { restarted: RESTART_OLD } : {}) };
    const cursor = resume ? s.cursor : null;
    await tx`update organic_sources set cursor = ${cursor}, checkpoint = ${tx.json(checkpoint as never)} where id = ${id}`;
    // the old pass is abandoned (it sweeps nothing); the source says so until the new one finishes
    if (tooOld) await tx`update organic_sources set last_error = ${RESTART_OLD} where id = ${id}`;
    const payload: OrganicPayload = { brandId, sourceRowId: id, step: "posts", cursor, run, startedAt: checkpoint.startedAt!, mode };
    await enqueue(tx, { kind: "organic_sync", lane: laneForConnection(g.connection_id), brandId, tenantId: g.tenant_id, priority, payload: payload as never, idempotencyKey: jobKey(payload) });
  }
  return { sources };
}

/** The permission a refusal names (Meta says it in the message), or null. */
function permissionOf(err: MetaApiError): string | null {
  return /\b(pages_[a-z_]+|instagram_[a-z_]+|read_insights|business_management|ads_read)\b/.exec(err.message)?.[1] ?? null;
}

/** A refusal's state on the source: auth -> revoked, permission -> missing_permission, not_found -> unavailable, policy -> refused. */
const ACCESS_OF: Record<string, string> = { auth: "revoked", permission: "missing_permission", not_found: "unavailable", policy: "refused" };

/** How long a throttled or deferred read waits: the lane's own time, Meta's, or the backoff for this retry count. */
const retryWaitMs = (err: unknown, retryCount: number) => err instanceof LaneDeferred ? Math.max(0, err.untilMs - Date.now())
  : (err as MetaApiError).info.retryAfterMs ?? backoffMs(retryCount + 1, 30_000, 60 * 60_000);

const isRetry = (err: unknown) => err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"));

interface SourceForJob {
  platform: OrganicPlatform; owner_meta_id: string; page_meta_id: string | null; connection_id: string | null; checkpoint: Checkpoint;
  retry_count: number; conn_status: string | null; scopes: string[] | null; tenant_id: string;
}

/**
 * One page of one source per job, read only (`factory(connectionId, "read")`, under the same call guard and lane as
 * the library). After a stored page the next page is queued. Only the last page of a COMPLETE pass marks what the pass
 * did not see as deleted; an incremental pass stops once a page reaches posts older than 90 days and sweeps nothing.
 * A refusal (revoked token, missing permission, not found, policy) is recorded on the source and nothing is marked
 * deleted or queued; a throttled, deferred or transient error counts a retry and is rethrown for the queue's backoff.
 * Every update a job makes is guarded by its run: a job a newer refresh took over changes nothing on the source.
 */
export async function organicSyncPage(p: OrganicPayload, factory: AdapterFactory = defaultFactory): Promise<{ stored: number; next: string | null; note?: string }> {
  const [src] = await withSystem((tx) => tx<SourceForJob[]>`
    select s.platform, s.owner_meta_id, s.page_meta_id, s.connection_id, s.checkpoint, s.retry_count, mc.status as conn_status, mc.scopes, b.tenant_id
    from organic_sources s join brands b on b.id = s.brand_id left join meta_connections mc on mc.id = s.connection_id
    where s.id = ${p.sourceRowId} and s.brand_id = ${p.brandId}`);
  if (!src) return { stored: 0, next: null, note: "This source is no longer part of the brand" };
  // a later refresh took this source over (it resumes from the stored cursor itself)
  const superseded = { stored: 0, next: null, note: "A newer refresh is reading this source" };
  if (src.checkpoint.run !== p.run) return superseded;
  /** Updates the source only while this job's run still owns it. */
  const guarded = (set: Record<string, unknown>) =>
    withSystem((tx) => tx`update organic_sources set ${tx(set)} where id = ${p.sourceRowId} and checkpoint->>'run' = ${p.run}`);
  const attemptAt = await withSystem((tx) => appNow(tx));
  if (!src.page_meta_id) {
    await guarded({ last_error: NOT_LINKED, last_attempt_at: attemptAt });
    return { stored: 0, next: null, note: NOT_LINKED };
  }
  if (!src.connection_id || src.conn_status !== "active") {
    await guarded({ access: "revoked", last_error: INACTIVE, last_attempt_at: attemptAt });
    return { stored: 0, next: null, note: INACTIVE };
  }
  if (p.step === "numbers") return organicNumbers(p, src, factory, guarded);
  const mode: OrganicPassMode = p.mode ?? src.checkpoint.mode ?? "complete";
  await guarded({ last_attempt_at: attemptAt });
  /**
   * Starts this complete pass again from the first page, with a new start time, inside `tx` (which holds the source row
   * and has checked the run). Nothing of the abandoned pass is swept; the next job reads page one.
   */
  const restart = async (tx: Db, from: Checkpoint, reason: string, now: Date) => {
    const fresh: Checkpoint = { run: p.run, mode: "complete", runAt: from.runAt, startedAt: now.toISOString(), pages: 0, items: 0, stuck: 0, restarted: reason, restartedRun: p.run };
    await tx`update organic_sources set ${tx({ access: "ok", missing_permission: null, retry_count: 0, next_retry_at: null, completeness: "partial", cursor: null, last_error: reason,
      checkpoint: tx.json(fresh as never) })} where id = ${p.sourceRowId}`;
    const payload: OrganicPayload = { brandId: p.brandId, sourceRowId: p.sourceRowId, step: "posts", cursor: null, run: p.run, startedAt: fresh.startedAt!, mode: "complete", restarted: true };
    await enqueue(tx, { brandId: p.brandId, tenantId: src.tenant_id, lane: laneForConnection(src.connection_id!), kind: "organic_sync", priority: PAGE_PRIORITY, payload: payload as never, idempotencyKey: jobKey(payload) });
  };
  /** A restart is for a complete pass reading a stored position, once per refresh. */
  const canRestart = (c: Checkpoint) => mode === "complete" && p.cursor !== null && c.restartedRun !== p.run;
  let page: HistoryPage<OrganicPost>;
  /** A page that could not lead on: the cursor came back unchanged, or Meta gave a next page without a cursor. */
  let fault: string | null = null;
  try {
    const adapter = await factory(src.connection_id, "read");
    page = src.platform === "facebook"
      ? await adapter.listPublishedPosts(src.owner_meta_id, p.cursor)
      : await adapter.listInstagramMedia(src.owner_meta_id, src.page_meta_id, p.cursor);
  } catch (err) {
    if (err instanceof PagingFault) {
      // never the last page: nothing on it is stored, and the pass stops here as a paging fault (below)
      page = { items: [], nextCursor: null };
      fault = PAGING_FAULT;
    } else {
      const msg = (err as Error).message.slice(0, 400);
      if (err instanceof MetaApiError && err.errorClass === "invalid" && canRestart(src.checkpoint)) {
        // Meta rejects the stored position (expired or malformed cursor): reading it again can never succeed
        const restarted = await withSystem(async (tx) => {
          const [s] = await tx<{ checkpoint: Checkpoint }[]>`select checkpoint from organic_sources where id = ${p.sourceRowId} for update`;
          if (s.checkpoint.run !== p.run || !canRestart(s.checkpoint)) return false;
          await restart(tx, s.checkpoint, RESTART_REJECTED, await appNow(tx));
          return true;
        });
        if (restarted) return { stored: 0, next: null, note: RESTART_REJECTED };
      }
      if (isRefusal(err)) {
        const e = err as MetaApiError;
        // every stored post is kept: lost access is a state of the source, never an empty or deleted library
        const access = ACCESS_OF[e.errorClass];
        await guarded({ last_error: msg, ...(access ? { access } : {}), ...(access === "missing_permission" ? { missing_permission: permissionOf(e) ?? POSTS_PERMISSION[src.platform] } : {}) });
        return { stored: 0, next: null, note: msg };
      }
      if (isRetry(err)) {
        const now = await withSystem((tx) => appNow(tx));
        await guarded({ last_error: msg, retry_count: src.retry_count + 1, next_retry_at: new Date(now.getTime() + retryWaitMs(err, src.retry_count)) });
      } else {
        await guarded({ last_error: msg });
      }
      throw err; // the queue retries (or not) as for every read; pages already stored stay stored
    }
  }
  if (page.nextCursor !== null && page.nextCursor === p.cursor) fault = SAME_PAGE_TWICE;
  const next = fault ? null : page.nextCursor;
  let queued: string | null = null;
  const result = await withSystem(async (tx) => {
    const [s] = await tx<{ checkpoint: Checkpoint }[]>`select checkpoint from organic_sources where id = ${p.sourceRowId} for update`;
    if (s.checkpoint.run !== p.run) return null;
    const now = await appNow(tx);
    await storeOrganicPosts(tx, p.brandId, p.sourceRowId, page.items, now);
    const repeated = fault === SAME_PAGE_TWICE;
    if (mode === "complete" && repeated && (s.checkpoint.stuck ?? 0) + 1 >= 2 && canRestart(s.checkpoint)) {
      // the same cursor twice running: what this read listed is kept (stored above), and the pass starts again from page one
      await restart(tx, s.checkpoint, RESTART_REPEATED, now);
      fault = RESTART_REPEATED;
      return page.items.length;
    }
    const checkpoint: Checkpoint = { ...s.checkpoint, pages: (s.checkpoint.pages ?? 0) + 1, items: (s.checkpoint.items ?? 0) + page.items.length,
      stuck: repeated ? (s.checkpoint.stuck ?? 0) + 1 : 0 };
    const ok = { access: "ok", missing_permission: null, retry_count: 0, next_retry_at: null, checkpoint: tx.json(checkpoint as never) };
    const base = { brandId: p.brandId, tenantId: src.tenant_id, lane: laneForConnection(src.connection_id!) };
    const queueNext = (payload: OrganicPayload) => enqueue(tx, { ...base, kind: "organic_sync", priority: PAGE_PRIORITY, payload: payload as never, idempotencyKey: jobKey(payload) });
    const finish = async () => {
      // the numbers for the posts that can matter, then the previews of the library rows this pass touched (Facebook
      // posts only: Instagram media have no library row). Meta's CDN URLs are cached exactly as the library's Page posts listing's.
      await queueNext({ ...p, mode, step: "numbers", cursor: null });
      if (src.platform === "facebook" && (checkpoint.items ?? 0) > 0) {
        await enqueue(tx, { ...base, lane: "media", priority: 85, kind: "library_thumbs", payload: { brandId: p.brandId }, idempotencyKey: `libthumbs:${p.brandId}:${p.run}:organic:${p.sourceRowId}` });
      }
    };
    if (mode === "incremental") {
      // Meta lists newest first (UNVERIFIED): stop at a page whose every dated post is older than the window. One old
      // post on a page of recent ones (pinned, back-dated, or a different order) never stops the pass early.
      const cutoff = now.getTime() - ORGANIC_WINDOW_DAYS * DAY_MS;
      const dated = page.items.filter((i) => i.publishedAt);
      const allOld = dated.length > 0 && dated.every((i) => i.publishedAt!.getTime() < cutoff);
      if (fault) {
        // a paging fault is not a clean finish: what was read is kept, the fault is shown, no pass time is recorded
        await tx`update organic_sources set ${tx({ ...ok, last_error: fault })} where id = ${p.sourceRowId}`;
        await finish();
      } else if (next && !allOld) {
        // completeness and the stored cursor stay as the last complete pass left them: an incremental pass never resumes
        await tx`update organic_sources set ${tx({ ...ok, last_error: null })} where id = ${p.sourceRowId}`;
        await queueNext({ ...p, mode, step: "posts", cursor: next });
        queued = next;
      } else {
        await tx`update organic_sources set ${tx({ ...ok, last_error: null, last_success_at: now, last_incremental_at: now })} where id = ${p.sourceRowId}`;
        await finish();
      }
    } else if (fault) {
      // keep the cursor that was asked for: the next refresh resumes there and this pass's start time
      await tx`update organic_sources set ${tx({ ...ok, completeness: "partial", cursor: p.cursor, last_error: fault })} where id = ${p.sourceRowId}`;
    } else if (next) {
      await tx`update organic_sources set ${tx({ ...ok, completeness: "partial", cursor: next, last_error: null })} where id = ${p.sourceRowId}`;
      await queueNext({ ...p, mode, step: "posts", cursor: next });
      queued = next;
    } else if ((checkpoint.items ?? 0) === 0 && (await tx<{ held: number }[]>`
        select count(*)::int as held from organic_posts where source_row_id = ${p.sourceRowId} and deleted_at is null`)[0].held > 0) {
      // an empty answer for a source that holds posts looks like an empty Page but is an incomplete read: no sweep
      await tx`update organic_sources set ${tx({ ...ok, completeness: "partial", cursor: null, last_error: EMPTY_READ })} where id = ${p.sourceRowId}`;
      fault = EMPTY_READ;
    } else {
      await tx`update organic_sources set ${tx({ ...ok, completeness: "complete", cursor: null, last_error: null, last_success_at: now, last_complete_at: now })} where id = ${p.sourceRowId}`;
      await markOrganicDeleted(tx, p.brandId, p.sourceRowId, new Date(checkpoint.startedAt ?? p.startedAt), now);
      await finish();
    }
    return page.items.length;
  });
  if (result === null) return superseded;
  return { stored: result, next: queued, note: fault ?? undefined };
}

/**
 * The numbers step of a source, after its posts pass: insights for the newest 200 posts that are not deleted and no
 * older than 90 days, 25 per job, each at most once per refresh. Posts never read (or read longest ago) come first,
 * then the newest, so a refresh stopped by a throttle is continued by the next one instead of restarting at the top.
 * Without the permission no call is made and the source says which one is missing; a permission refused by Meta
 * sets the same state and keeps the numbers already stored. A throttle or a lane that says wait stops the step
 * cleanly: what was read is stored, nothing is stored for a figure not read, and the next refresh reads again.
 * Numbers are data, never a verdict. `cursor` counts the posts this refresh has handled so far.
 */
async function organicNumbers(p: OrganicPayload, src: SourceForJob, factory: AdapterFactory, guarded: (set: Record<string, unknown>) => Promise<unknown>) {
  const permission = NUMBERS_PERMISSION[src.platform];
  if (!(src.scopes ?? []).includes(permission)) {
    await guarded({ numbers_access: "missing_permission", numbers_missing_permission: permission });
    return { stored: 0, next: null, note: `Organic numbers need the ${permission} permission` };
  }
  const done = Math.max(0, Number(p.cursor ?? 0) || 0);
  const skip = p.skip ?? [];
  const runAt = new Date(src.checkpoint.runAt ?? p.startedAt);
  const batch = await withSystem(async (tx) => {
    const cutoff = new Date((await appNow(tx)).getTime() - ORGANIC_WINDOW_DAYS * DAY_MS);
    return tx<{ id: string; source_id: string; format: OrganicFormat }[]>`
      with recent as (
        select p.id from organic_posts p
        where p.brand_id = ${p.brandId} and p.source_row_id = ${p.sourceRowId} and p.deleted_at is null and p.published_at >= ${cutoff}
        order by p.published_at desc, p.id limit ${NUMBERS_MAX_POSTS})
      select p.id, p.source_id, p.format from recent r join organic_posts p on p.id = r.id left join organic_numbers n on n.post_id = p.id
      where (n.fetched_at is null or n.fetched_at < ${runAt}) and not (p.id = any(${skip}::uuid[]))
      order by n.fetched_at asc nulls first, p.published_at desc, p.id limit ${NUMBERS_PER_JOB}`;
  });
  /** The scope check passed and Meta did not refuse the permission: a stale "missing permission" goes. */
  const settle = (read: number) => withSystem((tx) => tx`update organic_sources set
      numbers_access = case when ${read > 0} then 'ok' when numbers_access = 'missing_permission' then 'unknown' else numbers_access end,
      numbers_missing_permission = null,
      retry_count = case when ${read > 0} then 0 else retry_count end,
      next_retry_at = case when ${read > 0} then null else next_retry_at end,
      last_error = case when ${read > 0} and last_error like 'Organic numbers %' then null else last_error end
    where id = ${p.sourceRowId} and checkpoint->>'run' = ${p.run}`);
  let read = 0;
  const skipped: string[] = [];
  try {
    const adapter = await factory(src.connection_id!, "read");
    for (const row of batch) {
      let n: OrganicNumbers;
      try {
        n = await adapter.getOrganicNumbers(src.platform, src.owner_meta_id, src.page_meta_id!, row.source_id, row.format);
      } catch (err) {
        // one post Meta no longer returns: skip it (only a complete pass decides what is deleted)
        if (err instanceof MetaApiError && (err.errorClass === "not_found" || err.errorClass === "invalid")) {
          skipped.push(row.id);
          continue;
        }
        throw err;
      }
      const stored = await withSystem(async (tx) => {
        const [s] = await tx<{ run: string | null }[]>`select checkpoint->>'run' as run from organic_sources where id = ${p.sourceRowId} for update`;
        if (s?.run !== p.run) return false;
        await storeOrganicNumbers(tx, p.brandId, row.id, n, await appNow(tx));
        return true;
      });
      if (!stored) return { stored: read, next: null, note: "A newer refresh is reading this source" };
      read += 1;
    }
  } catch (err) {
    const msg = (err as Error).message.slice(0, 400);
    if (err instanceof MetaApiError && err.errorClass === "permission") {
      await guarded({ numbers_access: "missing_permission", numbers_missing_permission: permissionOf(err) ?? permission });
    } else {
      await settle(read);
      if (err instanceof MetaApiError && err.errorClass === "auth") {
        await guarded({ access: "revoked", last_error: msg });
      } else if (isRetry(err)) {
        const now = await withSystem((tx) => appNow(tx));
        const retries = read > 0 ? 0 : src.retry_count;
        await guarded({ retry_count: retries + 1, next_retry_at: new Date(now.getTime() + retryWaitMs(err, retries)), last_error: `Organic numbers paused: ${msg}; they continue at the next refresh` });
      } else {
        await guarded({ last_error: `Organic numbers stopped: ${msg}` });
      }
    }
    // stop cleanly: the numbers already stored stay, and the next refresh continues with the posts not read
    return { stored: read, next: null, note: msg };
  }
  await settle(read);
  if (batch.length < NUMBERS_PER_JOB) return { stored: read, next: null };
  const payload: OrganicPayload = { ...p, step: "numbers", cursor: String(done + batch.length), skip: [...skip, ...skipped] };
  await withSystem((tx) => enqueue(tx, { brandId: p.brandId, tenantId: src.tenant_id, lane: laneForConnection(src.connection_id!), kind: "organic_sync", priority: PAGE_PRIORITY, payload: payload as never, idempotencyKey: jobKey(payload) }));
  return { stored: read, next: payload.cursor };
}

// ------------------------------------------------------------------------------- source states (what the screens show)

export interface OrganicSourceState {
  platform: OrganicPlatform;
  ownerId: string;
  access: string;
  completeness: string;
  lastSuccessAt: Date | null;
  /** The last COMPLETE pass (every page, with the deletion sweep) and the last INCREMENTAL one (newest pages only). */
  lastCompleteAt: Date | null;
  lastIncrementalAt: Date | null;
  numbersAccess: string;
  posts: number;
  withNumbers: number;
  note: string | null;
}

/** A partial source's note: what it holds, and the fixed reason its pass did not finish cleanly, if there is one. */
function partialNote(posts: number, why: string | null): string {
  if (!why) return `Partly imported (${posts} so far); it continues at the next refresh.`;
  return `Partly imported (${posts} so far). ${why}${/next refresh$/.test(why) ? "" : "; it continues at the next refresh"}.`;
}

/** Each organic source of a brand, with what it holds and the first thing that is wrong with it (never "empty"). */
export async function organicSourceStates(tx: Db, brandId: string): Promise<OrganicSourceState[]> {
  const rows = await tx<{ platform: OrganicPlatform; owner_meta_id: string; access: string; missing_permission: string | null; numbers_access: string; numbers_missing_permission: string | null;
    completeness: string; last_error: string | null; checkpoint: Checkpoint; last_success_at: Date | null; last_complete_at: Date | null; last_incremental_at: Date | null; posts: number; with_numbers: number }[]>`
    select s.platform, s.owner_meta_id, s.access, s.missing_permission, s.numbers_access, s.numbers_missing_permission, s.completeness, s.last_error, s.checkpoint,
      s.last_success_at, s.last_complete_at, s.last_incremental_at,
      (select count(*) from organic_posts p where p.source_row_id = s.id and p.deleted_at is null)::int as posts,
      (select count(*) from organic_posts p join organic_numbers n on n.post_id = p.id where p.source_row_id = s.id and p.deleted_at is null)::int as with_numbers
    from organic_sources s where s.brand_id = ${brandId} order by s.platform, s.owner_meta_id`;
  return rows.map((r) => {
    const note =
      r.access === "revoked" ? "Access was lost; reconnect Meta. What was imported is kept."
      : r.access === "missing_permission" ? `Posts need the ${r.missing_permission ?? POSTS_PERMISSION[r.platform]} permission. Reconnect Meta and allow it.`
      : r.access === "not_linked" ? "This Instagram account has no linked Page in this connection."
      : r.access === "unavailable" ? "Meta no longer returns this Page or account. What was imported is kept."
      : r.access === "refused" ? "Meta refused to list this source's posts. What was imported is kept."
      : r.completeness === "partial" ? partialNote(r.posts, r.last_error && PASS_NOTES.has(r.last_error) ? r.last_error : (r.checkpoint.restarted ?? null))
      : r.numbers_access === "missing_permission" ? `Organic numbers need the ${r.numbers_missing_permission ?? NUMBERS_PERMISSION[r.platform]} permission`
      : null;
    return {
      platform: r.platform, ownerId: r.owner_meta_id, access: r.access, completeness: r.completeness, lastSuccessAt: r.last_success_at,
      lastCompleteAt: r.last_complete_at, lastIncrementalAt: r.last_incremental_at, numbersAccess: r.numbers_access, posts: r.posts, withNumbers: r.with_numbers, note,
    };
  });
}
