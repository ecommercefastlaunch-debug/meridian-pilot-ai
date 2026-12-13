import type { Db } from "@/lib/db";
import { localDate } from "@/domain/slots";
import { manualEditAlert, OUTSIDE_EDIT_HOLD_DAYS, OUTSIDE_EDIT_NOTE } from "@/domain/objects";
import { unmatchedChanges, type UnmatchedChange } from "@/domain/activity";
import { shortDate } from "./format";

/**
 * Edits made outside Ads Pilot, from Meta's account activity log (D10, D13), acted on in the daily refreshes. An entry no
 * journaled write of ours explains ("unmatched"), on a managed object, of kind budget, status or schedule, does exactly what
 * a snapshot difference does (domain/objects.ts applySnapshot), nothing more:
 *   - the 7-day manual override on that object (extended to 7 days from the entry, never shortened);
 *   - the increase being measured on that ad set (or on an ad set under that campaign, or the ad set of that ad) is held,
 *     with a plain reason and no figures;
 *   - the same manual-edit alert (same kind and key).
 * The entry is then marked applied in the same transaction, so it is never matched again or applied twice. Only entries older
 * than SETTLE_MS are acted on: the library re-matches the last 24 hours on every read, so a younger match is provisional.
 * Never `before_journal`, `unknown_object`, a creation or anything else, and never an unmanaged campaign. Reads and writes this
 * database only; it never calls Meta.
 */

/** The one length of the manual override (the snapshot path uses the same constant). */
export const OVERRIDE_DAYS = OUTSIDE_EDIT_HOLD_DAYS;
const DAY_MS = 86_400_000;
/** An unmatched entry is acted on only once it is older than this (younger matches are provisional). */
export const SETTLE_MS = 30 * 60_000;

/** "Dec 7" for a date string (YYYY-MM-DD): `dayLabel` without the weekday. */
export const dayLabelShort = (day: string) => shortDate(day);

export function outsideEditReason(kind: "budget" | "status" | "schedule", day: string): string {
  const d = dayLabelShort(day);
  if (kind === "budget") return `Its budget was changed outside Ads Pilot on ${d}, so this increase is not measured`;
  if (kind === "status") return `It was paused or turned on outside Ads Pilot on ${d}, so this increase is not measured`;
  return `Its schedule was changed outside Ads Pilot on ${d}, so this increase is not measured`;
}

export const coverageGap = (days: string[]): string => `Edits outside Ads Pilot could not be checked for ${days.map(dayLabelShort).join(", ")}`;

/** The noon hold of an ad set under the 7-day override (D13). Dates are account-local YYYY-MM-DD. */
export const manualHold = (changedOn: string, until: string): string =>
  `You changed this ad set yourself on ${dayLabelShort(changedOn)}. Ads Pilot leaves it alone until ${dayLabelShort(until)}.`;

interface ObjectRow { meta_id: string; level: "campaign" | "adset" | "ad" | "creative"; parent_meta_id: string | null; name: string; management: string; campaign_management: string | null }

/** The ad sets (and, for a campaign, the campaign itself as a budget owner) whose increase an edit of `o` touches. */
async function ownersTouched(tx: Db, brandId: string, adAccountId: string, o: ObjectRow): Promise<string[]> {
  if (o.level === "adset") return [o.meta_id];
  if (o.level === "ad") return o.parent_meta_id ? [o.parent_meta_id] : [];
  if (o.level !== "campaign") return [];
  const sets = await tx<{ meta_id: string }[]>`select meta_id from meta_objects where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and level = 'adset' and campaign_meta_id = ${o.meta_id}`;
  return [o.meta_id, ...sets.map((s) => s.meta_id)];
}

/** Unmatched entries that may act now: not applied yet, older than SETTLE_MS, locked for this transaction. */
async function actionable(tx: Db, brandId: string, adAccountId: string, since: Date, now: Date): Promise<UnmatchedChange[]> {
  const all = await unmatchedChanges(tx, brandId, adAccountId, since);
  const settled = all.filter((c) => c.at.getTime() <= now.getTime() - SETTLE_MS);
  if (!settled.length) return [];
  const open = new Set((await tx<{ id: string }[]>`
    select id from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and id = any(${settled.map((c) => c.id)})
      and match_state = 'unmatched' and applied_at is null
    for update`).map((r) => r.id));
  return settled.filter((c) => open.has(c.id));
}

