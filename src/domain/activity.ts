import { createHash } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import { MetaApiError, PagingFault } from "@/meta/errors";
import { normalisedValue as normaliseJournalValue } from "@/meta/journal";
import type { AccountActivity } from "@/meta/types";
import { clockOf } from "@/lib/clock";
import { manilaDate } from "@/cycle/clock";
import { shortDate } from "@/cycle/format";
import { accountContext } from "./guards";
import type { AdapterFactory } from "./executor";

/**
 * Meta's account activity log (Part 3, D9 to D12), read only. Each entry is stored once per brand and account, and matched
 * (or not) to one row of the journal of Ads Pilot's own writes (src/meta/journal.ts: every write call any adapter makes is
 * recorded just before it is sent): whose change it was is decided by that journal, never by Meta's application id alone. Entries on campaigns Ads Pilot does not manage are counted
 * and ignored. Who made an edit is never read or stored, and neither is any name or free text from `extra_data`.
 * Nothing here writes to Meta. The daily cycle acts on the stored entries (src/cycle/outside-edits.ts) only for a brand whose
 * owner switched "Use Meta's activity log" on in Limits, and only on entries from that moment on; while it is off the log is
 * still read and stored (so it can be checked against real entries) and every review is checked by snapshots.
 */

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export type ActivityKind = "budget" | "status" | "schedule" | "created" | "other";

/**
 * Meta's event types Ads Pilot sorts into a kind (SEEN in Meta's Node.js Business SDK enum, and the docs' own
 * `update_campaign_duration`). Everything else is "other": counted, never acted on. There is no delete event for
 * campaigns, ad sets or ads; deletion is still found by the structure sync.
 */
export const EVENT_KINDS: Readonly<Record<string, ActivityKind>> = Object.freeze({
  update_campaign_budget: "budget",
  update_ad_set_budget: "budget",
  update_campaign_group_spend_cap: "budget",
  update_ad_set_spend_cap: "budget",
  update_campaign_budget_split: "budget",
  update_campaign_budget_scheduling_state: "budget",
  update_campaign_run_status: "status",
  update_ad_set_run_status: "status",
  update_ad_run_status: "status",
  update_ad_run_status_to_be_set_after_review: "status",
  update_adgroup_stop_delivery: "status",
  update_ad_set_duration: "schedule",
  update_campaign_schedule: "schedule",
  update_campaign_ad_scheduling: "schedule",
  update_campaign_duration: "schedule",
  create_campaign_group: "created",
  create_campaign_legacy: "created",
  create_ad_set: "created",
  create_ad: "created",
});

/** The kind of an event type; anything not listed (or not a plain own key) is "other". */
export function kindOf(eventType: string): ActivityKind {
  return Object.prototype.hasOwnProperty.call(EVENT_KINDS, eventType) ? EVENT_KINDS[eventType] : "other";
}

const VALUE_MAX = 200;
const EXTRA_MAX = 2000;

/** A value Meta reported as a string or a number, bounded and with control characters removed; null for anything else. */
function extraValue(v: unknown): string | null {
  const s = typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
  if (s === null) return null;
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, VALUE_MAX);
  return clean === "" ? null : clean;
}

/**
 * The old and new values in an entry's `extra_data` (a JSON string of UNVERIFIED shape, untrusted). Never throws: anything
 * that is not a JSON object with string or number `old_value` / `new_value` gives nulls. Each value is at most 200 characters.
 */
export function parseExtra(raw: string | null): { oldValue: string | null; newValue: string | null } {
  const none = { oldValue: null, newValue: null };
  if (typeof raw !== "string" || raw.length > EXTRA_MAX) return none;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return none;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return none;
  const r = o as Record<string, unknown>;
  return { oldValue: extraValue(r.old_value), newValue: extraValue(r.new_value) };
}

/** An entry's identity (Meta gives none): a hash of the fields that define it. Reading the same page twice stores nothing twice. */
export function entryKey(e: AccountActivity): string {
  return createHash("sha256").update(JSON.stringify([e.eventTime, e.eventType, e.objectId ?? "", e.extraData ?? ""])).digest("hex");
}

/**
 * ours: a journaled write of the app explains it. unmatched: none does (a person or another tool). unknown_object: the mirror
 * does not know the object yet; stored without values and looked at again on the next read. before_journal: older than the
 * journal's start for the account, so whose change it was cannot be told. ("unmanaged" is never stored.)
 */
export type MatchState = "ours" | "unmatched" | "unknown_object" | "before_journal";
/** An own write matches an entry Meta logged up to 10 minutes after we sent the write... */
export const RECEIPT_WINDOW_MS = 10 * 60_000;
/** ...or up to 2 minutes before it (clock drift). */
export const RECEIPT_SKEW_MS = 2 * 60_000;

export const ACTIVITY_CHECKED = "Edits checked by the activity log";
export const SNAPSHOTS_ONLY = "Edits checked by snapshots only";
export const LOG_ON = "Activity log: on";
export const logOff = (reason: string) => `Activity log: off. ${reason} Edits are checked by snapshots only.`;
export const REASON_PERMISSION = "Meta did not give this connection permission to read it.";
export const REASON_UNSUPPORTED = "Meta does not offer it for this account.";
/** The log exists, but Meta refused the way Ads Pilot pages through it (the cursor or a parameter). */
export const REASON_PAGING = "Meta serves it, but did not let Ads Pilot page through it for this account.";
/** Connections, for an account whose log has not been read yet (no good read on record). */
export const LOG_NOT_READ = "Activity log: not read yet";
/** Coverage only (never stored): the log has not been read for this account yet. */
export const REASON_NOT_READ = "Ads Pilot has not read it for this account yet.";
/** Coverage only (never stored): the period starts before the first read could reach. */
export const REASON_BEFORE_FIRST_READ = "Ads Pilot started reading it after this period began.";
/** Coverage only: the period starts before Ads Pilot recorded its own changes for the account. */
export const reasonBeforeJournal = (start: Date) => `Ads Pilot started recording its own changes on ${manilaDate(start)}; edits before that cannot be told apart.`;

