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

/** Raised (and nothing is sent) when a write cannot be journaled. */
export class JournalUnavailable extends Error {
  constructor(method: string, why: string) {
    super(`Not sent to Meta: Ads Pilot could not record its own ${method} write (${why})`);
    this.name = "JournalUnavailable";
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

/** The brand and ad account a write belongs to: from the account it names, the mirror, or an earlier journal row. */
async function ownerOf(d: Described): Promise<{ brandId: string; account: string } | null> {
  return withSystem(async (tx) => {
    if (d.account) {
      const [g] = await tx<{ brand_id: string }[]>`select brand_id from asset_grants where kind = 'ad_account' and meta_id = ${d.account} order by created_at limit 1`;
      return g ? { brandId: g.brand_id, account: d.account } : null;
    }
    if (!d.objectId) return null;
    const [o] = await tx<{ brand_id: string; ad_account_meta_id: string }[]>`
      select brand_id, ad_account_meta_id from meta_objects where meta_id = ${d.objectId} and ad_account_meta_id is not null order by last_synced_at desc nulls last limit 1`;
    if (o) return { brandId: o.brand_id, account: o.ad_account_meta_id };
    const [j] = await tx<{ brand_id: string; ad_account_meta_id: string }[]>`
      select brand_id, ad_account_meta_id from meta_write_journal where object_meta_id = ${d.objectId} order by sent_at limit 1`;
    return j ? { brandId: j.brand_id, account: j.ad_account_meta_id } : null;
  });
}

/** Test seam: replaces the journal insert (to show that a write whose row cannot be written is not sent). */
export const journalSeam: { beforeInsert: null | (() => Promise<void>) } = { beforeInsert: null };

/**
 * Wraps an adapter so that every write method is journaled. `requestsSent` counts requests that passed our own limits and
 * left for Meta (the lane hook increments it), so a write stopped before sending is recorded as refused.
 */
export function journaled(adapter: MetaAdapter, requestsSent: () => number): MetaAdapter {
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || (ADAPTER_METHODS as Record<string, string>)[prop] !== "write") return value;
      return async (...args: unknown[]) => {
        const describe = Object.prototype.hasOwnProperty.call(WRITE_JOURNAL, prop) ? WRITE_JOURNAL[prop] : null;
        if (!describe) throw new JournalUnavailable(prop, "no journal kind for this method");
        const d = describe(args);
        let id: string;
        try {
          if (journalSeam.beforeInsert) await journalSeam.beforeInsert();
          const owner = await ownerOf(d);
          if (!owner) throw new Error("no brand or ad account for the object");
          id = await withSystem(async (tx) => {
            const sentAt = await appNow(tx);
            const [row] = await tx<{ id: string }[]>`
              insert into meta_write_journal (brand_id, ad_account_meta_id, method, object_meta_id, object_level, parent_meta_id, kind, new_value, sent_at, outcome)
              values (${owner.brandId}, ${owner.account}, ${prop}, ${d.objectId}, ${d.level}, ${d.parent}, ${d.kind}, ${d.value}, ${sentAt}, 'unknown')
              returning id`;
            await tx`insert into meta_journal_start (brand_id, ad_account_meta_id, started_at) values (${owner.brandId}, ${owner.account}, ${sentAt})
              on conflict (brand_id, ad_account_meta_id) do nothing`;
            return row.id;
          });
        } catch (err) {
          throw new JournalUnavailable(prop, err instanceof Error ? err.message.slice(0, 120) : "unknown");
        }
        const before = requestsSent();
        const settle = async (outcome: JournalOutcome, objectId: string | null) => {
          try {
            await withSystem((tx) => tx`update meta_write_journal set outcome = ${outcome}, object_meta_id = coalesce(object_meta_id, ${objectId}), settled_at = now() where id = ${id}`);
          } catch (e) {
            // the row stays "unknown" (Meta may have applied it): the safe reading
            log.warn("journal: settling a write failed", { error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
          }
        };
        try {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          const created = result && typeof result === "object" ? str((result as Record<string, unknown>).id) : null;
          await settle("accepted", d.kind === "created" ? created : null);
          return result;
        } catch (err) {
          await settle(outcomeOf(err, requestsSent() > before), null);
          throw err;
        }
      };
    },
  }) as MetaAdapter;
}
