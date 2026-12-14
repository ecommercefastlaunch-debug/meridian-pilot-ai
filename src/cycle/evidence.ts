import type { Db } from "@/lib/db";
import { untrustedText } from "@/lib/untrusted";
import { UserError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { effectivePolicy } from "@/domain/policy";
import { cashCeiling } from "@/domain/budget";
import { addDaysLocal, localDate } from "@/domain/slots";
import { adsetWindow, type Window } from "@/autopilot/loop";
import { BROAD_AUDIENCE, accountSlots, candidateVersion, exploreCandidates, hypothesisFor, judge, offeredCandidate, sourceOff, OPEN_STATES, parseStoredOrganic, rankedCandidates, testAudienceName, testEvidence, type Candidate, type TestEvidence, type TestRow, type Verdict } from "@/autopilot/discovery";
import { CurrencyError, currentEconomics, thresholds, type Thresholds } from "@/autopilot/economics";
import { recentDecisions } from "@/autopilot/decisions";
import { getSettings, type AutopilotSettings } from "@/autopilot/settings";
import { loadPromotedMediaBuyerSkill } from "@/audience/skill";
import { activeAuthorization, type CycleAction, type CycleAuthorization } from "./authorization";
import { OVERRIDE_DAYS } from "./outside-edits";
import { allowedMoves, envelopes, exploreOrder, TESTING_HOLD, type AllowedMove, type CandidateLine, type Hold, type MovesInput, type NextUp, type ScalingLine, type StopInput, type TestLine } from "./moves";
import { manilaDate } from "./clock";
import { exploreSlots, organicSummary, type OrganicStanding } from "@/autopilot/organic-rank";
import { neutralAssetName, ownAssetName } from "@/library/names";
import { BROAD, nextAudience, secondAudienceAllowed, taken, type AudienceOption } from "./audiences";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { baselineWindow, latestIncrease, readBudgetMinor, waitingOnEdits } from "./increases";
import { landingHost } from "@/reuse/instagram";

/**
 * The noon evidence bundle for one ad account: what Duet reads before it picks moves, and what
 * submitPlan (Task 8) recomputes to check them. Read-only (database only, never Meta) and deterministic:
 * the same database state and `now` give the same bundle, because every query is ordered and every
 * time comparison uses `now`, never the wall clock.
 *
 * Scope is only what Autopilot manages in this account: its discovery tests and the ad sets it is scaling
 * (discovery_tests in state 'scaling', as loop.ts defines them). Unmanaged campaigns never appear. When the
 * standing authorization names campaigns, scaling ad sets outside them are left out with a hold.
 *
 * Everything returned survives JSON.stringify: bigints are decimal strings (`*Minor`) next to a
 * formatted amount ("PHP 1,000.00"), dates are ISO strings. No customer-level fields are read.
 */

export interface MoneyWindow {
  from: string;
  to: string;
  /** Days with reported data in [from, to]. */
  days: number;
  spendMinor: string;
  spend: string;
  purchases: number;
  valueMinor: string;
  value: string;
  /** The window ends on or before the last day the conversion lag has passed, so late purchases are counted. */
  matured: boolean;
}

export interface EvidenceThresholds {
  currency: string;
  offerId: string | null;
  contributionBeforeAdsMinor: string | null;
  contributionBeforeAds: string | null;
  maxCppMinor: string | null;
  maxCpp: string | null;
  minRoas: number | null;
  basis: Thresholds["basis"];
  note: string;
}

/** AllowedMove with its bigint as a string (and formatted), so it can go over MCP. */
export type EvidenceMove = Omit<AllowedMove, "spendImpactMinor"> & { spendImpactMinor: string; spendImpact: string };

export interface DecisionEvidence {
  account: { id: string; name: string; currency: string; timezone: string };
  cycleDate: string;
  authorization: {
    id: string;
    actions: string[];
    campaignIds: string[] | null;
    dailyBudgetMinor: string | null;
    dailyBudget: string | null;
    currency: string | null;
    stopCppMinor: string | null;
    stopCppDays: number | null;
    stopRoasBp: number | null;
    expiresAt: string | null;
  } | null;
  economics: EvidenceThresholds;
  /** reserveMinor and testDailyMinor are the account authorization's (null: not confirmed for this account); the rest are the brand's. */
  settings: {
    reserveMinor: string | null;
    reserve: string | null;
    testDailyMinor: string | null;
    testDaily: string | null;
    scaleStepPct: number;
    scaleCooldownHours: number;
    conversionLagHours: number;
    minPurchases: number;
    allowReverse: boolean;
    goalEvent: string;
  };
  /** Complete account-local days, ending yesterday. sinceChange starts the day after the last change (or on the start day). */
  windows: Array<{ level: "adset"; metaId: string; name: string; role: "scaling" | "test"; yesterday: MoneyWindow; last3: MoneyWindow; last7: MoneyWindow; sinceChange: MoneyWindow; lastChangeAt: string | null; matured: boolean }>;
  tests: Array<{ id: string; name: string; state: string; adsetMetaId: string | null; startedAt: string | null; pausedAt: string | null; dailyBudgetMinor: string; dailyBudget: string;
    spendMinor: string; spend: string; purchases: number; maxSpend: string; maxDays: number; hypothesis: string; verdict: Verdict | null;
    /** The audience the test runs to ("broad" or "<strategy>:<key>") and its funnel. */
    audienceRef: string; funnel: "prospecting" | "retargeting" }>;
  /**
   * The shown tests' results per funnel, never added into one number: prospecting (new buyers) and retargeting (people who
   * already engaged) are read apart. Spend as in `tests` (the larger of the recorded and the insight spend).
   */
  funnels: Record<"prospecting" | "retargeting", { tests: number; spendMinor: string; purchases: number }>;
  ledger: { allocationMinor: string; allocation: string; committedMinor: string; committed: string; testDailyMinor: string | null; openSlots: number; unassignedMinor: string; unassigned: string };
  /**
   * route: "ranked" or "explore" (the slot route); organic: a post's score, reach (null when not fetched) and one sentence,
   * never a caption beyond its hook, a link or a Meta address; null for Drive.
   */
  candidates: Array<{ key: string; sourceType: "drive" | "post" | "instagram"; assetId: string | null; postId: string | null; name: string; rank: number; why: string; route: "ranked" | "explore"; organic: CandidateLine["organic"] }>;
  /** Ranked candidates beyond today's open test slots (at most 5), for tomorrow's earliest slot. Information only: never a move. */
  nextUp: NextUp[];
  priorLessons: Array<{ kind: string; when: string; outcome: string; lesson: string }>;
  skill: { version: string; guidance: string };
  allowedMoves: EvidenceMove[];
  /** Hold with its amount as a decimal string (minor units), so it can go over MCP. */
  holds: EvidenceHold[];
}

export type EvidenceHold = Omit<Hold, "amountMinor"> & { amountMinor?: string };

const LESSON_MAX = 300;
const GUIDANCE_MAX = 6000;
/** Inconclusive and stopped tests stay in the ledger this long after they were decided. */
const DECIDED_SHOWN_DAYS = 7;

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
const big = (v: bigint | string | number | null | undefined) => (v === null || v === undefined ? null : BigInt(v));
/** The planner's candidate lines: at most this many, of which up to EXPLORE_LINES are kept for the exploration route. */
const EVIDENCE_LINES = 20;
const EXPLORE_LINES = 7;

/** Bounds text the server built itself (guidance, a hypothesis made of cleaned parts). */
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);
/** Free text (names, hooks, reasons, lessons) is untrusted: cleaned by the one cleaner (lib/untrusted.ts), then bounded. */
/** One untrusted part of a server sentence, cleaned and bounded on its own; null when nothing is left. */
const part = (t: string | null | undefined, max: number): string | null => untrustedText(t, max) || null;
const clean = (t: string) => untrustedText(t, Number.MAX_SAFE_INTEGER);

