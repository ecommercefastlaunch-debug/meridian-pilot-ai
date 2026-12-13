import { createHash } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred, laneForConnection } from "@/meta/lanes";
import { backoffMs } from "@/meta/usage";
import type { HistoryPage, OrganicNumbers, OrganicPlatform, OrganicPost } from "@/meta/types";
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

/** The library's name for a story, as the promotable listing derives it. */
function storyName(p: OrganicPost) {
  return p.caption ? p.caption.replace(/\s+/g, " ").slice(0, 80) : `Page post ${p.publishedAt?.toISOString().slice(0, 10) ?? p.sourceId}`;
}

/**
 * Store one page of a source's listing: insert new posts, refresh known ones, and mark each as seen now (a post seen
 * again is no longer deleted). A Facebook post is also the story's library row; its details are merged without nulls,
 * so this listing never erases what the promotable listing stored, and eligibility and dark/hidden state stay the
 * promotable listing's. An Instagram media gets no library row (it has no Facebook story id).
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
      // not `listed`: the promotable listing owns the row's name and preview; this only names a row it creates and
      // fills a missing preview (Meta's own CDN URL, cached by library_thumbs like the promotable listing's)
      assetId = await ensureAsset(tx, brandId, p.ownerId, "story", p.sourceId, {
        kind: "post", source: "page_post", name: storyName(p), thumbnailUrl: p.thumbnailUrl, createdAt: p.publishedAt,
      });
      const details = {
        permalink: p.permalink, page_id: p.ownerId, message: p.caption?.slice(0, 2000) ?? null,
        // the promotable listing's vocabulary has no carousel: leave its value as it is
        media_type: p.format === "carousel" ? null : p.format, page_video_id: p.format === "video" ? p.mediaRef : null,
        cta_type: p.ctaType, cta_link: p.ctaLink,
      };
      // only keys the row does not have yet: the promotable listing stays authoritative, so the two never flip-flop a value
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
 * as unavailable, unless the promotable listing has listed it since the pass started (it is still on Meta then).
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
const SAME_PAGE_TWICE = "Meta returned the same page twice; it continues at the next refresh";
const NOT_LINKED = "This Instagram account is not linked to a Facebook Page the brand can read; link it to a Page in Meta to import its media";

export interface OrganicPayload {
  brandId: string;
  sourceRowId: string;
  step: "posts" | "numbers";
  cursor: string | null;
  run: string;
  startedAt: string;
}

interface Checkpoint {
  run?: string;
  startedAt?: string;
  pages?: number;
  items?: number;
}

const jobKey = (p: Pick<OrganicPayload, "brandId" | "sourceRowId" | "run" | "step" | "cursor">) =>
  `organic:${p.brandId}:${p.sourceRowId}:${p.run}:${p.step}:${p.cursor ?? "start"}`;

/**
 * Called by the library refresh (no second scheduler): one source per granted Page and per granted Instagram account
 * (read through its linked Page), each on an active connection, and one `organic_sync` job per source. A source left
 * `partial` resumes from its stored cursor and keeps the pass's start time, so the deletion sweep at the end of that
 * pass still covers the pages read before the interruption. An Instagram account with no linked Page is `not_linked`.
 */
