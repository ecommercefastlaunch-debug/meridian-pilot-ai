import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { log } from "@/lib/log";
import { MetaApiError } from "./errors";
import { ADAPTER_METHODS } from "./methods";
import type { MetaAdapter } from "./types";

/**
 * The journal of Ads Pilot's own writes to Meta (Part 3, the account activity log). Every write method of every adapter
 * built for a connection goes through `journaled`: one row per call, stamped on the application clock immediately BEFORE the
 * call, with its outcome set after. The activity log is matched against this journal alone, so a change Ads Pilot sends is
 * never read as "someone else". Rows are written on their own transaction (`withSystem` takes its own pooled connection), so a
 * caller's rollback never removes one. If the row cannot be written, the write is not sent. Never stored: tokens, request
 * bodies, names, captions, Meta's error text (only the outcome class), or anything about a person.
 */

export type JournalKind = "created" | "budget" | "status" | "schedule" | "other";
export type JournalLevel = "campaign" | "adset" | "ad" | "creative" | "image" | "video" | "audience" | "other";
export type JournalOutcome = "accepted" | "refused" | "unknown";

type Kind = JournalKind;
const STATUS_WORDS = new Set(["ACTIVE", "PAUSED", "INACTIVE", "DELETED", "ARCHIVED"]);

/**
 * The only form in which a value is stored or compared, on both sides (journal and activity entries): a budget in minor
 * units as digits, a status word from the known set, a schedule as an ISO time. Anything else, and every other kind, is null.
 */