interface AdsetRow { meta_id: string; campaign_meta_id: string | null; name: string; status: string | null; daily_budget_minor: bigint | null; management: string; end_time: Date | null; manual_override_until: Date | null }
interface ChangeRow { id: string; target_meta_id: string; action: string; executed_at: Date }

/**
 * A candidate's slot route and the organic line the planner may read: its score, its reach (null when not fetched, never 0)
 * and one sentence built from numbers only, plus its publish time (the exploration route tries the newest first). The stored
 * value is parsed defensively (parseStoredOrganic): any other shape is ranked with none, as are Drive creatives, dark posts
 * and rows stored before organic standings. A second-audience line (a candidate already testing) is always ranked: the
 * exploration route is for content not yet tried.
 */
export function organicLine(c: Pick<Candidate, "source" | "organic" | "status">): Pick<CandidateLine, "route" | "organic" | "publishedAt"> {
  const o = c.source === "drive" ? null : parseStoredOrganic(c.organic);
  if (!o) return { route: "ranked", organic: null, publishedAt: null };
  const st = o.standing;
  const standing: OrganicStanding = st.route === "ranked" ? { ...st, reach: BigInt(st.reach) } : st;
  const route = c.status === "testing" ? "ranked" : st.route;
  return { route, organic: { score: st.route === "ranked" ? st.score : null, reach: o.signal?.reach ?? null, summary: organicSummary(o.signal?.format ?? "other", standing) }, publishedAt: o.publishedAt ?? null };
}