/**
 * Acts on the account's unmatched edits (see the module comment). Runs in the caller's transaction; `now` is the refresh's
 * application clock. Returns how many increase records were held and how many objects' overrides were set or extended.
 */
export async function applyOutsideEdits(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<{ held: number; overrides: number }> {
  const [o] = await tx<{ oldest: Date | null }[]>`
    select min(effective_at) as oldest from increase_records where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'unresolved'`;
  const weekAgo = new Date(now.getTime() - OVERRIDE_DAYS * DAY_MS);
  const since = o?.oldest && new Date(o.oldest) < weekAgo ? new Date(o.oldest) : weekAgo;
  let held = 0;
  let overrides = 0;
  for (const c of await actionable(tx, brandId, adAccountId, since, now)) {
    const [obj] = await tx<ObjectRow[]>`
      select o.meta_id, o.level, o.parent_meta_id, o.name, o.management, c.management as campaign_management
      from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
      where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = ${c.objectId}`;
    // activity on a campaign Ads Pilot does not manage (now) is ignored, as when it was read
    if (!obj || obj.campaign_management !== "managed") continue;
    const until = new Date(c.at.getTime() + OVERRIDE_DAYS * DAY_MS);
    // the same 7-day hold a snapshot difference sets, from the entry's own time; never shortened
    const extended = await tx`
      update meta_objects set manual_override_until = ${until}, manual_override_note = ${OUTSIDE_EDIT_NOTE}
      where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and meta_id = ${obj.meta_id} and management = 'managed'
        and (manual_override_until is null or manual_override_until < ${until})
      returning id`;
    overrides += extended.length;
    const owners = await ownersTouched(tx, brandId, adAccountId, obj);
    if (owners.length) {
      const open = await tx<{ id: string; account_timezone: string }[]>`
        select id, account_timezone from increase_records
        where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'unresolved' and budget_owner_meta_id = any(${owners}) and effective_at < ${c.at}
        for update`;
      for (const r of open) {
        // no figures: the measurement is not clean, so nothing is claimed about it
        const u = await tx`update increase_records set status = 'held', status_reason = ${outsideEditReason(c.kind, localDate(r.account_timezone, c.at))}, resolved_at = ${now},
            edits_checked = 'activity'
          where id = ${r.id} and status = 'unresolved' returning id`;
        held += u.length;
      }
    }
    if (obj.management === "managed") await manualEditAlert(tx, { brandId, adAccountMetaId: adAccountId, level: obj.level, metaId: obj.meta_id, name: obj.name });
    await tx`update meta_activity set applied_at = ${now} where id = ${c.id} and applied_at is null`;
  }
  return { held, overrides };
}

/**
 * Unmatched entries on these budget owners (or their ads, or their campaign) since `since` that have not acted yet: a review
 * waits for them (they act once older than SETTLE_MS). Entries after `now` are left for a later refresh.
 */
export async function pendingOutsideEdits(tx: Db, brandId: string, adAccountId: string, owner: string, since: Date, now: Date): Promise<Date[]> {
  const rows = await tx<{ event_at: Date }[]>`
    select a.event_at from meta_activity a
    where a.brand_id = ${brandId} and a.ad_account_meta_id = ${adAccountId} and a.match_state = 'unmatched' and a.applied_at is null
      and a.kind in ('budget', 'status', 'schedule') and a.event_at > ${since} and a.event_at <= ${now}
      and (a.object_meta_id = ${owner}
        or a.object_meta_id in (select o.meta_id from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.level = 'ad' and o.parent_meta_id = ${owner})
        or a.object_meta_id in (select o.campaign_meta_id from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = ${owner}))
    order by a.event_at`;
  return rows.map((r) => new Date(r.event_at));
}
