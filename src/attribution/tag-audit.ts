import type { Db } from "@/lib/db";

/**
 * A read-only audit of how each ad's link is tagged (design §8.6), from what the library sync already reads
 * (`library_creatives.url_tags` and `link_url`). Ads Pilot never fixes these (R5): ads made by hand in Ads Manager are only
 * reported, and an existing-post ad keeps its post; nothing here calls Meta or writes to it.
 */

export type TagState = "ok" | "partial" | "hardcoded" | "stale" | "collision" | "missing" | "unverifiable";

/** What RD sees for each state (§8.6, word for word). */
export const TAG_LABEL: Record<TagState, string> = {
  ok: "Tracked per ad",
  partial: "Tracked to the ad set only",
  hardcoded: "Every ad using this link reports the same value",
  stale: "Points at a different ad",
  collision: "The link overrides the tag",
  missing: "Not tracked",
  unverifiable: "Cannot be checked here",
};

export const TAG_STATES = Object.keys(TAG_LABEL) as TagState[];

const AD_MACRO = /\{\{\s*ad\.id\s*\}\}/i;
const ADSET_MACRO = /\{\{\s*adset\.id\s*\}\}/i;
const CAMPAIGN_MACRO = /\{\{\s*campaign\.id\s*\}\}/i;
const ANY_MACRO = /\{\{[^}]*\}\}/;
/** Links that open a conversation, not a web page (a message ad). */
const MESSAGE_HOSTS = /(^|\.)(m\.me|messenger\.com|wa\.me|whatsapp\.com)$/i;

function decode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

/** The link as a web page, or null when it is not one. */
function webPage(linkUrl: string | null): URL | null {
  if (!linkUrl) return null;
  try {
    const u = new URL(linkUrl.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return MESSAGE_HOSTS.test(u.hostname) ? null : u;
  } catch {
    return null;
  }
}

/**
 * One ad's tag state, in this order: no tags field or no web destination -> unverifiable; empty -> missing; the link itself
 * sets utm_content -> collision; utm_content={{ad.id}} -> ok; a fixed number that is another ad's id -> stale; any other fixed
 * value -> hardcoded; only campaign or ad set macros -> partial. Tags without utm_content and without such macros say nothing
 * per ad, so they read as hardcoded.
 */
export function auditTags(i: { urlTags: string | null | undefined; linkUrl: string | null; adId: string; otherAdIds: Set<string> }): { state: TagState; hasAdMacro: boolean; hasAdsetMacro: boolean; hasCampaignMacro: boolean } {
  const text = typeof i.urlTags === "string" ? decode(i.urlTags) : "";
  const flags = { hasAdMacro: AD_MACRO.test(text), hasAdsetMacro: ADSET_MACRO.test(text), hasCampaignMacro: CAMPAIGN_MACRO.test(text) };
  const page = webPage(i.linkUrl);
  if (i.urlTags === undefined || !page) return { state: "unverifiable", ...flags };
  if (!i.urlTags || !i.urlTags.trim()) return { state: "missing", ...flags };
  if (page.searchParams.has("utm_content")) return { state: "collision", ...flags };
  const content = new URLSearchParams(i.urlTags.trim().replace(/^\?/, "")).get("utm_content")?.trim() ?? null;
  if (content !== null && AD_MACRO.test(content) && content.replace(AD_MACRO, "") === "") return { state: "ok", ...flags };
  if (content !== null && content !== "" && !ANY_MACRO.test(content)) {
    if (/^[0-9]+$/.test(content) && content !== i.adId && i.otherAdIds.has(content)) return { state: "stale", ...flags };
    return { state: "hardcoded", ...flags };
  }
  if (flags.hasAdsetMacro || flags.hasCampaignMacro) return { state: "partial", ...flags };
  return { state: "hardcoded", ...flags };
}

/**
 * Audits every ad of the brand in the mirror and keeps one row per ad (upsert on brand, account and ad), so running it every
 * slot never adds a second row. `uses_existing_post` is the creative's own object_story_id only (Meta fills
 * effective_object_story_id for every link creative). Database only. Returns the count per state.
 */
export async function runTagAudit(tx: Db, brandId: string, now: Date): Promise<Record<TagState, number>> {
  const ads = await tx<{ account: string; ad: string; creative: string | null; has_creative: boolean; url_tags: string | null; link_url: string | null; object_story_id: string | null }[]>`
    select m.ad_account_meta_id as account, m.meta_id as ad, coalesce(m.creative_meta_id, la.creative_meta_id) as creative,
      c.creative_meta_id is not null as has_creative, c.url_tags, c.link_url, c.object_story_id
    from meta_objects m
    left join library_ads la on la.brand_id = m.brand_id and la.ad_account_meta_id = m.ad_account_meta_id and la.ad_meta_id = m.meta_id
    left join library_creatives c on c.brand_id = m.brand_id and c.ad_account_meta_id = m.ad_account_meta_id and c.creative_meta_id = coalesce(m.creative_meta_id, la.creative_meta_id)
    where m.brand_id = ${brandId} and m.level = 'ad'
    order by m.ad_account_meta_id, m.meta_id`;
  const known = await tx<{ ad: string }[]>`
    select meta_id as ad from meta_objects where brand_id = ${brandId} and level = 'ad'
    union select ad_meta_id from library_ads where brand_id = ${brandId}`;
  const allIds = new Set(known.map((r) => r.ad));
  const counts = Object.fromEntries(TAG_STATES.map((s) => [s, 0])) as Record<TagState, number>;
  for (const a of ads) {
    // (auditTags never reads an ad's own id as another ad's, so the brand's whole set can be passed)
    // a null column is "never read" (or Meta returned no such field); '' is "read and empty"
    const r = auditTags({ urlTags: a.has_creative && a.url_tags !== null ? a.url_tags : undefined, linkUrl: a.link_url, adId: a.ad, otherAdIds: allIds });
    counts[r.state] += 1;
    await tx`insert into attr_tag_audit (brand_id, ad_account_meta_id, ad_meta_id, creative_meta_id, uses_existing_post, tag_state, has_ad_macro, has_adset_macro, has_campaign_macro, checked_at)
      values (${brandId}, ${a.account}, ${a.ad}, ${a.creative}, ${a.object_story_id !== null}, ${r.state}, ${r.hasAdMacro}, ${r.hasAdsetMacro}, ${r.hasCampaignMacro}, ${now})
      on conflict (brand_id, ad_account_meta_id, ad_meta_id) do update set creative_meta_id = excluded.creative_meta_id, uses_existing_post = excluded.uses_existing_post,
        tag_state = excluded.tag_state, has_ad_macro = excluded.has_ad_macro, has_adset_macro = excluded.has_adset_macro, has_campaign_macro = excluded.has_campaign_macro,
        checked_at = excluded.checked_at`;
  }
  return counts;
}