/** The deterministic inputs for allowedMoves, plus what the bundle shows around them. */
async function collect(tx: Db, brandId: string, adAccountId: string, now: Date) {
  const [acct] = await tx<{ name: string; currency: string | null; timezone_name: string | null }[]>`
    select ma.name, ma.currency, ma.timezone_name from asset_grants g join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${adAccountId}`;
  if (!acct) throw new UserError("That ad account is not connected to this brand");
  const s = await getSettings(tx, brandId);
  // no fallbacks: money and days are only meaningful in the account's own currency and time zone (Ruling R10)
  if (!acct.currency || !acct.timezone_name) throw new UserError("Sync this ad account first");
  const currency = acct.currency;
  const tz = acct.timezone_name;
  const fmt = (v: bigint) => formatMoney(v, currency);
  const auth = await activeAuthorization(tx, brandId, adAccountId, now);
  const [ctl] = await tx<{ stopped: boolean }[]>`select automation_stopped as stopped from automation_controls where brand_id = ${brandId}`;
  const holds: Hold[] = [];

  // days, as loop.ts counts them: complete account-local days, matured through today - ceil(lag / 24)
  const today = localDate(tz, now);
  const yesterday = addDaysLocal(today, -1);
  const maturedBy = addDaysLocal(today, -Math.ceil(s.conversionLagHours / 24));
  const win = (adset: string, from: string, to: string) => adsetWindow(tx, adAccountId, adset, s.goalEvent, from, to, maturedBy);
  const money = (w: Window): MoneyWindow => ({ from: w.from, to: w.to, days: w.days, spendMinor: w.spendMinor.toString(), spend: fmt(w.spendMinor), purchases: w.purchases,
    valueMinor: w.valueMinor.toString(), value: fmt(w.valueMinor), matured: w.matured });

  /**
   * Each line is judged on its own offer's economics in the account currency. A line without an offer has none (basis
   * "missing": allowedMoves holds it "Profit unverified"), never another offer's. Economics in another currency are passed as
   * they are: allowedMoves sees the mismatch and holds the line.
   */
  const thByOffer = new Map<string, Thresholds>();
  const thFor = async (offer: string | null): Promise<Thresholds> => {
    const key = offer ?? "";
    const hit = thByOffer.get(key);
    if (hit) return hit;
    const econ = offer ? await currentEconomics(tx, offer) : null;
    let t: Thresholds;
    try { t = thresholds(econ, currency); } catch (e) {
      if (!(e instanceof CurrencyError) || !econ) throw e;
      t = thresholds(econ, econ.currency);
    }
    thByOffer.set(key, t);
    return t;
  };
  // the first offer in scope: shown as the plan's economics only
  const offerId = s.offerIds[0] ?? null;
  const th = await thFor(offerId);
  const policy = await effectivePolicy(tx, brandId, adAccountId, null, now);
  const maxDataAge = policy.brand?.max_data_age_minutes ?? 180;

  // managed objects: this account's discovery tests (open, or decided in the last week for the ledger)
  const shownSince = new Date(now.getTime() - DECIDED_SHOWN_DAYS * 86_400_000);
  const tests = await tx<TestRow[]>`
    select * from discovery_tests where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId}
      and (state = any(${[...OPEN_STATES]}) or (state in ('inconclusive', 'stopped') and decided_at >= ${shownSince}))
    order by created_at, id`;
  const adsetIds = [...new Set(tests.map((t) => t.adset_meta_id).filter((x): x is string => !!x))];
  const adsets = new Map((await tx<AdsetRow[]>`
    select meta_id, campaign_meta_id, name, status, daily_budget_minor, management, end_time, manual_override_until from meta_objects
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and level = 'adset' and meta_id = any(${adsetIds})`).map((r) => [r.meta_id, r]));
  // the last change on each ad set: the latest executed proposal that reached Meta by `now`
  const changes = new Map((await tx<ChangeRow[]>`
    select distinct on (target_meta_id) id, target_meta_id, action, executed_at from proposals
    where brand_id = ${brandId} and target_meta_id = any(${adsetIds}) and status = 'executed' and executed_at is not null and executed_at <= ${now}
    order by target_meta_id, executed_at desc, id desc`).map((r) => [r.target_meta_id, r]));
  // the last executed budget change, activation or resume on each ad set: what the executor's cooldown guard counts
  const spendChanges = new Map((await tx<{ target_meta_id: string; executed_at: Date }[]>`
    select distinct on (target_meta_id) target_meta_id, executed_at from proposals
    where brand_id = ${brandId} and target_meta_id = any(${adsetIds}) and status = 'executed' and action in ('change_budget', 'activate', 'resume')
      and executed_at is not null and executed_at <= ${now}
    order by target_meta_id, executed_at desc, id desc`).map((r) => [r.target_meta_id, new Date(r.executed_at)]));
  // the last executed raise on each ad set: a change_budget above the budget the executor saw before it (one that cannot be
  // told apart from a raise counts as one). It must have a record, or the planner holds the ad set (decision 5).
  const raises = new Map<string, { id: string; executedAt: Date }>();
  for (const r of await tx<{ id: string; target_meta_id: string; executed_at: Date; next: unknown; before: unknown }[]>`
    select p.id, p.target_meta_id, p.executed_at, p.params->'new_daily_budget_minor' as next,
      (select a.detail->'before'->'daily_budget_minor' from audit_log a where a.proposal_id = p.id and a.action = 'execution.change_budget' order by a.id desc limit 1) as before
    from proposals p
    where p.brand_id = ${brandId} and p.target_meta_id = any(${adsetIds}) and p.action = 'change_budget' and p.status = 'executed' and p.executed_at is not null and p.executed_at <= ${now}
    order by p.executed_at desc, p.id desc`) {
    if (raises.has(r.target_meta_id)) continue;
    const next = readBudgetMinor(r.next);
    const before = readBudgetMinor(r.before);
    if (next === null || before === null || next > before) raises.set(r.target_meta_id, { id: r.id, executedAt: new Date(r.executed_at) });
  }
  const baselineFor = (adset: string, after: string | null) =>
    baselineWindow(tx, { adAccountId, adsetMetaId: adset, tz, goalEvent: s.goalEvent, lagHours: s.conversionLagHours, now, after });

  const nameOf = (t: TestRow) => clean(adsets.get(t.adset_meta_id ?? "")?.name ?? `Test ${t.id.slice(0, 8)}`);
  const windows: DecisionEvidence["windows"] = [];
  const addWindows = async (adset: string, name: string, role: "scaling" | "test", sinceFrom: string, lastChangeAt: Date | null) => {
    const y = await win(adset, yesterday, yesterday);
    windows.push({ level: "adset", metaId: adset, name, role, yesterday: money(y), last3: money(await win(adset, addDaysLocal(yesterday, -2), yesterday)),
      last7: money(await win(adset, addDaysLocal(yesterday, -6), yesterday)), sinceChange: money(await win(adset, sinceFrom, yesterday)), lastChangeAt: iso(lastChangeAt), matured: y.matured });
  };

  // ---------------------------------------------------------------- scaling ad sets
  const scaling: ScalingLine[] = [];
  const scalingIds = new Set<string>();
  const scalingTests = tests.filter((x) => x.state === "scaling" && x.adset_meta_id);
  const campaignOf = (t: TestRow) => adsets.get(t.adset_meta_id ?? "")?.campaign_meta_id ?? t.campaign_meta_id;
  const campaignIds = [...new Set(tests.filter((t) => t.adset_meta_id).map(campaignOf).filter((x): x is string => !!x))];
  const campaigns = new Map((await tx<AdsetRow[]>`
    select meta_id, campaign_meta_id, name, status, daily_budget_minor, management, end_time, manual_override_until from meta_objects
    where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and level = 'campaign' and meta_id = any(${campaignIds})`).map((r) => [r.meta_id, r]));
  /**
   * Ads Pilot changes an ad set only when both its own mirror row and its campaign's are managed (the owner opted the
   * campaign in). An ad set not in the mirror yet is judged by the rules that follow, as before.
   */
  const unmanaged = (t: TestRow) => {
    const o = adsets.get(t.adset_meta_id ?? "");
    if (!o) return false;
    const c = campaigns.get(o.campaign_meta_id ?? t.campaign_meta_id ?? "");
    return o.management !== "managed" || c?.management !== "managed";
  };
  // the outside edits from the activity log that set an override (applied, 7 days from the entry's own time)
  const logged = await tx<{ object_meta_id: string; event_at: Date }[]>`
    select object_meta_id, event_at from meta_activity where brand_id = ${brandId} and ad_account_meta_id = ${adAccountId} and match_state = 'unmatched'
      and applied_at is not null and object_meta_id = any(${adsetIds})`;
  /**
   * The ad set's 7-day manual override and, when an activity-log entry set it, the edit's own time; a snapshot difference sets
   * it from the refresh that noticed the edit, so no edit time is claimed (null: the hold says "noticed on").
   */
  const override = (o: AdsetRow | undefined): Pick<ScalingLine, "overrideUntil" | "overrideChangedAt"> => {
    const until = o?.manual_override_until ? new Date(o.manual_override_until) : null;
    if (!until || !o) return { overrideUntil: until, overrideChangedAt: null };
    const start = until.getTime() - OVERRIDE_DAYS * 86_400_000;
    const entry = logged.find((e) => e.object_meta_id === o.meta_id && Math.abs(new Date(e.event_at).getTime() - start) < 1000);
    return { overrideUntil: until, overrideChangedAt: entry ? new Date(entry.event_at) : null };
  };
  const notManaged = (name: string) => `${name} or its campaign is not managed by Ads Pilot, so it is left alone.`;
  // managed scaling ad sets that are not lines still spend from the scaling envelope
  let otherScaling = 0n;
  let exposureUnknown = false;
  const countedCampaigns = new Set<string>();
  const stillSpends = (o: AdsetRow | undefined, campaign: string | null) => {
    if (o && o.status !== "ACTIVE") return; // a paused ad set spends nothing
    if (o && o.daily_budget_minor !== null) { otherScaling += BigInt(o.daily_budget_minor); return; }
    const c = campaign ? campaigns.get(campaign) : undefined;
    if (c && c.status !== "ACTIVE") return;
    if (c && c.daily_budget_minor !== null) {
      if (!countedCampaigns.has(c.meta_id)) { countedCampaigns.add(c.meta_id); otherScaling += BigInt(c.daily_budget_minor); }
      return;
    }
    exposureUnknown = true; // not synced, or no daily budget we can see
  };
  for (const t of scalingTests) {
    const id = t.adset_meta_id!;
    const name = nameOf(t);
    if (scalingIds.has(id)) continue;
    scalingIds.add(id); // claimed by scaling even when held below, so it never shows up as a test
    const o = adsets.get(id);
    const campaign = o?.campaign_meta_id ?? t.campaign_meta_id;
    if (auth?.campaign_ids && !(campaign && auth.campaign_ids.includes(campaign))) {
      holds.push({ subject: name, category: "authority", reason: `Not in the campaigns your standing authorization covers, so Autopilot leaves ${name} alone.` });
      stillSpends(o, campaign);
      continue;
    }
    if (!o) { holds.push({ subject: name, category: "evidence", reason: `${name} was not found in the last sync of this account; nothing changes until it is.` }); stillSpends(o, campaign); continue; }
    if (unmanaged(t)) { holds.push({ subject: name, category: "authority", reason: notManaged(name) }); stillSpends(o, campaign); continue; }
    if (o.status !== "ACTIVE") { holds.push({ subject: name, category: "evidence", reason: `${name} is ${String(o.status ?? "not active").toLowerCase()} on Meta, so it is left as it is.` }); continue; }
    if (o.daily_budget_minor === null) { holds.push({ subject: name, category: "evidence", reason: `${name} has no ad set daily budget, so its budget is not managed here.` }); stillSpends(o, campaign); continue; }
    // a promotion moved its end date to its authorization's last day; past it Meta no longer delivers, and nothing restarts it
    if (o.end_time && o.end_time <= now) {
      holds.push({ subject: name, category: "evidence", reason: `${name} ended on ${localDate(tz, o.end_time)}, the last day of the authorization it was promoted under; it does not restart by itself.` });
      continue;
    }
    const change = changes.get(id) ?? null;
    const startDay = t.started_at ? localDate(tz, t.started_at) : today;
    // the change day mixes the old and new budgets, so both windows leave it out (loop.ts does the same)
    const pivot = change ? localDate(tz, change.executed_at) : startDay;
    const afterFrom = change ? addDaysLocal(pivot, 1) : startDay;
    const recent = await win(id, addDaysLocal(maturedBy, -2), maturedBy);
    // the last confirmed increase, by when it took effect; a later raise without a record of its own means no verified record
    const last = await latestIncrease(tx, brandId, id);
    const raise = raises.get(id) ?? null;
    const unrecorded = raise !== null && (last === null || (raise.id !== last.proposalId && raise.executedAt > last.effectiveAt));
    const record: ScalingLine["record"] = last && !unrecorded
      ? { id: last.id, status: last.status, previousBudgetMinor: last.previousBudgetMinor, newBudgetMinor: last.newBudgetMinor, effectiveAt: last.effectiveAt, reviewDueAt: last.reviewDueAt,
        timezone: last.accountTimezone, statusReason: last.statusReason, assessment: last.assessment, editsChecked: last.editsChecked,
        // its review is due but waits because edits outside Ads Pilot could not be checked for these dates
        ...(last.status === "unresolved" ? { waitingFor: await waitingOnEdits(tx, last, now) } : {}) }
      : null;
    scaling.push({
      adsetMetaId: id, campaignMetaId: campaign ?? "", name, dailyBudgetMinor: BigInt(o.daily_budget_minor), neverRaised: raise === null && last === null, record,
      // the change day (or the start day) mixes two states, so the baseline starts after it
      baseline: await baselineFor(id, pivot), lastChangeAt: change ? new Date(change.executed_at) : null, recent, thresholds: await thFor(t.offer_id ?? null),
      ...override(o),
    });
    await addWindows(id, name, "scaling", afterFrom, change ? new Date(change.executed_at) : null);
  }

  // ---------------------------------------------------------------- tests
  const testLines: TestLine[] = [];
  const shownTests: DecisionEvidence["tests"] = [];
  for (const t of tests) {
    const name = nameOf(t);
    const ev: TestEvidence = await testEvidence(tx, t, s.goalEvent);
    const open = (OPEN_STATES as readonly string[]).includes(t.state) && t.state !== "scaling";
    let verdict: Verdict | null = null;
    if (open && t.adset_meta_id) {
      try {
        const tth = thresholds(t.offer_id ? await currentEconomics(tx, t.offer_id) : null, t.currency);
        verdict = judge(t, ev, tth, s, now, maxDataAge);
      } catch (e) {
        if (!(e instanceof CurrencyError)) throw e;
        holds.push({ subject: name, category: "economics", reason: e.message });
      }
    }
    const spent = BigInt(t.spend_minor) > ev.spendMinor ? BigInt(t.spend_minor) : ev.spendMinor;
    shownTests.push({
      id: t.id, name, state: t.state, adsetMetaId: t.adset_meta_id, startedAt: iso(t.started_at), pausedAt: iso(t.paused_at), dailyBudgetMinor: String(t.daily_budget_minor),
      dailyBudget: formatMoney(BigInt(t.daily_budget_minor), t.currency), spendMinor: spent.toString(), spend: formatMoney(spent, t.currency), purchases: ev.purchases,
      maxSpend: formatMoney(BigInt(t.max_spend_minor), t.currency), maxDays: t.max_days, hypothesis: clip(t.hypothesis, LESSON_MAX), verdict, // built by hypothesisFor from cleaned parts (its landing host kept)
      audienceRef: t.audience_ref ?? "broad", funnel: t.funnel === "retargeting" ? "retargeting" : "prospecting",
    });
    if (!open || (t.adset_meta_id && scalingIds.has(t.adset_meta_id))) continue;
    // its budget still counts as committed (accountSlots sums the tests themselves); it is only left out of the moves
    if (unmanaged(t)) { holds.push({ subject: name, category: "authority", reason: notManaged(name) }); continue; }
    const mirror = adsets.get(t.adset_meta_id ?? "");
    const testChange = t.adset_meta_id ? changes.get(t.adset_meta_id) : undefined;
    const baseline = t.adset_meta_id && t.started_at
      ? await baselineFor(t.adset_meta_id, testChange ? localDate(tz, testChange.executed_at) : localDate(tz, t.started_at))
      : null;
    testLines.push({
      testId: t.id, adsetMetaId: t.adset_meta_id, campaignMetaId: t.campaign_meta_id, name, state: t.state,
      audienceName: t.audience_ref && t.audience_ref !== "broad" ? untrustedText(await testAudienceName(tx, t), 60) || null : null, startedAt: t.started_at ? new Date(t.started_at) : null,
      pausedAt: t.paused_at ? new Date(t.paused_at) : null, spendMinor: BigInt(t.spend_minor), dailyBudgetMinor: BigInt(t.daily_budget_minor), maxSpendMinor: BigInt(t.max_spend_minor),
      maxDays: t.max_days, evidence: ev, verdict, thresholds: await thFor(t.offer_id ?? null),
      adsetStatus: mirror?.status ?? null, endTime: mirror?.end_time ? new Date(mirror.end_time) : null, baseline,
      lastSpendChangeAt: t.adset_meta_id ? spendChanges.get(t.adset_meta_id) ?? null : null,
      ...override(mirror),
    });
    if (t.adset_meta_id && !windows.some((w) => w.metaId === t.adset_meta_id)) {
      const change = changes.get(t.adset_meta_id);
      const from = change ? addDaysLocal(localDate(tz, change.executed_at), 1) : t.started_at ? localDate(tz, t.started_at) : today;
      await addWindows(t.adset_meta_id, name, "test", from, change ? new Date(change.executed_at) : null);
    }
  }

  const candidates = await candidateLines(tx, brandId, adAccountId, now, auth);

  // ---------------------------------------------------------------- authority
  let authorized: CycleAction[] = [];
  if (!auth) holds.unshift({ subject: acct.name, category: "authority", reason: "No standing authorization for this account, so nothing changes. The owner can approve one in Settings." });
  else if (ctl?.stopped) holds.unshift({ subject: acct.name, category: "authority", reason: "Automation is stopped for this brand, so nothing changes." });
  else if (auth.currency && auth.currency !== currency) holds.unshift({ subject: acct.name, category: "authority", reason: `The standing authorization is in ${auth.currency}; this account reports in ${currency}. Nothing changes until they match.` });
  else authorized = auth.actions as CycleAction[];
  const testsStopped = s.discoveryStopped || (s.suppressTestsUntil !== null && s.suppressTestsUntil > now);
  if (testsStopped && candidates.length) holds.push({ subject: TESTING_HOLD, category: "authority", testing: true, reason: `New tests are stopped${s.discoveryStoppedReason || s.suppressReason ? ` (${s.discoveryStoppedReason ?? s.suppressReason})` : ""}, so no test is launched.` });

  // this account's testing room: its funded tests in its currency only (slotView is brand-wide)
  const slots = await accountSlots(tx, brandId, adAccountId, currency, auth ?? { daily_budget_minor: null, test_daily_minor: null }, now);
  const stop = auth ? await stopInput(tx, auth, adAccountId, tz, maturedBy, s.goalEvent) : null;
  // the authorization's hard cash ceiling: what reserveBudget will enforce at the cutoff, so nothing is offered that it would refuse
  const cc = await cashCeiling(tx, brandId, adAccountId, now);
  const cash: MovesInput["cash"] = cc.ceilingMinor === null ? null
    : cc.blocked ? { blocked: cc.blocked }
    : cc.daysToExpiry === null || cc.roomMinor === null ? { blocked: "The cash ceiling cannot be guaranteed: the authorization has no last day" }
    : { roomMinor: cc.roomMinor, daysToExpiry: cc.daysToExpiry, ceilingMinor: cc.ceilingMinor };
  const input: MovesInput = {
    currency, authorized, dailyBudgetMinor: auth?.daily_budget_minor != null ? BigInt(auth.daily_budget_minor) : 0n, reserveMinor: big(auth?.reserve_minor), testDailyMinor: big(auth?.test_daily_minor),
    scaling, tests: testLines, candidates: testsStopped ? [] : candidates, committedTestMinor: slots.committedMinor,
    otherScalingCommittedMinor: otherScaling, scalingExposureUnknown: exposureUnknown, scaleStepPct: s.scaleStepPct,
    // the brand's per-change limits, as the 10 PM run enforces them (budgetHeadroom): no step is offered above them
    maxIncreasePctBp: policy.brand?.max_increase_pct_bp ?? null, maxIncreaseMinor: big(policy.brand?.max_increase_minor),
    // noon waits for the longer of "Between increases" and the policy's "Cooldown between changes", which 10 PM enforces (D24)
    scaleCooldownHours: s.scaleCooldownHours, policyCooldownHours: policy.brand?.cooldown_hours ?? null,
    allowReverse: s.allowReverse, minPurchases: s.minPurchases, now, stop, cash, testMaxDays: s.testMaxDays,
    // the brand's most per test, as createTest applies it: only when its settings are in this account's currency
    conversionLagHours: s.conversionLagHours, testMaxSpendCapMinor: s.currency === currency ? s.testMaxSpendMinor : null,
    authorizationExpiresAt: auth?.expires_at ? new Date(auth.expires_at) : null,
    timezone: tz,
  };
  return { acct: { id: adAccountId, name: acct.name, currency, timezone: tz }, s, auth, th, offerId, input, slots, holds, windows, shownTests, candidates, fmt };
}

