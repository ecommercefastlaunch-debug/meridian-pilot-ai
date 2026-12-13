import { createHash } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { adapterForConnection } from "@/meta";
import { MetaApiError, PagingFault } from "@/meta/errors";
import type { AccountActivity } from "@/meta/types";
import { manilaDate } from "@/cycle/clock";
import { accountContext } from "./guards";
import type { AdapterFactory } from "./executor";

/**
 * Meta's account activity log (Part 3, D9 to D12), read only. Each entry is stored once per brand and account, and matched
 * (or not) to one of Ads Pilot's own receipts: whose change it was is decided by a receipt, never by Meta's application id
 * alone. Entries on campaigns Ads Pilot does not manage are counted and ignored. Who made an edit is never read or stored.
 * Nothing here writes to Meta, and nothing in the daily cycle acts on it yet: this is a library.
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

export type MatchState = "ours" | "unmatched" | "unmanaged";
/** A receipt matches an entry Meta logged up to 10 minutes after we sent the write... */
export const RECEIPT_WINDOW_MS = 10 * 60_000;
/** ...or up to 2 minutes before it (clock drift). */
export const RECEIPT_SKEW_MS = 2 * 60_000;
/** An object our own launch created is ours for 30 minutes after Meta's created time. */
export const CREATED_GRACE_MS = 30 * 60_000;

export const ACTIVITY_CHECKED = "Edits checked by the activity log";
export const SNAPSHOTS_ONLY = "Edits checked by snapshots only";
export const LOG_ON = "Activity log: on";
export const logOff = (reason: string) => `Activity log: off. ${reason} Edits are checked by snapshots only.`;
export const REASON_PERMISSION = "Meta did not give this connection permission to read it.";
export const REASON_UNSUPPORTED = "Meta does not offer it for this account.";
/** Coverage only (never stored): the log has not been read for this account yet. */
export const REASON_NOT_READ = "Ads Pilot has not read it for this account yet.";
/** Coverage only (never stored): the period starts before the first read could reach. */
export const REASON_BEFORE_FIRST_READ = "Ads Pilot started reading it after this period began.";

export type Coverage =
  | { state: "complete" }
  | { state: "incomplete"; missingDates: string[] } // Manila dates, ascending
  | { state: "not_available"; reason: string };

export interface ActivitySyncResult {
  /** Entries Meta returned (all pages read, whatever their campaign). */
  read: number;
  /** Entries stored for the first time. */
  stored: number;
  /** Entries on campaigns Ads Pilot does not manage (or on no known object): counted, never stored, never acted on. */
  unmanaged: number;
  state: "on" | "not_available";
  /** Every page was read to the end with no error. */
  complete: boolean;
}

/** Meta's docs: the log returns one week's data by default. A longer time between good reads leaves a gap. */
const DEFAULT_WINDOW_MS = 7 * 86_400_000;
/** At most this many pages per read (25 to 100 entries each): a listing that never ends is a fault of the read. */
const MAX_PAGES = 200;

interface Gap { from: string; to: string }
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

/** What a failed read means: Meta refused the log (switched off with a plain reason) or the read is merely incomplete. */
function refusalOf(err: unknown): string | null {
  if (!(err instanceof MetaApiError) || err instanceof PagingFault) return null;
  if (err.errorClass === "permission") return REASON_PERMISSION;
  // an invalid request (the edge, or the UNVERIFIED cursor parameter, refused) or an unsupported edge
  if (err.errorClass === "invalid" || err.errorClass === "not_found") return REASON_UNSUPPORTED;
  return null;
}

