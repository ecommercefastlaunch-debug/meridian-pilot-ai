import { withSystem, type Db } from "@/lib/db";
import { effectivePolicy } from "@/domain/policy";
import { syncInsights, syncStructure } from "@/domain/sync";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";

/**
 * The cutoff's own refresh (brief step 6, finding B). The last regular refresh is at 18:00, so at 10 PM its data is past
 * the 180-minute limit the executor holds every spend-adding write to. Once review has closed, the cutoff reads Meta
 * itself, read-only and within a time budget, before it re-derives and sends. Only a sync that completed is stamped
 * (syncStructure / syncInsights stamp success only at their end); a sync that fails or runs out of time certifies nothing,
 * and added exposure waits for fresh data. It is not a regular refresh: no cycle_runs row, no ranking, no 18:00 recheck.
 */

/**
 * How long the cutoff spends refreshing an account's data, at most (the cutoff also caps it at its own remaining time). A real
 * sync waits at least 4 seconds per insights report before its first poll, and runs 4 reports, 9 reach calls and the structure
 * pages: an estimated 30 to 80 seconds, not measured. Time one real refresh on staging before going live.
 */
export const CUTOFF_SYNC_BUDGET_MS = 150_000;
const DEFAULT_LIMIT_MINUTES = 180;

export interface Freshness {
  fresh: boolean;
  /** Age of the older of the two syncs, in whole minutes; null when one never succeeded. */
  ageMinutes: number | null;
  limitMinutes: number;
  /** The sync that is too old (or missing); null when fresh. */
  missing: "structure" | "insights" | null;
}

/**
 * Whether the account's structure and insights are both within the strictest data age limit: the brand's and the
 * account's max_data_age_minutes (default 180) and, with a plan, the limit each of its actions was made under.
 */
export async function dataFreshness(tx: Db, brandId: string, adAccountId: string, now: Date, planId?: string): Promise<Freshness> {
  const policy = await effectivePolicy(tx, brandId, adAccountId);
  const limits = [policy.brand?.max_data_age_minutes, policy.account?.max_data_age_minutes];
  if (planId) {
    const rows = await tx<{ limit: number | null }[]>`
      select (preconditions->>'dataAgeLimitMinutes')::int as limit from plan_actions where plan_id = ${planId} and preconditions ? 'dataAgeLimitMinutes'`;
    limits.push(...rows.map((r) => r.limit ?? undefined));
  }
  const valid = limits.filter((x): x is number => typeof x === "number" && x > 0);
  const limitMinutes = valid.length ? Math.min(...valid) : DEFAULT_LIMIT_MINUTES;
  const sync = await tx<{ kind: string; last_success_at: Date | null }[]>`
    select kind, last_success_at from sync_state where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and kind in ('structure', 'insights')`;
  const at = (kind: string) => sync.find((s) => s.kind === kind)?.last_success_at ?? null;
  // the older of the two (structure first on a tie): its age is the data's age
  const kinds = (["structure", "insights"] as const).map((k) => ({ kind: k, at: at(k) }));
  const never = kinds.find((k) => !k.at);
  if (never) return { fresh: false, ageMinutes: null, limitMinutes, missing: never.kind };
  const oldest = kinds.reduce((o, k) => (k.at!.getTime() < o.at!.getTime() ? k : o));
  const ageMs = now.getTime() - oldest.at!.getTime();
  const fresh = ageMs <= limitMinutes * 60_000;
  return { fresh, ageMinutes: Math.round(ageMs / 60_000), limitMinutes, missing: fresh ? null : oldest.kind };
}

class SyncTimedOut extends Error {
  constructor() { super("The cutoff's refresh ran out of time"); }
}

/** Raised when anything tries to write to Meta through the cutoff's refresh. */
export class SyncWriteRefused extends Error {
  constructor(method: string) { super(`The cutoff's refresh only reads Meta; ${method} was refused`); }
}

/**
 * Every adapter method, read or write. The record is keyed by the adapter interface, so a method added to MetaAdapter must
 * be classified here before this compiles; anything not listed as a read is refused.
 */
const ADAPTER_METHODS: Record<Exclude<keyof MetaAdapter, "kind">, "read" | "write"> = {
  debugToken: "read", discoverAssets: "read", getAccount: "read", verifyIdentity: "read", verifyDataset: "read",
  listObjects: "read", getObject: "read", findByClientRef: "read", getInsightsDaily: "read", getWindowReach: "read",
  uploadVideo: "write", getVideoStatus: "read", createCampaign: "write", createAdSet: "write", createCreative: "write", uploadImage: "write",
  getCreative: "read", createAd: "write", setStatus: "write", setDailyBudget: "write", setAdSetSchedule: "write", getPreview: "read",
  listAdsHistory: "read", listCreatives: "read", listAdImages: "read", listAdVideos: "read", listPagePosts: "read", getPost: "read",
  listCustomAudiences: "read", getCustomAudience: "read", searchInterests: "read", validateInterests: "read", createLookalike: "write",
  createWebsiteAudience: "write", findAudienceByClientRef: "read", getTargetingSentence: "read", deliveryEstimate: "read", mediaSource: "read",
  listPublishedPosts: "read", listInstagramMedia: "read", getInstagramMedia: "read", getOrganicNumbers: "read",
  listAccountActivity: "read",
};
const isRead = (prop: string) => (ADAPTER_METHODS as Record<string, string>)[prop] === "read";

