import type { Db } from "@/lib/db";
import { log } from "@/lib/log";

/**
 * The one builder of the url_tags Ads Pilot sends on the NEW creatives it launches (strategist plans, scheduled tests,
 * launch from folder). Existing-post and Instagram-reuse creatives send no url_tags and never call this (R5).
 *
 * Off (the default) it returns today's string byte for byte, whatever the link. On (the brand's attribution switch
 * `enabled` AND `attribution_settings.tag_helper`, the latter changed only by SQL in this build) it adds the ad set id, and leaves out any parameter the destination link already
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

/** The builder, with the names of the parameters the link already sets (in the helper's order). */
function build(o: { helperOn: boolean; destinationUrl: string | null }): { tags: string; warnings: string[]; collisions: string[] } {
  if (!o.helperOn) return { tags: LEGACY_URL_TAGS, warnings: [], collisions: [] };
  const taken = linkParams(o.destinationUrl);
  const parts: string[] = [];
  const warnings: string[] = [];
  const collisions: string[] = [];
  for (const [name, value] of HELPER_PARAMS) {
    if (!taken.has(name)) {
      parts.push(`${name}=${value}`);
      continue;
    }
    collisions.push(name);
    warnings.push(name === "utm_content"
      ? `This link already sets ${name}; this ad cannot be told apart from others using the link`
      : `This link already sets ${name}; the tag was left as the link has it`);
  }
  return { tags: parts.join("&"), warnings, collisions };
}

export function buildUrlTags(o: { helperOn: boolean; destinationUrl: string | null }): { tags: string; warnings: string[] } {
  const { tags, warnings } = build(o);
  return { tags, warnings };
}

/**
 * Runs fn in a savepoint of the caller's transaction (or a new transaction on the pool), so its failure rolls back only
 * itself. The same two lines as `savepoint` in src/cycle/records.ts, kept here so the launch path loads no cycle code.
 */
function savepoint<T>(db: Db, fn: (sp: Db) => Promise<T>): Promise<T> {
  return ("begin" in db ? db.begin((t) => fn(t as unknown as Db)) : (db as unknown as { savepoint: (f: (sp: Db) => Promise<T>) => Promise<T> }).savepoint(fn)) as Promise<T>;
}

/**
 * Whether the brand's tag helper is on: attribution switched on for the brand AND tag_helper set. This repeats the 0019
 * check of `src/attribution/settings.ts` on purpose: the launch path must not import the new attribution code. Both statements run in a savepoint of the caller's handle (the folder
 * launch runs inside the 10 PM run's transaction, where a failed statement would abort it), and any failure, a missing
 * table or a missing row reads as off.
 */
async function helperOn(db: Db, brandId: string): Promise<boolean> {
  try {
    return await savepoint(db, async (sp) => {
      const [t] = await sp<{ present: boolean }[]>`select to_regclass('public.attribution_settings') is not null as present`;
      if (!t?.present) return false;
      const [r] = await sp<{ enabled: boolean; tag_helper: boolean }[]>`select enabled, tag_helper from attribution_settings where brand_id = ${brandId}`;
      return r?.enabled === true && r.tag_helper === true;
    });
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    log.warn("url tags: the tag helper switch could not be read; today's tags are used", { brandId, code: typeof code === "string" ? code : "unknown" });
    return false;
  }
}

/** The url_tags for a new creative of this brand. Collisions are logged (brand and parameter names only) and returned. */
export async function urlTagsFor(db: Db, brandId: string, destinationUrl: string | null): Promise<{ tags: string; warnings: string[] }> {
  const { tags, warnings, collisions } = build({ helperOn: await helperOn(db, brandId), destinationUrl });
  if (collisions.length) log.info("url tags: collision", { brandId, parameters: collisions });
  return { tags, warnings };
}
