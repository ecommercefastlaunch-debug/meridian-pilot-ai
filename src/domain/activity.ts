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
 * (or not) to one of Ads Pilot's own writes, rebuilt from the records its write paths already leave: whose change it was is
 * decided by such a record, never by Meta's application id alone. Entries on campaigns Ads Pilot does not manage are counted
 * and ignored. Who made an edit is never read or stored, and neither is any name or free text from `extra_data`.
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

/**
 * ours: one of the app's own writes explains it. unmatched: none does (a person or another tool). unknown_object: the mirror
 * does not know the object yet; stored without values and looked at again on the next read. ("unmanaged" is never stored.)
 */
export type MatchState = "ours" | "unmatched" | "unknown_object";
/** An own write matches an entry Meta logged up to 10 minutes after we sent the write... */
export const RECEIPT_WINDOW_MS = 10 * 60_000;
/** ...or up to 2 minutes before it (clock drift). */
export const RECEIPT_SKEW_MS = 2 * 60_000;
/** The one time-only fallback: a status change on an object our own launch created (launch_steps, done) within 30 minutes of Meta's created time. */
export const CREATED_GRACE_MS = 30 * 60_000;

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
function refusalOf(err: unknown, onCursor: boolean): string | null {
  if (!(err instanceof MetaApiError) || err instanceof PagingFault) return null;
  if (err.errorClass === "permission") return REASON_PERMISSION;
  // an invalid request or an unsupported edge: on a later page it is the (UNVERIFIED) cursor parameter that was refused
  if (err.errorClass === "invalid" || err.errorClass === "not_found") return onCursor ? REASON_PAGING : REASON_UNSUPPORTED;
  return null;
}

