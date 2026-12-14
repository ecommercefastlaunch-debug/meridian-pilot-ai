import { randomUUID } from "node:crypto";
import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import type { MetaAdapter, PagePost, PostGone } from "@/meta/types";
import { LaunchError, refreshReadiness } from "@/launch/batch";
import { recheckInstagram } from "./instagram";

/**
 * Reusing an existing post: a published, hidden or dark (ad-created) Page post becomes new ads,
 * with its likes, comments and shares kept, because the ads point at the same post id. Nothing here
 * ever creates a replacement post: if the post cannot be used as it is (wrong Page, wrong link, not
 * eligible, deleted), the person is told why and offered a new variation instead.
 */

export interface PostSource {
  assetId: string;
  postId: string;
  pageId: string;
  message: string | null;
  mediaType: string | null;
  dark: boolean;
  hidden: boolean;
  ctaType: string | null;
  ctaLink: string | null;
  permalink: string | null;
  thumbnailUrl: string | null;
  thumbnailKey: string | null;
  /** creatives in this brand's accounts that already show this post, by account */
  creatives: Array<{ creativeId: string; adAccountId: string }>;
  ads: number;
}

export interface Eligibility {
  ok: boolean;
  checkedAt: string;
  postId: string;
  reasons: string[];
  notes: string[];
  /** reuse this creative instead of creating one (same post, same account) */
  reuseCreativeId: string | null;
  /** live state from Meta, when it was checked */
  live: { published: boolean | null; hidden: boolean | null; eligible: boolean | null; ctaLink: string | null } | null;
  /** an edit the person asked for that a post cannot take: send it to the variation workflow */
  variationSuggested: boolean;
}

/**
 * The post behind a library row: the post itself, or the post a creative or ad shows. With `wanted` (a candidate's own
 * post id) that exact story is the post, and only when it is a story key of the row or a story one of its creatives
 * shows; otherwise null, never another story of the same row.
 */