export function normalisedValue(kind: string, raw: string | null): string | null {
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

interface Described {
  kind: Kind;
  level: JournalLevel;
  /** The object written; null for a create until Meta returns its id. */
  objectId: string | null;
  /** The ad account, when the call names it. */
  account: string | null;
  /** The parent of a created object (campaign of an ad set, ad set of an ad). */
  parent: string | null;
  value: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 100 ? v : null);
const level = (v: unknown): JournalLevel => (v === "campaign" || v === "adset" || v === "ad" ? v : "other");
const field = (spec: unknown, k: string): unknown => (spec && typeof spec === "object" ? (spec as Record<string, unknown>)[k] : undefined);

/**
 * What each write method does, by kind. Keyed by the write methods of `ADAPTER_METHODS`: a method classified as a write
 * that is missing here is refused by `journaled` (and a test fails), so no write can escape the journal.
 */
export const WRITE_JOURNAL: Record<string, (args: unknown[]) => Described> = {
  createCampaign: (a) => ({ kind: "created", level: "campaign", objectId: null, account: str(a[0]), parent: null, value: null }),
  createAdSet: (a) => ({ kind: "created", level: "adset", objectId: null, account: str(a[0]), parent: str(field(a[1], "campaignId")), value: null }),
  createAd: (a) => ({ kind: "created", level: "ad", objectId: null, account: str(a[0]), parent: str(field(a[1], "adsetId")), value: null }),
  createCreative: (a) => ({ kind: "other", level: "creative", objectId: null, account: str(a[0]), parent: null, value: null }),
  uploadImage: (a) => ({ kind: "other", level: "image", objectId: null, account: str(a[0]), parent: null, value: null }),
  uploadVideo: (a) => ({ kind: "other", level: "video", objectId: null, account: str(a[0]), parent: null, value: null }),
  createLookalike: (a) => ({ kind: "other", level: "audience", objectId: null, account: str(a[0]), parent: null, value: null }),
  createWebsiteAudience: (a) => ({ kind: "other", level: "audience", objectId: null, account: str(a[0]), parent: null, value: null }),
  setStatus: (a) => ({ kind: "status", level: level(a[0]), objectId: str(a[1]), account: null, parent: null, value: normalisedValue("status", typeof a[2] === "string" ? a[2] : null) }),
  setDailyBudget: (a) => ({ kind: "budget", level: level(a[0]), objectId: str(a[1]), account: null, parent: null, value: normalisedValue("budget", typeof a[2] === "bigint" || typeof a[2] === "number" ? String(a[2]) : null) }),
  // Meta's entry reports the end when it changed, else the start: a value is kept only when the call moves just one of them
  setAdSetSchedule: (a) => ({
    kind: "schedule", level: "adset", objectId: str(a[0]), account: null, parent: null,
    value: a[1] != null && a[2] != null ? null : normalisedValue("schedule", typeof a[2] === "string" ? a[2] : typeof a[1] === "string" ? a[1] : null),
  }),
};

/** What the owner reads when a write was not sent because its journal row could not be written (M1; never Meta's refusal). */
export const JOURNAL_NOT_SENT = "Not sent: Ads Pilot could not record the change first.";
/** The same, for the operator, when the journal's table is missing (migration 0017 not applied). */
export const JOURNAL_NOT_INSTALLED = "Not sent: the own-writes journal is not installed: apply migration 0017.";

/**
 * Raised (and nothing is sent) when a write cannot be journaled. Its message is one of the two fixed sentences above: a database
 * error's own text never reaches a reason, a card or a report (only its class is logged, by `journaled`).
 */
export class JournalUnavailable extends Error {
  readonly missing: boolean;
  constructor(readonly method: string, missing: boolean) {
    super(missing ? JOURNAL_NOT_INSTALLED : JOURNAL_NOT_SENT);
    this.name = "JournalUnavailable";
    this.missing = missing;
  }
}

/** What an error from a write means for whether Meta applied it. */
function outcomeOf(err: unknown, sent: boolean): JournalOutcome {
  if (!sent) return "refused"; // stopped before any request left (our own limits, a lane wait)
  if (err instanceof MetaApiError) {
    // Meta answered with an error that means it did not apply the write
    if (["invalid", "permission", "policy", "not_found", "throttled", "auth"].includes(err.errorClass)) return "refused";
  }
  return "unknown"; // no answer, a timeout, a transient or ambiguous error: Meta may have applied it
}

/** The brand that holds an ad account (an account maps to one brand). */
async function brandOfAccount(account: string): Promise<string | null> {
  const [g] = await withSystem((tx) => tx<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = ${account} order by created_at limit 1`);
  return g?.brand_id ?? null;
}

/** The brand and ad account a write belongs to: from the account it names, the mirror, or an earlier journal row. */
async function ownerOf(d: Described): Promise<{ brandId: string; account: string } | null> {
  if (d.account) {
    const brandId = await brandOfAccount(d.account);
    return brandId ? { brandId, account: d.account } : null;
  }
  if (!d.objectId) return null;
  return withSystem(async (tx) => {
    const [o] = await tx<{ brand_id: string; ad_account_meta_id: string }[]>`
      select brand_id, ad_account_meta_id from meta_objects where meta_id = ${d.objectId} and ad_account_meta_id is not null order by last_synced_at desc nulls last limit 1`;
    if (o) return { brandId: o.brand_id, account: o.ad_account_meta_id };
    const [j] = await tx<{ brand_id: string; ad_account_meta_id: string }[]>`
      select brand_id, ad_account_meta_id from meta_write_journal where object_meta_id = ${d.objectId} order by sent_at limit 1`;
    return j ? { brandId: j.brand_id, account: j.ad_account_meta_id } : null;
  });
}

/**
 * When neither the mirror nor the journal knows the object (created a moment ago, found again by its client reference): ONE
 * read of the object through the same adapter (a normal guarded read: call budget and lane) to learn its ad account.
 */
async function placeByReading(adapter: MetaAdapter, d: Described): Promise<{ brandId: string; account: string } | null> {
  if (!d.objectId || (d.level !== "campaign" && d.level !== "adset" && d.level !== "ad")) return null;
  const snap = await adapter.getObject(d.level, d.objectId);
  const account = snap?.accountMetaId ?? null;
  if (!account) return null;
  const brandId = await brandOfAccount(account);
  return brandId ? { brandId, account } : null;
}

/**
 * THE fail-open boundary: a write that only stops spend. `setStatus(level, id, "PAUSED")` at any level, and nothing else.
 * Such a write is never stopped by the journal: if the journal cannot be written it is sent anyway and journaled after, if
 * possible. Every other write fails closed.
 */
export function onlyStopsSpend(method: string, args: unknown[]): boolean {
  return method === "setStatus" && args[2] === "PAUSED";
}

/** A journal failure because its table is missing (the migration was not applied): the operator's sentence names it. */
function missingTable(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /relation "?meta_write_journal"? does not exist|relation "?meta_journal_start"? does not exist/.test(m);
}

/** Test seam: runs just before the journal insert (to make it fail). */
export const journalSeam: { beforeInsert: null | (() => Promise<void>) } = { beforeInsert: null };

async function insertRow(owner: { brandId: string; account: string }, method: string, d: Described, sentAt: Date, outcome: JournalOutcome | "unknown", objectId: string | null): Promise<string> {
  if (journalSeam.beforeInsert) await journalSeam.beforeInsert();
  return withSystem(async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      insert into meta_write_journal (brand_id, ad_account_meta_id, method, object_meta_id, object_level, parent_meta_id, kind, new_value, sent_at, outcome, settled_at)
      values (${owner.brandId}, ${owner.account}, ${method}, ${d.objectId ?? objectId}, ${d.level}, ${d.parent}, ${d.kind}, ${d.value}, ${sentAt}, ${outcome},
        ${outcome === "unknown" ? null : new Date()})
      returning id`;
    await tx`insert into meta_journal_start (brand_id, ad_account_meta_id, started_at) values (${owner.brandId}, ${owner.account}, ${sentAt})
      on conflict (brand_id, ad_account_meta_id) do nothing`;
    return row.id;
  });
}

