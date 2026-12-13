import type { Db } from "@/lib/db";
import type { MetaAdapter, OrganicFormat, OrganicPost, PostGone } from "@/meta/types";
import type { Eligibility } from "./post";

/**
 * Reusing an Instagram post (task J2, decision 7): the ad is made from the media's own id with the Instagram account it
 * belongs to (source_instagram_media_id + instagram_user_id), never a re-upload and never a Facebook id made up from it.
 * The source starts switched off: only the owner adds "instagram" to the brand's creative sources in Setup. Captions and
 * Meta's reasons are untrusted text, shown as text only; no permalink or thumbnail leaves this module.
 */

/** The brand's creative sources do not include Instagram (the owner switched it off, or never on). */
export const INSTAGRAM_OFF = "Instagram posts are switched off in Setup";
export const IG_ACCESS_LOST = "Access to this Instagram account was lost; reconnect Meta";
export const IG_GONE = "Meta no longer returns this Instagram post";
export const IG_STORY = "Instagram stories can't be reused as ads here";
export const IG_UNCONFIRMED = "Meta has not confirmed this Instagram post can be promoted";
export const IG_NO_LANDING = "The offer has no approved landing page for the ad's button";
export const IG_NO_PIXEL = "The offer's pixel is not mapped to this brand";
export const IG_NO_OFFER = "No offer in scope uses this Instagram account";
/** Part 2 final I5: a post is paired with an offer by its account alone, so only an account exactly one in-scope offer uses. */
export const IG_MANY_OFFERS = "More than one offer uses this Instagram account, so Ads Pilot cannot tell which one this post is for";

/** The host of an offer's landing page ("shop.example"), named in an Instagram test's reason and hypothesis; null when unreadable. */
export function landingHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(h) ? h : null;
  } catch {
    return null;
  }
}
export const IG_NOT_GRANTED = "This Instagram post's account is no longer granted to this brand";
export const IG_NO_RECORD = "This Instagram post has no stored record with its account; the next refresh reads it again";
export const igNotMapped = (who: string) => `This Instagram post belongs to ${who}, which is not the Instagram account mapped to this brand`;
/** The account is the brand's, but not the one linked to the Page the ad runs under. */
export const igNotLinked = (who: string) => `This Instagram post belongs to ${who}, which is not linked to the Page this ad runs under`;
/** Meta could not be asked about the media (not a throttle): the owner reads this; Meta's own text stays in the receipt. */
export const IG_NOT_CHECKED = "The Instagram post could not be checked with Meta, so it was not sent. The next plan can offer it again.";

export interface InstagramSource {
  /** organic_posts.id */
  postRowId: string;
  mediaId: string;
  igUserId: string;
  igName: string | null;
  /** The Page the account is linked to (whose token reads it). */
  pageId: string;
  format: OrganicFormat;
  productType: string | null;
  caption: string | null;
  eligible: boolean | null;
  ineligibleReason: string | null;
  fingerprint: string;
  access: string;
  deleted: boolean;
}

/** The brand's stored record of one Instagram media (organic_posts), with its source's access; null when never seen. */
export async function instagramSource(tx: Db, brandId: string, mediaId: string): Promise<InstagramSource | null> {
  const [r] = await tx<{ id: string; source_id: string; owner_meta_id: string; ig_name: string | null; page_meta_id: string | null; format: OrganicFormat; product_type: string | null;
    caption: string | null; eligible: boolean | null; ineligible_reason: string | null; fingerprint: string; access: string; deleted_at: Date | null }[]>`
    select p.id, p.source_id, p.owner_meta_id, s.page_meta_id, p.format, p.product_type, p.caption, p.eligible, p.ineligible_reason, p.fingerprint, s.access, p.deleted_at,
      (select ma.name from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = p.brand_id and g.kind = 'ig_account' and g.meta_id = p.owner_meta_id limit 1) as ig_name
    from organic_posts p join organic_sources s on s.id = p.source_row_id
    where p.brand_id = ${brandId} and p.platform = 'instagram' and p.source_id = ${mediaId} order by p.last_seen_at desc limit 1`;
  if (!r) return null;
  return {
    postRowId: r.id, mediaId: r.source_id, igUserId: r.owner_meta_id, igName: r.ig_name, pageId: r.page_meta_id ?? "", format: r.format, productType: r.product_type, caption: r.caption,
    eligible: r.eligible, ineligibleReason: r.ineligible_reason, fingerprint: r.fingerprint, access: r.access, deleted: r.deleted_at !== null,
  };
}

/**
 * Meta's own answer on who owns the media (the single media read's optional owner id), against the Instagram account the post
 * was planned under. Null when Meta returned no owner (judged on the stored record, as before) or the same account; otherwise
 * the refusal, naming the owner by its granted name when the brand has one, never by its id.
 */
export async function igOwnerMismatch(tx: Db, brandId: string, plannedUnder: string, live: OrganicPost | PostGone | null | undefined): Promise<string | null> {
  const owner = live && !("missing" in live) ? live.metaOwnerId ?? null : null;
  if (!owner || owner === plannedUnder) return null;
  const [g] = await tx<{ name: string | null }[]>`
    select ma.name from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ig_account' and g.meta_id = ${owner} limit 1`;
  return igNotMapped(g?.name ? said(g.name) : "another Instagram account");
}