export async function startOrganicSync(tx: Db, brandId: string, run: string, startedAt: Date, priority: number): Promise<{ sources: number }> {
  const grants = await tx<{ kind: string; meta_id: string; parent_meta_id: string | null; connection_id: string; status: string; tenant_id: string }[]>`
    select ag.kind, ag.meta_id, ma.parent_meta_id, ma.connection_id, mc.status, b.tenant_id from asset_grants ag
    join brands b on b.id = ag.brand_id join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
    where ag.brand_id = ${brandId} and ag.kind in ('page', 'ig_account', 'instagram')
    order by ag.kind, ag.meta_id`;
  let sources = 0;
  for (const g of grants) {
    if (g.status !== "active") continue;
    const platform: OrganicPlatform = g.kind === "page" ? "facebook" : "instagram";
    const pageId = platform === "facebook" ? g.meta_id : g.parent_meta_id;
    const id = await ensureOrganicSource(tx, brandId, { platform, ownerId: g.meta_id, pageId, connectionId: g.connection_id });
    sources += 1;
    if (!pageId) {
      await tx`update organic_sources set access = 'not_linked', last_error = ${NOT_LINKED}, last_attempt_at = ${startedAt} where id = ${id}`;
      continue;
    }
    const [s] = await tx<{ completeness: string; cursor: string | null; checkpoint: Checkpoint }[]>`select completeness, cursor, checkpoint from organic_sources where id = ${id} for update`;
    const resume = s.completeness === "partial" && !!s.checkpoint.startedAt;
    const checkpoint: Checkpoint = resume
      ? { run, startedAt: s.checkpoint.startedAt, pages: s.checkpoint.pages ?? 0, items: s.checkpoint.items ?? 0 }
      : { run, startedAt: startedAt.toISOString(), pages: 0, items: 0 };
    const cursor = resume ? s.cursor : null;
    await tx`update organic_sources set cursor = ${cursor}, checkpoint = ${tx.json(checkpoint as never)} where id = ${id}`;
    const payload: OrganicPayload = { brandId, sourceRowId: id, step: "posts", cursor, run, startedAt: checkpoint.startedAt! };
    await enqueue(tx, { kind: "organic_sync", lane: laneForConnection(g.connection_id), brandId, tenantId: g.tenant_id, priority, payload: payload as never, idempotencyKey: jobKey(payload) });
  }
  return { sources };
}

/** The permission a refusal names (Meta says it in the message), or null. */
function permissionOf(err: MetaApiError): string | null {
  return /\b(pages_[a-z_]+|instagram_[a-z_]+|read_insights|business_management|ads_read)\b/.exec(err.message)?.[1] ?? null;
}

/**
 * One page of one source per job, read only (`factory(connectionId, "read")`, under the same call guard and lane as
 * the library). After a stored page the cursor and checkpoint are saved and the next page is queued. Only the last
 * page of a pass marks what the pass did not see as deleted. A refusal (revoked token, missing permission, not found,
 * policy) is recorded on the source and nothing is marked deleted or queued; a throttled, deferred or transient error
 * counts a retry and is rethrown for the queue's backoff.
 */