/** The owner's switch in Limits (per brand, off by default), word for word. */
export const USE_ACTIVITY_LOG_LABEL = "Use Meta's activity log to notice changes made outside Ads Pilot";
export const USE_ACTIVITY_LOG_HELP = "Off: changes are noticed by comparing snapshots, as before. Switch on only after the live check in the docs.";
/** Coverage only: the owner has not switched the log on for this brand. */
export const REASON_NOT_SWITCHED_ON = "Not switched on yet";
/** Coverage only: the period starts before the owner switched the log on. */
export const reasonBeforeSwitch = (since: Date) => `Ads Pilot started using it on ${shortDate(manilaDate(since))}; edits before that are checked by snapshots.`;
/** Connections, for an account whose log is read while the owner's switch is off. */
export const LOG_READ_NOT_USED = "Activity log: read, not used yet (switch it on in Limits)";
/** Connections, when the switch is on and the last read failed after the last good one. */
export const logReadFailed = (on: Date) => `Activity log: on, but the last read failed on ${shortDate(manilaDate(on))}; increases wait until it is read`;
/** Coverage: the dates only a read cut short by the page budget left unread (I-2): checked by snapshots, never waited on. */
export const REASON_TOO_LONG = "That part of the log was too long to read";
/** Not available (C4 guard a): a page came back oldest first, so the read cannot tell where it has been. */
export const REASON_ORDER = "Meta returned the log in an order Ads Pilot does not expect.";
/** Coverage only (C4 guard b): a stored entry's time did not parse, so it may belong to any day of the week before its read. */
export const REASON_UNPARSED = "Some entries had a time Ads Pilot could not read";
/** Connections, while such a stretch exists in the last week (Manila dates, ascending). */
export const logTooLong = (dates: string[]) => `Activity log: on, but part of it was too long to read (${dates.map(shortDate).join(", ")}); those days are checked by snapshots`;
/** Connections (M-4), while an entry read in the last week whose time did not parse moves days to snapshots (Manila dates, ascending). */
export const logUnparsed = (dates: string[]) => `Activity log: on, but some entries had a time Ads Pilot could not read (${dates.map(shortDate).join(", ")}); those days are checked by snapshots`;

/** Whether the daily cycle acts on the log for this brand (the owner's switch), and since when. */
export async function activityUse(tx: Db, brandId: string): Promise<{ on: true; since: Date } | { on: false; since: null }> {
  const [r] = await tx<{ on: boolean; since: Date | null }[]>`
    select use_activity_log as on, use_activity_log_since as since from autopilot_settings where brand_id = ${brandId}`;
  // on without a switch-on time (never written by the app) counts as off: nothing may act from an unknown moment
  return r?.on && r.since ? { on: true, since: new Date(r.since) } : { on: false, since: null };
}

export type Coverage =
  | { state: "complete" }
  | { state: "incomplete"; missingDates: string[] } // Manila dates, ascending
  | { state: "not_available"; reason: string };

export interface ActivitySyncResult {
  /** Entries Meta returned (all pages read, whatever their campaign). */
  read: number;
  /** Entries stored for the first time. */
  stored: number;
  /** Entries on campaigns Ads Pilot does not manage (or on no object at all): counted, never stored, never acted on. */
  unmanaged: number;
  /** Entries on objects the mirror does not know yet: stored without values (part of `stored`), looked at again on the next read. */
  unknown: number;
  state: "on" | "not_available";
  /** Every page was read to the end with no error. */
  complete: boolean;
}

/** Meta's docs: the log returns one week's data by default. A longer time between good reads leaves a gap. */
const DEFAULT_WINDOW_MS = 7 * 86_400_000;
/**
 * At most this many pages per read, that is per refresh (25 to 100 entries each, so 250 to 1,000 entries, four refreshes a
 * day). The account's hourly call budget (about 200 calls) is shared with the structure and insights syncs: ten calls leave
 * them all of it they need, and a refresh never waits on a long log. A read cut short by this budget is not a fault: the
 * unread remainder is a gap marked "budget", and the dates only such a gap covers are "not available" (checked by snapshots,
 * I-2), since a later read, starting again from the newest entry, can only reach less far.
 */
export const PAGES_PER_READ = 10;
/**
 * Each read goes back to where the last good one ended (or the oldest gap in Meta's window), less this overlap for entries
 * Meta logs late, and stops there: the log is read newest first, so what lies further back was read already. The same 24
 * hours are matched again on every read.
 */
const READ_OVERLAP_MS = 24 * 3_600_000;

/** A span the log did not cover. `cause: "budget"`: left unread by a read cut short by the page budget (I-2); else a failed read. */
interface Gap { from: string; to: string; cause?: "budget" }
interface StateRow {
  capability: "on" | "not_available";
  reason: string | null;
  covered_from: Date | null;
  covered_until: Date | null;
  gaps: Gap[];
  last_attempt_at: Date | null;
  last_good_at: Date | null;
}

/** This app's id as Meta would log it on our own writes; the demo twin uses "demo_app" when none is configured. */
function ownAppId(): string | null {
  return env().META_APP_ID ?? (env().APP_ENV === "demo" ? "demo_app" : null);
}

/**
 * What a failed read means: Meta refused the log, or Ads Pilot cannot page through it (switched off with a plain reason:
 * snapshots, labelled), or the read is merely incomplete (a transient failure or a throttle: it waits for the next read).
 * A paging fault (a next page without a cursor, or a cursor that repeats) is the same structural fact as a refused cursor.
 */
function refusalOf(err: unknown, onCursor: boolean): string | null {
  if (err instanceof PagingFault) return REASON_PAGING;
  if (err instanceof OrderFault) return REASON_ORDER;
  if (!(err instanceof MetaApiError)) return null;
  if (err.errorClass === "permission") return REASON_PERMISSION;
  // an invalid request or an unsupported edge: on a later page it is the (UNVERIFIED) cursor parameter that was refused
  if (err.errorClass === "invalid" || err.errorClass === "not_found") return onCursor ? REASON_PAGING : REASON_UNSUPPORTED;
  return null;
}

