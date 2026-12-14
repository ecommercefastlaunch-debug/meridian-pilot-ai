import { randomUUID } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { adapterForConnection } from "@/meta";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred, laneForAccount, laneForConnection } from "@/meta/lanes";
import type { CreativeInfo, MediaImage, MediaVideo, MetaAdapter, MetaObjectSnapshot, PagePost } from "@/meta/types";
import { enqueue } from "@/jobs/queue";
import { audit } from "@/domain/audit";
import { accountContext } from "@/domain/guards";
import { applySnapshot } from "@/domain/objects";
import { accountLocalDate, type AdapterFactory } from "@/domain/executor";
import { markAttempt, markError, markSuccess, storeInsightRow } from "@/domain/sync";
import { startOrganicSync } from "@/library/organic";

/**
 * Creative library import from Meta (read only). Each page of each source is its own job carrying
 * Meta's cursor, so a crash or restart resumes from the last stored page, and every call goes through
 * the same call guard as the rest of the worker (hourly budgets, error brake, Meta's usage headers).
 *
 * Order per ad account: creatives, ads (every status), images, videos; then the account is finalised
 * (files Meta no longer lists, ads seen only in insights), older history is fetched window by window,
 * and thumbnails are cached. Page posts run per Page granted to the brand, and (without an account filter) the
 * organic inventory: published Page posts and Instagram media, each source page by page (src/library/organic.ts).
 */

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export const ACCOUNT_SOURCES = ["creatives", "ads", "images", "videos"] as const;
export type LibrarySource = (typeof ACCOUNT_SOURCES)[number] | "posts";
export const SOURCE_KIND: Record<LibrarySource, string> = {
  creatives: "library_creatives",
  ads: "library_ads",
  images: "library_images",
  videos: "library_videos",
  posts: "library_posts",
};
/** Meta keeps ad insights for 37 months. */
export const META_HISTORY_DAYS = 37 * 30;
export const HISTORY_WINDOW_DAYS = 30;

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ------------------------------------------------------------------------------- identity

type KeyKind = "video" | "image" | "story" | "group" | "missing";
interface AssetInit {
  kind: "video" | "image" | "post" | "group" | "unknown";
  source?: "meta" | "page_post";
  name: string;
  thumbnailUrl?: string | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  createdAt?: Date | null;
  availability?: "available" | "thumbnail_only" | "unavailable";
  availabilityDetail?: string | null;
  listed?: boolean;
}

/** Follow merges to the asset that is shown. */
async function liveAsset(tx: Db, id: string): Promise<string> {
  let cur = id;
  for (let i = 0; i < 10; i++) {
    const [a] = await tx<{ merged_into: string | null }[]>`select merged_into from library_assets where id = ${cur}`;
    if (!a?.merged_into) return cur;
    cur = a.merged_into;
  }
  return cur;
}

/**
 * The library row for a Meta key, created on first sight. Media listings (`listed`) also refresh the
 * file name, preview and size; creatives only fill what is still missing, because a creative's name is
 * not the file's name.
 */