/**
 * The candidate lines the noon evidence offers for an account (best first): eligible, their source switched on, the audience
 * pair not taken, a usable version, and the per-route cut. Read-only: database only, no write, no job, no Meta call.
 */
async function candidateLines(tx: Db, brandId: string, adAccountId: string, now: Date, auth: CycleAuthorization | null): Promise<CandidateLine[]> {
  // ---------------------------------------------------------------- candidates (best first; ties broken by key so the order never depends on the database)
  // only a candidate whose source is usable now has a version, and only such a candidate is offered (decision 2). Each line is one
  // (candidate, audience) pair (decisions 13 and 14): an eligible candidate with the broad audience unless that pair is already
  // tested or planned; a candidate testing to the broad audience in this account, with its one extra approved audience not taken,
  // only when the account's authorization includes "test_audience" (the owner's opt-in; off by default: broad only, as before)
  type Ranked = Candidate & { version: string; ref: string; audience: AudienceOption };
  const ranked: Ranked[] = [];
  // the exploration route's own candidates are read apart (newest first), so a large Page's ranked posts never push them out
  // of the 200 read
  const sources = (await getSettings(tx, brandId)).creativeSources;
  const offeredNow = [...new Map([...(await rankedCandidates(tx, brandId, 200)), ...(await exploreCandidates(tx, brandId, 200))].map((c) => [c.id, c])).values()].filter(offeredCandidate)
    // a source is offered only while the owner has it switched on (a row stored while it was on is never offered after)
    .filter((c) => !sourceOff(c.source, sources));
  const testingNow = (!secondAudienceAllowed(auth) ? [] : await tx<Candidate[]>`select id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason, organic
    from discovery_candidates c where brand_id = ${brandId} and status = 'testing'
      and exists (select 1 from discovery_tests t where t.candidate_id = c.id and t.ad_account_meta_id = ${adAccountId} and t.audience_ref = 'broad' and t.state = any(${[...OPEN_STATES]}))`)
    .filter((c) => !sourceOff(c.source, sources));
  // the cut is made per slot route: up to EVIDENCE_LINES ranked-route lines by rank, and apart from them up to EXPLORE_LINES
  // exploration-route lines, newest first. The list keeps the exploration lines and fills the rest of EVIDENCE_LINES with
  // ranked lines (and more exploration lines when too few ranked ones exist), so popularity never pushes every new or
  // low-reach post out of the evidence: the exploration slots can be filled whenever exploration candidates exist.
  const byRank = (a: Candidate, b: Candidate) => b.rank - a.rank || a.key.localeCompare(b.key);
  const all = [...offeredNow, ...testingNow].map((c) => ({ c, line: organicLine(c) }));
  const lines = async (list: typeof all, max: number): Promise<Ranked[]> => {
    const out: Ranked[] = [];
    for (const { c } of list) {
      if (out.length >= max) break;
      const audience = c.status === "testing" ? await nextAudience(tx, brandId, adAccountId, c, OPEN_STATES, { today: manilaDate(now) }) : (await taken(tx, brandId, c, BROAD.ref, { today: manilaDate(now) })) ? null : BROAD;
      if (!audience) continue;
      const ref = c.source === "drive" ? c.video_id ?? c.asset_id : c.post_id;
      const version = ref ? await candidateVersion(tx, brandId, c) : null;
      if (ref && version) out.push({ ...c, version, ref, audience });
    }
    return out;
  };
  const rankedLines = await lines(all.filter((x) => x.line.route === "ranked").sort((a, b) => byRank(a.c, b.c)), EVIDENCE_LINES);
  const exploreLines = await lines(all.filter((x) => x.line.route === "explore").sort((a, b) => exploreOrder({ publishedAt: a.line.publishedAt, key: a.c.key }, { publishedAt: b.line.publishedAt, key: b.c.key })), EVIDENCE_LINES);
  const exploreTake = Math.min(exploreLines.length, Math.max(EXPLORE_LINES, EVIDENCE_LINES - rankedLines.length));
  ranked.push(...[...exploreLines.slice(0, exploreTake), ...rankedLines.slice(0, EVIDENCE_LINES - exploreTake)].sort(byRank));
  // a stored fallback name carrying Meta's id ("Video <id>", library/sync.ts) is never shown: the hook, else a neutral name
  const assetRows = new Map((await tx<{ id: string; name: string | null; kind: string; at: Date | null }[]>`
    select id, name, kind, coalesce(meta_created_at, created_at) as at from library_assets where id = any(${ranked.map((c) => c.asset_id).filter((x): x is string => !!x)})`).map((r) => [r.id, r]));
  const assetNames = new Map([...assetRows].flatMap(([id, r]) => { const n = ownAssetName(r.name); return n ? [[id, n] as const] : []; }));
  const neutral = (c: Candidate) => { const r = c.asset_id ? assetRows.get(c.asset_id) : undefined; return neutralAssetName(r?.kind ?? (c.source === "drive" ? null : c.source), r?.at ?? null); };
  const offerRows = await tx<{ id: string; name: string; approved_urls: string[] }[]>`
    select id, name, approved_urls from offers where brand_id = ${brandId} and id = any(${[...new Set(ranked.map((c) => c.offer_id).filter((x): x is string => !!x))]})`;
  const offerNames = new Map(offerRows.map((r) => [r.id, r.name]));
  // an Instagram post's button goes to its offer's first approved landing page (createTest): its host is named with the offer
  const hosts = new Map(offerRows.map((r) => [r.id, landingHost(r.approved_urls[0])]));
  return ranked.map((c, k) => ({
    key: c.key, sourceType: c.source, sourceRef: c.ref, assetVersion: c.version, offerId: c.offer_id,
    assetId: c.source === "drive" ? c.asset_id : null, postId: c.source !== "drive" ? c.post_id : null,
    // cleaned first, then the fallback: a name made only of what the cleaner removes (a link, a handle) is never shown empty
    name: clip(clean((c.asset_id && assetNames.get(c.asset_id)) || "") || clean(c.hook ?? "") || clean(neutral(c)), 120), rank: k + 1, why: clip(clean((c.reasons ?? []).join("; ")), LESSON_MAX),
    // the server's own sentence from the candidate's fields (createTest stores the same on the test), never the model's. It names
    // the creative as its card does (the asset's name, else its hook), never by an internal id; each untrusted part is cleaned
    // and bounded on its own, so the sanitizer never reads across the words the server writes around them
    hypothesis: clip(hypothesisFor({
      source: c.source, name: part(c.asset_id ? assetNames.get(c.asset_id) : null, 80) ?? part(c.hook, 80), hook: part(c.hook, 120),
      offerName: part(c.offer_id ? offerNames.get(c.offer_id) ?? null : null, 80) ?? "the offer", audienceName: part(c.audience.name, 80) ?? "a broad audience",
      landingHost: c.source === "instagram" && c.offer_id ? hosts.get(c.offer_id) ?? null : null,
    }), LESSON_MAX),
    destination: c.source === "instagram" && c.offer_id && hosts.get(c.offer_id) ? { offerName: part(offerNames.get(c.offer_id) ?? null, 80) ?? "the offer", host: hosts.get(c.offer_id)! } : null,
    audienceRef: c.audience.ref, audienceName: c.audience.name, funnel: c.audience.funnel,
    ...organicLine(c),
  }));

}

