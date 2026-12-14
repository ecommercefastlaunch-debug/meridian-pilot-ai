import { db, DemoAdapter, freshDemo, sys } from "./helpers";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { saveEconomics } from "@/autopilot/economics";
import { saveSettings } from "@/autopilot/settings";
import { loadPolicyVersion, savePolicyVersion } from "@/domain/policy";
import { CYCLE_ACTIONS, enableCycle, saveCycleAuthorization, type CycleAuthorizationInput } from "@/cycle/authorization";
import { manilaAt } from "@/cycle/clock";
import { advanceSimClock, resetSimClock } from "@/lib/clock";
import type { DemoIds } from "@/demo/seed";
import { getSettings } from "@/autopilot/settings";
import type { IncreaseAssessment } from "@/autopilot/economics";
import { reviewSchedule, type IncreaseStatus } from "@/cycle/increases";
import { syncStructure } from "@/domain/sync";
import { optInManagement } from "@/domain/workflow";
import { jsonSafe } from "@/lib/json";

export { launchMoveId } from "@/cycle/moves";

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

/**
 * The owner's "Increase per step" saved through their own settings path, and the brand's per-change cap ("Largest single
 * increase") set to match, unless `capBp` says otherwise. At the default 20% a PHP 300 test's step adds PHP 180 over the 3 review days, less than the
 * PHP 400 max cost per purchase a review needs, so the planner holds every such step (final wave I2): files whose cases
 * promote the PHP 300 ready test use a step that can be measured. `capBp` sets the cap apart from the step (basis points).
 */
export async function measurableStep(brand: string, owner: { id: string }, pct = 50, capBp = pct * 100): Promise<void> {
  await sys(async (tx) => {
    await saveSettings(tx, brand, { scaleStepPct: pct }, `user:${owner.id}`);
    const cur = (await loadPolicyVersion(tx, brand, "brand"))!;
    await savePolicyVersion(tx, brand, "brand", null, {
      mode: cur.mode, autopilotActions: cur.autopilot_actions, currency: cur.currency, dailyEnvelopeMinor: cur.daily_envelope_minor, reserveMinor: cur.reserve_minor,
      experimentAllocationMinor: cur.experiment_allocation_minor, outcomeMetric: cur.outcome_metric, targetCostMinor: cur.target_cost_minor, targetRoasBp: cur.target_roas_bp,
      lifetimeEnvelopeMinor: cur.lifetime_envelope_minor, maxIncreaseMinor: cur.max_increase_minor, maxIncreasePctBp: capBp, cooldownHours: cur.cooldown_hours,
      minSpendMinor: cur.min_spend_minor, minConversions: cur.min_conversions, attributionMaturityHours: cur.attribution_maturity_hours, maxDataAgeMinutes: cur.max_data_age_minutes,
      allowedOfferIds: cur.allowed_offer_ids, allowedPageIds: cur.allowed_page_ids, allowedIgIds: cur.allowed_ig_ids, allowedDestinations: cur.allowed_destinations, expiresAt: cur.expires_at,
    }, owner.id);
  });
}

