import type { Db } from "@/lib/db";
import { localDate } from "@/domain/slots";
import { manualEditAlert, OUTSIDE_EDIT_HOLD_DAYS, OUTSIDE_EDIT_NOTE } from "@/domain/objects";
import { activityUse, unmatchedChanges, type UnmatchedChange } from "@/domain/activity";
import { shortDate } from "./format";
import { localMidnight } from "./increases";
import { addDaysLocal } from "@/domain/slots";

/**
 * Edits made outside Ads Pilot, from Meta's account activity log (D10, D13), acted on in the daily refreshes, and only for a
 * brand whose owner switched "Use Meta's activity log" on (off by default: then nothing here acts and every review is checked
 * by snapshots). An entry no journaled write of ours explains ("unmatched"), on a managed object, of kind budget, status or
 * schedule, made after the switch was turned on, does exactly what a snapshot difference does (domain/objects.ts
 * applySnapshot), nothing more:
 *   - the 7-day manual override on that object (extended to 7 days from the entry, never shortened);
 *   - the increase being measured on that ad set (or on an ad set under that campaign, or the ad set of that ad) is held,
 *     with a plain reason and no figures, when the entry lies inside its measurement window (from the increase taking
 *     effect to the end of its review days); a later edit sets the override only;
 *   - the same manual-edit alert (same kind and key).
 * The entry is then marked applied in the same transaction, so it is never matched again or applied twice. Only entries older
 * than SETTLE_MS are acted on: the library re-matches the last 24 hours on every read, so a younger match is provisional.
 * Never `before_journal`, `unknown_object`, an entry whose time did not parse, one older than the switch, a creation or
 * anything else; an entry on a campaign that is no longer managed is marked dealt with and holds nothing. Reads and writes this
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

/**
 * The noon hold of an ad set under the 7-day override (D13). Dates are account-local YYYY-MM-DD. `seen`: "changed" when an
 * activity-log entry gives the edit's own time; "noticed" when a snapshot difference found it (the refresh's time, which can be
 * later than the edit).
 */
export const manualHold = (on: string, until: string, seen: "changed" | "noticed" = "changed"): string => seen === "changed"
  ? `You changed this ad set yourself on ${dayLabelShort(on)}. Ads Pilot leaves it alone until ${dayLabelShort(until)}.`
  : `You changed this ad set yourself (noticed on ${dayLabelShort(on)}). Ads Pilot leaves it alone until ${dayLabelShort(until)}.`;

interface ObjectRow {
  meta_id: string; level: "campaign" | "adset" | "ad" | "creative"; parent_meta_id: string | null; name: string; management: string; campaign_management: string | null;
  campaign_meta_id: string | null; campaign_budget_owner: boolean | null;
}

/**
 * The budget owners whose increase an edit of `o` touches: an ad set edit its ad set, an ad edit its ad set, and for either
 * the campaign too when the campaign owns the budget (campaign budget); a campaign edit the campaign and its ad sets.
 */
async function ownersTouched(tx: Db, brandId: string, adAccountId: string, o: ObjectRow): Promise<string[]> {
  const cbo = o.campaign_budget_owner && o.campaign_meta_id ? [o.campaign_meta_id] : [];
  if (o.level === "adset") return [o.meta_id, ...cbo];
  if (o.level === "ad") return [...(o.parent_meta_id ? [o.parent_meta_id] : []), ...cbo];
  if (o.level !== "campaign") return [];
  const sets = await tx<{ meta_id: string }[]>`select meta_id from meta_objects where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and level = 'adset' and campaign_meta_id = ${o.meta_id}`;
  return [o.meta_id, ...sets.map((s) => s.meta_id)];
}

/** The end of an increase's measurement window: 00:00 account time after its last review day. */
export const measurementEnd = (tz: string, reviewTo: string): Date => localMidnight(tz, addDaysLocal(reviewTo, 1));