/**
 * The plan's own answer for "Next to test", for a brand and account at `now`. Read-only (database only; no insert, update or
 * delete, no job, no Meta call), built by the same code the noon evidence uses, so it never disagrees with the plan:
 * - `lines`: exactly the offered candidate lines the noon evidence builds (the same list and order as its `candidates`, which
 *   shows each line's key, source, ids, name, rank, why, route and organic standing; none while new tests are stopped);
 * - `nextUp`: the ranked candidates beyond today's open test slots, for tomorrow's earliest slot (the evidence's `nextUp`);
 * - `openSlots`: the account's open, fully funded test slots today, and `exploreSlots`: how many of them the exploration
 *   route keeps (one in three);
 * - `launchKeys`: exactly the candidates the noon plan would offer as new tests: the candidate key and audience of each
 *   `launch_test` move `allowedMoves` produced for this evidence, in the moves' order (after every check it makes: the
 *   calendar, the cash ceiling, the test amount, the authorization);
 * - `launchHold`: when there are open slots but no launch move, the reason of the hold that explains it (the "Testing" hold's
 *   sentence, such as the calendar's, else a candidate's own hold such as the cash ceiling's, else the authorization's); null
 *   otherwise.
 */
export async function offeredCandidates(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<{
  lines: CandidateLine[]; nextUp: NextUp[]; openSlots: number; exploreSlots: number; launchKeys: Array<{ candidateKey: string; audienceRef: string }>; launchHold: string | null;
}> {
  const c = await collect(tx, brandId, adAccountId, now);
  const r = allowedMoves(c.input);
  const launchKeys = r.moves.filter((m) => m.kind === "launch_test" && m.candidateKey)
    .map((m) => ({ candidateKey: m.candidateKey!, audienceRef: typeof m.proposed.audienceRef === "string" ? m.proposed.audienceRef : BROAD_AUDIENCE.ref }));
  const why = c.slots.openSlots > 0 && launchKeys.length === 0
    ? r.holds.find((h) => h.testing && h.category !== "capacity") ?? r.holds.find((h) => !!h.candidateKey) ?? r.holds.find((h) => h.category === "authority") ?? null
    : null;
  return { lines: c.input.candidates, nextUp: r.nextUp, openSlots: c.slots.openSlots, exploreSlots: exploreSlots(c.slots.openSlots), launchKeys, launchHold: why?.reason ?? null };
}

/**
 * The results the authorization's stop conditions are judged on (I5): this account's managed ad sets (every
 * discovery test that reached Meta, scaling ones included) combined, matured account-local days only. Null when the
 * authorization sets no stop. A cost per purchase stop without a number of days counts one day.
 */
async function stopInput(tx: Db, auth: CycleAuthorization, adAccountId: string, tz: string, maturedBy: string, goalEvent: string): Promise<StopInput | null> {
  const cppMinor = big(auth.stop_cpp_minor);
  const roasBp = auth.stop_roas_bp ?? null;
  if (cppMinor === null && roasBp === null) return null;
  const cppDays = Math.max(1, auth.stop_cpp_days ?? 1);
  const start = localDate(tz, new Date(auth.created_at));
  const from = cppMinor !== null ? [addDaysLocal(maturedBy, -(cppDays - 1)), start].sort()[0] : start;
  const action = EVENT_ACTION_TYPE[goalEvent.toLowerCase()] ?? "purchase";
  const rows = maturedBy < from ? [] : await tx<{ date: string; spend: bigint; purchases: string; value: string }[]>`
    select to_char(i.date, 'YYYY-MM-DD') as date, sum(i.spend_minor)::bigint as spend, sum(coalesce((i.actions->>${action})::numeric, 0))::text as purchases,
      sum(coalesce((i.action_values->>${action})::numeric, 0))::text as value
    from insights_daily i
    where i.ad_account_meta_id = ${adAccountId} and i.level = 'adset' and i.date between ${from}::date and ${maturedBy}::date
      and i.object_meta_id in (select adset_meta_id from discovery_tests where brand_id = ${auth.brand_id} and ad_account_meta_id = ${adAccountId} and adset_meta_id is not null)
    group by i.date order by i.date`;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const days: StopInput["days"] = [];
  if (cppMinor !== null) {
    for (let k = cppDays - 1; k >= 0; k--) {
      const date = addDaysLocal(maturedBy, -k);
      const r = byDate.get(date);
      days.push({ date, spendMinor: BigInt(r?.spend ?? 0), purchases: Number(r?.purchases ?? 0) });
    }
  }
  let window: StopInput["window"] = null;
  if (roasBp !== null && start <= maturedBy) {
    const inWindow = rows.filter((r) => r.date >= start);
    window = { from: start, to: maturedBy, spendMinor: inWindow.reduce((a, r) => a + BigInt(r.spend), 0n), valueMinor: BigInt(Math.round(inWindow.reduce((a, r) => a + Number(r.value), 0))) };
  }
  return { cppMinor, cppDays, roasBp, days, window };
}

/** What allowedMoves sees for this account today. submitPlan can call allowedMoves(await movesInputFor(...)) to get the bigint moves. */
export async function movesInputFor(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<MovesInput> {
  return (await collect(tx, brandId, adAccountId, now)).input;
}

/** What is left of the testing room after the open slots are funded (less than one test). */
function unassignedOf(slots: { allocationMinor: bigint; committedMinor: bigint; perTestMinor: bigint | null; openSlots: number }): bigint {
  const free = slots.allocationMinor - slots.committedMinor;
  return free > 0n ? free - BigInt(slots.openSlots) * (slots.perTestMinor ?? 0n) : 0n;
}

/** One account's money today exactly as the noon plan counts it (the same collect, accountSlots and envelopes). */
export interface AccountMoney {
  currency: string;
  allocationMinor: bigint;
  committedTestMinor: bigint;
  /** Null: the test amount is not confirmed for this account. */
  perTestMinor: bigint | null;
  openSlots: number;
  unassignedMinor: bigint;
  /** Null: the reserve is not confirmed for this account. */
  reserveMinor: bigint | null;
  scalingMinor: bigint;
  scalingCommittedMinor: bigint;
}

/** Null when the account has no active standing authorization: then no amount is set, and none is assumed. */
export async function accountMoney(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<AccountMoney | null> {
  const c = await collect(tx, brandId, adAccountId, now);
  if (!c.auth) return null;
  const e = envelopes(c.input);
  return {
    currency: c.acct.currency, allocationMinor: c.slots.allocationMinor, committedTestMinor: c.slots.committedMinor, perTestMinor: c.slots.perTestMinor,
    openSlots: c.slots.openSlots, unassignedMinor: unassignedOf(c.slots), reserveMinor: c.input.reserveMinor, scalingMinor: e.scalingMinor, scalingCommittedMinor: e.scalingCommittedMinor,
  };
}

export async function decisionEvidence(tx: Db, brandId: string, adAccountId: string, now: Date): Promise<DecisionEvidence> {
  const c = await collect(tx, brandId, adAccountId, now);
  const { input, fmt, s } = c;
  const r = allowedMoves(input);

  // the ledger is the account's testing room, the same numbers as the launch rule in allowedMoves
  const { allocationMinor: allocation, perTestMinor: testDaily, openSlots: open } = c.slots;
  const unassigned = unassignedOf(c.slots);

  const decisions = await recentDecisions(tx, brandId, 10);
  const tactics = await tx<{ topic: string; claim: string; updated_at: Date }[]>`
    select topic, claim, updated_at from study_tactics where brand_id = ${brandId} and status = 'supported' order by updated_at desc, key limit 10`;
  const outcomeText = (o: Record<string, unknown> | null) => (o && typeof o.explanation === "string" ? ` Outcome: ${o.explanation}` : "");
  const priorLessons = [
    ...decisions.map((d) => ({ kind: d.kind, when: iso(d.created_at)!, outcome: d.outcome_label ?? d.status, lesson: clip(clean(`${d.rationale}${outcomeText(d.outcome)}`), LESSON_MAX) })),
    ...tactics.map((t) => ({ kind: "tactic", when: iso(t.updated_at)!, outcome: "supported", lesson: clip(clean(`${t.topic}: ${t.claim}`), LESSON_MAX) })),
  ];

  const skill = await loadPromotedMediaBuyerSkill(tx);
  const body = skill.text.split(/\n--- references\//)[0].replace(/^--- SKILL\.md ---\n/, "").trim();

  const th = c.th;
  const cur = th.currency;
  return {
    account: c.acct,
    cycleDate: manilaDate(now),
    authorization: c.auth ? authorizationOut(c.auth) : null,
    economics: {
      currency: cur, offerId: c.offerId, contributionBeforeAdsMinor: th.contributionBeforeAdsMinor?.toString() ?? null,
      contributionBeforeAds: th.contributionBeforeAdsMinor !== null ? formatMoney(th.contributionBeforeAdsMinor, cur) : null,
      maxCppMinor: th.maxCppMinor?.toString() ?? null, maxCpp: th.maxCppMinor !== null ? formatMoney(th.maxCppMinor, cur) : null, minRoas: th.minRoas, basis: th.basis, note: th.note,
    },
    settings: settingsOut(s, input, fmt),
    windows: c.windows,
    tests: c.shownTests,
    funnels: funnelsOf(c.shownTests),
    ledger: {
      allocationMinor: allocation.toString(), allocation: fmt(allocation), committedMinor: input.committedTestMinor.toString(), committed: fmt(input.committedTestMinor),
      testDailyMinor: testDaily?.toString() ?? null, openSlots: open, unassignedMinor: unassigned.toString(), unassigned: fmt(unassigned),
    },
    candidates: c.candidates.map((x) => ({ key: x.key, sourceType: x.sourceType, assetId: x.assetId, postId: x.postId, name: x.name, rank: x.rank, why: x.why, route: x.route, organic: x.organic })),
    nextUp: r.nextUp,
    priorLessons,
    skill: { version: skill.version, guidance: clip(body, GUIDANCE_MAX) },
    allowedMoves: r.moves.map((m) => ({ ...m, spendImpactMinor: m.spendImpactMinor.toString(), spendImpact: fmt(m.spendImpactMinor) })),
    holds: [...c.holds, ...r.holds].map(({ amountMinor, ...h }) => (amountMinor !== undefined ? { ...h, amountMinor: amountMinor.toString() } : h)),
  };
}

/** Each funnel's shown tests, spend and purchases, summed apart (never one number for both). */
function funnelsOf(tests: DecisionEvidence["tests"]): DecisionEvidence["funnels"] {
  const out: DecisionEvidence["funnels"] = { prospecting: { tests: 0, spendMinor: "0", purchases: 0 }, retargeting: { tests: 0, spendMinor: "0", purchases: 0 } };
  for (const t of tests) {
    const f = out[t.funnel];
    f.tests += 1;
    f.spendMinor = (BigInt(f.spendMinor) + BigInt(t.spendMinor)).toString();
    f.purchases += t.purchases;
  }
  return out;
}

function authorizationOut(a: CycleAuthorization): NonNullable<DecisionEvidence["authorization"]> {
  const daily = big(a.daily_budget_minor);
  return {
    id: a.id, actions: [...a.actions], campaignIds: a.campaign_ids ? [...a.campaign_ids] : null, dailyBudgetMinor: daily?.toString() ?? null,
    dailyBudget: daily !== null && a.currency ? formatMoney(daily, a.currency) : null, currency: a.currency, stopCppMinor: big(a.stop_cpp_minor)?.toString() ?? null,
    stopCppDays: a.stop_cpp_days, stopRoasBp: a.stop_roas_bp, expiresAt: iso(a.expires_at),
  };
}

function settingsOut(s: AutopilotSettings, input: MovesInput, fmt: (v: bigint) => string): DecisionEvidence["settings"] {
  const { reserveMinor, testDailyMinor } = input;
  return {
    reserveMinor: reserveMinor?.toString() ?? null, reserve: reserveMinor !== null ? fmt(reserveMinor) : null,
    testDailyMinor: testDailyMinor?.toString() ?? null, testDaily: testDailyMinor !== null ? fmt(testDailyMinor) : null,
    scaleStepPct: s.scaleStepPct, scaleCooldownHours: s.scaleCooldownHours, conversionLagHours: s.conversionLagHours, minPurchases: s.minPurchases, allowReverse: s.allowReverse, goalEvent: s.goalEvent,
  };
}