export async function postSource(tx: Db, brandId: string, assetId: string, wanted?: string | null): Promise<PostSource | null> {
  const [a] = await tx<{ id: string; kind: string; page_meta_id: string | null; details: Record<string, unknown>; thumbnail_url: string | null; thumbnail_key: string | null; name: string | null }[]>`
    select id, kind, page_meta_id, details, thumbnail_url, thumbnail_key, name from library_assets where id = ${assetId} and brand_id = ${brandId}`;
  if (!a) return null;
  const keys = await tx<{ key_kind: string; key_value: string }[]>`select key_kind, meta_key as key_value from library_asset_keys where asset_id = ${assetId} order by key_kind, meta_key`.catch(() => []);
  const creatives = await tx<{ creative_meta_id: string; ad_account_meta_id: string; effective_object_story_id: string | null; object_story_id: string | null }[]>`
    select creative_meta_id, ad_account_meta_id, effective_object_story_id, object_story_id from library_creatives where asset_id = ${assetId} and brand_id = ${brandId}
    order by creative_meta_id, ad_account_meta_id`.catch(() => []);
  let postId: string | null;
  if (wanted) {
    const own = keys.some((k) => k.key_kind === "story" && k.key_value === wanted) || creatives.some((c) => c.effective_object_story_id === wanted || c.object_story_id === wanted);
    postId = own ? wanted : null;
  } else {
    postId = keys.find((k) => k.key_kind === "story")?.key_value ?? null;
    postId = postId ?? creatives.find((c) => c.effective_object_story_id)?.effective_object_story_id ?? creatives.find((c) => c.object_story_id)?.object_story_id ?? null;
  }
  if (!postId) return null;
  // every creative in the brand that shows this post (an ad's creative can be reused in a new ad set)
  const same = await tx<{ creative_meta_id: string; ad_account_meta_id: string }[]>`
    select distinct creative_meta_id, ad_account_meta_id from library_creatives where brand_id = ${brandId} and (effective_object_story_id = ${postId} or object_story_id = ${postId})
    order by creative_meta_id, ad_account_meta_id`.catch(() => []);
  const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from library_ads la join library_creatives lc on lc.creative_meta_id = la.creative_meta_id
    where lc.brand_id = ${brandId} and (lc.effective_object_story_id = ${postId} or lc.object_story_id = ${postId})`.catch(() => [{ n: 0 }]);
  // the post's own library row (from the Page posts listing: published_posts and ads_posts) knows its Page, link button and dark/hidden state
  // (a creative that shows the post can also have a row keyed by the same story id under its ad account)
  const [own] = await tx<typeof a[]>`select a.id, a.kind, a.page_meta_id, a.details, a.thumbnail_url, a.thumbnail_key, a.name from library_assets a
    join library_asset_keys k on k.asset_id = a.id where a.brand_id = ${brandId} and k.key_kind = 'story' and k.meta_key = ${postId} and a.details ? 'page_id'
    order by a.listed_at desc nulls last limit 1`;
  const d = { ...(a.details ?? {}), ...(own?.details ?? {}) };
  if (own && !a.thumbnail_url && !a.thumbnail_key) Object.assign(a, { thumbnail_url: own.thumbnail_url, thumbnail_key: own.thumbnail_key });
  return {
    assetId, postId, pageId: (d.page_id as string) ?? own?.page_meta_id ?? a.page_meta_id ?? postId.split("_")[0], message: (d.message as string) ?? a.name, mediaType: (d.media_type as string) ?? null,
    dark: d.is_published === false || d.dark === true, hidden: d.is_hidden === true, ctaType: (d.cta_type as string) ?? null, ctaLink: (d.cta_link as string) ?? null,
    permalink: (d.permalink as string) ?? null, thumbnailUrl: a.thumbnail_url, thumbnailKey: a.thumbnail_key,
    creatives: same.map((c) => ({ creativeId: c.creative_meta_id, adAccountId: c.ad_account_meta_id })), ads: n,
  };
}

const norm = (u: string | null) => (u ? u.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase() : null);

/**
 * Can this post run as new ads with these settings? Checks the brand's own mapping first, then Meta
 * live when an adapter is given (deleted, no access, not eligible). Blocking reasons are never retried
 * blindly; the person decides.
 */
export async function checkEligibility(
  tx: Db,
  brandId: string,
  src: PostSource,
  s: { adAccountId: string; pageId: string; destinationUrl: string; optimizationGoal: string; placements: unknown; igId: string | null; specialAdCategory: string },
  adapter: Pick<MetaAdapter, "getPost"> | null,
): Promise<Eligibility> {
  const reasons: string[] = [];
  const notes: string[] = [];
  let variationSuggested = false;
  const page = await tx`select 1 from asset_grants where brand_id = ${brandId} and kind = 'page' and meta_id = ${src.pageId}`;
  if (!page.length) reasons.push(`The post belongs to Page ${src.pageId}, which is not mapped to this brand`);
  if (src.pageId !== s.pageId) reasons.push(`The post was made on Page ${src.pageId}; ads that reuse it run as that Page, not the Page chosen in settings. Choose that Page, or make a new variation.`);
  const acct = await tx`select 1 from asset_grants where brand_id = ${brandId} and kind = 'ad_account' and meta_id = ${s.adAccountId}`;
  if (!acct.length) reasons.push("The ad account is not mapped to this brand");

  let live: Eligibility["live"] = null;
  let ctaLink = src.ctaLink;
  let mediaType = src.mediaType;
  if (adapter) {
    const p: PagePost | PostGone = await adapter.getPost(src.pageId, src.postId);
    if ("missing" in p) {
      reasons.push(p.missing === "deleted" ? `Meta no longer returns this post: it was deleted or removed. It cannot be brought back from here.` : `This Meta connection cannot read the post: ${p.detail}`);
    } else {
      live = { published: p.isPublished ?? null, hidden: p.isHidden ?? null, eligible: p.eligibleForPromotion ?? null, ctaLink: p.ctaLink ?? null };
      ctaLink = p.ctaLink ?? ctaLink;
      mediaType = p.mediaType;
      if (p.eligibleForPromotion === false) reasons.push("Meta says this post is not eligible for promotion (for example a shared post, or one with restricted content)");
      if (p.isHidden) notes.push("The post is hidden on the Page; it can still run as an ad, and its engagement stays with it");
      if (p.isPublished === false) notes.push("This is a dark post (made inside an ad, never on the Page timeline); reuse keeps its likes and comments");
    }
  } else notes.push("Not yet checked live with Meta: it is checked again right before anything is sent");

  if (mediaType === "other") reasons.push("Text-only and shared posts are not supported for reuse here; use a post with a video or image");
  const websiteGoal = ["OFFSITE_CONVERSIONS", "LANDING_PAGE_VIEWS", "LINK_CLICKS", "VALUE"].includes(s.optimizationGoal);
  if (websiteGoal) {
    if (!ctaLink) {
      reasons.push(`The post has no link button, so it cannot send people to ${s.destinationUrl}. A post's link cannot be changed: make a new variation with the link instead.`);
      variationSuggested = true;
    } else if (norm(ctaLink) !== norm(s.destinationUrl)) {
      reasons.push(`The post links to ${ctaLink}, not to the landing page chosen (${s.destinationUrl}). Choose that landing page if it is approved for the offer, or make a new variation.`);
      variationSuggested = true;
    }
  }
  if (s.specialAdCategory !== "NONE" && s.specialAdCategory !== "REVIEW_REQUIRED") notes.push(`Special ad category ${s.specialAdCategory}: targeting is limited (no age or gender targeting, no lookalikes)`);
  if (s.placements !== "advantage" && Array.isArray((s.placements as { publisher_platforms?: string[] })?.publisher_platforms) && (s.placements as { publisher_platforms: string[] }).publisher_platforms.includes("instagram") && !s.igId) {
    notes.push("Instagram placements without an Instagram account show the Page's name and picture");
  }
  const reuse = src.creatives.find((c) => c.adAccountId === s.adAccountId)?.creativeId ?? null;
  if (reuse) notes.push(`Uses the existing creative ${reuse}, which already shows this post in this ad account`);
  else if (src.creatives.length) notes.push("The post runs in another ad account; a new creative pointing at the same post is made in this one");
  return { ok: reasons.length === 0, checkedAt: new Date().toISOString(), postId: src.postId, reasons, notes, reuseCreativeId: reuse, live, variationSuggested };
}