export async function ensureAsset(tx: Db, brandId: string, keyAccount: string, keyKind: KeyKind, metaKey: string, init: AssetInit): Promise<string> {
  const [hit] = await tx<{ asset_id: string }[]>`select asset_id from library_asset_keys
    where brand_id = ${brandId} and ad_account_meta_id = ${keyAccount} and key_kind = ${keyKind} and meta_key = ${metaKey}`;
  if (hit) {
    const id = await liveAsset(tx, hit.asset_id);
    if (init.listed) {
      await tx`update library_assets set name = case when video_id is null then ${init.name} else name end,
          thumbnail_url = coalesce(${init.thumbnailUrl ?? null}, thumbnail_url),
          thumbnail_kind = case when thumbnail_kind in ('none','meta') and ${init.thumbnailUrl ?? null}::text is not null then 'meta' else thumbnail_kind end,
          width = coalesce(width, ${init.width ?? null}), height = coalesce(height, ${init.height ?? null}), duration_ms = coalesce(duration_ms, ${init.durationMs ?? null}),
          meta_created_at = coalesce(meta_created_at, ${init.createdAt ?? null}), listed_at = now(),
          availability = case when availability = 'unavailable' and ${init.availability ?? "available"} = 'available' then 'available' else availability end,
          updated_at = now()
        where id = ${id}`;
    } else if (init.thumbnailUrl) {
      await tx`update library_assets set thumbnail_url = coalesce(thumbnail_url, ${init.thumbnailUrl}),
          thumbnail_kind = case when thumbnail_kind = 'none' then 'meta' else thumbnail_kind end, updated_at = now() where id = ${id}`;
    }
    return id;
  }
  const story = keyKind === "story";
  const [a] = await tx<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id, page_meta_id, thumbnail_url, thumbnail_kind,
      width, height, duration_ms, meta_created_at, availability, availability_detail, listed_at)
    values (${brandId}, ${init.kind}, ${init.source ?? "meta"}, ${init.name.slice(0, 300) || "Untitled"}, ${story ? null : keyAccount}, ${story ? keyAccount : null},
      ${init.thumbnailUrl ?? null}, ${init.thumbnailUrl ? "meta" : "none"}, ${init.width ?? null}, ${init.height ?? null}, ${init.durationMs ?? null},
      ${init.createdAt ?? null}, ${init.availability ?? "available"}, ${init.availabilityDetail ?? null}, ${init.listed ? new Date() : null})
    returning id`;
  // two syncs can see the same key first at the same moment (a post and the creative that shows it): the second
  // waits for the first to commit, drops its own new row and uses the first one's
  const [won] = await tx<{ asset_id: string }[]>`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id)
    values (${brandId}, ${keyAccount}, ${keyKind}, ${metaKey}, ${a.id}) on conflict do nothing returning asset_id`;
  if (won) return a.id;
  await tx`delete from library_assets where id = ${a.id}`;
  return ensureAsset(tx, brandId, keyAccount, keyKind, metaKey, init);
}

/**
 * Fold `dropId` into `keepId`: keys, creatives, ads and downloads move; the dropped row stays only as a
 * pointer. Used for verified identical bytes, Ads Pilot's own uploads, and an owner's manual link.
 */
export async function mergeAssets(tx: Db, brandId: string, keepId: string, dropId: string, reason: string, actor = "system:library") {
  if (keepId === dropId) return;
  await tx`update library_asset_keys set asset_id = ${keepId} where asset_id = ${dropId}`;
  await tx`update library_creatives set asset_id = ${keepId} where asset_id = ${dropId}`;
  await tx`update library_ads set asset_id = ${keepId} where asset_id = ${dropId}`;
  await tx`delete from media_downloads d where d.asset_id = ${dropId} and exists (select 1 from media_downloads k where k.asset_id = ${keepId} and k.target = d.target)`;
  await tx`update media_downloads set asset_id = ${keepId} where asset_id = ${dropId}`;
  await tx`update library_assets k set
      thumbnail_url = coalesce(k.thumbnail_url, d.thumbnail_url), thumbnail_key = coalesce(k.thumbnail_key, d.thumbnail_key),
      thumbnail_kind = case when k.thumbnail_kind = 'none' then d.thumbnail_kind else k.thumbnail_kind end,
      content_sha256 = coalesce(k.content_sha256, d.content_sha256), width = coalesce(k.width, d.width), height = coalesce(k.height, d.height),
      duration_ms = coalesce(k.duration_ms, d.duration_ms), meta_created_at = least(k.meta_created_at, d.meta_created_at),
      availability = case when 'available' in (k.availability, d.availability) then 'available' when 'thumbnail_only' in (k.availability, d.availability) then 'thumbnail_only' else 'unavailable' end,
      details = k.details || jsonb_build_object('merged', coalesce(k.details->'merged', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', d.id, 'name', d.name, 'reason', ${reason}::text))),
      updated_at = now()
    from library_assets d where k.id = ${keepId} and d.id = ${dropId}`;
  await tx`update library_assets set merged_into = ${keepId}, updated_at = now() where id = ${dropId}`;
  await audit(tx, { brandId, actor, action: "library.merged", target: keepId, detail: { merged: dropId, reason } });
}

/** Rows with the same verified bytes become one: a local original wins, then the oldest. */
export async function mergeIdenticalBytes(tx: Db, brandId: string): Promise<number> {
  const groups = await tx<{ ids: string[] }[]>`
    select array_agg(id order by (video_id is null), created_at) as ids from library_assets
    where brand_id = ${brandId} and merged_into is null and content_sha256 is not null
    group by content_sha256 having count(*) > 1`;
  let n = 0;
  for (const g of groups) for (const drop of g.ids.slice(1)) {
    await mergeAssets(tx, brandId, g.ids[0], drop, "identical bytes (SHA-256)");
    n += 1;
  }
  return n;
}

/**
 * Every video Ads Pilot holds (uploads, Drive imports) is a library row of its own, and a Meta video
 * Ads Pilot uploaded from it is the same asset (recorded upload id), never a second row.
 */
export async function syncLocalAssets(tx: Db, brandId: string): Promise<{ added: number; linked: number }> {
  // one at a time per brand: imports finishing together would otherwise race on the same rows
  await tx`select pg_advisory_xact_lock(hashtext(${`library_local:${brandId}`}))`;
  const added = await tx`insert into library_assets (brand_id, kind, source, name, video_id, content_sha256, thumbnail_key, thumbnail_kind, width, height, duration_ms,
      meta_created_at, listed_at, availability, availability_detail)
    select v.brand_id, v.media_kind, case when v.source = 'drive' then 'drive' else 'upload' end, v.original_filename, v.id, v.content_hash, v.thumbnail_key,
      case when v.thumbnail_key is null then 'none' else 'local' end, v.width, v.height, v.duration_ms, v.created_at, now(),
      case when v.status = 'failed' then 'unavailable' else 'available' end, case when v.status = 'failed' then v.failure_reason end
    from videos v
    where v.brand_id = ${brandId} and v.status <> 'duplicate' and not exists (select 1 from library_assets a where a.video_id = v.id)
    on conflict do nothing
    returning id`;
  await tx`update library_assets a set content_sha256 = coalesce(a.content_sha256, v.content_hash), thumbnail_key = coalesce(v.thumbnail_key, a.thumbnail_key),
      thumbnail_kind = case when v.thumbnail_key is not null and a.thumbnail_kind in ('none','local') then 'local' else a.thumbnail_kind end,
      width = coalesce(v.width, a.width), height = coalesce(v.height, a.height), duration_ms = coalesce(v.duration_ms, a.duration_ms),
      availability = case when v.status = 'failed' then 'unavailable' else 'available' end, listed_at = now(), updated_at = now()
    from videos v where a.video_id = v.id and a.brand_id = ${brandId} and a.merged_into is null`;
  const uploads = await tx<{ asset_id: string; ad_account_meta_id: string; meta_video_id: string }[]>`
    select a.id as asset_id, u.ad_account_meta_id, u.meta_video_id from meta_video_uploads u
    join library_assets a on a.video_id = u.video_id and a.merged_into is null
    where u.brand_id = ${brandId} and u.meta_video_id is not null`;
  let linked = 0;
  for (const u of uploads) {
    const [k] = await tx<{ asset_id: string }[]>`select asset_id from library_asset_keys where brand_id = ${brandId} and ad_account_meta_id = ${u.ad_account_meta_id} and key_kind = 'video' and meta_key = ${u.meta_video_id}`;
    if (!k) {
      await tx`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${brandId}, ${u.ad_account_meta_id}, 'video', ${u.meta_video_id}, ${u.asset_id})`;
      linked += 1;
    } else {
      const live = await liveAsset(tx, k.asset_id);
      if (live !== u.asset_id) {
        await mergeAssets(tx, brandId, u.asset_id, live, "uploaded to Meta by Ads Pilot (recorded upload id)");
        linked += 1;
      }
    }
  }
  await mergeIdenticalBytes(tx, brandId);
  return { added: added.length, linked };
}

// ------------------------------------------------------------------------------- storing each source

export async function storeCreatives(tx: Db, brandId: string, account: string, items: CreativeInfo[]) {
  // sales attribution (0019) keeps each creative's url_tags for its read-only tag audit; without 0019 nothing changes here
  const keepTags = items.length > 0 && (await (await import("@/attribution/settings")).attributionInstalled(tx));
  for (const c of items) {
    let assetId: string;
    if (c.isMultiAsset) {
      assetId = await ensureAsset(tx, brandId, account, "group", c.metaId, { kind: "group", name: c.name || `Multi-asset ad ${c.metaId}`, thumbnailUrl: c.thumbnailUrl });
    } else if (c.media[0]) {
      const m = c.media[0];
      assetId = await ensureAsset(tx, brandId, account, m.kind, m.key, { kind: m.kind, name: c.name || `${m.kind === "video" ? "Video" : "Image"} ${m.key}`, thumbnailUrl: c.thumbnailUrl });
    } else if (c.effectiveObjectStoryId) {
      // the same Page key the post listing uses, so a post and the creative that shows it are one library row
      const page = c.storyPageId ?? c.effectiveObjectStoryId.split("_")[0];
      assetId = await ensureAsset(tx, brandId, page, "story", c.effectiveObjectStoryId, { kind: "post", source: "page_post", name: c.name || "Page post", thumbnailUrl: c.thumbnailUrl });
    } else {
      assetId = await ensureAsset(tx, brandId, account, "missing", `creative:${c.metaId}`, {
        kind: "unknown", name: c.name || `Creative ${c.metaId}`, thumbnailUrl: c.thumbnailUrl,
        availability: c.thumbnailUrl ? "thumbnail_only" : "unavailable", availabilityDetail: "Meta does not say which media this creative shows",
      });
    }
    await tx`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, primary_text, headline, description, cta_type, link_url,
        object_type, object_story_id, effective_object_story_id, meta_video_id, image_hash, thumbnail_url, is_multi_asset, child_keys, status, last_synced_at)
      values (${brandId}, ${account}, ${c.metaId}, ${assetId}, ${c.name}, ${c.primaryText}, ${c.headline}, ${c.description}, ${c.ctaType}, ${c.linkUrl},
        ${c.objectType}, ${c.objectStoryId}, ${c.effectiveObjectStoryId}, ${c.videoId}, ${c.imageHash}, ${c.thumbnailUrl}, ${c.isMultiAsset},
        ${tx.json(c.media as never)}, ${c.status}, now())
      on conflict (ad_account_meta_id, creative_meta_id) do update set asset_id = excluded.asset_id, name = excluded.name, primary_text = excluded.primary_text,
        headline = excluded.headline, description = excluded.description, cta_type = excluded.cta_type, link_url = excluded.link_url, object_type = excluded.object_type,
        object_story_id = excluded.object_story_id, effective_object_story_id = excluded.effective_object_story_id, meta_video_id = excluded.meta_video_id,
        image_hash = excluded.image_hash, thumbnail_url = coalesce(excluded.thumbnail_url, library_creatives.thumbnail_url), is_multi_asset = excluded.is_multi_asset,
        child_keys = excluded.child_keys, status = excluded.status, last_synced_at = now()`;
    // '' = read, no tags ("Not tracked"); NULL = not read (a row not re-read since 0019: "Cannot be checked here")
    if (keepTags) await tx`update library_creatives set url_tags = ${c.urlTags === undefined ? null : (c.urlTags ?? "")} where ad_account_meta_id = ${account} and creative_meta_id = ${c.metaId}`;
    // ads already stored for this creative follow it to its (possibly new) row
    await tx`update library_ads set asset_id = ${assetId} where ad_account_meta_id = ${account} and creative_meta_id = ${c.metaId} and asset_id <> ${assetId}`;
  }
}

/** Map one ad to its library row; an ad whose creative Meta no longer returns gets a placeholder row. */
export async function linkAd(tx: Db, brandId: string, account: string, adId: string, creativeId: string | null, adName: string, insightsOnly = false) {
  const [c] = creativeId ? await tx<{ asset_id: string | null }[]>`select asset_id from library_creatives where ad_account_meta_id = ${account} and creative_meta_id = ${creativeId}` : [];
  const assetId = c?.asset_id
    ? await liveAsset(tx, c.asset_id)
    : await ensureAsset(tx, brandId, account, "missing", creativeId ? `creative:${creativeId}` : `ad:${adId}`, {
        kind: "unknown",
        name: adName,
        availability: "unavailable",
        availabilityDetail: insightsOnly ? "Meta no longer lists this ad; only its results are kept" : "Meta no longer returns this ad's creative, so its media cannot be shown",
      });
  await tx`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id, creative_meta_id, insights_only)
    values (${brandId}, ${account}, ${adId}, ${assetId}, ${creativeId}, ${insightsOnly})
    on conflict (ad_account_meta_id, ad_meta_id) do update set asset_id = excluded.asset_id,
      creative_meta_id = coalesce(excluded.creative_meta_id, library_ads.creative_meta_id), insights_only = excluded.insights_only`;
}

export async function storeAds(tx: Db, brandId: string, account: string, items: MetaObjectSnapshot[], parents: MetaObjectSnapshot[] = []) {
  // campaigns first, then ad sets, so each row's parent exists when it is written
  for (const s of [...parents].sort((a, b) => (a.level === b.level ? 0 : a.level === "campaign" ? -1 : 1))) await applySnapshot(tx, brandId, s, { kind: "sync" });
  for (const s of items) {
    await applySnapshot(tx, brandId, s, { kind: "sync" });
    await linkAd(tx, brandId, account, s.metaId, s.creativeMetaId ?? null, s.name);
  }
}

export async function storeImages(tx: Db, brandId: string, account: string, items: MediaImage[]) {
  for (const i of items) {
    await ensureAsset(tx, brandId, account, "image", i.hash, {
      kind: "image", name: i.name, thumbnailUrl: i.url, width: i.originalWidth ?? i.width, height: i.originalHeight ?? i.height, createdAt: i.createdTime, listed: true,
    });
  }
}

export async function storeVideos(tx: Db, brandId: string, account: string, items: MediaVideo[]) {
  for (const v of items) {
    await ensureAsset(tx, brandId, account, "video", v.id, { kind: "video", name: v.title, thumbnailUrl: v.thumbnailUrl, durationMs: v.durationMs, createdAt: v.createdTime, listed: true });
  }
}

export async function storePosts(tx: Db, brandId: string, items: PagePost[]) {
  for (const p of items) {
    const name = p.message ? p.message.replace(/\s+/g, " ").slice(0, 80) : `Page post ${p.createdTime?.toISOString().slice(0, 10) ?? p.id}`;
    const id = await ensureAsset(tx, brandId, p.pageMetaId, "story", p.id, { kind: "post", source: "page_post", name, thumbnailUrl: p.pictureUrl, createdAt: p.createdTime, listed: true });
    await tx`update library_assets set details = details || ${tx.json({
      permalink: p.permalink, page_id: p.pageMetaId, media_type: p.mediaType, page_video_id: p.videoId, message: p.message?.slice(0, 2000) ?? null,
      is_published: p.isPublished ?? null, is_hidden: p.isHidden ?? null, eligible: p.eligibleForPromotion ?? null, promotable_id: p.promotableId ?? null,
      cta_type: p.ctaType ?? null, cta_link: p.ctaLink ?? null, dark: p.isPublished === false,
    } as never)} where id = ${id}`;
  }
}

/**
 * After a full pass over an account: files Meta no longer lists keep only their preview, and ads that
 * appear in insights but not in the ads list (deleted long ago) get a row of their own so their spend
 * is not lost from the totals.
 */
export async function finalizeAccount(tx: Db, brandId: string, account: string, runStartedAt: Date | null): Promise<{ notListed: number; insightsOnly: number; skipped?: string }> {
  // Only after a pass that read every source. A failed source (expired token, missing permission) must
  // not turn into "Meta no longer lists this" or into placeholder rows for ads whose creative was never read.
  const [ok] = await tx<{ full: number; ever: number }[]>`select
      count(*) filter (where kind in ('library_creatives','library_ads','library_images','library_videos') and last_success_at >= ${runStartedAt ?? new Date(0)})::int as full,
      count(*) filter (where kind = 'library_creatives' and last_success_at is not null)::int as ever
    from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${account}`;
  if (runStartedAt ? ok.full < 4 : ok.ever === 0) return { notListed: 0, insightsOnly: 0, skipped: "not every source was read in this run" };
  let notListed = 0;
  if (runStartedAt) {
    {
      const r = await tx`update library_assets a set
          availability = case when a.thumbnail_url is not null or a.thumbnail_key is not null then 'thumbnail_only' else 'unavailable' end,
          availability_detail = 'Meta no longer lists this file in the ad account''s media library; the preview and details are kept'
        where a.brand_id = ${brandId} and a.ad_account_meta_id = ${account} and a.merged_into is null and a.video_id is null and a.kind in ('video','image')
          and (a.listed_at is null or a.listed_at < ${runStartedAt}) and a.availability = 'available'
          and exists (select 1 from library_asset_keys k where k.asset_id = a.id and k.ad_account_meta_id = ${account} and k.key_kind in ('video','image'))
        returning a.id`;
      notListed = r.length;
    }
  }
  const missing = await tx<{ object_meta_id: string; name: string | null; creative_meta_id: string | null; listed: boolean }[]>`
    select d.object_meta_id, max(o.name) as name, max(o.creative_meta_id) as creative_meta_id, bool_or(o.id is not null) as listed
    from insights_daily d
    left join meta_objects o on o.ad_account_meta_id = d.ad_account_meta_id and o.level = 'ad' and o.meta_id = d.object_meta_id
    where d.brand_id = ${brandId} and d.ad_account_meta_id = ${account} and d.level = 'ad'
      and not exists (select 1 from library_ads la where la.ad_account_meta_id = d.ad_account_meta_id and la.ad_meta_id = d.object_meta_id)
    group by d.object_meta_id`;
  for (const m of missing) await linkAd(tx, brandId, account, m.object_meta_id, m.creative_meta_id, m.name ?? `Ad ${m.object_meta_id} (no longer listed by Meta)`, !m.listed);
  // ads the regular structure sync stored but the library has not linked yet
  const unlinked = await tx<{ meta_id: string; name: string; creative_meta_id: string | null }[]>`
    select o.meta_id, o.name, o.creative_meta_id from meta_objects o
    where o.brand_id = ${brandId} and o.ad_account_meta_id = ${account} and o.level = 'ad'
      and not exists (select 1 from library_ads la where la.ad_account_meta_id = o.ad_account_meta_id and la.ad_meta_id = o.meta_id)`;
  for (const u of unlinked) await linkAd(tx, brandId, account, u.meta_id, u.creative_meta_id, u.name);
  return { notListed, insightsOnly: missing.filter((m) => !m.listed).length };
}

// ------------------------------------------------------------------------------- coverage

export interface Coverage {
  run?: string;
  startedAt?: string;
  pages?: number;
  items?: number;
  /** rows Meta returned so far this run, and Meta's total for the list when it gave one */
  read?: number;
  total?: number | null;
  complete?: boolean;
  note?: string | null;
  /** A plain reason the owner can act on, recorded on a successful read (the Page posts' ads_posts refused for lack of permission). */
  attention?: string | null;
  /** library_history only */
  historySince?: string;
  floor?: string;
}

async function setCoverage(tx: Db, brandId: string, key: string, kind: string, patch: Coverage) {
  await tx`insert into sync_state (brand_id, ad_account_meta_id, kind, last_attempt_at, cursor) values (${brandId}, ${key}, ${kind}, now(), ${tx.json(patch as never)})
    on conflict (brand_id, ad_account_meta_id, kind) do update set cursor = coalesce(sync_state.cursor, '{}'::jsonb) || excluded.cursor`;
}

// ------------------------------------------------------------------------------- orchestration

export interface StartResult {
  status: "started" | "running";
  accounts: string[];
  pages: string[];
}

/**
 * Start a full import (or refresh) for a brand: every granted ad account whose Meta connection is
 * active, every granted Page, and the organic sources. At most one run per brand at a time.
 */
export async function startLibrarySync(tx: Db, brandId: string, opts: { reason: "manual" | "scheduled"; accounts?: string[] } = { reason: "manual" }): Promise<StartResult> {
  const [busy] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where brand_id = ${brandId} and kind in ('library_sync','library_history') and status in ('queued','running')`;
  if (busy.n > 0) return { status: "running", accounts: [], pages: [] };
  await syncLocalAssets(tx, brandId);
  const grants = await tx<{ kind: string; meta_id: string; tenant_id: string; connection_id: string; status: string }[]>`
    select ag.kind, ag.meta_id, b.tenant_id, ma.connection_id, mc.status from asset_grants ag
    join brands b on b.id = ag.brand_id join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
    where ag.brand_id = ${brandId} and ag.kind in ('ad_account','page')`;
  const run = randomUUID();
  const startedAt = (await appNow(tx)).toISOString();
  const priority = opts.reason === "manual" ? 55 : 90;
  const accounts: string[] = [];
  const pages: string[] = [];
  for (const g of grants) {
    if (g.status !== "active") continue;
    if (g.kind === "ad_account") {
      if (opts.accounts && !opts.accounts.includes(g.meta_id)) continue;
      accounts.push(g.meta_id);
      await setCoverage(tx, brandId, g.meta_id, SOURCE_KIND.creatives, { run, startedAt, pages: 0, items: 0, read: 0, total: null, complete: false, note: null });
      await enqueue(tx, { kind: "library_sync", lane: laneForAccount(g.meta_id), brandId, tenantId: g.tenant_id, priority, payload: { brandId, adAccountId: g.meta_id, source: "creatives", cursor: null, run, startedAt }, idempotencyKey: `library:${brandId}:${g.meta_id}:${run}:creatives:start` });
    } else if (!opts.accounts) {
      pages.push(g.meta_id);
      await setCoverage(tx, brandId, g.meta_id, SOURCE_KIND.posts, { run, startedAt, pages: 0, items: 0, read: 0, total: null, complete: false, note: null, attention: null });
      await enqueue(tx, { kind: "library_sync", lane: laneForConnection(g.connection_id), brandId, tenantId: g.tenant_id, priority: priority + 5, payload: { brandId, pageId: g.meta_id, connectionId: g.connection_id, source: "posts", cursor: null, run, startedAt }, idempotencyKey: `library:${brandId}:${g.meta_id}:${run}:posts:start` });
    }
  }
  const organic = opts.accounts ? 0 : (await startOrganicSync(tx, brandId, run, new Date(startedAt), priority)).sources;
  await audit(tx, { brandId, actor: "system:library", action: "library.sync_started", target: brandId, detail: { reason: opts.reason, accounts, pages, organic } });
  return { status: "started", accounts, pages };
}

