import type { Db } from "@/lib/db";
import { log } from "@/lib/log";
import { savepoint } from "@/cycle/records";

/**
 * The one builder of the url_tags Ads Pilot sends on the NEW creatives it launches (strategist plans, scheduled tests,
 * launch from folder). Existing-post and Instagram-reuse creatives send no url_tags and never call this (R5).
 *
 * Off (the default) it returns today's string byte for byte, whatever the link. On (`attribution_settings.tag_helper`,
 * changed only by SQL in this build) it adds the ad set id, and leaves out any parameter the destination link already
 * sets instead of overwriting it, with a warning. Macros are sent intact, never URL-encoded.
 */
export const LEGACY_URL_TAGS = "utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_content={{ad.id}}";
export const HELPER_URL_TAGS = "utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}";

const HELPER_PARAMS: Array<[name: string, value: string]> = [
  ["utm_source", "facebook"],
  ["utm_medium", "paid"],
  ["utm_content", "{{ad.id}}"],
  ["utm_campaign", "{{campaign.id}}"],
  ["utm_term", "{{adset.id}}"],
];

/** The query parameter names the link sets; none for no link or one that does not parse. */
function linkParams(destinationUrl: string | null): Set<string> {
  if (!destinationUrl) return new Set();
  try {
    return new Set(new URL(destinationUrl).searchParams.keys());
  } catch {
    return new Set();
  }
}

export function buildUrlTags(o: { helperOn: boolean; destinationUrl: string | null }): { tags: string; warnings: string[] } {
  if (!o.helperOn) return { tags: LEGACY_URL_TAGS, warnings: [] };
  const taken = linkParams(o.destinationUrl);
  const parts: string[] = [];
  const warnings: string[] = [];
  for (const [name, value] of HELPER_PARAMS) {
    if (!taken.has(name)) {
      parts.push(`${name}=${value}`);
      continue;
    }
    warnings.push(name === "utm_content"
      ? `This link already sets ${name}; this ad cannot be told apart from others using the link`
      : `This link already sets ${name}; the tag was left as the link has it`);
  }
  return { tags: parts.join("&"), warnings };
}

/**
 * Whether the brand's tag helper is on. This repeats the 0019 check of `src/attribution/settings.ts` on purpose: the launch
 * path must not import the new attribution code. Both statements run in a savepoint of the caller's handle (the folder
 * launch runs inside the 10 PM run's transaction, where a failed statement would abort it), and any failure, a missing
 * table or a missing row reads as off.
 */
async function helperOn(db: Db, brandId: string): Promise<boolean> {
  try {
    return await savepoint(db, async (sp) => {
      const [t] = await sp<{ present: boolean }[]>`select to_regclass('public.attribution_settings') is not null as present`;
      if (!t?.present) return false;
      const [r] = await sp<{ tag_helper: boolean }[]>`select tag_helper from attribution_settings where brand_id = ${brandId}`;
      return r?.tag_helper === true;
    });
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    log.warn("url tags: the tag helper switch could not be read; today's tags are used", { brandId, code: typeof code === "string" ? code : "unknown" });
    return false;
  }
}

/** The url_tags for a new creative of this brand. Collisions are logged (brand and parameter names only) and returned. */
export async function urlTagsFor(db: Db, brandId: string, destinationUrl: string | null): Promise<{ tags: string; warnings: string[] }> {
  const r = buildUrlTags({ helperOn: await helperOn(db, brandId), destinationUrl });
  if (r.warnings.length) {
    const taken = linkParams(destinationUrl);
    log.info("url tags: collision", { brandId, parameters: HELPER_PARAMS.map(([n]) => n).filter((n) => taken.has(n)) });
  }
  return r;
}