/** The spans of `gaps` that lie outside [from, to]. */
function without(gaps: Gap[], from: Date, to: Date): Gap[] {
  const out: Gap[] = [];
  for (const g of gaps) {
    const a = Date.parse(g.from);
    const b = Date.parse(g.to);
    if (b <= from.getTime() || a >= to.getTime()) { out.push(g); continue; }
    if (a < from.getTime()) out.push({ from: g.from, to: from.toISOString() });
    if (b > to.getTime()) out.push({ from: to.toISOString(), to: g.to });
  }
  return out;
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

type ChangeKind = "budget" | "status" | "schedule";
const isChange = (k: ActivityKind): k is ChangeKind => k === "budget" || k === "status" || k === "schedule";

const STATUS_WORDS = new Set(["ACTIVE", "PAUSED", "INACTIVE", "DELETED", "ARCHIVED"]);
/** What a status word means for matching: Meta's INACTIVE is a pause. */
const STATUS_MEANS: Record<string, string> = { INACTIVE: "PAUSED" };

/**
 * The only form in which an entry's old or new value is stored or compared: a budget in minor units as digits, a status word
 * from the known set, a schedule as an ISO time. Anything else (and every other kind, such as a rename) is null: names and
 * free text Meta puts in `extra_data` are never stored.
 */
export function normalisedValue(kind: ActivityKind, raw: string | null): string | null {
  if (raw === null) return null;
  const s = raw.trim();
  if (kind === "budget") return /^\d{1,18}$/.test(s) ? s.replace(/^0+(?=\d)/, "") : null;
  if (kind === "status") {
    const u = s.toUpperCase();
    return STATUS_WORDS.has(u) ? u : null;
  }
  if (kind === "schedule") {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return null;
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

/**
 * One write Ads Pilot itself sent to Meta, rebuilt from the records the write paths already leave: the object, the kind
 * of change, the value it set when known, and when it was sent (a span for an emergency run). `key` names it for good, so
 * a write matches one entry at most, across reads.
 */
interface OwnWrite { key: string; objectId: string; kind: ChangeKind; value: string | null; from: Date; to: Date; proposalId: string | null }

/** How an entry's reported value stands against an own write's value. */
type Agreement = "free" | "agree" | "disagree" | "incomparable";
function agreement(kind: ChangeKind, reported: string | null, written: string | null): Agreement {
  if (reported === null) return "free"; // Meta reported no value: only the time and the kind decide
  const r = normalisedValue(kind, reported);
  if (r === null || written === null) return "incomparable";
  if (kind === "budget") return r === written ? "agree" : "disagree";
  if (kind === "status") return (STATUS_MEANS[r] ?? r) === (STATUS_MEANS[written] ?? written) ? "agree" : "disagree";
  return Math.floor(Date.parse(r) / 1000) === Math.floor(Date.parse(written) / 1000) ? "agree" : "disagree";
}

/** How far an entry lies from an own write; null when outside its window (2 minutes before it to 10 minutes after). */
function distance(at: Date, w: OwnWrite): number | null {
  const t = at.getTime();
  if (t < w.from.getTime() - RECEIPT_SKEW_MS || t > w.to.getTime() + RECEIPT_WINDOW_MS) return null;
  return t < w.from.getTime() ? w.from.getTime() - t : t > w.to.getTime() ? t - w.to.getTime() : 0;
}

const digits = (v: unknown): string | null => (v === undefined || v === null ? null : normalisedValue("budget", String(v)));
const isoTime = (v: unknown): string | null => (typeof v === "string" ? normalisedValue("schedule", v) : null);

/**
 * Every own write that may explain an entry on `objectIds` between `lo` and `hi` (send times). Read only; the sources are:
 * proposals that were sent (executed or ambiguous, at `coalesce(dispatched_at, executed_at)`), the daily cycle's plan actions
 * (at their dispatch, unless failed or skipped), a reschedule of an existing test ad set (`schedule_delivery`), a legacy
 * launch's activation (its proposal and its done steps), emergency runs (their span and what each requested), and the
 * scheduler's and batch publisher's switch-on, pause-back and cancel (`schedule_events` on the item's objects).
 */
async function ownWrites(tx: Db, brandId: string, objectIds: string[], created: Set<string>, lo: Date, hi: Date): Promise<OwnWrite[]> {
  const out = new Map<string, OwnWrite>();
  const want = new Set(objectIds);
  const add = (w: OwnWrite) => {
    if (want.has(w.objectId) && !out.has(w.key)) out.set(w.key, w);
  };
  const at1 = (key: string, objectId: string, kind: ChangeKind, value: string | null, sent: Date, proposalId: string | null) =>
    add({ key: `${key}:${objectId}:${kind}`, objectId, kind, value, from: sent, to: sent, proposalId });

  // proposals that were sent, at their send time (the plan action's dispatch when the cycle sent it)
  const proposals = await tx<{ id: string; action: string; params: Record<string, unknown>; target_meta_id: string | null; launch_id: string | null; schedule_item_id: string | null; sent: Date }[]>`
    select p.id, p.action, p.params, p.target_meta_id, p.launch_id, p.schedule_item_id, coalesce(p.dispatched_at, pa.dispatched_at, p.executed_at) as sent
    from proposals p
    left join lateral (select min(dispatched_at) as dispatched_at from plan_actions
      where proposal_id = p.id and dispatched_at is not null and exec_status not in ('failed', 'skipped')) pa on true
    where p.brand_id = ${brandId} and p.status in ('executed', 'ambiguous')
      and coalesce(p.dispatched_at, pa.dispatched_at, p.executed_at) between ${lo} and ${hi}`;
  const launchIds = proposals.filter((p) => p.action === "launch_test" && p.launch_id).map((p) => p.launch_id!);
  const steps = launchIds.length ? await tx<{ launch_id: string; meta_id: string }[]>`
    select launch_id, meta_id from launch_steps where brand_id = ${brandId} and launch_id = any(${launchIds}) and status = 'done' and meta_id is not null
      and (step_key = 'campaign' or step_key = 'adset' or step_key like 'adset:%' or step_key like 'ad:%')` : [];
  const itemIds = proposals.filter((p) => p.action === "schedule_delivery").map((p) => p.id);
  const items = itemIds.length ? await tx<{ proposal_id: string | null; id: string; adset_meta_id: string | null }[]>`
    select i.proposal_id, i.id, i.adset_meta_id from schedule_items i
    where i.brand_id = ${brandId} and (i.proposal_id = any(${itemIds}) or i.id in (select schedule_item_id from proposals where id = any(${itemIds})))` : [];
  for (const p of proposals) {
    const k = `p:${p.id}`;
    const target = p.target_meta_id;
    const end = isoTime(p.params?.new_end_time);
    switch (p.action) {
      case "change_budget":
        if (target) at1(k, target, "budget", digits(p.params?.new_daily_budget_minor), p.sent, p.id);
        if (target && end) at1(k, target, "schedule", end, p.sent, p.id);
        break;
      case "pause":
      case "emergency_pause":
        if (target) at1(k, target, "status", "PAUSED", p.sent, p.id);
        break;
      case "resume":
      case "activate":
        if (target) at1(k, target, "status", "ACTIVE", p.sent, p.id);
        if (target && end) at1(k, target, "schedule", end, p.sent, p.id);
        break;
      case "launch_test": // the legacy launcher switches on the objects its launch created
        for (const s of steps.filter((x) => x.launch_id === p.launch_id)) at1(k, s.meta_id, "status", "ACTIVE", p.sent, p.id);
        break;
      case "schedule_delivery": // a reschedule moves the test ad set's start and end (its switch-on is a schedule event)
        for (const it of items.filter((x) => x.proposal_id === p.id || x.id === p.schedule_item_id)) {
          if (it.adset_meta_id) at1(k, it.adset_meta_id, "schedule", null, p.sent, p.id);
        }
        break;
    }
  }

  // the daily cycle's own record of what it sent (the same write as its proposal, when it has one)
  const actions = await tx<{ id: string; kind: string; meta_id: string | null; proposed: Record<string, unknown> | null; proposal_id: string | null; dispatched_at: Date }[]>`
    select id, kind, meta_id, proposed, proposal_id, dispatched_at from plan_actions
    where brand_id = ${brandId} and dispatched_at between ${lo} and ${hi} and exec_status not in ('failed', 'skipped')
      and kind in ('pause', 'resume', 'budget_increase', 'budget_decrease') and meta_id = any(${objectIds})`;
  for (const a of actions) {
    const k = a.proposal_id ? `p:${a.proposal_id}` : `pa:${a.id}`;
    const end = isoTime(a.proposed?.endTime);
    if (a.kind === "pause") at1(k, a.meta_id!, "status", "PAUSED", a.dispatched_at, a.proposal_id);
    else if (a.kind === "resume") at1(k, a.meta_id!, "status", "ACTIVE", a.dispatched_at, a.proposal_id);
    else at1(k, a.meta_id!, "budget", digits(a.proposed?.dailyBudgetMinor), a.dispatched_at, a.proposal_id);
    if (end && a.kind !== "pause") at1(k, a.meta_id!, "schedule", end, a.dispatched_at, a.proposal_id);
  }

  // emergency pauses: each campaign the run asked Meta to pause, over the run's span
  const runs = await tx<{ id: string; created_at: Date; finished_at: Date; results: unknown }[]>`
    select id, created_at, finished_at, results from emergency_runs
    where brand_id = ${brandId} and finished_at is not null and created_at <= ${hi} and finished_at >= ${lo}`;
  for (const r of runs) {
    for (const x of Array.isArray(r.results) ? r.results : []) {
      const o = (x ?? {}) as Record<string, unknown>;
      const id = typeof o.metaId === "string" ? o.metaId : typeof o.meta_id === "string" ? o.meta_id : null;
      if (id && o.requested === true) add({ key: `e:${r.id}:${id}:status`, objectId: id, kind: "status", value: "PAUSED", from: r.created_at, to: r.finished_at, proposalId: null });
    }
  }

  // the scheduler's and the batch publisher's switch-on (meta_scheduled), pause-back (failed) and cancel (cancelled). Only
  // the objects those paths change: the ad; the ad set when our launch created it (a cancel pauses it either way); the
  // campaign when our launch created it (never a parent campaign)
  const events = await tx<{ id: string; to_status: string; created_at: Date; ad_meta_id: string | null; adset_meta_id: string | null; campaign_meta_id: string | null }[]>`
    select e.id::text as id, e.to_status, e.created_at, i.ad_meta_id, i.adset_meta_id, i.campaign_meta_id
    from schedule_events e join schedule_items i on i.id = e.item_id
    where e.brand_id = ${brandId} and e.to_status in ('meta_scheduled', 'failed', 'cancelled') and e.created_at between ${lo} and ${hi}`;
  for (const e of events) {
    const value = e.to_status === "meta_scheduled" ? "ACTIVE" : "PAUSED";
    const ids = [e.ad_meta_id, e.adset_meta_id && (created.has(e.adset_meta_id) || e.to_status === "cancelled") ? e.adset_meta_id : null,
      e.campaign_meta_id && created.has(e.campaign_meta_id) ? e.campaign_meta_id : null];
    for (const id of ids) if (id) at1(`s:${e.id}`, id, "status", value, e.created_at, null);
  }
  return [...out.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

interface Candidate {
  key: string;
  rowId: string | null; // set when re-evaluating an entry stored earlier on an unknown object
  e: { eventType: string; applicationId: string | null };
  at: Date;
  kind: ActivityKind;
  objectId: string;
  level: "campaign" | "adset" | "ad" | "other";
  rawNew: string | null;
  oldValue: string | null;
  newValue: string | null;
  state: MatchState;
  proposal: string | null;
  write: string | null;
}

/**
 * Pairs entries with own writes one to one, nearest first (ties by entry time, entry key, write key). A pair needs the
 * same object and kind, the entry inside the write's window and values that agree when both are comparable. A reported
 * value that cannot be compared pairs only when it is the write's single candidate in its window.
 */
function assign(cands: Candidate[], writes: OwnWrite[], used: Set<string>): void {
  const pairs: Array<{ c: Candidate; w: OwnWrite; d: number }> = [];
  for (const w of writes) {
    if (used.has(w.key)) continue;
    const inWindow = cands.filter((c) => c.kind === w.kind && c.objectId === w.objectId && distance(c.at, w) !== null && agreement(w.kind, c.rawNew, w.value) !== "disagree");
    for (const c of inWindow) {
      if (agreement(w.kind, c.rawNew, w.value) === "incomparable" && inWindow.length !== 1) continue;
      pairs.push({ c, w, d: distance(c.at, w)! });
    }
  }
  pairs.sort((a, b) => a.d - b.d || a.c.at.getTime() - b.c.at.getTime() || (a.c.key < b.c.key ? -1 : a.c.key > b.c.key ? 1 : 0) || (a.w.key < b.w.key ? -1 : 1));
  for (const { c, w } of pairs) {
    if (c.write !== null || used.has(w.key)) continue;
    c.state = "ours";
    c.proposal = w.proposalId;
    c.write = w.key;
    used.add(w.key);
  }
}

const LEVELS = new Set(["campaign", "adset", "ad"]);

/**
 * Stores the entries read, each in one of four states: ours or unmatched (a managed object), unknown_object (an object the
 * mirror does not know yet: stored without values and looked at again on the next read), or not at all (an unmanaged
 * object: counted only). Entries stored earlier on an unknown object are re-evaluated first: once the mirror knows the
 * object, a managed one is matched as usual and an unmanaged one is deleted.
 */
async function storeEntries(tx: Db, brandId: string, adAccountId: string, entries: AccountActivity[], now: Date): Promise<{ stored: number; unmanaged: number; unknown: number }> {
  let unmanaged = 0;
  let unknown = 0;
  const pending = await tx<{ id: string; entry_key: string; event_at: Date; event_type: string; kind: ActivityKind; object_meta_id: string }[]>`
    select id, entry_key, event_at, event_type, kind, object_meta_id from meta_activity
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unknown_object' and object_meta_id is not null`;
  if (!entries.length && !pending.length) return { stored: 0, unmanaged, unknown };
  const ids = [...new Set([...entries.map((e) => e.objectId), ...pending.map((p) => p.object_meta_id)].filter((x): x is string => !!x))];
  const mirror = new Map((await tx<{ meta_id: string; level: string; management: string | null }[]>`
    select o.meta_id, o.level, c.management
    from meta_objects o left join meta_objects c on c.brand_id = o.brand_id and c.ad_account_meta_id = o.ad_account_meta_id and c.level = 'campaign' and c.meta_id = o.campaign_meta_id
    where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.meta_id = any(${ids})`).map((r) => [r.meta_id, r]));
  const keys = entries.map(entryKey);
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

  const cands: Candidate[] = [];
  const newUnknown: Array<{ key: string; e: AccountActivity; at: Date }> = [];
  const seen = new Set<string>();
  for (const [i, e] of entries.entries()) {
    const key = keys[i];
    if (known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const t = Date.parse(e.eventTime);
    const at = Number.isNaN(t) ? now : new Date(t);
    const obj = e.objectId ? mirror.get(e.objectId) : undefined;
    if (!e.objectId) { unmanaged += 1; continue; } // on no object: counted, never stored
    if (!obj) { newUnknown.push({ key, e, at }); continue; }
    if (obj.management !== "managed") { unmanaged += 1; continue; } // counted and ignored: never stored, never acted on
    cands.push(candidate(key, null, e.eventType, e.applicationId, at, e.objectId, levelOf(e.objectId, e.eventType), e.extraData));
  }
  // entries stored earlier on objects the mirror did not know: deleted once unmanaged, matched once managed, kept otherwise
  const gone: string[] = [];
  for (const p of pending) {
    const obj = mirror.get(p.object_meta_id);
    if (!obj) continue;
    if (obj.management !== "managed") { gone.push(p.id); continue; }
    const e = readNow.get(p.entry_key);
    cands.push(candidate(p.entry_key, p.id, p.event_type, e?.applicationId ?? null, p.event_at, p.object_meta_id, levelOf(p.object_meta_id, p.event_type), e?.extraData ?? null));
  }
  if (gone.length) await tx`delete from meta_activity where id = any(${gone})`;

  // objects our own launches created: launch_steps that are done, nothing else (a parent campaign or a joined ad set is not ours)
  const candIds = [...new Set(cands.map((c) => c.objectId))];
  const created = new Set(candIds.length ? (await tx<{ meta_id: string }[]>`
    select distinct meta_id from launch_steps where brand_id = ${brandId} and status = 'done' and meta_id = any(${candIds})`).map((r) => r.meta_id) : []);

  // creations: each object our launch created matches its one "created" entry
  const usedRows = await tx<{ matched_write: string }[]>`
    select matched_write from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and matched_write is not null
      and (object_meta_id = any(${candIds}))`;
  const used = new Set(usedRows.map((r) => r.matched_write));
  for (const c of [...cands].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : 1))) {
    if (c.kind !== "created" || !created.has(c.objectId) || used.has(`c:${c.objectId}`)) continue;
    c.state = "ours";
    c.write = `c:${c.objectId}`;
    used.add(c.write);
  }

  // changes: matched to the app's own writes, nearest first
  const changes = cands.filter((c) => isChange(c.kind));
  if (changes.length) {
    const times = changes.map((c) => c.at.getTime());
    const lo = new Date(Math.min(...times) - RECEIPT_WINDOW_MS);
    const hi = new Date(Math.max(...times) + RECEIPT_SKEW_MS);
    const writes = await ownWrites(tx, brandId, [...new Set(changes.map((c) => c.objectId))], created, lo, hi);
    assign(changes, writes, used);
  }

  // the one fallback: a switch-on (status) within 30 minutes of Meta's created time of an object our launch created
  const createdAt = new Map<string, Date>();
  const launched = [...created];
  if (launched.length) {
    for (const r of await tx<{ object_meta_id: string; at: Date }[]>`
      select object_meta_id, min(event_at) as at from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind = 'created' and object_meta_id = any(${launched})
      group by object_meta_id`) createdAt.set(r.object_meta_id, r.at);
  }
  for (const c of cands) {
    if (c.kind === "created" && created.has(c.objectId) && (!createdAt.has(c.objectId) || c.at < createdAt.get(c.objectId)!)) createdAt.set(c.objectId, c.at);
  }
  for (const c of cands) {
    const born = createdAt.get(c.objectId);
    if (c.kind === "status" && c.state === "unmatched" && created.has(c.objectId) && born && c.at.getTime() >= born.getTime() && c.at.getTime() <= born.getTime() + CREATED_GRACE_MS) c.state = "ours";
  }

  let stored = 0;
  for (const c of cands) {
    if (c.rowId) {
      await tx`update meta_activity set match_state = ${c.state}, matched_proposal_id = ${c.proposal}, matched_write = ${c.write}, object_level = ${c.level},
          old_value = ${c.oldValue}, new_value = ${c.newValue}, application_match = coalesce(application_match, ${appMatch(c.e.applicationId)})
        where id = ${c.rowId}`;
      continue;
    }
    const inserted = await tx`
      insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, application_match, old_value, new_value,
        match_state, matched_proposal_id, matched_write, first_seen_at)
      values (${brandId}, ${adAccountId}, ${c.key}, ${c.at}, ${c.e.eventType.slice(0, 80)}, ${c.kind}, ${c.objectId}, ${c.level}, ${appMatch(c.e.applicationId)}, ${c.oldValue}, ${c.newValue},
        ${c.state}, ${c.proposal}, ${c.write}, ${now})
      on conflict (brand_id, ad_account_meta_id, entry_key) do nothing returning id`;
    stored += inserted.length;
  }
  for (const u of newUnknown) {
    // an object the mirror does not know yet: kept with no values, looked at again on the next read
    const inserted = await tx`
      insert into meta_activity (brand_id, ad_account_meta_id, entry_key, event_at, event_type, kind, object_meta_id, object_level, application_match, match_state, first_seen_at)
      values (${brandId}, ${adAccountId}, ${u.key}, ${u.at}, ${u.e.eventType.slice(0, 80)}, ${kindOf(u.e.eventType)}, ${u.e.objectId}, ${levelFromEventType(u.e.eventType)},
        ${appMatch(u.e.applicationId)}, 'unknown_object', ${now})
      on conflict (brand_id, ad_account_meta_id, entry_key) do nothing returning id`;
    stored += inserted.length;
    unknown += inserted.length;
  }
  return { stored, unmanaged, unknown };
}

function candidate(key: string, rowId: string | null, eventType: string, applicationId: string | null, at: Date, objectId: string, level: Candidate["level"], extraData: string | null): Candidate {
  const kind = kindOf(eventType);
  const { oldValue, newValue } = parseExtra(extraData);
  return {
    key, rowId, e: { eventType, applicationId }, at, kind, objectId, level, rawNew: isChange(kind) ? newValue : null,
    oldValue: normalisedValue(kind, oldValue), newValue: normalisedValue(kind, newValue), state: "unmatched", proposal: null, write: null,
  };
}

/** Moves the account's coverage after a read: forward to `now` on a good read; a gap (and maybe "not available") otherwise. */
async function recordRead(tx: Db, brandId: string, adAccountId: string, now: Date, outcome: { ok: true } | { ok: false; refusal: string | null }): Promise<StateRow["capability"]> {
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
    // a complete read covers Meta's whole default window: gaps inside it (a partial or failed read) are filled
    gaps = without(gaps, windowStart, now);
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
  try {
    const adapter = await factory(connectionId, "read");
    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (let i = 0; ; i++) {
      if (i >= MAX_PAGES) throw new PagingFault();
      onCursor = cursor !== null;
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
  const outcome = failure === null ? ({ ok: true } as const) : ({ ok: false, refusal: refusalOf(failure, onCursor) } as const);
  try {
    const out = await withSystem(async (tx) => {
      const s = await storeEntries(tx, brandId, adAccountId, got, now);
      const capability = await recordRead(tx, brandId, adAccountId, now, outcome);
      return { ...s, capability };
    });
    return { ...result, stored: out.stored, unmanaged: out.unmanaged, unknown: out.unknown, state: out.capability, complete: outcome.ok };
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

/** The one plain line Connections shows for an account's log: off with its reason, not read yet, or on. */
export function activityLine(st: { capability: "on" | "not_available"; reason: string | null; coveredUntil: Date | null }): string {
  if (st.capability === "not_available") return logOff(st.reason ?? REASON_UNSUPPORTED);
  return st.coveredUntil === null ? LOG_NOT_READ : LOG_ON;
}
