import { createHash } from "node:crypto";
import type { Db } from "@/lib/db";
import type { OrganicNumbers, OrganicPlatform, OrganicPost } from "@/meta/types";
import { ensureAsset } from "@/library/sync";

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
export async function ensureOrganicSource(tx: Db, brandId: string, s: { platform: OrganicPlatform; ownerId: string; pageId: string; connectionId: string }): Promise<string> {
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
      assetId = await ensureAsset(tx, brandId, p.ownerId, "story", p.sourceId, {
        kind: "post", source: "page_post", name: storyName(p), thumbnailUrl: p.thumbnailUrl, createdAt: p.publishedAt, listed: true,
      });
      const details = {
        permalink: p.permalink, page_id: p.ownerId, message: p.caption?.slice(0, 2000) ?? null,
        // the promotable listing's vocabulary has no carousel: leave its value as it is
        media_type: p.format === "carousel" ? null : p.format, page_video_id: p.format === "video" ? p.mediaRef : null,
        cta_type: p.ctaType, cta_link: p.ctaLink,
      };
      await tx`update library_assets set details = details || jsonb_strip_nulls(${tx.json(details as never)}::jsonb), updated_at = now()
        where id = ${assetId} and brand_id = ${brandId}`;
    }
    const [r] = await tx<{ inserted: boolean }[]>`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, product_type, caption,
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
        last_seen_at = excluded.last_seen_at, deleted_at = null
      returning (xmax = 0) as inserted`;
    if (r.inserted) inserted += 1;
    else updated += 1;
  }
  return { inserted, updated };
}

/** After a complete pass: the source's posts that pass did not see (last seen before it started) are deleted on Meta. */
export async function markOrganicDeleted(tx: Db, sourceRowId: string, runStartedAt: Date, now: Date): Promise<number> {
  const rows = await tx`update organic_posts set deleted_at = ${now}
    where source_row_id = ${sourceRowId} and last_seen_at < ${runStartedAt} and deleted_at is null
    returning id`;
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