/** Meta's own text, as untrusted text: control characters removed, one line, bounded. */
export const said = (t: string | null | undefined) => (t ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "no reason given";

/**
 * What the media itself rules out, in order: a story or a format Meta names neither image, video nor carousel; Meta's own
 * "can't be promoted" answer (with its reason, cleaned); no answer from Meta. Used at the noon check and the 10 PM read.
 */
export function igMediaReasons(m: { format: OrganicFormat; productType: string | null; eligible: boolean | null; ineligibleReason: string | null }): string[] {
  const out: string[] = [];
  if (m.format === "other" || m.productType?.toUpperCase() === "STORY") out.push(IG_STORY);
  if (m.eligible === false) out.push(`Meta says this Instagram post can't be promoted: ${said(m.ineligibleReason)}`);
  else if (m.eligible !== true) out.push(IG_UNCONFIRMED);
  return out;
}

/**
 * Can this Instagram post run as an ad for this offer, Page and account? `live` is Meta's answer read just before (null:
 * not yet checked with Meta, noted). Reasons, first that applies first: identity (the account must be granted to the brand,
 * be the offer's Instagram account and be the one linked to the Page the ad runs under), access, presence, format (stories
 * and anything Meta names neither image, video nor carousel), Meta's own "can be promoted" answer, the landing page, the pixel.
 */
export async function checkInstagramEligibility(
  tx: Db,
  brandId: string,
  src: InstagramSource,
  s: { adAccountId: string; pageId: string; igId: string | null; offerId: string; destinationUrl: string | null },
  live: OrganicPost | PostGone | null,
): Promise<Eligibility> {
  const reasons: string[] = [];
  const notes: string[] = [];
  const granted = (await tx`select 1 from asset_grants where brand_id = ${brandId} and kind = 'ig_account' and meta_id = ${src.igUserId}`).length > 0;
  if (!granted || !s.igId || s.igId !== src.igUserId) reasons.push(igNotMapped(src.igName ?? src.igUserId));
  else if (!src.pageId || src.pageId !== s.pageId) reasons.push(igNotLinked(src.igName ?? src.igUserId));
  // Meta's own owner of the media, when it reports one, must be the account the post was planned under
  if (!reasons.length && s.igId) {
    const owner = await igOwnerMismatch(tx, brandId, s.igId, live);
    if (owner) reasons.push(owner);
  }
  if (src.access !== "ok") reasons.push(IG_ACCESS_LOST);
  const gone = src.deleted || (live !== null && "missing" in live);
  if (gone) reasons.push(IG_GONE);
  const now = live && !("missing" in live) ? live : null;
  const format = now?.format ?? src.format;
  if (!gone) {
    reasons.push(...igMediaReasons(now
      ? { format, productType: now.productType, eligible: now.eligibleForPromotion, ineligibleReason: now.ineligibleReason }
      : { format, productType: src.productType, eligible: src.eligible, ineligibleReason: src.ineligibleReason }));
  }
  const [offer] = await tx<{ approved_urls: string[]; dataset_meta_id: string | null }[]>`select approved_urls, dataset_meta_id from offers where id = ${s.offerId} and brand_id = ${brandId}`;
  const approved = (offer?.approved_urls ?? []).includes(s.destinationUrl ?? "");
  if (!s.destinationUrl || !/^https:\/\//i.test(s.destinationUrl) || !approved) reasons.push(IG_NO_LANDING);
  const pixel = offer?.dataset_meta_id ? (await tx`select 1 from asset_grants where brand_id = ${brandId} and kind = 'dataset' and meta_id = ${offer.dataset_meta_id}`).length > 0 : false;
  if (!pixel) reasons.push(IG_NO_PIXEL);
  if (!live) notes.push("Not yet checked live with Meta: it is checked again right before anything is sent");
  else notes.push("The ad shows the Instagram post itself, from its own media id: its likes and comments stay with it");
  return {
    ok: reasons.length === 0, checkedAt: new Date().toISOString(), postId: src.mediaId, reasons, notes, reuseCreativeId: null,
    live: now ? { published: true, hidden: null, eligible: now.eligibleForPromotion, ctaLink: null } : null, variationSuggested: false,
  };
}

/**
 * Re-check every Instagram row of a reuse batch against its saved settings (after settings change, and before sending).
 * With an adapter, the media is read live first (the reuse_check job, or the 10 PM run's own read); without one only the
 * brand's mapping and the stored record are checked, and the row waits for the live check.
 */
export async function recheckInstagram(tx: Db, brandId: string, batchId: string, adapter: Pick<MetaAdapter, "getInstagramMedia"> | null): Promise<Eligibility[]> {
  const [b] = await tx<{ template_id: string | null; offer_id: string }[]>`select template_id, offer_id from schedule_batches where id = ${batchId}`;
  if (!b?.template_id) return [];
  const items = await tx<{ id: string; source_ig_media_id: string }[]>`select id, source_ig_media_id from schedule_items where batch_id = ${batchId} and source_ig_media_id is not null`;
  if (!items.length) return [];
  const [t] = await tx<{ ad_account_meta_id: string; page_meta_id: string; destination_url: string; ig_meta_id: string | null }[]>`
    select ad_account_meta_id, page_meta_id, destination_url, ig_meta_id from launch_templates where id = ${b.template_id}`;
  const { refreshReadiness } = await import("@/launch/batch");
  const out: Eligibility[] = [];
  for (const it of items) {
    const src = await instagramSource(tx, brandId, it.source_ig_media_id);
    if (!src) continue;
    const live = adapter && src.pageId ? await adapter.getInstagramMedia(src.igUserId, src.pageId, src.mediaId) : null;
    const e = await checkInstagramEligibility(tx, brandId, src, { adAccountId: t.ad_account_meta_id, pageId: t.page_meta_id, igId: t.ig_meta_id, offerId: b.offer_id, destinationUrl: t.destination_url }, live);
    await tx`update schedule_items set eligibility = ${tx.json(e as never)} where id = ${it.id}`;
    await refreshReadiness(tx, it.id);
    out.push(e);
  }
  return out;
}
