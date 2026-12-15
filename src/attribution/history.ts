import type { Db } from "@/lib/db";
import { hashObject } from "@/lib/crypto";

/**
 * Which creative each ad showed and which audience each ad set targeted, dated (design §8.4), so a sale is credited to what
 * the ad looked like on the day of the order and a creative change tomorrow does not move yesterday's sales. Built only from
 * what the existing syncs already read (no Meta call here) and never written back to Meta (R5).
 */

export type AudienceKind = "broad" | "interest" | "lookalike" | "custom" | "retargeting" | "mixed" | "unknown";
export type ResolvedBasis = "history" | "unchanged_since" | "not_recorded";

// ------------------------------------------------------------------------------------------ audience

type Ids = string[] | undefined;

/** The ids of a Meta list ([{id, name}], [{key, name}] or plain values), sorted and unique; names are dropped. */
function idsOf(v: unknown): Ids {
  if (!Array.isArray(v)) return undefined;
  const out = new Set<string>();
  for (const x of v) {
    if (typeof x === "string" || typeof x === "number") out.add(String(x));
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      const id = o.id ?? o.key;
      if (typeof id === "string" || typeof id === "number") out.add(String(id));
    }
  }
  return out.size ? [...out].sort() : undefined;
}

/** A detailed-targeting group ({interests: [...], behaviors: [...], ...}) as category -> sorted ids. */
function groupOf(v: unknown): Record<string, string[]> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    const ids = idsOf(list);
    if (ids) out[k] = ids;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Places as ids (country codes, region, city and zip keys; a custom location is kept only as a hash of its coordinates). */
function placesOf(geo: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    countries: idsOf(geo.countries),
    regions: idsOf(geo.regions),
    cities: idsOf(geo.cities),
    zips: idsOf(geo.zips),
    countryGroups: idsOf(geo.country_groups),
    customLocations: Array.isArray(geo.custom_locations) && geo.custom_locations.length
      ? hashObject(geo.custom_locations.map((l) => { const o = (l ?? {}) as Record<string, unknown>; return [o.latitude, o.longitude, o.radius, o.distance_unit]; }))
      : undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);

/**
 * The version of `audienceOf`'s normalisation. It is part of every summary and so of every key: a later change to the
 * normaliser bumps it, and a key made by another version is never mistaken for an audience change of the same version.
 */
export const AUDIENCE_NORMALISER_VERSION = 1;

/** Meta names the lookalikes it makes "Lookalike (PH, 1%) - <source>"; the name is read here only to tell the kind, never kept. */
const LOOKALIKE_NAME = /^lookalike\b/i;

/**
 * The audience an ad set's targeting describes. `key` is the hash of the normalised targeting (who is reached: places, ages,
 * genders, languages, detailed targeting, custom audiences and exclusions, Advantage audience); placements and every name are
 * left out, so renaming an interest or moving the ad to Instagram is the same audience. `summary` holds ids only.
 * The kind is read from the targeting alone: custom audiences are `lookalike` only when Meta's own lookalike name says so,
 * else `custom` (whether a custom audience is retargeting is not in the targeting, so `retargeting` is never guessed here).
 */