export async function organicSyncPage(p: OrganicPayload, factory: AdapterFactory = defaultFactory): Promise<{ stored: number; next: string | null; note?: string }> {
  const [src] = await withSystem((tx) => tx<{ platform: OrganicPlatform; owner_meta_id: string; page_meta_id: string | null; connection_id: string | null; checkpoint: Checkpoint; retry_count: number; conn_status: string | null; tenant_id: string }[]>`
    select s.platform, s.owner_meta_id, s.page_meta_id, s.connection_id, s.checkpoint, s.retry_count, mc.status as conn_status, b.tenant_id
    from organic_sources s join brands b on b.id = s.brand_id left join meta_connections mc on mc.id = s.connection_id
    where s.id = ${p.sourceRowId} and s.brand_id = ${p.brandId}`);
  if (!src) return { stored: 0, next: null, note: "This source is no longer part of the brand" };
  // a later refresh took this source over (it resumes from the stored cursor itself)
  if (src.checkpoint.run !== p.run) return { stored: 0, next: null, note: "A newer refresh is reading this source" };
  if (p.step === "numbers") return { stored: 0, next: null, note: "Organic numbers are not read yet" };
  const fail = (note: string) => withSystem((tx) => tx`update organic_sources set last_error = ${note}, last_attempt_at = now() where id = ${p.sourceRowId}`);
  if (!src.page_meta_id) {
    await fail(NOT_LINKED);
    return { stored: 0, next: null, note: NOT_LINKED };
  }
  if (!src.connection_id || src.conn_status !== "active") {
    const note = "The Meta connection for this source is not active; reconnect Meta";
    await fail(note);
    return { stored: 0, next: null, note };
  }
  await withSystem((tx) => tx`update organic_sources set last_attempt_at = now() where id = ${p.sourceRowId}`);
  let page: HistoryPage<OrganicPost>;
  try {
    const adapter = await factory(src.connection_id, "read");
    page = src.platform === "facebook"
      ? await adapter.listPublishedPosts(src.owner_meta_id, p.cursor)
      : await adapter.listInstagramMedia(src.owner_meta_id, src.page_meta_id, p.cursor);
  } catch (err) {
    const msg = (err as Error).message.slice(0, 400);
    if (isRefusal(err)) {
      const e = err as MetaApiError;
      // every stored post is kept: missing access is a state of the source, never an empty or deleted library
      await withSystem((tx) => tx`update organic_sources set last_error = ${msg},
          access = case ${e.errorClass}::text when 'auth' then 'revoked' when 'permission' then 'missing_permission' else access end,
          missing_permission = case when ${e.errorClass}::text = 'permission' then ${permissionOf(e)} else missing_permission end
        where id = ${p.sourceRowId}`);
      return { stored: 0, next: null, note: msg };
    }
    const retry = err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"));
    if (retry) {
      const wait = err instanceof LaneDeferred ? Math.max(0, err.untilMs - Date.now())
        : (err as MetaApiError).info.retryAfterMs ?? backoffMs(src.retry_count + 1, 30_000, 60 * 60_000);
      await withSystem((tx) => tx`update organic_sources set last_error = ${msg}, retry_count = retry_count + 1, next_retry_at = ${new Date(Date.now() + wait)} where id = ${p.sourceRowId}`);
    } else {
      await fail(msg);
    }
    throw err; // the queue retries (or not) as for every read; pages already stored stay stored
  }
  const repeated = page.nextCursor !== null && page.nextCursor === p.cursor;
  const next = repeated ? null : page.nextCursor;
  const stored = await withSystem(async (tx) => {
    const [s] = await tx<{ checkpoint: Checkpoint }[]>`select checkpoint from organic_sources where id = ${p.sourceRowId} for update`;
    if (s.checkpoint.run !== p.run) return null;
    const now = await appNow(tx);
    await storeOrganicPosts(tx, p.brandId, p.sourceRowId, page.items, now);
    const checkpoint: Checkpoint = { ...s.checkpoint, pages: (s.checkpoint.pages ?? 0) + 1, items: (s.checkpoint.items ?? 0) + page.items.length };
    const ok = { access: "ok", missing_permission: null, retry_count: 0, next_retry_at: null, checkpoint: tx.json(checkpoint as never) };
    const base = { brandId: p.brandId, tenantId: src.tenant_id, lane: laneForConnection(src.connection_id!) };
    if (repeated) {
      // keep the cursor that was asked for: the next refresh resumes there and this pass's start time
      await tx`update organic_sources set ${tx({ ...ok, completeness: "partial", cursor: p.cursor, last_error: SAME_PAGE_TWICE })} where id = ${p.sourceRowId}`;
    } else if (next) {
      await tx`update organic_sources set ${tx({ ...ok, completeness: "partial", cursor: next, last_error: null })} where id = ${p.sourceRowId}`;
      const payload: OrganicPayload = { ...p, step: "posts", cursor: next };
      await enqueue(tx, { ...base, kind: "organic_sync", priority: PAGE_PRIORITY, payload: payload as never, idempotencyKey: jobKey(payload) });
    } else {
      await tx`update organic_sources set ${tx({ ...ok, completeness: "complete", cursor: null, last_error: null, last_success_at: now })} where id = ${p.sourceRowId}`;
      await markOrganicDeleted(tx, p.brandId, p.sourceRowId, new Date(checkpoint.startedAt ?? p.startedAt), now);
      const payload: OrganicPayload = { ...p, step: "numbers", cursor: null };
      await enqueue(tx, { ...base, kind: "organic_sync", priority: PAGE_PRIORITY, payload: payload as never, idempotencyKey: jobKey(payload) });
    }
    return page.items.length;
  });
  if (stored === null) return { stored: 0, next: null, note: "A newer refresh is reading this source" };
  return { stored, next, note: repeated ? SAME_PAGE_TWICE : undefined };
}