/** A page came back oldest first (C4 guard a): the read stops, nothing is marked covered, and the log is not used. */
class OrderFault extends Error {}

/** The spans of `gaps` that lie outside [from, to]. */
function without(gaps: Gap[], from: Date, to: Date): Gap[] {
  const out: Gap[] = [];
  for (const g of gaps) {
    const a = Date.parse(g.from);
    const b = Date.parse(g.to);
    if (b <= from.getTime() || a >= to.getTime()) { out.push(g); continue; }
    if (a < from.getTime()) out.push({ ...g, from: g.from, to: from.toISOString() });
    if (b > to.getTime()) out.push({ ...g, from: to.toISOString(), to: g.to });
  }
  return out;
}

/** Spans sorted and joined where they touch or overlap (only spans of the same cause are joined). */
function mergeGaps(gaps: Gap[]): Gap[] {
  const sorted = gaps.filter((g) => Date.parse(g.to) > Date.parse(g.from)).sort((a, b) => (a.cause ?? "").localeCompare(b.cause ?? "") || Date.parse(a.from) - Date.parse(b.from));
  const out: Gap[] = [];
  for (const g of sorted) {
    const last = out.at(-1);
    if (last && last.cause === g.cause && Date.parse(g.from) <= Date.parse(last.to)) {
      if (Date.parse(g.to) > Date.parse(last.to)) last.to = g.to;
    } else out.push({ ...g });
  }
  return out;
}

/** The level an event type speaks of, when our mirror does not know the object. */
function levelFromEventType(t: string): "campaign" | "adset" | "ad" | "other" {
  if (/(^|_)ad_set(_|$)/.test(t)) return "adset";
  if (/(^|_)(campaign|campaign_group)(_|$)/.test(t)) return "campaign";
  if (/(^|_)(ad|adgroup)(_|$)/.test(t)) return "ad";
  return "other";
}

type ChangeKind = "budget" | "status" | "schedule";
const isChange = (k: ActivityKind): k is ChangeKind => k === "budget" || k === "status" || k === "schedule";

/** What a status word means for matching: Meta's INACTIVE is a pause. */
const STATUS_MEANS: Record<string, string> = { INACTIVE: "PAUSED" };

/**
 * The only form in which an entry's old or new value is stored or compared: a budget in minor units as digits, a status word
 * from the known set, a schedule as an ISO time. Anything else (and every other kind, such as a rename) is null: names and
 * free text Meta puts in `extra_data` are never stored. The journal of our own writes uses the same form.
 */
export function normalisedValue(kind: ActivityKind, raw: string | null): string | null {
  return normaliseJournalValue(kind, raw);
}

/** One row of the journal of Ads Pilot's own writes (src/meta/journal.ts) that can explain an entry. */
interface JournalRow { id: string; object_meta_id: string | null; object_level: string; parent_meta_id: string | null; kind: ActivityKind; new_value: string | null; sent_at: Date }

/** How an entry's reported value stands against a journal row's value. */
type Agreement = "free" | "agree" | "disagree" | "incomparable";
function agreement(kind: ActivityKind, reported: Reported, written: string | null): Agreement {
  if (!isChange(kind) || reported.state === "none") return "free"; // only the time, the object and the kind decide
  if (reported.state === "uncomparable" || written === null) return "incomparable";
  const r = reported.value;
  if (kind === "budget") return r === written ? "agree" : "disagree";
  if (kind === "status") return (STATUS_MEANS[r] ?? r) === (STATUS_MEANS[written] ?? written) ? "agree" : "disagree";
  return Math.floor(Date.parse(r) / 1000) === Math.floor(Date.parse(written) / 1000) ? "agree" : "disagree";
}

/** How far an entry lies from a journal row's send time; null when outside the window (2 minutes before it to 10 after). */
function distance(at: Date, sent: Date): number | null {
  const d = at.getTime() - sent.getTime();
  return d < -RECEIPT_SKEW_MS || d > RECEIPT_WINDOW_MS ? null : Math.abs(d);
}

/** Meta's reported new value: none, a normalised value, or one that could not be normalised (never stored as text). */
type Reported = { state: "none" } | { state: "value"; value: string } | { state: "uncomparable" };
function reportedOf(kind: ActivityKind, raw: string | null): Reported {
  if (!isChange(kind) || raw === null) return { state: "none" };
  const v = normalisedValue(kind, raw);
  return v === null ? { state: "uncomparable" } : { state: "value", value: v };
}

interface Candidate {
  key: string;
  rowId: string | null; // set for an entry stored earlier (re-matched, or an unknown object now known)
  eventType: string;
  applicationId: string | null;
  at: Date;
  kind: ActivityKind;
  objectId: string;
  level: "campaign" | "adset" | "ad" | "other";
  parent: string | null;
  reported: Reported;
  oldValue: string | null;
  newValue: string | null;
  /** Meta's event time did not parse: dated at the read, stored, never acted on. */
  unparsed: boolean;
  state: MatchState;
  journal: string | null;
  before: { state: string; journal: string | null } | null; // what an entry stored earlier said
}

/**
 * Pairs entries with journal rows one to one, nearest first (ties by entry time, entry key, row id). A pair needs the same
 * kind and object; a change entry lies in the row's window and its value agrees when both are comparable (a reported value
 * that cannot be compared pairs only when it is the row's single candidate). A "created" entry pairs with the created row
 * that returned its id; a created row whose answer was lost (no id) pairs with a created entry of the same level and parent
 * in its window.
 */