export function audienceOf(targeting: Record<string, unknown> | null): { key: string; kind: AudienceKind; summary: Record<string, unknown> } {
  if (!targeting || typeof targeting !== "object" || Array.isArray(targeting)) {
    const summary = { v: AUDIENCE_NORMALISER_VERSION, unknown: true };
    return { key: hashObject(summary), kind: "unknown", summary };
  }
  const t = targeting;
  const geo = (t.geo_locations ?? {}) as Record<string, unknown>;
  const flex = Array.isArray(t.flexible_spec) ? t.flexible_spec.map(groupOf).filter((g): g is Record<string, string[]> => !!g) : [];
  // the older top-level detailed-targeting fields are one more group
  const top = groupOf(Object.fromEntries(["interests", "behaviors", "life_events", "industries", "income", "family_statuses", "work_positions", "work_employers", "education_schools", "education_majors"]
    .filter((k) => k in t).map((k) => [k, t[k]])));
  const include = [...flex, ...(top ? [top] : [])].sort((a, b) => hashObject(a).localeCompare(hashObject(b)));
  const automation = (t.targeting_automation ?? null) as Record<string, unknown> | null;
  const customList = Array.isArray(t.custom_audiences) ? (t.custom_audiences as unknown[]) : [];
  const excludedGeo = placesOf((t.excluded_geo_locations ?? {}) as Record<string, unknown>);
  const summary: Record<string, unknown> = {
    v: AUDIENCE_NORMALISER_VERSION,
    ...placesOf(geo),
    locationTypes: idsOf(geo.location_types),
    excludedPlaces: Object.keys(excludedGeo).length ? excludedGeo : undefined,
    ageMin: num(t.age_min),
    ageMax: num(t.age_max),
    genders: idsOf(t.genders),
    locales: idsOf(t.locales),
    include: include.length ? include : undefined,
    exclude: groupOf(t.exclusions),
    customAudiences: idsOf(customList),
    excludedCustomAudiences: idsOf(t.excluded_custom_audiences),
    advantageAudience: automation && "advantage_audience" in automation ? num(automation.advantage_audience) ?? null : undefined,
  };
  for (const k of Object.keys(summary)) if (summary[k] === undefined) delete summary[k];

  const kinds = new Set<AudienceKind>();
  if (include.length) kinds.add("interest");
  for (const c of customList) {
    const name = c && typeof c === "object" ? (c as Record<string, unknown>).name : undefined;
    kinds.add(typeof name === "string" && LOOKALIKE_NAME.test(name.trim()) ? "lookalike" : "custom");
  }
  const kind: AudienceKind = kinds.size === 0 ? "broad" : kinds.size === 1 ? [...kinds][0] : "mixed";
  return { key: hashObject(summary), kind, summary };
}

type Start = { from: Date; basis: "unchanged_since" | "first_seen" };

/** Where a first history row starts: Meta's own updated time when it is known (nothing changed since), else now. */
function firstFrom(updatedTime: Date | null, now: Date): Start {
  return updatedTime && updatedTime.getTime() <= now.getTime() ? { from: updatedTime, basis: "unchanged_since" } : { from: now, basis: "first_seen" };
}

/**
 * When a change took effect (controller ruling T4-R4): at Meta's own updated time when it falls inside the open row
 * (`openFrom < updatedTime <= now`), so orders between the real change and the snapshot (or a switched-off stretch) are
 * credited to the new creative or audience; otherwise at `now`. The old row closes at the same instant.
 */
function changeAt(updatedTime: Date | null, openFrom: Date, now: Date): Start {
  if (updatedTime && updatedTime.getTime() > openFrom.getTime() && updatedTime.getTime() <= now.getTime()) return { from: updatedTime, basis: "unchanged_since" };
  return { from: now.getTime() < openFrom.getTime() ? openFrom : now, basis: "first_seen" };
}

/**
 * Records an ad set's audience as the structure sync read it. Unchanged: nothing. Changed: the open row is closed and a new one
 * opens at the ad set's `updated_time` when it falls inside the open row, else at `now` (`changeAt`). First seen: one row from Meta's `updated_time`. No targeting read: nothing (no evidence either way).
 */