/** "Use existing post" / "Test new audience": a reuse batch with one row for the post. */
export async function createReuseBatch(tx: Db, i: { brandId: string; userId: string; offerId: string; assetId: string; purpose: "reuse_post" | "audience_test" }): Promise<string> {
  const src = await postSource(tx, i.brandId, i.assetId);
  if (!src) throw new LaunchError("This creative has no Facebook post behind it to reuse. Use Launch from folder for new files.");
  const [offer] = await tx<{ id: string; brand_id: string; name: string }[]>`select id, brand_id, name from offers where id = ${i.offerId}`;
  if (!offer || offer.brand_id !== i.brandId) throw new LaunchError("Choose the offer these ads are for");
  const label = (src.message ?? "Post").replace(/\s+/g, " ").slice(0, 50);
  const [b] = await tx<{ id: string }[]>`insert into schedule_batches (brand_id, kind, source, requested_by, idempotency_key, name, offer_id, status, source_asset_id, purpose)
    values (${i.brandId}, 'reuse', 'folder', ${`user:${i.userId}`}, ${`reuse:${randomUUID()}`}, ${`${i.purpose === "audience_test" ? "Audience test" : "Reuse"}: ${label}`}, ${offer.id}, 'awaiting_approval', ${i.assetId}, ${i.purpose}) returning id`;
  const [it] = await tx<{ id: string }[]>`insert into schedule_items (batch_id, brand_id, template_id, video_id, timezone, daily_budget_minor, currency, max_commitment_minor, status, status_reason, source_post_id, source_creative_id)
    values (${b.id}, ${i.brandId}, null, null, 'UTC', 0, '', 0, 'draft', 'Fill in the settings; the post is checked against them', ${src.postId}, ${src.creatives[0]?.creativeId ?? null}) returning id`;
  await tx`insert into schedule_events (item_id, brand_id, to_status, version, reason, actor) values (${it.id}, ${i.brandId}, 'draft', 1, 'Existing post chosen', ${`user:${i.userId}`})`;
  await audit(tx, { brandId: i.brandId, actor: `user:${i.userId}`, action: "reuse.batch_created", target: b.id, detail: { post: src.postId, purpose: i.purpose, dark: src.dark } });
  return b.id;
}

/** Re-check every post row of a batch against its saved settings (after settings change, and before sending). Each row is its own post. */
export async function recheckPosts(tx: Db, brandId: string, batchId: string, adapter: (Pick<MetaAdapter, "getPost"> & Partial<Pick<MetaAdapter, "getInstagramMedia">>) | null): Promise<Eligibility[]> {
  // an Instagram row is its own media, read with its own call (reuse/instagram.ts); it has no library row
  const ig = await recheckInstagram(tx, brandId, batchId, adapter?.getInstagramMedia ? { getInstagramMedia: adapter.getInstagramMedia.bind(adapter) } : null);
  const [b] = await tx<{ template_id: string | null; source_asset_id: string | null; offer_id: string }[]>`select template_id, source_asset_id, offer_id from schedule_batches where id = ${batchId}`;
  if (!b?.template_id || !b.source_asset_id) return ig;
  const [t] = await tx<{ ad_account_meta_id: string; page_meta_id: string; destination_url: string; optimization_goal: string; placements: unknown; ig_meta_id: string | null }[]>`select * from launch_templates where id = ${b.template_id}`;
  const [o] = await tx<{ special_ad_category: string }[]>`select special_ad_category from offers where id = ${b.offer_id}`;
  const items = await tx<{ id: string; status: string; source_post_id: string }[]>`select id, status, source_post_id from schedule_items where batch_id = ${batchId} and source_post_id is not null`;
  const out: Eligibility[] = [];
  for (const it of items) {
    const src = await postSource(tx, brandId, b.source_asset_id, it.source_post_id);
    if (!src) continue;
    const e = await checkEligibility(tx, brandId, src, { adAccountId: t.ad_account_meta_id, pageId: t.page_meta_id, destinationUrl: t.destination_url, optimizationGoal: t.optimization_goal, placements: t.placements, igId: t.ig_meta_id, specialAdCategory: o.special_ad_category }, adapter);
    await tx`update schedule_items set eligibility = ${tx.json(e as never)}, source_creative_id = ${e.reuseCreativeId} where id = ${it.id}`;
    await refreshReadiness(tx, it.id);
    out.push(e);
  }
  return out;
}