export interface SyncPayload {
  brandId: string;
  adAccountId?: string;
  pageId?: string;
  connectionId?: string;
  source: LibrarySource;
  cursor: string | null;
  run: string;
  startedAt: string;
}

/** Refusals that will not change by asking again: record them, keep what was imported, go on. */
export const isRefusal = (err: unknown) => err instanceof MetaApiError && ["auth", "permission", "not_found", "policy"].includes(err.errorClass);

export async function librarySyncPage(p: SyncPayload, factory: AdapterFactory = defaultFactory): Promise<{ stored: number; next: string | null; note?: string }> {
  const key = p.source === "posts" ? p.pageId! : p.adAccountId!;
  const kind = SOURCE_KIND[p.source];
  let connectionId: string;
  let tenantId: string;
  if (p.source === "posts") {
    const [c] = await withSystem((tx) => tx<{ status: string; scopes: string[]; tenant_id: string }[]>`select status, scopes, tenant_id from meta_connections where id = ${p.connectionId!}`);
    if (!c || c.status !== "active") return finishWithNote(p, "The Meta connection for this Page is not active; reconnect Meta");
    if (!c.scopes.includes("pages_read_engagement"))
      return finishWithNote(p, "Page posts need Meta's pages_read_engagement permission. Reconnect Meta and allow reading the Page's posts to import them.");
    connectionId = p.connectionId!;
    tenantId = c.tenant_id;
  } else {
    const ctx = await withSystem((tx) => accountContext(tx, p.brandId, key));
    if (!ctx) return finishWithNote(p, "This ad account is no longer mapped to the brand; its imported data is kept but no longer refreshed");
    if (ctx.connectionStatus !== "active") return finishWithNote(p, "The Meta connection is not active; reconnect Meta to refresh this account");
    connectionId = ctx.connectionId;
    tenantId = ctx.tenantId;
  }
  await markAttempt(p.brandId, key, kind);
  const adapter: MetaAdapter = await factory(connectionId, "read");
  let stored = 0;
  let next: string | null = null;
  let note: string | null | undefined;
  let attention: string | null = null;
  let read = 0;
  let total: number | null = null;
  try {
    const run = async () => {
      switch (p.source) {
        case "creatives": {
          const r = await adapter.listCreatives(key, p.cursor);
          await withSystem((tx) => storeCreatives(tx, p.brandId, key, r.items));
          return { n: r.items.length, next: r.nextCursor, note: r.note, read: r.read ?? r.items.length, total: r.total ?? null };
        }
        case "ads": {
          const r = await adapter.listAdsHistory(key, p.cursor);
          await withSystem((tx) => storeAds(tx, p.brandId, key, r.items, r.parents));
          return { n: r.items.length, next: r.nextCursor, note: r.note, read: r.read ?? r.items.length, total: r.total ?? null };
        }
        case "images": {
          const r = await adapter.listAdImages(key, p.cursor);
          await withSystem((tx) => storeImages(tx, p.brandId, key, r.items));
          return { n: r.items.length, next: r.nextCursor, note: r.note, read: r.read ?? r.items.length, total: r.total ?? null };
        }
        case "videos": {
          const r = await adapter.listAdVideos(key, p.cursor);
          await withSystem((tx) => storeVideos(tx, p.brandId, key, r.items));
          return { n: r.items.length, next: r.nextCursor, note: r.note, read: r.read ?? r.items.length, total: r.total ?? null };
        }
        case "posts": {
          const r = await adapter.listPagePosts(key, p.cursor);
          await withSystem((tx) => storePosts(tx, p.brandId, r.items));
          return { n: r.items.length, next: r.nextCursor, note: r.note, read: r.read ?? r.items.length, total: r.total ?? null, attention: r.attention ?? null };
        }
      }
    };
    const r = await run();
    stored = r.n;
    next = r.next;
    note = r.note;
    attention = ("attention" in r ? r.attention : null) ?? null;
    read = r.read;
    total = r.total;
  } catch (err) {
    if (err instanceof LaneDeferred || !isRefusal(err)) {
      await markError(p.brandId, key, kind, err);
      throw err; // the queue retries with backoff; pages already stored stay stored
    }
    await withSystem((tx) => tx`update sync_state set last_error = ${(err as Error).message.slice(0, 400)} where brand_id = ${p.brandId} and ad_account_meta_id = ${key} and kind = ${kind}`);
    await advance(p, tenantId, null, true);
    return { stored: 0, next: null, note: (err as Error).message };
  }
  await withSystem(async (tx) => {
    await tx`update sync_state set cursor = coalesce(cursor, '{}'::jsonb) || jsonb_build_object(
        'pages', coalesce((cursor->>'pages')::int, 0) + 1, 'items', coalesce((cursor->>'items')::int, 0) + ${stored}::int, 'complete', ${next === null}::boolean,
        'read', coalesce((cursor->>'read')::int, 0) + ${read}::int)
        || case when ${total}::int is null then '{}'::jsonb else jsonb_build_object('total', ${total}::int) end
        || case when ${note ?? null}::text is null then '{}'::jsonb else jsonb_build_object('note', ${note ?? null}::text) end
        || case when ${attention}::text is null then '{}'::jsonb else jsonb_build_object('attention', ${attention}::text) end
      where brand_id = ${p.brandId} and ad_account_meta_id = ${key} and kind = ${kind}`;
  });
  if (next === null) await markSuccess(p.brandId, key, kind);
  await advance(p, tenantId, next, false);
  return { stored, next, note: note ?? undefined };
}