export async function recordAudience(tx: Db, brandId: string, account: string, adsetMetaId: string, targeting: Record<string, unknown> | null, updatedTime: Date | null, now: Date): Promise<void> {
  if (!targeting) return;
  const a = audienceOf(targeting);
  const [open] = await tx<{ id: string; audience_key: string; valid_from: Date }[]>`
    select id, audience_key, valid_from from attr_adset_audience_history
    where brand_id = ${brandId} and ad_account_meta_id = ${account} and adset_meta_id = ${adsetMetaId} and valid_to is null`;
  if (open?.audience_key === a.key) return;
  const start = open ? changeAt(updatedTime, open.valid_from, now) : firstFrom(updatedTime, now);
  if (open) {
    const closed = await tx`update attr_adset_audience_history set valid_to = ${start.from} where id = ${open.id} and valid_to is null returning id`;
    if (!closed.length) return; // another run moved it first
  }
  await tx`insert into attr_adset_audience_history (brand_id, ad_account_meta_id, adset_meta_id, audience_key, audience_kind, summary, valid_from, valid_from_basis)
    values (${brandId}, ${account}, ${adsetMetaId}, ${a.key}, ${a.kind}, ${tx.json(a.summary as never)}, ${start.from}, ${start.basis})
    on conflict (ad_account_meta_id, adset_meta_id) where valid_to is null do nothing`;
}

// ------------------------------------------------------------------------------------------ creative

/**
 * Compares each ad in the mirror with its open creative history row: none yet opens one (from Meta's `updated_time`, basis
 * `unchanged_since`, when known); a different creative closes the old row and opens a new one at the ad's `meta_updated_time` when
 * it falls inside the open row, else at `now` (`changeAt`, T4-R4). An ad whose
 * creative the mirror does not know yet is left alone. Database only; two runs at once leave one open row.
 */
export async function snapshotHistory(tx: Db, brandId: string, now: Date): Promise<{ opened: number; closed: number }> {
  const ads = await tx<{
    account: string; ad: string; creative: string; updated: Date | null; open_id: string | null; open_creative: string | null; open_from: Date | null;
    open_asset: string | null; open_story: string | null; asset_id: string | null; is_multi_asset: boolean | null; object_story_id: string | null;
  }[]>`
    select m.ad_account_meta_id as account, m.meta_id as ad, m.creative_meta_id as creative, m.meta_updated_time as updated,
      h.id as open_id, h.creative_meta_id as open_creative, h.valid_from as open_from, h.asset_id as open_asset, h.object_story_id as open_story,
      c.asset_id, c.is_multi_asset, c.object_story_id
    from meta_objects m
    left join attr_ad_creative_history h on h.brand_id = m.brand_id and h.ad_account_meta_id = m.ad_account_meta_id and h.ad_meta_id = m.meta_id and h.valid_to is null
    left join library_creatives c on c.brand_id = m.brand_id and c.ad_account_meta_id = m.ad_account_meta_id and c.creative_meta_id = m.creative_meta_id
    where m.brand_id = ${brandId} and m.level = 'ad' and m.creative_meta_id is not null
    order by m.ad_account_meta_id, m.meta_id`;
  let opened = 0;
  let closed = 0;
  for (const a of ads) {
    // an ad whose creative has several assets earns ad-level credit only: no asset is named
    const assetId = a.is_multi_asset ? null : a.asset_id;
    if (a.open_id && a.open_creative === a.creative) {
      // the library sync may have read the creative after the row was opened: fill what was missing, never change what was set
      if ((!a.open_asset && assetId) || (!a.open_story && a.object_story_id))
        await tx`update attr_ad_creative_history set asset_id = coalesce(asset_id, ${assetId}), object_story_id = coalesce(object_story_id, ${a.object_story_id})
          where id = ${a.open_id} and valid_to is null and creative_meta_id = ${a.creative}`;
      continue;
    }
    const start = a.open_id && a.open_from ? changeAt(a.updated, a.open_from, now) : firstFrom(a.updated, now);
    if (a.open_id) {
      const done = await tx`update attr_ad_creative_history set valid_to = ${start.from} where id = ${a.open_id} and valid_to is null returning id`;
      if (!done.length) continue; // another run moved it first
      closed += 1;
    }
    const ins = await tx`insert into attr_ad_creative_history (brand_id, ad_account_meta_id, ad_meta_id, creative_meta_id, asset_id, object_story_id, valid_from, valid_from_basis)
      values (${brandId}, ${a.account}, ${a.ad}, ${a.creative}, ${assetId}, ${a.object_story_id}, ${start.from}, ${start.basis})
      on conflict (ad_account_meta_id, ad_meta_id) where valid_to is null do nothing returning id`;
    opened += ins.length;
  }
  return { opened, closed };
}