function assign(cands: Candidate[], rows: JournalRow[]): void {
  const pairs: Array<{ c: Candidate; r: JournalRow; d: number }> = [];
  for (const r of rows) {
    const fits = cands.filter((c) => {
      if (c.kind !== r.kind) return false;
      if (c.kind === "created") {
        if (r.object_meta_id !== null) return r.object_meta_id === c.objectId;
        return r.object_level === c.level && r.parent_meta_id !== null && r.parent_meta_id === c.parent && distance(c.at, r.sent_at) !== null;
      }
      return r.object_meta_id === c.objectId && distance(c.at, r.sent_at) !== null && agreement(c.kind, c.reported, r.new_value) !== "disagree";
    });
    for (const c of fits) {
      if (agreement(c.kind, c.reported, r.new_value) === "incomparable" && fits.length !== 1) continue;
      pairs.push({ c, r, d: Math.abs(c.at.getTime() - r.sent_at.getTime()) });
    }
  }
  pairs.sort((a, b) => a.d - b.d || a.c.at.getTime() - b.c.at.getTime() || (a.c.key < b.c.key ? -1 : a.c.key > b.c.key ? 1 : 0) || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
  const used = new Set<string>();
  for (const { c, r } of pairs) {
    if (c.journal !== null || used.has(r.id)) continue;
    c.state = "ours";
    c.journal = r.id;
    used.add(r.id);
  }
}

const LEVELS = new Set(["campaign", "adset", "ad"]);
/** Entries this recent are matched again, as one set, on every read; older ones keep their stored result. */
export const REMATCH_MS = 24 * 3_600_000;
/** First key of the transaction advisory lock taken around storing and matching one account's entries. */
export const ACTIVITY_LOCK = 5701;
/** An entry whose object the mirror still does not know after this long is deleted. */
export const UNKNOWN_KEEP_MS = 30 * 86_400_000;

/**
 * Stores the entries read and matches them against the journal of Ads Pilot's own writes. States: ours or unmatched (a
 * managed object), before_journal (older than the journal's start for the account: whose change it was cannot be told),
 * unknown_object (the mirror does not know the object yet: stored without values, looked at again on each read, deleted
 * after 30 days), or not stored at all (an unmanaged object: counted only). Entries of the last 24 hours are matched again
 * on every read, so a match made before a sibling entry or a journal outcome arrived is corrected.
 */
async function storeEntries(tx: Db, brandId: string, adAccountId: string, entries: AccountActivity[], now: Date): Promise<{ stored: number; unmanaged: number; unknown: number }> {
  let unmanaged = 0;
  let unknown = 0;
  // one store-and-match at a time per account: two concurrent reads would otherwise give one journal row to two entries
  await tx`select pg_advisory_xact_lock(${ACTIVITY_LOCK}, hashtext(${`${brandId}:${adAccountId}`}))`;
  // the journal is active for this account from now at the latest (its first journaled write may be earlier)
  await tx`insert into meta_journal_start (brand_id, ad_account_meta_id, started_at) values (${brandId}, ${adAccountId}, ${now}) on conflict (brand_id, ad_account_meta_id) do nothing`;
  const [{ started_at: start }] = await tx<{ started_at: Date }[]>`select started_at from meta_journal_start where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  await tx`delete from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unknown_object' and first_seen_at < ${new Date(now.getTime() - UNKNOWN_KEEP_MS)}`;

  const pending = await tx<{ id: string; entry_key: string; event_at: Date; event_type: string; kind: ActivityKind; object_meta_id: string }[]>`
    select id, entry_key, event_at, event_type, kind, object_meta_id from meta_activity
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unknown_object' and object_meta_id is not null`;
  const recent = await tx<{ id: string; entry_key: string; event_at: Date; event_type: string; kind: ActivityKind; object_meta_id: string; object_level: Candidate["level"];
    new_value: string | null; reported_uncomparable: boolean; match_state: string; matched_journal_id: string | null; application_match: boolean | null }[]>`
    select id, entry_key, event_at, event_type, kind, object_meta_id, object_level, new_value, reported_uncomparable, match_state, matched_journal_id, application_match from meta_activity
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state in ('ours', 'unmatched') and object_meta_id is not null
      and applied_at is null -- an entry a later task already acted on never flips
      and event_at >= ${new Date(now.getTime() - REMATCH_MS)}`;
  const keys = entries.map(entryKey);
  const ids = [...new Set([...entries.map((e) => e.objectId), ...pending.map((p) => p.object_meta_id), ...recent.map((r) => r.object_meta_id)].filter((x): x is string => !!x))];
  const mirror = new Map((await tx<{ meta_id: string; level: string; parent_meta_id: string | null; management: string | null }[]>`
    select o.meta_id, o.level, o.parent_meta_id, c.management
    from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
    where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = any(${ids})`).map((r) => [r.meta_id, r]));
  const known = new Set((await tx<{ entry_key: string }[]>`
    select entry_key from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and entry_key = any(${keys})`).map((r) => r.entry_key));
  const levelOf = (metaId: string, eventType: string) => {
    const l = mirror.get(metaId)?.level;
    return l ? (LEVELS.has(l) ? (l as Candidate["level"]) : "other") : levelFromEventType(eventType);
  };
  const appId = ownAppId();
  const appMatch = (a: string | null) => (a === null || appId === null ? null : a === appId);
  const readNow = new Map<string, AccountActivity>();
  entries.forEach((e, i) => readNow.set(keys[i], e));
  const make = (key: string, rowId: string | null, eventType: string, applicationId: string | null, at: Date, objectId: string, extraData: string | null, before: Candidate["before"], unparsed = false): Candidate => {
    const kind = kindOf(eventType);
    const { oldValue, newValue } = parseExtra(extraData);
    return {
      key, rowId, eventType, applicationId, at, kind, objectId, level: levelOf(objectId, eventType), parent: mirror.get(objectId)?.parent_meta_id ?? null,
      reported: reportedOf(kind, newValue), oldValue: normalisedValue(kind, oldValue), newValue: normalisedValue(kind, newValue), unparsed,
      state: at < start ? "before_journal" : "unmatched", journal: null, before,
    };
  };

  const cands: Candidate[] = [];
  const newUnknown: Array<{ key: string; e: AccountActivity; at: Date; unparsed: boolean }> = [];
  const seen = new Set<string>();
  for (const [i, e] of entries.entries()) {
    const key = keys[i];
    if (known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const t = Date.parse(e.eventTime);
    // a time that does not parse is dated at the read and marked: stored, never acted on (its real time is unknown)
    const unparsed = Number.isNaN(t);
    const at = unparsed ? now : new Date(t);
    if (!e.objectId) { unmanaged += 1; continue; } // on no object: counted, never stored
    const obj = mirror.get(e.objectId);
    if (!obj) { newUnknown.push({ key, e, at, unparsed }); continue; }
    if (obj.management !== "managed") { unmanaged += 1; continue; } // counted and ignored: never stored, never acted on
    cands.push(make(key, null, e.eventType, e.applicationId, at, e.objectId, e.extraData, null, unparsed));
  }
  // entries stored earlier on objects the mirror did not know: deleted once unmanaged, matched once managed, kept otherwise
  const gone: string[] = [];
  for (const p of pending) {
    const obj = mirror.get(p.object_meta_id);
    if (!obj) continue;
    if (obj.management !== "managed") { gone.push(p.id); continue; }
    const e = readNow.get(p.entry_key);
    cands.push(make(p.entry_key, p.id, p.event_type, e?.applicationId ?? null, p.event_at, p.object_meta_id, e?.extraData ?? null, { state: "unknown_object", journal: null }));
  }
  if (gone.length) await tx`delete from meta_activity where id = any(${gone})`;
  // the last 24 hours, matched again as one set with what was just read
  for (const r of recent) {
    if (r.event_at < start) continue;
    const c = make(r.entry_key, r.id, r.event_type, null, r.event_at, r.object_meta_id, null, { state: r.match_state, journal: r.matched_journal_id });
    c.reported = r.new_value !== null ? reportedOf(r.kind, r.new_value) : r.reported_uncomparable ? { state: "uncomparable" } : { state: "none" };
    c.newValue = r.new_value;
    cands.push(c);
  }

  const matchable = cands.filter((c) => c.state === "unmatched" && (isChange(c.kind) || c.kind === "created"));
  if (matchable.length) {
    const times = matchable.map((c) => c.at.getTime());
    const lo = new Date(Math.min(...times) - RECEIPT_WINDOW_MS);
    const hi = new Date(Math.max(...times) + RECEIPT_SKEW_MS);
    const objs = [...new Set(matchable.map((c) => c.objectId))];
    const parents = [...new Set(matchable.map((c) => c.parent).filter((x): x is string => !!x))];
    const rematched = cands.filter((c) => c.rowId).map((c) => c.rowId!);
    // journal rows Meta may have applied; a row already matched by an entry outside this set stays with it
    const rows = await tx<JournalRow[]>`
      select j.id, j.object_meta_id, j.object_level, j.parent_meta_id, j.kind, j.new_value, j.sent_at from meta_write_journal j
      where j.brand_id = ${brandId} and j.ad_account_meta_id = ${adAccountId} and j.outcome in ('accepted', 'unknown')
        and (
          (j.kind = 'created' and j.object_meta_id = any(${objs}))
          or (j.kind = 'created' and j.object_meta_id is null and j.parent_meta_id = any(${parents}) and j.sent_at between ${lo} and ${hi})
          or (j.kind in ('budget', 'status', 'schedule') and j.object_meta_id = any(${objs}) and j.sent_at between ${lo} and ${hi})
        )
        and not exists (select 1 from meta_activity a where a.matched_journal_id = j.id and not (a.id = any(${rematched})))
      order by j.id`;
    assign(matchable, rows);
    // creating an object may also log budget, status and schedule entries on it (UNVERIFIED): a change entry on an object within
    // the window of that object's own journaled creation is ours, whatever entry the creation itself was paired with
    const still = matchable.filter((c) => c.state === "unmatched" && isChange(c.kind));
    if (still.length) {
      const created = await tx<{ object_meta_id: string; sent_at: Date }[]>`
        select object_meta_id, sent_at from meta_write_journal
        where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'created' and outcome in ('accepted', 'unknown')
          and object_meta_id = any(${[...new Set(still.map((c) => c.objectId))]})`;
      for (const c of still) if (created.some((r) => r.object_meta_id === c.objectId && distance(c.at, r.sent_at) !== null)) c.state = "ours";
    }
  }

  let stored = 0;
  for (const c of cands) {
    if (c.rowId) {
      if (c.before && c.before.state === c.state && c.before.journal === c.journal) continue; // unchanged: idempotent
      await tx`update meta_activity set match_state = ${c.state}, matched_journal_id = ${c.journal}, object_level = ${c.level}, old_value = coalesce(old_value, ${c.oldValue}),
          new_value = coalesce(new_value, ${c.newValue}), reported_uncomparable = (reported_uncomparable or ${c.reported.state === "uncomparable"}),
          application_match = coalesce(application_match, ${appMatch(c.applicationId)})
        where id = ${c.rowId}`;
      continue;
    }
    const inserted = await tx`
      insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, application_match, old_value, new_value,
        reported_uncomparable, match_state, matched_journal_id, first_seen_at, time_unparsed)
      values (${brandId}, ${adAccountId}, ${c.key}, ${c.at}, ${c.eventType.slice(0, 80)}, ${c.kind}, ${c.objectId}, ${c.level}, ${appMatch(c.applicationId)}, ${c.oldValue}, ${c.newValue},
        ${c.reported.state === "uncomparable"}, ${c.state}, ${c.journal}, ${now}, ${c.unparsed})
      on conflict (brand_id, ad_account_meta_id, entry_key) do nothing returning id`;
    stored += inserted.length;
  }
  for (const u of newUnknown) {
    // an object the mirror does not know yet: kept with no values, looked at again on the next read
    const inserted = await tx`
      insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, application_match, match_state, first_seen_at,
        time_unparsed)
      values (${brandId}, ${adAccountId}, ${u.key}, ${u.at}, ${u.e.eventType.slice(0, 80)}, ${kindOf(u.e.eventType)}, ${u.e.objectId}, ${levelFromEventType(u.e.eventType)},
        ${appMatch(u.e.applicationId)}, 'unknown_object', ${now}, ${u.unparsed})
      on conflict (brand_id, ad_account_meta_id, entry_key) do nothing returning id`;
    stored += inserted.length;
    unknown += inserted.length;
  }
  return { stored, unmanaged, unknown };
}

/**
 * A read's outcome. ok: every page it needed was read, back to `from` (Meta's whole default window when null); `cut`: the
 * page budget ended it before it got back to where the last good read ended, so [last covered, from] is still unread.
 */
type ReadOutcome = { ok: true; from: Date | null; cut: boolean } | { ok: false; refusal: string | null };

/** Moves the account's coverage after a read: forward to `now` on a good read; a gap (and maybe "not available") otherwise. */
async function recordRead(tx: Db, brandId: string, adAccountId: string, now: Date, outcome: ReadOutcome): Promise<StateRow["capability"]> {
  const [prev] = await tx<StateRow[]>`
    select capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at from meta_activity_state
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} for update`;
  const coveredFrom = prev?.covered_from ?? new Date(now.getTime() - DEFAULT_WINDOW_MS);
  let gaps: Gap[] = [...(prev?.gaps ?? [])];
  let capability: StateRow["capability"] = prev?.capability ?? "on";
  let reason = prev?.reason ?? null;
  let coveredUntil = prev?.covered_until ?? null;
  let lastGood = prev?.last_good_at ?? null;
  if (outcome.ok) {
    // the default window reaches back one week: whatever lies between the last covered moment (or, with no good read yet,
    // the start of the first window) and the start of this window is a span the log never covered
    const windowStart = new Date(now.getTime() - DEFAULT_WINDOW_MS);
    const since = prev ? (prev.covered_until ?? prev.covered_from) : null;
    if (since && since.getTime() < windowStart.getTime()) gaps.push({ from: since.toISOString(), to: windowStart.toISOString() });
    // what this read reached back to: Meta's whole default window, or (stopped where the last good read ended, or cut short by
    // the page budget) the oldest entry it read. Gaps inside that span (a partial or failed read) are filled.
    const reached = outcome.from && outcome.from.getTime() > windowStart.getTime() ? outcome.from : windowStart;
    gaps = without(gaps, reached, now);
    // cut short by the page budget: the unread remainder, between what was covered before and what this read reached, is a gap
    // left by the budget (a failed read's gap there is replaced: this read got through, only its budget stopped it)
    const start = since && since.getTime() > windowStart.getTime() ? since : windowStart;
    if (outcome.cut && start.getTime() < reached.getTime()) {
      gaps = without(gaps, start, reached);
      gaps.push({ from: start.toISOString(), to: reached.toISOString(), cause: "budget" });
    }
    capability = "on";
    reason = null;
    coveredUntil = now;
    lastGood = now;
  } else {
    gaps.push({ from: (coveredUntil ?? coveredFrom).toISOString(), to: now.toISOString() });
    if (outcome.refusal) {
      capability = "not_available";
      reason = outcome.refusal;
    }
  }
  await tx`
    insert into meta_activity_state (brand_id, ad_account_meta_id, capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at)
    values (${brandId}, ${adAccountId}, ${capability}, ${reason}, ${coveredFrom}, ${coveredUntil}, ${tx.json(mergeGaps(gaps) as never)}, ${now}, ${lastGood})
    on conflict (brand_id, ad_account_meta_id) do update set capability = excluded.capability, reason = excluded.reason, covered_from = excluded.covered_from,
      covered_until = excluded.covered_until, gaps = excluded.gaps, last_attempt_at = excluded.last_attempt_at, last_good_at = excluded.last_good_at`;
  return capability;
}

/**
 * Reads the account's activity log (newest first, back to where the last good read ended less a day's overlap, at most
 * PAGES_PER_READ pages), stores each new entry once with its match, and moves the account's coverage. Never throws and never
 * writes to Meta: a failed, throttled or part-way read stores what it got and leaves a gap; a read cut short by the page
 * budget leaves a gap for the unread remainder only; a refusal (permission, unsupported, a refused cursor), a paging fault
 * (a next page without a cursor, a cursor that repeats) or a page oldest first (C4 guard a) switches the log off for the
 * account with a plain reason (never Meta's text). `now` stamps the state; it is the caller's application clock.
 */
export async function syncActivity(brandId: string, adAccountId: string, now: Date, factory: AdapterFactory = defaultFactory): Promise<ActivitySyncResult> {
  const result: ActivitySyncResult = { read: 0, stored: 0, unmanaged: 0, unknown: 0, state: "on", complete: false };
  let connectionId: string;
  try {
    const ctx = await withSystem((tx) => accountContext(tx, brandId, adAccountId));
    if (!ctx) return { ...result, state: (await withSystem((tx) => activityState(tx, brandId, adAccountId))).capability };
    connectionId = ctx.connectionId;
  } catch (err) {
    log.warn("activity: account lookup failed", { error: err instanceof Error ? err.message.slice(0, 200) : "unknown" });
    return result;
  }
  const got: AccountActivity[] = [];
  let failure: unknown = null;
  let onCursor = false;
  let reached: Date | null = null;
  let cut = false;
  try {
    // where the last good read ended (or the oldest gap inside Meta's window, so a later read fills it), less the overlap
    const st = await withSystem((tx) => tx<StateRow[]>`
      select capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at from meta_activity_state
      where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`);
    const windowStart = now.getTime() - DEFAULT_WINDOW_MS;
    let stopAt: number | null = null;
    if (st[0]?.covered_until) {
      const marks = [st[0].covered_until.getTime(), ...(st[0].gaps ?? []).filter((g) => Date.parse(g.to) > windowStart).map((g) => Date.parse(g.from))];
      const back = Math.min(...marks) - READ_OVERLAP_MS;
      stopAt = back > windowStart ? back : null;
    }
    const adapter = await factory(connectionId, "read");
    let cursor: string | null = null;
    const cursors = new Set<string>();
    let oldest: number | null = null;
    for (let i = 0; ; i++) {
      onCursor = cursor !== null;
      const page = await adapter.listAccountActivity(adAccountId, cursor);
      got.push(...page.items);
      // the log is read newest first (UNVERIFIED): a page whose first entry is older than its last is in the other order
      const times = page.items.map((e) => Date.parse(e.eventTime)).filter((t) => !Number.isNaN(t));
      if (times.length > 1 && times[0] < times[times.length - 1]) throw new OrderFault();
      for (const e of page.items) {
        const t = Date.parse(e.eventTime);
        if (!Number.isNaN(t) && (oldest === null || t < oldest)) oldest = t;
      }
      if (!page.nextCursor) break;
      if (cursors.has(page.nextCursor)) throw new PagingFault(); // a cursor that repeats never reaches the end
      cursors.add(page.nextCursor);
      // newest first: once the read is back where the last good read ended, what lies further back was read already
      if (stopAt !== null && oldest !== null && oldest <= stopAt) { reached = new Date(oldest); break; }
      // the page budget: the rest is left for the next refresh, never a fault
      if (i + 1 >= PAGES_PER_READ) { cut = true; reached = new Date(oldest ?? now.getTime()); break; }
      cursor = page.nextCursor;
    }
  } catch (err) {
    failure = err;
  }
  result.read = got.length;
  const outcome: ReadOutcome = failure === null ? { ok: true, from: reached, cut } : { ok: false, refusal: refusalOf(failure, onCursor) };
  try {
    const out = await withSystem(async (tx) => {
      const s = await storeEntries(tx, brandId, adAccountId, got, now);
      const capability = await recordRead(tx, brandId, adAccountId, now, outcome);
      return { ...s, capability };
    });
    return { ...result, stored: out.stored, unmanaged: out.unmanaged, unknown: out.unknown, state: out.capability, complete: outcome.ok && !outcome.cut };
  } catch (err) {
    // storing failed: nothing of this read counts; record only the gap (the read is incomplete)
    log.warn("activity: storing the read failed", { error: err instanceof Error ? err.message.slice(0, 200) : "unknown" });
    try {
      const capability = await withSystem((tx) => recordRead(tx, brandId, adAccountId, now, { ok: false, refusal: outcome.ok ? null : outcome.refusal }));
      return { ...result, state: capability, complete: false };
    } catch {
      return { ...result, complete: false };
    }
  }
}

/** The Manila dates a span touches, ascending (an end exactly at midnight does not touch the next date). */
function manilaDates(from: Date, to: Date): string[] {
  if (to.getTime() <= from.getTime()) return [];
  const out: string[] = [];
  const last = manilaDate(new Date(to.getTime() - 1));
  for (let t = from.getTime(); ; t += 86_400_000) {
    const d = manilaDate(new Date(t));
    if (!out.includes(d)) out.push(d);
    if (d >= last) break;
  }
  if (!out.includes(last)) out.push(last);
  return out;
}

/**
 * Whether the log covers `from` to `to` for the account. Not available when the owner has not switched it on for the brand
 * ("Not switched on yet") or switched it on after `from`, when the log is off for the account, was never read, or its first
 * read could not reach back to `from`. Incomplete, with the Manila dates, when a failed read's gap overlaps the period or the
 * last good read is before `to`. Not available ("That part of the log was too long to read") when the only dates left are
 * covered by a gap the page budget left (I-2), or while an entry whose time did not parse may belong to the period (C4
 * guard b: "Some entries had a time Ads Pilot could not read"). Otherwise complete.
 */
export async function coverage(tx: Db, brandId: string, adAccountId: string, from: Date, to: Date): Promise<Coverage> {
  const use = await activityUse(tx, brandId);
  if (!use.on) return { state: "not_available", reason: REASON_NOT_SWITCHED_ON };
  if (use.since.getTime() > from.getTime()) return { state: "not_available", reason: reasonBeforeSwitch(use.since) };
  const [s] = await tx<StateRow[]>`
    select capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at from meta_activity_state
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  if (!s) return { state: "not_available", reason: REASON_NOT_READ };
  if (s.capability === "not_available") return { state: "not_available", reason: s.reason ?? REASON_UNSUPPORTED };
  const [j] = await tx<{ started_at: Date }[]>`select started_at from meta_journal_start where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  if (!j) return { state: "not_available", reason: REASON_NOT_READ };
  if (j.started_at.getTime() > from.getTime()) return { state: "not_available", reason: reasonBeforeJournal(j.started_at) };
  if (!s.covered_from || s.covered_from.getTime() > from.getTime()) return { state: "not_available", reason: REASON_BEFORE_FIRST_READ };
  // C4 guard b: an entry whose time did not parse is dated at its read; its real time is in the week before that read
  const [odd] = await tx<{ n: number }[]>`
    select 1 as n from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and time_unparsed
      and event_at >= ${from} and event_at <= ${new Date(to.getTime() + DEFAULT_WINDOW_MS)} limit 1`;
  if (odd) return { state: "not_available", reason: REASON_UNPARSED };
  const { failed: dates, budget } = gapDates(s.gaps ?? [], from, to);
  const until = s.covered_until?.getTime() ?? null;
  if (until === null || until < to.getTime()) for (const d of manilaDates(new Date(Math.max(until ?? from.getTime(), from.getTime())), to)) dates.add(d);
  if (dates.size) return { state: "incomplete", missingDates: [...dates].sort() };
  return budget.size ? { state: "not_available", reason: REASON_TOO_LONG } : { state: "complete" };
}

/** The Manila dates of `from` to `to` that failed reads' gaps touch, and those only a page-budget gap touches. */
function gapDates(gaps: Gap[], from: Date, to: Date): { failed: Set<string>; budget: Set<string> } {
  const failed = new Set<string>();
  const budget = new Set<string>();
  for (const g of gaps) {
    const a = Math.max(Date.parse(g.from), from.getTime());
    const b = Math.min(Date.parse(g.to), to.getTime());
    if (b > a) for (const d of manilaDates(new Date(a), new Date(b))) (g.cause === "budget" ? budget : failed).add(d);
  }
  for (const d of failed) budget.delete(d);
  return { failed, budget };
}

export interface UnmatchedChange {
  id: string;
  at: Date;
  kind: "budget" | "status" | "schedule";
  objectId: string;
  level: "campaign" | "adset" | "ad";
  oldValue: string | null;
  newValue: string | null;
}

/** Budget, status and schedule changes on managed objects that no receipt of ours explains, since `since`, in time order. */
export async function unmatchedChanges(tx: Db, brandId: string, adAccountId: string, since: Date): Promise<UnmatchedChange[]> {
  const rows = await tx<{ id: string; event_at: Date; kind: UnmatchedChange["kind"]; object_meta_id: string; object_level: UnmatchedChange["level"]; old_value: string | null; new_value: string | null }[]>`
    select id, event_at, kind, object_meta_id, object_level, old_value, new_value from meta_activity
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unmatched' and not time_unparsed
      and kind in ('budget', 'status', 'schedule') and object_level in ('campaign', 'adset', 'ad') and object_meta_id is not null and event_at >= ${since}
    order by event_at, id`;
  return rows.map((r) => ({ id: r.id, at: r.event_at, kind: r.kind, objectId: r.object_meta_id, level: r.object_level, oldValue: r.old_value, newValue: r.new_value }));
}

/** The account's log as Connections shows it: on, or off with its plain reason; and how far it is covered. */
export async function activityState(tx: Db, brandId: string, adAccountId: string): Promise<{ capability: "on" | "not_available"; reason: string | null; coveredUntil: Date | null }> {
  const [s] = await tx<{ capability: "on" | "not_available"; reason: string | null; covered_until: Date | null }[]>`
    select capability, reason, covered_until from meta_activity_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  return s ? { capability: s.capability, reason: s.reason, coveredUntil: s.covered_until } : { capability: "on", reason: null, coveredUntil: null };
}

/** The Manila dates of the last week (to `now`) that only a page-budget gap left unread (Connections, I-2). */
async function tooLongDates(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<string[]> {
  const [s] = await tx<{ gaps: Gap[] | null }[]>`select gaps from meta_activity_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  return [...gapDates(s?.gaps ?? [], new Date(now.getTime() - DEFAULT_WINDOW_MS), now).budget].sort();
}

/**
 * The Manila dates that stored entries whose time did not parse, read in the last week (to `now`), move to snapshots
 * (Connections, M-4). Such an entry is dated at its read R and makes every period from R minus a week to R "not
 * available" (coverage), so each such week is named whole.
 */
async function unparsedDates(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<string[]> {
  const since = now.getTime() - DEFAULT_WINDOW_MS;
  const rows = await tx<{ event_at: Date }[]>`
    select distinct event_at from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and time_unparsed
      and event_at >= ${new Date(since)} and event_at <= ${now}`;
  const out = new Set<string>();
  for (const r of rows) for (const d of manilaDates(new Date(r.event_at.getTime() - DEFAULT_WINDOW_MS), r.event_at)) out.add(d);
  return [...out].sort();
}

/** When the account's log was last read with no error, and when a read was last tried (Connections, F3). */
export async function activityReads(tx: Db, brandId: string, adAccountId: string): Promise<{ lastAttemptAt: Date | null; lastGoodAt: Date | null }> {
  const [s] = await tx<{ last_attempt_at: Date | null; last_good_at: Date | null }[]>`
    select last_attempt_at, last_good_at from meta_activity_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  return { lastAttemptAt: s?.last_attempt_at ?? null, lastGoodAt: s?.last_good_at ?? null };
}

/**
 * The one plain line Connections shows for an account's log: off with its reason, not read yet, read but not used (the
 * owner's switch is off), on but its last read failed (increases wait), on but part of it was too long to read (those dates
 * are checked by snapshots), on but some entries had a time it could not read (those dates are checked by snapshots), or
 * on. `used`: the brand's switch.
 */
export function activityLine(st: { capability: "on" | "not_available"; reason: string | null; coveredUntil: Date | null }, used: boolean,
  reads: { lastAttemptAt: Date | null; lastGoodAt: Date | null } = { lastAttemptAt: null, lastGoodAt: null }, tooLong: string[] = [], unparsed: string[] = []): string {
  if (st.capability === "not_available") return logOff(st.reason ?? REASON_UNSUPPORTED);
  if (st.coveredUntil === null) return LOG_NOT_READ;
  if (!used) return LOG_READ_NOT_USED;
  if (reads.lastAttemptAt && reads.lastGoodAt && reads.lastAttemptAt.getTime() > reads.lastGoodAt.getTime()) return logReadFailed(reads.lastAttemptAt);
  if (tooLong.length) return logTooLong(tooLong);
  if (unparsed.length) return logUnparsed(unparsed);
  return LOG_ON;
}

/**
 * Connections' line for one brand's ad account: its log state, the brand's switch, its last reads, what was too long to read
 * and the days entries with an unreadable time move to snapshots.
 */
export async function connectionsLine(tx: Db, brandId: string, adAccountId: string): Promise<string> {
  const now = await clockOf(tx);
  return activityLine(await activityState(tx, brandId, adAccountId), (await activityUse(tx, brandId)).on, await activityReads(tx, brandId, adAccountId),
    await tooLongDates(tx, brandId, adAccountId, now), await unparsedDates(tx, brandId, adAccountId, now));
}