async function finishWithNote(p: SyncPayload, note: string) {
  const key = p.source === "posts" ? p.pageId! : p.adAccountId!;
  await withSystem((tx) => tx`insert into sync_state (brand_id, ad_account_meta_id, kind, last_attempt_at, last_error) values (${p.brandId}, ${key}, ${SOURCE_KIND[p.source]}, now(), ${note})
    on conflict (brand_id, ad_account_meta_id, kind) do update set last_attempt_at = now(), last_error = excluded.last_error`);
  return { stored: 0, next: null, note };
}

/** Queue the next page, or the next source, or the account's wrap-up. */
async function advance(p: SyncPayload, tenantId: string, next: string | null, failedSource: boolean) {
  await withSystem(async (tx) => {
    const key = p.source === "posts" ? p.pageId! : p.adAccountId!;
    const lane = p.source === "posts" ? laneForConnection(p.connectionId!) : laneForAccount(key);
    const base = { brandId: p.brandId, tenantId, lane, priority: 55 };
    if (next && !failedSource) {
      await enqueue(tx, { ...base, kind: "library_sync", payload: { ...p, cursor: next }, idempotencyKey: `library:${p.brandId}:${key}:${p.run}:${p.source}:${next}` });
      return;
    }
    if (p.source === "posts") return;
    const i = ACCOUNT_SOURCES.indexOf(p.source as (typeof ACCOUNT_SOURCES)[number]);
    if (i < ACCOUNT_SOURCES.length - 1) {
      const src = ACCOUNT_SOURCES[i + 1];
      await setCoverage(tx, p.brandId, key, SOURCE_KIND[src], { run: p.run, startedAt: p.startedAt, pages: 0, items: 0, read: 0, total: null, complete: false, note: null });
      await enqueue(tx, { ...base, kind: "library_sync", payload: { ...p, source: src, cursor: null }, idempotencyKey: `library:${p.brandId}:${key}:${p.run}:${src}:start` });
      return;
    }
    await finalizeAccount(tx, p.brandId, key, new Date(p.startedAt));
    await mergeIdenticalBytes(tx, p.brandId);
    await enqueue(tx, { ...base, priority: 95, kind: "library_history", payload: { brandId: p.brandId, adAccountId: key, run: p.run }, idempotencyKey: `libhist:${p.brandId}:${key}:${p.run}:start` });
    await enqueue(tx, { brandId: p.brandId, tenantId, lane: "media", priority: 85, kind: "library_thumbs", payload: { brandId: p.brandId }, idempotencyKey: `libthumbs:${p.brandId}:${p.run}:${key}` });
  });
}