/** Spans sorted and joined where they touch or overlap. */
function mergeGaps(gaps: Gap[]): Gap[] {
  const sorted = gaps.filter((g) => Date.parse(g.to) > Date.parse(g.from)).sort((a, b) => Date.parse(a.from) - Date.parse(b.from));
  const out: Gap[] = [];
  for (const g of sorted) {
    const last = out.at(-1);
    if (last && Date.parse(g.from) <= Date.parse(last.to)) {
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

const STATUS_OF: Record<string, string> = { ACTIVE: "ACTIVE", PAUSED: "PAUSED", INACTIVE: "PAUSED" };

interface Receipt { id: string; action: string; params: Record<string, unknown>; sent: Date }

/** The kinds of change a receipt made, and the new value it set for each kind (null when it cannot be compared). */
function receiptKinds(r: Receipt): Array<{ kind: "budget" | "status" | "schedule"; value: string | null }> {
  const end = typeof r.params.new_end_time === "string" ? r.params.new_end_time : null;
  const schedule = end !== null ? [{ kind: "schedule" as const, value: end }] : [];
  switch (r.action) {
    case "change_budget":
      return [{ kind: "budget", value: r.params.new_daily_budget_minor === undefined ? null : String(r.params.new_daily_budget_minor) }, ...schedule];
    case "pause":
    case "emergency_pause":
      return [{ kind: "status", value: "PAUSED" }];
    case "resume":
    case "activate":
      return [{ kind: "status", value: "ACTIVE" }, ...schedule];
    default:
      return [];
  }
}

/** Whether an entry's reported new value agrees with what the receipt set. A value Meta did not report (or in an unknown form) is not compared. */
function sameValue(kind: "budget" | "status" | "schedule", reported: string | null, sent: string | null): boolean {
  if (reported === null || sent === null) return true;
  if (kind === "budget") return /^\d+$/.test(reported) ? reported === sent : true;
  if (kind === "status") {
    const s = STATUS_OF[reported.trim().toUpperCase()];
    return s === undefined ? true : s === sent;
  }
  const a = Date.parse(reported);
  const b = Date.parse(sent);
  return Number.isNaN(a) || Number.isNaN(b) ? true : Math.floor(a / 1000) === Math.floor(b / 1000);
}

interface Prepared {
  e: AccountActivity;
  key: string;
  at: Date;
  kind: ActivityKind;
  objectId: string;
  level: "campaign" | "adset" | "ad" | "other";
  oldValue: string | null;
  newValue: string | null;
  launched: boolean;
}

/** Stores the entries read (oldest first), each matched or not. Returns how many were new and how many were ignored as unmanaged. */
async function storeEntries(tx: Db, brandId: string, adAccountId: string, entries: AccountActivity[], now: Date): Promise<{ stored: number; unmanaged: number }> {
  let unmanaged = 0;
  if (!entries.length) return { stored: 0, unmanaged };
  const ids = [...new Set(entries.map((e) => e.objectId).filter((x): x is string => !!x))];
  const mirror = new Map((await tx<{ meta_id: string; level: string; management: string | null }[]>`
    select o.meta_id, o.level, c.management
    from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
    where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = any(${ids})`).map((r) => [r.meta_id, r]));
  // objects one of our own launches created (the legacy launcher, discovery tests, scheduled items and audience tests)
  const launched = new Set((await tx<{ id: string }[]>`
    select meta_id as id from launch_steps where brand_id = ${brandId} and meta_id = any(${ids})
    union select unnest(array[campaign_meta_id, adset_meta_id, ad_meta_id]) from discovery_tests where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}
      and (campaign_meta_id = any(${ids}) or adset_meta_id = any(${ids}) or ad_meta_id = any(${ids}))
    union select unnest(array[campaign_meta_id, adset_meta_id, ad_meta_id]) from schedule_items where brand_id = ${brandId}
      and (campaign_meta_id = any(${ids}) or adset_meta_id = any(${ids}) or ad_meta_id = any(${ids}))
    union select adset_meta_id from launch_audiences where brand_id = ${brandId} and adset_meta_id = any(${ids})`).map((r) => r.id).filter(Boolean));
  const keys = entries.map(entryKey);
  const known = new Set((await tx<{ entry_key: string }[]>`
    select entry_key from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and entry_key = any(${keys})`).map((r) => r.entry_key));

  const prepared: Prepared[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const key = entryKey(e);
    if (known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const obj = e.objectId ? mirror.get(e.objectId) : undefined;
    const ours = !!e.objectId && launched.has(e.objectId);
    if (!e.objectId || (!obj && !ours) || (obj && obj.management !== "managed" && !ours)) {
      unmanaged += 1; // counted and ignored: never stored, never acted on
      continue;
    }
    const t = Date.parse(e.eventTime);
    const { oldValue, newValue } = parseExtra(e.extraData);
    prepared.push({
      e, key, at: Number.isNaN(t) ? now : new Date(t), kind: kindOf(e.eventType), objectId: e.objectId, oldValue, newValue, launched: ours,
      level: obj ? (obj.level === "campaign" || obj.level === "adset" || obj.level === "ad" ? obj.level : "other") : levelFromEventType(e.eventType),
    });
  }
  prepared.sort((a, b) => a.at.getTime() - b.at.getTime());

  // Meta's own created time of each object our launch created: its "created" entry, stored earlier or read now
  const createdAt = new Map<string, Date>();
  const launchedIds = [...new Set(prepared.filter((p) => p.launched).map((p) => p.objectId))];
  if (launchedIds.length) {
    for (const r of await tx<{ object_meta_id: string; at: Date }[]>`
      select object_meta_id, min(event_at) as at from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'created' and object_meta_id = any(${launchedIds})
      group by object_meta_id`) createdAt.set(r.object_meta_id, r.at);
  }
  for (const p of prepared) {
    if (p.launched && p.kind === "created" && (!createdAt.has(p.objectId) || p.at < createdAt.get(p.objectId)!)) createdAt.set(p.objectId, p.at);
  }

  // a receipt matches one entry of each kind it made, at most
  const used = new Set((await tx<{ k: string }[]>`
    select matched_proposal_id::text || ':' || kind as k from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and matched_proposal_id is not null`).map((r) => r.k));
  const appId = ownAppId();
  let stored = 0;
  for (const p of prepared) {
    let state: MatchState = "unmatched";
    let proposal: string | null = null;
    const created = createdAt.get(p.objectId);
    if (p.launched && (p.kind === "created" || (created && p.at.getTime() >= created.getTime() && p.at.getTime() <= created.getTime() + CREATED_GRACE_MS))) {
      state = "ours";
    } else if (p.kind === "budget" || p.kind === "status" || p.kind === "schedule") {
      const kind = p.kind;
      const receipts = await tx<Receipt[]>`
        select p.id, p.action, p.params, coalesce(pa.dispatched_at, p.executed_at) as sent
        from proposals p
        left join lateral (select min(dispatched_at) as dispatched_at from plan_actions where proposal_id = p.id and dispatched_at is not null) pa on true
        where p.brand_id = ${brandId} and p.target_meta_id = ${p.objectId}
          and p.action in ('change_budget', 'pause', 'emergency_pause', 'resume', 'activate')
          and coalesce(pa.dispatched_at, p.executed_at) between ${new Date(p.at.getTime() - RECEIPT_WINDOW_MS)} and ${new Date(p.at.getTime() + RECEIPT_SKEW_MS)}`;
      const fits = receipts
        .filter((r) => !used.has(`${r.id}:${kind}`) && receiptKinds(r).some((k) => k.kind === kind && sameValue(kind, p.newValue, k.value)))
        .sort((a, b) => Math.abs(a.sent.getTime() - p.at.getTime()) - Math.abs(b.sent.getTime() - p.at.getTime()));
      if (fits[0]) {
        state = "ours";
        proposal = fits[0].id;
        used.add(`${fits[0].id}:${kind}`);
      }
    }
    const applicationMatch = p.e.applicationId === null || appId === null ? null : p.e.applicationId === appId;
    const inserted = await tx`
      insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, application_match, old_value, new_value,
        match_state, matched_proposal_id, first_seen_at)
      values (${brandId}, ${adAccountId}, ${p.key}, ${p.at}, ${p.e.eventType.slice(0, 80)}, ${p.kind}, ${p.objectId}, ${p.level}, ${applicationMatch}, ${p.oldValue}, ${p.newValue},
        ${state}, ${proposal}, ${now})
      on conflict (brand_id, ad_account_meta_id, entry_key) do nothing returning id`;
    stored += inserted.length;
  }
  return { stored, unmanaged };
}

/** Moves the account's coverage after a read: forward to `now` on a good read; a gap (and maybe "not available") otherwise. */
async function recordRead(tx: Db, brandId: string, adAccountId: string, now: Date, outcome: { ok: true } | { ok: false; refusal: string | null }): Promise<StateRow["capability"]> {
  const [prev] = await tx<StateRow[]>`
    select capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at from meta_activity_state
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} for update`;
  const coveredFrom = prev?.covered_from ?? new Date(now.getTime() - DEFAULT_WINDOW_MS);
  const gaps: Gap[] = [...(prev?.gaps ?? [])];
  let capability: StateRow["capability"] = prev?.capability ?? "on";
  let reason = prev?.reason ?? null;
  let coveredUntil = prev?.covered_until ?? null;
  let lastGood = prev?.last_good_at ?? null;
  if (outcome.ok) {
    // the default window reaches back one week: a longer time since the last good read is a span the log never covered
    if (lastGood && now.getTime() - lastGood.getTime() > DEFAULT_WINDOW_MS) gaps.push({ from: lastGood.toISOString(), to: new Date(now.getTime() - DEFAULT_WINDOW_MS).toISOString() });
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
 * Reads the account's activity log (Meta's default window, every page), stores each new entry once with its match, and
 * moves the account's coverage. Never throws and never writes to Meta: a failed, throttled or part-way read stores what it
 * got and leaves a gap; a refusal (permission, unsupported, or a refused cursor) switches the log off for the account with a
 * plain reason (never Meta's text). `now` stamps the state; it is the caller's application clock.
 */
export async function syncActivity(brandId: string, adAccountId: string, now: Date, factory: AdapterFactory = defaultFactory): Promise<ActivitySyncResult> {
  const result: ActivitySyncResult = { read: 0, stored: 0, unmanaged: 0, state: "on", complete: false };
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
  try {
    const adapter = await factory(connectionId, "read");
    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (let i = 0; ; i++) {
      if (i >= MAX_PAGES) throw new PagingFault();
      const page = await adapter.listAccountActivity(adAccountId, cursor);
      got.push(...page.items);
      if (!page.nextCursor) break;
      if (cursors.has(page.nextCursor)) throw new PagingFault(); // a cursor that repeats never reaches the end
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch (err) {
    failure = err;
  }
  result.read = got.length;
  const outcome = failure === null ? ({ ok: true } as const) : ({ ok: false, refusal: refusalOf(failure) } as const);
  try {
    const out = await withSystem(async (tx) => {
      const s = await storeEntries(tx, brandId, adAccountId, got, now);
      const capability = await recordRead(tx, brandId, adAccountId, now, outcome);
      return { ...s, capability };
    });
    return { ...result, stored: out.stored, unmanaged: out.unmanaged, state: out.capability, complete: outcome.ok };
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
 * Whether the log covers `from` to `to` for the account. Not available when the log is off for it, was never read, or its
 * first read could not reach back to `from`. Incomplete, with the Manila dates, when a gap overlaps the period or the last
 * good read is before `to`. Otherwise complete.
 */
export async function coverage(tx: Db, brandId: string, adAccountId: string, from: Date, to: Date): Promise<Coverage> {
  const [s] = await tx<StateRow[]>`
    select capability, reason, covered_from, covered_until, gaps, last_attempt_at, last_good_at from meta_activity_state
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}`;
  if (!s) return { state: "not_available", reason: REASON_NOT_READ };
  if (s.capability === "not_available") return { state: "not_available", reason: s.reason ?? REASON_UNSUPPORTED };
  if (!s.covered_from || s.covered_from.getTime() > from.getTime()) return { state: "not_available", reason: REASON_BEFORE_FIRST_READ };
  const dates = new Set<string>();
  for (const g of s.gaps ?? []) {
    const a = Math.max(Date.parse(g.from), from.getTime());
    const b = Math.min(Date.parse(g.to), to.getTime());
    if (b > a) for (const d of manilaDates(new Date(a), new Date(b))) dates.add(d);
  }
  const until = s.covered_until?.getTime() ?? null;
  if (until === null || until < to.getTime()) for (const d of manilaDates(new Date(Math.max(until ?? from.getTime(), from.getTime())), to)) dates.add(d);
  return dates.size ? { state: "incomplete", missingDates: [...dates].sort() } : { state: "complete" };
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
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unmatched'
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