/**
 * POSTs that are reads (they change nothing on Meta), allowed outside a journaled write call: the async insights report run
 * (`act_x/insights`) and the Graph batch of GETs (posted to the API root, `/`). Any other POST outside a journaled write is refused: a write
 * method classified as a read by mistake cannot reach Meta unjournaled. (The Graph client sends only GET and POST.)
 */
export const READ_POSTS: ReadonlyArray<RegExp> = [/\/act_[A-Za-z0-9_]+\/insights$/, /^\/(v\d+\.\d+\/?)?$/];

/** Raised (nothing is sent) when a POST reaches Meta outside a journaled write call. */
export class UnjournaledWrite extends Error {
  constructor(path: string) {
    super(`Not sent to Meta: a write outside the own-writes journal (${path.split("?")[0].slice(0, 80)})`);
    this.name = "UnjournaledWrite";
  }
}

/** Shared by an adapter's wrapper and its request hook: how many journaled write calls are in progress. */
export interface WriteScope { depth: number }

/** The request hook's check: a POST is allowed only inside a journaled write call, or when it is a listed read. */
export function checkPost(scope: WriteScope, method: string, path: string): void {
  if (method === "GET" || scope.depth > 0) return;
  if (READ_POSTS.some((r) => r.test(path))) return;
  throw new UnjournaledWrite(path);
}

/**
 * Wraps an adapter so that every write method is journaled. `requestsSent` counts requests that passed our own limits and
 * left for Meta (the lane hook increments it), so a write stopped before sending is recorded as refused.
 */
export function journaled(adapter: MetaAdapter, requestsSent: () => number, scope: WriteScope = { depth: 0 }): MetaAdapter {
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || (ADAPTER_METHODS as Record<string, string>)[prop] !== "write") return value;
      return async (...args: unknown[]) => {
        const describe = Object.prototype.hasOwnProperty.call(WRITE_JOURNAL, prop) ? WRITE_JOURNAL[prop] : null;
        if (!describe) {
          log.warn("journal: a write is not sent without its journal row", { method: prop, cause: "no-kind" });
          throw new JournalUnavailable(prop, false);
        }
        const d = describe(args);
        const pause = onlyStopsSpend(prop, args);
        let id: string | null = null;
        let sentAt: Date | null = null;
        let owner: { brandId: string; account: string } | null = null;
        // the log names a fixed cause word (m-5), never an error's text: the object could not be placed, or the database failed
        let cause: "unplaced" | "database" = "database";
        try {
          owner = await ownerOf(d);
          // not a pause: one guarded read of the object to place it before refusing (a pause never waits on Meta for this)
          if (!owner && !pause) {
            cause = "unplaced";
            owner = await placeByReading(target, d);
            cause = "database";
          }
          if (!owner) {
            cause = "unplaced";
            throw new Error("no brand or ad account for the object");
          }
          sentAt = await withSystem((tx) => appNow(tx));
          id = await insertRow(owner, prop, d, sentAt, "unknown", null);
        } catch (err) {
          if (!pause) {
            log.warn("journal: a write is not sent without its journal row", { method: prop, level: d.level, cause });
            throw new JournalUnavailable(prop, missingTable(err));
          }
          // a pause only stops spend: it is sent anyway, and journaled after the call if that is possible by then
          log.warn("journal: a pause is sent without its journal row", { method: prop, level: d.level, objectId: d.objectId, cause });
        }
        const before = requestsSent();
        const settle = async (outcome: JournalOutcome, objectId: string | null) => {
          try {
            if (id !== null) {
              await withSystem((tx) => tx`update meta_write_journal set outcome = ${outcome}, object_meta_id = coalesce(object_meta_id, ${objectId}), settled_at = now() where id = ${id}`);
              return;
            }
            // the pause that went out unjournaled: written now, with its true outcome, if it can be placed
            const place = owner ?? (await ownerOf(d)); // no extra Meta read for a pause
            if (!place) return;
            await insertRow(place, prop, d, sentAt ?? (await withSystem((tx) => appNow(tx))), outcome, objectId);
          } catch (e) {
            // the row stays "unknown", or is missing for a pause: both read as possibly someone else's, the safe side
            log.warn("journal: settling a write failed", { method: prop, error: e instanceof Error ? e.name : "unknown" });
          }
        };
        scope.depth += 1;
        let result: unknown;
        try {
          result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        } catch (err) {
          scope.depth -= 1;
          await settle(outcomeOf(err, requestsSent() > before), null);
          throw err;
        }
        scope.depth -= 1;
        const created = result && typeof result === "object" ? str((result as Record<string, unknown>).id) : null;
        await settle("accepted", d.kind === "created" ? created : null);
        return result;
      };
    },
  }) as MetaAdapter;
}