/**
 * The creative, asset and post an ad showed at `at`, from the history row that covers it. `history`: a change Ads Pilot saw;
 * `unchanged_since`: dated from Meta's own updated time; `not_recorded`: no row covers `at` (everything null).
 */
export async function creativeAt(tx: Db, brandId: string, account: string, adMetaId: string, at: Date): Promise<{ creativeMetaId: string | null; assetId: string | null; objectStoryId: string | null; basis: ResolvedBasis }> {
  const [r] = await tx<{ creative_meta_id: string | null; asset_id: string | null; object_story_id: string | null; valid_from_basis: "unchanged_since" | "first_seen" }[]>`
    select creative_meta_id, asset_id, object_story_id, valid_from_basis from attr_ad_creative_history
    where brand_id = ${brandId} and ad_account_meta_id = ${account} and ad_meta_id = ${adMetaId} and valid_from <= ${at} and (valid_to is null or valid_to > ${at})
    order by valid_from desc limit 1`;
  if (!r) return { creativeMetaId: null, assetId: null, objectStoryId: null, basis: "not_recorded" };
  return { creativeMetaId: r.creative_meta_id, assetId: r.asset_id, objectStoryId: r.object_story_id, basis: r.valid_from_basis === "unchanged_since" ? "unchanged_since" : "history" };
}

/** The audience an ad set targeted at `at`; nulls when no row covers it. */
export async function audienceAt(tx: Db, brandId: string, account: string, adsetMetaId: string, at: Date): Promise<{ audienceKey: string | null; audienceKind: AudienceKind | null }> {
  const [r] = await tx<{ audience_key: string; audience_kind: AudienceKind }[]>`
    select audience_key, audience_kind from attr_adset_audience_history
    where brand_id = ${brandId} and ad_account_meta_id = ${account} and adset_meta_id = ${adsetMetaId} and valid_from <= ${at} and (valid_to is null or valid_to > ${at})
    order by valid_from desc limit 1`;
  return r ? { audienceKey: r.audience_key, audienceKind: r.audience_kind } : { audienceKey: null, audienceKind: null };
}

/**
 * An ad Ads Pilot knows of: the mirror first, then the library (ads known only from insights: no parents, no name). Any brand:
 * callers run under withSystem and compare the brand themselves. With `tenantOfBrand`, only brands of that brand's tenant
 * are looked at (final review M15: whether another tenant has the ad is never visible).
 */
export async function knownAd(tx: Db, adMetaId: string, tenantOfBrand?: string): Promise<{ brandId: string; adAccountMetaId: string; adsetMetaId: string | null; campaignMetaId: string | null; name: string | null; management: string | null } | null> {
  const tenant = tenantOfBrand === undefined ? tx`` : tx`and brand_id in (select id from brands where tenant_id = (select tenant_id from brands where id = ${tenantOfBrand}))`;
  const [m] = await tx<{ brand_id: string; ad_account_meta_id: string; parent_meta_id: string | null; campaign_meta_id: string | null; name: string | null; management: string | null }[]>`
    select brand_id, ad_account_meta_id, parent_meta_id, campaign_meta_id, name, management from meta_objects where level = 'ad' and meta_id = ${adMetaId} ${tenant}
    order by last_synced_at desc nulls last limit 1`;
  if (m) return { brandId: m.brand_id, adAccountMetaId: m.ad_account_meta_id, adsetMetaId: m.parent_meta_id, campaignMetaId: m.campaign_meta_id, name: m.name, management: m.management };
  const [l] = await tx<{ brand_id: string; ad_account_meta_id: string }[]>`select brand_id, ad_account_meta_id from library_ads where ad_meta_id = ${adMetaId} ${tenant} limit 1`;
  return l ? { brandId: l.brand_id, adAccountMetaId: l.ad_account_meta_id, adsetMetaId: null, campaignMetaId: null, name: null, management: null } : null;
}