/** The standing authorization cycleBrand() saves: every action, PHP 5,000 a day, PHP 300 per test, PHP 100 kept unassigned, 30 days. */
export function baseAuthorization(acct: string): CycleAuthorizationInput {
  return {
    adAccountId: acct, actions: CYCLE_ACTIONS.filter((a) => a !== "test_audience"), campaignIds: null, dailyBudgetMinor: PHP(5000), currency: "PHP", testDailyMinor: PHP(300), reserveMinor: PHP(100),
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
  /**
   * An existing Page post ranked for the next test (source 'post'), as a sync leaves it: the library row with its Page and
   * details, its story key, the candidate (key post:<post>:<offer>) and the post on the simulated Meta. `assetId` adds the
   * post as a second story of an existing library row. Returns the library asset id.
   */
  const postCandidate = async (name: string, rank: number, postId: string, o: { assetId?: string; page?: string; ctaLink?: string; unavailable?: boolean } = {}) => {
    const page = o.page ?? "demo_page_rd";
    // a post candidate comes from the "Existing Page posts" source, so the brand has it ticked (Part 2 final I4: an unticked
    // source's candidates are never offered)
    await db()`update autopilot_settings set creative_sources = array_append(creative_sources, 'posts') where brand_id = ${brand} and not ('posts' = any(creative_sources))`;
    const details = { page_id: page, cta_type: "LEARN_MORE", cta_link: o.ctaLink ?? "https://rdmorales.example/masterclass", media_type: "video", message: name, is_published: true };
    const assetId = o.assetId ?? (await db()<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id, page_meta_id, details)
      values (${brand}, 'post', 'page_post', ${name}, ${acct}, ${page}, ${db().json(details)}) returning id`)[0].id;
    await db()`insert into library_asset_keys (brand_id, ad_account_meta_id, key_kind, meta_key, asset_id) values (${brand}, ${page}, 'story', ${postId}, ${assetId})
      on conflict do nothing`;
    await db()`insert into discovery_candidates (brand_id, key, source, asset_id, post_id, offer_id, ad_account_meta_id, hook, rank, reasons, status)
      values (${brand}, ${`post:${postId}:${ids.offers.masterclass}`}, 'post', ${assetId}, ${postId}, ${ids.offers.masterclass}, ${acct}, ${name}, ${rank}, ${db().json(["Strong hook"])}, 'eligible')`;
    const post = { id: postId, account: page, level: "post", name, ...details, created_time: fetchedAt.toISOString(), ...(o.unavailable ? { unavailable: true } : {}) };
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${page}, 'post', ${postId}, ${db().json(post as never)})
      on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
    return assetId;
  };
  /**
   * A confirmed increase on an ad set: an executed change_budget proposal (previous -> next, read back) and its increase
   * record with the frozen baseline, reviewed on the brand's conversion lag and horizon. Unresolved unless `status` says otherwise.
   */
  const increase = async (o: { adset: string; previous: bigint; next: bigint; effectiveAt: Date; status?: IncreaseStatus; baseline: { from: string; to: string; spend: bigint; purchases: number }; assessment?: IncreaseAssessment }) => {
    const key = `seed-increase:${o.adset}:${o.effectiveAt.toISOString()}:${o.next}`;
    const [p] = await db()<{ id: string }[]>`
      insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at, result)
      values (${brand}, 'change_budget', 'adset', ${o.adset}, ${db().json({ new_daily_budget_minor: o.next.toString(), ad_account_id: acct })}, 'Seeded increase', 'test.increase', 'test', ${`h-${key}`}, ${key},
        'executed', ${o.effectiveAt}, ${db().json({ status: "ACTIVE", daily_budget_minor: o.next.toString() })})
      returning id`;
    const s = await sys((tx) => getSettings(tx, brand));
    const r = reviewSchedule("Asia/Manila", o.effectiveAt, s.conversionLagHours, s.reviewHorizonDays);
    const [t] = await db()<{ id: string; offer_id: string | null }[]>`select id, offer_id from discovery_tests where brand_id = ${brand} and adset_meta_id = ${o.adset} order by created_at desc limit 1`;
    const status = o.status ?? "unresolved";
    const days = Math.round((Date.parse(`${o.baseline.to}T00:00:00Z`) - Date.parse(`${o.baseline.from}T00:00:00Z`)) / 86_400_000) + 1;
    try {
      const [rec] = await db()<{ id: string }[]>`
        insert into increase_records (brand_id, ad_account_meta_id, budget_owner_meta_id, proposal_id, test_id, kind, previous_budget_minor, new_budget_minor, currency, effective_at,
          account_timezone, offer_id, economics_version, attribution_basis, baseline_from, baseline_to, baseline_days, baseline_spend_minor, baseline_purchases, baseline_value_minor,
          review_from, review_to, review_due_at, horizon_ends_at, status, status_reason, assessment, resolved_at)
        values (${brand}, ${acct}, ${o.adset}, ${p.id}, ${t?.id ?? null}, 'increase', ${o.previous}, ${o.next}, 'PHP', ${o.effectiveAt}, 'Asia/Manila', ${t?.offer_id ?? ids.offers.masterclass}, 1,
          'event=purchase;revenue=collected;lag_hours=72', ${o.baseline.from}, ${o.baseline.to}, ${days}, ${o.baseline.spend}, ${o.baseline.purchases}, ${BigInt(o.baseline.purchases) * 60_000n},
          ${r.reviewFrom}, ${r.reviewTo}, ${r.reviewDueAt}, ${r.horizonEndsAt}, ${status}, ${o.assessment?.explanation ?? null},
          ${o.assessment ? db().json(jsonSafe(o.assessment) as never) : null}, ${status === "unresolved" ? null : o.effectiveAt})
        returning id`;
      return { recordId: rec.id, proposalId: p.id };
    } catch (e) {
      await db()`delete from proposals where id = ${p.id}`;
      throw e;
    }
  };
  /** Another offer of this brand with its own verified economics (PHP, costs known): revenue and desired contribution per order. Returns its id. */
  const secondOffer = async (name: string, revenueMinor: bigint, desiredMinor: bigint): Promise<string> => {
    const [o] = await db()<{ id: string }[]>`insert into offers (brand_id, name, offer_type, markets, price_minor, currency) values (${brand}, ${name}, 'product', ${["PH"]}, ${revenueMinor}, 'PHP') returning id`;
    await sys((tx) => saveEconomics(tx, brand, o.id, { currency: "PHP", revenueMinor, costsKnown: true, desiredContributionMinor: desiredMinor, source: "test" }, "test"));
    return o.id;
  };
  return { insight, adset, discoveryTest, candidate, postCandidate, increase, secondOffer };
}

/**
 * One managed ad set and its campaign on the demo adapter, mirrored: the two demo_meta_state rows, a structure sync, the
 * campaign opted into management and the sync's manual-override mark cleared (the reset is ours, not a person's edit).
 */
export async function demoAdset(brand: string, acct: string, owner: { id: string; role: "owner" }, o: { adset: string; campaign: string; name: string; budget: bigint }): Promise<void> {
  const now = new Date().toISOString();
  for (const row of [
    { id: o.campaign, account: acct, level: "campaign", name: `${o.name} campaign`, objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [], updated_time: now },
    { id: o.adset, account: acct, level: "adset", name: o.name, campaign_id: o.campaign, status: "ACTIVE", daily_budget: o.budget.toString(), optimization_goal: "OFFSITE_CONVERSIONS", updated_time: now },
  ]) {
    await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, ${row.level}, ${row.id}, ${db().json(row as never)})
      on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
  }
  await syncStructure(brand, acct);
  const [m] = await db()<{ management: string }[]>`select management from meta_objects where meta_id = ${o.campaign}`;
  if (m.management !== "managed") await sys((tx) => optInManagement(tx, brand, o.campaign, owner));
  await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${brand}`;
}

/** Moves the demo ad account act_demo_ash (PHP, Asia/Manila) to this brand: an ad account maps to one brand only. */
export async function secondAccount(brand: string): Promise<"act_demo_ash"> {
  await db()`update asset_grants set brand_id = ${brand}, verification_status = 'verified' where kind = 'ad_account' and meta_id = 'act_demo_ash'`;
  return "act_demo_ash";
}

/**
 * An audience a person approved and Meta created, as the audience-test flow leaves it (the smallest rows approvedAudiences
 * reads): one audience_test batch the brand's owner requested, its mirrored ad set in `acct` (managed, with its campaign), and
 * one created launch_audiences row (included, nothing unresolved, nothing left to create) with that ad set. Returns its row id.
 */
export async function approvedAudience(brand: string, acct: string, o: {
  key: string; strategy: "interest" | "lookalike" | "retargeting"; funnel: "prospecting" | "retargeting"; name: string; targeting: Record<string, unknown>;
}): Promise<string> {
  const [own] = await db()<{ approved_by: string }[]>`select approved_by from cycle_authorizations where brand_id = ${brand} order by created_at desc limit 1`;
  const [b] = await db()<{ id: string }[]>`insert into schedule_batches (brand_id, kind, source, requested_by, idempotency_key, name, status, purpose)
    values (${brand}, 'reuse', 'dashboard', ${`user:${own.approved_by}`}, ${`seed-audience:${acct}:${o.strategy}:${o.key}:${Date.now()}:${Math.random()}`}, 'Audience test', 'scheduled', 'audience_test') returning id`;
  const adset = `aud_adset_${o.strategy}_${o.key}_${b.id.slice(0, 8)}`;
  await cycleSeed(brand, acct, { offers: {} } as DemoIds, new Date()).adset(adset, `aud_campaign_${b.id.slice(0, 8)}`, `Audience test ${o.key}`, 30_000n);
  const [a] = await db()<{ id: string }[]>`insert into launch_audiences (brand_id, batch_id, key, strategy, funnel, included, name, targeting, reasoning, status, adset_meta_id, created_by)
    values (${brand}, ${b.id}, ${o.key}, ${o.strategy}, ${o.funnel}, true, ${o.name}, ${db().json(o.targeting as never)}, 'Approved in an audience test', 'created', ${adset}, ${`user:${own.approved_by}`})
    returning id`;
  return a.id;
}

/** Every autopilot_decisions row of the brand whose key starts with `prefix`, oldest first. */
export async function records(brand: string, prefix: string): Promise<Array<{ key: string; kind: string; status: string; status_reason: string | null; evidence: Record<string, unknown> }>> {
  return db()<Array<{ key: string; kind: string; status: string; status_reason: string | null; evidence: Record<string, unknown> }>>`
    select key, kind, status, status_reason, evidence from autopilot_decisions where brand_id = ${brand} and starts_with(key, ${prefix}) order by created_at, key`;
}

/**
 * A person's edit in Ads Manager at `at`: the simulated clock moves to `at`, then the twin applies the patch and logs it in the
 * account's activity journal (as someone else's change). `acct` names the account the object lives in (for the reader).
 */
export async function handEdit(acct: string, metaId: string, at: Date, patch: Record<string, unknown>): Promise<void> {
  void acct;
  await setNow(at);
  await DemoAdapter.humanEdit(db(), metaId, patch);
}