/** Unmatched entries that may act now: not applied yet, older than SETTLE_MS, made after `switchedOn`, locked for this transaction. */
async function actionable(tx: Db, brandId: string, adAccountId: string, since: Date, switchedOn: Date, now: Date): Promise<UnmatchedChange[]> {
  const all = await unmatchedChanges(tx, brandId, adAccountId, since);
  // an entry older than the owner's switch-on is treated like one from before the journal: it never acts
  const settled = all.filter((c) => c.at.getTime() <= now.getTime() - SETTLE_MS && c.at.getTime() >= switchedOn.getTime());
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
  // the owner's switch: off, nothing acts (the log was still read and stored)
  const use = await activityUse(tx, brandId);
  if (!use.on) return { held: 0, overrides: 0 };
  const [o] = await tx<{ oldest: Date | null }[]>`
    select min(effective_at) as oldest from increase_records where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'unresolved'`;
  const weekAgo = new Date(now.getTime() - OVERRIDE_DAYS * DAY_MS);
  const since = o?.oldest && new Date(o.oldest) < weekAgo ? new Date(o.oldest) : weekAgo;
  let held = 0;
  let overrides = 0;
  for (const c of await actionable(tx, brandId, adAccountId, since, use.since, now)) {
    const [obj] = await tx<ObjectRow[]>`
      select o.meta_id, o.level, o.parent_meta_id, o.name, o.management, c.management as campaign_management, o.campaign_meta_id, c.is_budget_owner as campaign_budget_owner
      from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
      where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = ${c.objectId}`;
    // activity on a campaign Ads Pilot does not manage (now) holds nothing, as when it was read; it is marked dealt with, so no
    // review waits on it
    if (!obj || obj.campaign_management !== "managed") {
      await tx`update meta_activity set applied_at = ${now} where id = ${c.id} and applied_at is null`;
      continue;
    }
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
      const candidates = await tx<{ id: string; account_timezone: string; review_to: string }[]>`
        select id, account_timezone, to_char(review_to, 'YYYY-MM-DD') as review_to from increase_records
        where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'unresolved' and budget_owner_meta_id = any(${owners}) and effective_at < ${c.at}
        for update`;
      // only a measurement whose window the edit lies in is held: an edit after the review days leaves a clean measurement alone
      const open = candidates.filter((r) => c.at.getTime() < measurementEnd(r.account_timezone, r.review_to).getTime());
      // a campaign that owns the budget and whose increase is being measured gets the same 7-day hold, so noon does not offer it
      // another raise (sibling ad sets are not touched)
      if (obj.level !== "campaign" && obj.campaign_meta_id && owners.includes(obj.campaign_meta_id)) {
        const [measured] = await tx`select 1 from increase_records where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and status = 'unresolved'
          and budget_owner_meta_id = ${obj.campaign_meta_id} and effective_at < ${c.at} limit 1`;
        if (measured) {
          const camp = await tx`
            update meta_objects set manual_override_until = ${until}, manual_override_note = ${OUTSIDE_EDIT_NOTE}
            where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and meta_id = ${obj.campaign_meta_id} and level = 'campaign' and management = 'managed'
              and (manual_override_until is null or manual_override_until < ${until})
            returning id`;
          overrides += camp.length;
        }
      }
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
 * Unmatched entries on these budget owners (or their ads, or their campaign, or, for a campaign budget, its ad sets and ads)
 * inside the measurement window (after `since`, before `until`) that have not acted yet: a review waits for them (they act once
 * older than SETTLE_MS). Entries after `now` are left for a later refresh; entries older than the owner's switch-on, or whose
 * time did not parse, never act and are never waited for; with the switch off there is nothing to wait for.
 */
export async function pendingOutsideEdits(tx: Db, brandId: string, adAccountId: string, owner: string, since: Date, until: Date, now: Date): Promise<Array<{ at: Date; kind: "budget" | "status" | "schedule" }>> {
  const use = await activityUse(tx, brandId);
  if (!use.on) return [];
  const rows = await tx<{ event_at: Date; kind: "budget" | "status" | "schedule" }[]>`
    select a.event_at, a.kind from meta_activity a
    where a.brand_id = ${brandId} and a.ad_account_meta_id = ${adAccountId} and a.match_state = 'unmatched' and a.applied_at is null and not a.time_unparsed
      and a.kind in ('budget', 'status', 'schedule') and a.event_at > ${since} and a.event_at >= ${use.since} and a.event_at < ${until} and a.event_at <= ${now}
      and (a.object_meta_id = ${owner}
        or a.object_meta_id in (select o.meta_id from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.level = 'ad' and o.parent_meta_id = ${owner})
        or a.object_meta_id in (select o.campaign_meta_id from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = ${owner})
        or a.object_meta_id in (select o.meta_id from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.level in ('adset', 'ad')
          and o.campaign_meta_id = ${owner} and o.meta_id <> ${owner}))
    order by a.event_at`;
  return rows.map((r) => ({ at: new Date(r.event_at), kind: r.kind }));
}
