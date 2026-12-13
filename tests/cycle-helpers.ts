import { db, freshDemo, sys } from "./helpers";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { saveEconomics } from "@/autopilot/economics";
import { saveSettings } from "@/autopilot/settings";
import { CYCLE_ACTIONS, enableCycle, saveCycleAuthorization, type CycleAuthorizationInput } from "@/cycle/authorization";
import { manilaAt } from "@/cycle/clock";
import { advanceSimClock, resetSimClock } from "@/lib/clock";
import type { DemoIds } from "@/demo/seed";

const PHP = (n: number) => BigInt(n * 100);
const WRITE = /^(set|create|update|upload|delete|cancel|archive|remove|add)/;

/**
 * Wraps the demo adapter and records every write call as "op:metaId". Reads pass straight through.
 * `inner` builds the wrapped adapter (default: the real adapterForConnection); a file that mocks "@/meta" passes the real one.
 */
export function countingFactory(opts: { fail?: Record<string, () => Error>; inner?: AdapterFactory } = {}): { factory: AdapterFactory; writes: string[]; reads: string[] } {
  const writes: string[] = [];
  const reads: string[] = [];
  const factory: AdapterFactory = async (connectionId, priority) => {
    const inner = await (opts.inner ?? adapterForConnection)(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const first = args.find((a) => typeof a === "string") as string | undefined;
          if (!WRITE.test(prop)) {
            reads.push(`${prop}:${String(first)}`);
            if (first && opts.fail?.[first]) throw opts.fail[first]();
          }
          if (WRITE.test(prop)) {
            const id = prop === "setStatus" || prop === "setDailyBudget" ? args[1] : args.find((a) => typeof a === "string");
            writes.push(`${prop}:${String(id)}`);
          }
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
  return { factory, writes, reads };
}

/** A fresh demo brand ready for the daily cycle: economics, limits, settings, cycle enabled and authorized on act_demo_ph. */
export async function cycleBrand(): Promise<{ brand: string; owner: { id: string; role: "owner" }; acct: "act_demo_ph"; ids: DemoIds }> {
  const ids = await freshDemo();
  const brand = ids.brands.masterclass;
  const owner = { id: ids.users.owner, role: "owner" as const };
  const acct = "act_demo_ph" as const;
  await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${owner.id}`));
  await db()`insert into portfolio_limits (tenant_id, currency, daily_limit_minor) values (${ids.tenantId}, 'PHP', ${PHP(50_000)}) on conflict (tenant_id, currency) do update set daily_limit_minor = excluded.daily_limit_minor`;
  await sys((tx) => saveSettings(tx, brand, { accountIds: [acct], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"], creativeSources: ["drive"], dailyBudgetMinor: PHP(5000), reserveMinor: PHP(100), testAllocationMinor: PHP(1000), testDailyMinor: PHP(300), testMaxSpendMinor: PHP(1200), testMaxDays: 5 }, "test"));
  await sys((tx) => enableCycle(tx, brand, owner));
  await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
  return { brand, owner, acct, ids };
}

/** The standing authorization cycleBrand() saves: every action, PHP 5,000 a day, PHP 300 per test, PHP 100 kept unassigned, 30 days. */
export function baseAuthorization(acct: string): CycleAuthorizationInput {
  return {
    adAccountId: acct, actions: [...CYCLE_ACTIONS], campaignIds: null, dailyBudgetMinor: PHP(5000), currency: "PHP", testDailyMinor: PHP(300), reserveMinor: PHP(100),
    stopCppMinor: null, stopCppDays: null, stopRoasBp: null, lifetimeEnvelopeMinor: null, expiresAt: new Date(Date.now() + 30 * 86_400_000),
  };
}

export const at = (date: string, hhmm: string): Date => manilaAt(date, hhmm);

/** Moves the simulated clock so appNow(db) is d. */
export async function setNow(d: Date): Promise<void> {
  await resetSimClock(db());
  await advanceSimClock(db(), d.getTime() - Date.now());
}

/** Records a successful structure and insights sync of the account at `when` (what a refresh at that time leaves behind). */
export async function stampSync(brand: string, acct: string, when: Date): Promise<void> {
  for (const kind of ["structure", "insights"]) {
    await db()`insert into sync_state (brand_id, ad_account_meta_id, kind, last_success_at) values (${brand}, ${acct}, ${kind}, ${when})
      on conflict (brand_id, ad_account_meta_id, kind) do update set last_success_at = excluded.last_success_at`;
  }
}

/**
 * Seeding for evidence and plans: ad sets in the local mirror, daily insights and discovery tests, so
 * allowedMoves returns real moves. Demo data only; nothing here reads or writes Meta.
 */
export function cycleSeed(brand: string, acct: string, ids: DemoIds, fetchedAt: Date) {
  const insight = async (adset: string, date: string, spend: bigint, purchases: number) => {
    await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
      values (${brand}, ${acct}, 'adset', ${adset}, ${date}, 'PHP', ${spend}, 1000, 20, ${db().json({ purchase: purchases })}, ${db().json({ purchase: purchases * 60_000 })}, ${fetchedAt})`;
  };
  /**
   * A managed ad set and its managed campaign (inserted once), so the ad set is in Ads Pilot's scope.
   * `campaign: false` leaves the campaign out of the mirror (a campaign that is not synced).
   */
  const adset = async (metaId: string, campaign: string, name: string, budget: bigint | null, o: { campaign?: boolean } = {}) => {
    if (o.campaign !== false) {
      await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner, management)
        values (${brand}, ${acct}, 'campaign', ${campaign}, null, ${campaign}, ${`${name} campaign`}, 'ACTIVE', 'ACTIVE', null, false, 'managed')
        on conflict do nothing`;
    }
    await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner, management)
      values (${brand}, ${acct}, 'adset', ${metaId}, ${campaign}, ${campaign}, ${name}, 'ACTIVE', 'ACTIVE', ${budget}, true, 'managed')`;
  };
  const discoveryTest = async (o: { adset: string; campaign: string; state: string; daily: bigint; startedAt: Date; key: string; offer?: string; account?: string }) => {
    const [t] = await db()<{ id: string }[]>`
      insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days,
        campaign_meta_id, adset_meta_id, state, started_at, idempotency_key, created_by)
      values (${brand}, ${o.offer ?? ids.offers.masterclass}, ${o.account ?? acct}, 'PHP', 'drive', 'video_ev', 'A Drive creative can sell the masterclass at or below the limit', 'test', ${o.daily}, ${PHP(1200)}, 5,
        ${o.campaign}, ${o.adset}, ${o.state}, ${o.startedAt}, ${o.key}, 'test')
      returning id`;
    return t.id;
  };
  /** An approved Drive creative ranked for the next test. Returns the library asset id. */
  const candidate = async (name: string, rank: number) => {
    const [a] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name) values (${brand}, 'video', 'drive', ${name}) returning id`;
    await db()`insert into discovery_candidates (brand_id, key, source, asset_id, offer_id, ad_account_meta_id, hook, rank, reasons, status)
      values (${brand}, ${`cand:${a.id}`}, 'drive', ${a.id}, ${ids.offers.masterclass}, ${acct}, ${name}, ${rank}, ${db().json(["Strong hook"])}, 'eligible')`;
    return a.id;
  };
  /** An existing Page post ranked for the next test (source 'post'): a library asset plus the candidate that points at both. Returns the library asset id. */
  const postCandidate = async (name: string, rank: number, postId: string) => {
    const [a] = await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${brand}, 'post', 'page_post', ${name}, ${acct}) returning id`;
    await db()`insert into discovery_candidates (brand_id, key, source, asset_id, post_id, offer_id, ad_account_meta_id, hook, rank, reasons, status)
      values (${brand}, ${`post:${postId}`}, 'post', ${a.id}, ${postId}, ${ids.offers.masterclass}, ${acct}, ${name}, ${rank}, ${db().json(["Strong hook"])}, 'eligible')`;
    return a.id;
  };
  return { insight, adset, discoveryTest, candidate, postCandidate };
}

/** Moves the demo ad account act_demo_ash (PHP, Asia/Manila) to this brand: an ad account maps to one brand only. */
export async function secondAccount(brand: string): Promise<"act_demo_ash"> {
  await db()`update asset_grants set brand_id = ${brand}, verification_status = 'verified' where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
  return "act_demo_ash";
}