// ------------------------------------------------------------------------------- older history

/**
 * One 30-day window of ad-level results, going back from the oldest day already stored to the
 * earliest ad in the account, Meta's 37 months, or the brand's retention, whichever is latest.
 */
export async function libraryHistoryChunk(brandId: string, adAccountId: string, run: string, factory: AdapterFactory = defaultFactory): Promise<{ from: string | null; to: string | null; rows: number; complete: boolean }> {
  const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
  if (!ctx || ctx.connectionStatus !== "active" || !ctx.currency) return { from: null, to: null, rows: 0, complete: true };
  const info = await withSystem(async (tx) => {
    const now = await appNow(tx);
    const today = accountLocalDate(ctx.timezone, now);
    const [b] = await tx<{ insights_retention_days: number }[]>`select insights_retention_days from brands where id = ${brandId}`;
    const [first] = await tx<{ d: string | null }[]>`select min(meta_created_time)::date::text as d from meta_objects where ad_account_meta_id = ${adAccountId} and level = 'ad'`;
    const [st] = await tx<{ cursor: Coverage | null }[]>`select cursor from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'library_history'`;
    const limit = addDays(today, -(Math.min(META_HISTORY_DAYS, b?.insights_retention_days ?? 760) - 1));
    const floor = first?.d && first.d > limit ? first.d : limit;
    // the first pass starts at today, so an account whose hourly sync has not run yet is still complete
    const have = st?.cursor?.historySince ?? addDays(today, 1);
    return { floor, have, today };
  });
  if (info.have <= info.floor) {
    await withSystem((tx) => setCoverage(tx, brandId, adAccountId, "library_history", { historySince: info.have, floor: info.floor, complete: true }));
    await markSuccess(brandId, adAccountId, "library_history");
    return { from: null, to: null, rows: 0, complete: true };
  }
  const to = addDays(info.have, -1);
  const from = addDays(info.have, -HISTORY_WINDOW_DAYS) < info.floor ? info.floor : addDays(info.have, -HISTORY_WINDOW_DAYS);
  await markAttempt(brandId, adAccountId, "library_history");
  let rows = 0;
  try {
    const adapter = await factory(ctx.connectionId, "read");
    const data = await adapter.getInsightsDaily(adAccountId, "ad", from, to);
    await withSystem(async (tx) => {
      const fetchedAt = await appNow(tx);
      for (const r of data) {
        if (r.currency && r.currency !== ctx.currency) throw new MetaApiError("invalid", `Insights currency ${r.currency} differs from account currency ${ctx.currency}`);
        await storeInsightRow(tx, brandId, adAccountId, ctx.currency!, r, fetchedAt);
        rows += 1;
      }
      await finalizeAccount(tx, brandId, adAccountId, null);
    });
  } catch (err) {
    await markError(brandId, adAccountId, "library_history", err);
    throw err;
  }
  const complete = from <= info.floor;
  await withSystem(async (tx) => {
    await setCoverage(tx, brandId, adAccountId, "library_history", { run, historySince: from, floor: info.floor, complete });
    if (!complete) {
      await enqueue(tx, { kind: "library_history", lane: laneForAccount(adAccountId), brandId, tenantId: ctx.tenantId, priority: 95, payload: { brandId, adAccountId, run }, idempotencyKey: `libhist:${brandId}:${adAccountId}:${run}:${from}` });
    }
  });
  if (complete) await markSuccess(brandId, adAccountId, "library_history");
  return { from, to, rows, complete };
}