/**
 * Whether the sync is working on an answer Meta already gave in time (applying it to our own tables). Set when an answer
 * is handed back, cleared when the sync makes its next Meta call or settles. While it is set the work is local database
 * work only, so the cutoff may wait for it; while it is clear the sync is waiting on Meta (or done), and nothing waits.
 */
class Applying {
  private busy = false;
  private waiters: Array<() => void> = [];
  set(): void { this.busy = true; }
  clear(): void {
    this.busy = false;
    for (const w of this.waiters.splice(0)) w();
  }
  /** Resolves once no answer is being applied. */
  idle(): Promise<void> {
    return this.busy ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }
}

/**
 * The cutoff's refresh adapters: reads only (every write method is refused), cut off at the budget (once it passes, no
 * call starts and no late answer is used), and marking when an answer that came back in time is being applied.
 */
export function cutoffSyncFactory(factory: AdapterFactory, expired: () => boolean, applying = new Applying()): AdapterFactory {
  return async (connectionId, priority) => {
    const inner = await factory(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function" || typeof prop !== "string") return v;
        return async (...args: unknown[]) => {
          applying.clear(); // the previous answer is applied: the sync is asking Meta again
          if (!isRead(prop)) throw new SyncWriteRefused(prop);
          if (expired()) throw new SyncTimedOut();
          const out = await v.apply(target, args);
          if (expired()) throw new SyncTimedOut();
          applying.set();
          return out;
        };
      },
    }) as MetaAdapter;
  };
}

/** One sync per account at a time in this process: a second cutoff call waits for the one already running. */
const inFlight = new Map<string, { run: Promise<void>; applying: Applying; deadline: number }>();

/**
 * Makes the account's data fresh if it is not, once and within `budgetMs`: a structure sync, then an insights sync, reads
 * only. Returns the freshness read afterwards. `error` says why the refresh failed; it is null when it ran out of time
 * (or did not need to run). After a timeout it returns only once the sync is no longer applying an answer it already
 * received, so nothing it fetched before the cutoff's own writes can land after them; it never waits on Meta itself.
 */
export async function ensureFresh(
  brandId: string, adAccountId: string, now: Date, o: { factory: AdapterFactory; planId?: string; budgetMs?: number },
): Promise<Freshness & { synced: boolean; error: string | null }> {
  const read = () => withSystem((tx) => dataFreshness(tx, brandId, adAccountId, now, o.planId));
  const before = await read();
  if (before.fresh) return { ...before, synced: false, error: null };
  const budget = o.budgetMs ?? CUTOFF_SYNC_BUDGET_MS;
  if (budget <= 0) return { ...before, synced: false, error: null };

  const key = `${brandId}:${adAccountId}`;
  let flight = inFlight.get(key);
  if (flight && Date.now() >= flight.deadline) {
    // that sync was cut off: it certifies nothing. Once it has applied what it already received, this call starts its own.
    await flight.applying.idle();
    flight = undefined;
  }
  let error: string | null = null;
  const started = Date.now();
  let deadline = started + budget;
  if (!flight) {
    const applying = new Applying();
    const mine = { run: Promise.resolve(), applying, deadline };
    const factory = cutoffSyncFactory(o.factory, () => Date.now() >= mine.deadline, applying);
    const run = (async () => {
      await syncStructure(brandId, adAccountId, factory);
      await syncInsights(brandId, adAccountId, { skipHistory: true }, factory);
    })();
    mine.run = run;
    inFlight.set(key, mine);
    flight = mine;
    // the sync may outlive this call (past its budget it is cut off at its next Meta call): never an unhandled rejection
    run.catch(() => undefined).finally(() => {
      applying.clear();
      if (inFlight.get(key) === mine) inFlight.delete(key);
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), budget); });
  try {
    const out = await Promise.race([flight.run.then(() => "done" as const), timeout]);
    if (out === "timeout") {
      // the sync is cut off at its next Meta call, also when another call started it with a later deadline
      deadline = Math.min(deadline, Date.now());
      flight.deadline = Math.min(flight.deadline, deadline);
      await flight.applying.idle();
    }
  } catch (e) {
    error = e instanceof SyncTimedOut ? null : e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
  }
  const after = await read();
  if (!after.fresh && error === null && Date.now() < deadline) error = "the data is still older than its limit";
  return { ...after, synced: true, error };
}
