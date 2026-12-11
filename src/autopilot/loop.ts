import type { Db } from "@/lib/db";
import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { formatMoney } from "@/lib/money";
import { accountContext } from "@/domain/guards";
import { effectivePolicy } from "@/domain/policy";
import { EVENT_ACTION_TYPE } from "@/domain/measurement";
import { localDate, addDaysLocal } from "@/domain/slots";
import { currentEconomics, marginal, performance, thresholds, type Thresholds } from "./economics";
import { getSettings, type AutopilotSettings } from "./settings";
import { advanceTests, slotView, startTests, DiscoveryError, type TestRow } from "./discovery";
import { proposeChange } from "./act";
import { recordDecision, recordOutcome, type DecisionRow } from "./decisions";
import { queueNotion } from "./notion-outbox";

/**
 * The Autopilot cycle for one brand. Runs in the worker (the Mac or a server), never in a browser tab,
 * and only while a lease says this worker is the one in charge of the brand. Every rule here is
 * deterministic; every change is a proposal the executor re-checks (stop state, data age, policy,
 * cooldown, manual overrides, the budget ledger) right before the Meta call and reads back after.
 *
 * Money envelopes, all from the owner's settings:
 *   daily budget = reserve (never assigned) + testing allocation (discovery tests) + scaling (winners)
 */

const LEASE_MS = 10 * 60_000;

export async function acquireLease(db: Db, name: string, holder: string, ttlMs = LEASE_MS): Promise<boolean> {
  const rows = await db`insert into worker_leases (name, holder, expires_at, updated_at) values (${name}, ${holder}, now() + ${`${Math.round(ttlMs / 1000)} seconds`}::interval, now())
    on conflict (name) do update set holder = excluded.holder, expires_at = excluded.expires_at, updated_at = now()
    where worker_leases.expires_at < now() or worker_leases.holder = excluded.holder returning holder`;
  return rows.length > 0;
}

export async function releaseLease(db: Db, name: string, holder: string): Promise<void> {
  await db`delete from worker_leases where name = ${name} and holder = ${holder}`;
}

export interface Window { from: string; to: string; days: number; spendMinor: bigint; purchases: number; valueMinor: bigint; matured: boolean }

/** Complete account-local days [from, to] for one ad set. */
export async function adsetWindow(db: Db, accountId: string, adsetMetaId: string, goalEvent: string, from: string, to: string, maturedBy: string): Promise<Window> {
  const action = EVENT_ACTION_TYPE[goalEvent.toLowerCase()] ?? "purchase";
  if (to < from) return { from, to, days: 0, spendMinor: 0n, purchases: 0, valueMinor: 0n, matured: false };
  const [r] = await db<{ spend: bigint | null; purchases: string | null; value: string | null; days: number }[]>`
    select sum(spend_minor)::bigint as spend, sum(coalesce((actions->>${action})::numeric, 0))::text as purchases, sum(coalesce((action_values->>${action})::numeric, 0))::text as value, count(distinct date)::int as days
    from insights_daily where ad_account_meta_id = ${accountId} and level = 'adset' and object_meta_id = ${adsetMetaId} and date between ${from}::date and ${to}::date`;
  return { from, to, days: r.days, spendMinor: BigInt(r.spend ?? 0), purchases: Number(r.purchases ?? 0), valueMinor: BigInt(Math.round(Number(r.value ?? 0))), matured: to <= maturedBy };
}

async function adsetBudget(db: Db, adsetMetaId: string): Promise<bigint | null> {
  const [o] = await db<{ daily_budget_minor: bigint | null }[]>`select daily_budget_minor from meta_objects where meta_id = ${adsetMetaId}`;
  return o?.daily_budget_minor == null ? null : BigInt(o.daily_budget_minor);
}

export interface Envelope { scalingMinor: bigint; scalingCommittedMinor: bigint; scalingFreeMinor: bigint }

export async function scalingEnvelope(db: Db, s: AutopilotSettings): Promise<Envelope> {
  const total = (s.dailyBudgetMinor ?? 0n) - s.reserveMinor - (s.testAllocationMinor ?? 0n);
  const scaling = await db<{ adset_meta_id: string }[]>`select adset_meta_id from discovery_tests where brand_id = ${s.brandId} and state = 'scaling' and adset_meta_id is not null`;
  let committed = 0n;
  for (const t of scaling) committed += (await adsetBudget(db, t.adset_meta_id)) ?? 0n;
  return { scalingMinor: total > 0n ? total : 0n, scalingCommittedMinor: committed, scalingFreeMinor: total - committed > 0n ? total - committed : 0n };
}

export interface CycleResult {
  ran: boolean;
  skipped?: string;
  tests?: Awaited<ReturnType<typeof advanceTests>>;
  promoted: number;
  increased: number;
  held: number;
  reversed: number;
  paused: number;
  started: number;
  notes: string[];
}

/** One pass; safe to run often. Idempotent per decision key, so a replayed job changes nothing twice. */
export async function runCycle(brandId: string, holder: string): Promise<CycleResult> {
  const res: CycleResult = { ran: false, promoted: 0, increased: 0, held: 0, reversed: 0, paused: 0, started: 0, notes: [] };
  const lease = `autopilot:${brandId}`;
  if (!(await withSystem((tx) => acquireLease(tx, lease, holder)))) return { ...res, skipped: "Another worker is running Autopilot for this brand" };
  try {
    const s = await withSystem((tx) => getSettings(tx, brandId));
    if (s.status !== "running") return { ...res, skipped: `Autopilot is ${s.status}` };
    const [ctl] = await withSystem((tx) => tx<{ stopped: boolean }[]>`select automation_stopped as stopped from automation_controls where brand_id = ${brandId}`);
    if (ctl?.stopped) return { ...res, skipped: "Automation is stopped for this brand" };
    res.ran = true;
    res.tests = await withSystem((tx) => advanceTests(tx, brandId));
    await withSystem((tx) => scaleAndReview(tx, s, res));
    // keep the testing slots full, unless testing is suppressed or nothing is eligible
    try {
      const r = await withSystem(async (tx) => {
        if (s.discoveryStopped) return null; // "stop looking for new tests": running tests continue, nothing new starts
        const v = await slotView(tx, s);
        if (v.openSlots <= 0) return null;
        const now = await appNow(tx);
        return startTests(tx, brandId, { count: null, key: `loop:${brandId}:${Math.floor(now.getTime() / 3_600_000)}`, actor: "agent:autopilot" });
      });
      if (r && !r.duplicate) res.started += r.started.length;
    } catch (e) {
      if (!(e instanceof DiscoveryError)) throw e;
      res.notes.push(e.message);
    }
    await withSystem((tx) => dailySummary(tx, s));
    await withSystem(async (tx) => {
      const now = await appNow(tx);
      await tx`update autopilot_settings set last_plan_at = now(), next_review_at = ${new Date(now.getTime() + 60 * 60_000)} where brand_id = ${brandId}`;
    });
    return res;
  } finally {
    await withSystem((tx) => releaseLease(tx, lease, holder));
  }
}

async function thresholdsFor(tx: Db, t: TestRow): Promise<Thresholds | null> {
  if (!t.offer_id) return null;
  try { return thresholds(await currentEconomics(tx, t.offer_id), t.currency); } catch { return null; }
}

async function lastIncrease(tx: Db, testId: string): Promise<(DecisionRow & { baseline: Record<string, unknown> | null; old_value: unknown; new_value: unknown }) | null> {
  const [d] = await tx<(DecisionRow & { baseline: Record<string, unknown> | null; old_value: unknown; new_value: unknown })[]>`
    select * from autopilot_decisions where test_id = ${testId} and kind in ('increase', 'promote') and status in ('queued', 'executed') order by created_at desc limit 1`;
  return d ?? null;
}

async function proposalExecutedAt(tx: Db, proposalId: string | null): Promise<Date | null> {
  if (!proposalId) return null;
  const [p] = await tx<{ status: string; executed_at: Date | null }[]>`select status, executed_at from proposals where id = ${proposalId}`;
  return p?.status === "executed" ? p.executed_at : null;
}

/**
 * Winners: promote a ready test into the scaling budget and raise it one step; then, once the increase
 * has had time to show results (cooldown and conversion lag), judge only the EXTRA spend against the
 * extra purchases. Expand again if the extra paid for itself, hold if not (reverse only when allowed).
 * A scaling ad set that clearly loses money is paused.
 */
async function scaleAndReview(tx: Db, s: AutopilotSettings, res: CycleResult): Promise<void> {
  const now = await appNow(tx);
  const policy = await effectivePolicy(tx, s.brandId, s.accountIds[0] ?? null);
  const tests = await tx<TestRow[]>`select * from discovery_tests where brand_id = ${s.brandId} and state in ('ready_to_scale', 'scaling') and adset_meta_id is not null order by created_at`;
  for (const t of tests) {
    const th = await thresholdsFor(tx, t);
    if (!th || th.maxCppMinor === null) { res.notes.push(`Test ${t.id.slice(0, 8)}: no cost per purchase limit, so it is not scaled`); continue; }
    const ctx = await accountContext(tx, s.brandId, t.ad_account_meta_id);
    const tz = ctx?.timezone ?? "UTC";
    const today = localDate(tz, now);
    const lagDays = Math.ceil(s.conversionLagHours / 24);
    const maturedBy = addDaysLocal(today, -lagDays);
    const budget = await adsetBudget(tx, t.adset_meta_id!);
    if (budget === null) continue;
    const env = await scalingEnvelope(tx, s);
    const step = (budget * BigInt(s.scaleStepPct)) / 100n;

    if (t.state === "ready_to_scale") {
      // moving into the scaling budget frees its test slot; it must fit there first
      if (env.scalingFreeMinor < budget + step) {
        await recordDecision(tx, { brandId: s.brandId, key: `promote-wait:${t.id}:${today}`, kind: "hold", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency,
          rationale: `Ready to scale, but the scaling budget has ${formatMoney(env.scalingFreeMinor, t.currency)} free and it needs ${formatMoney(budget + step, t.currency)}. It keeps running at ${formatMoney(budget, t.currency)} as a test.`,
          ruleRef: "autopilot.scaling_envelope", policyVersion: policy.versionKey, status: "held" });
        res.held++;
        continue;
      }
      const baseline = await adsetWindow(tx, t.ad_account_meta_id, t.adset_meta_id!, s.goalEvent, addDaysLocal(today, -3), addDaysLocal(today, -1), maturedBy);
      const r = await proposeChange(tx, { brandId: s.brandId, action: "change_budget", level: "adset", metaId: t.adset_meta_id!, adAccountId: t.ad_account_meta_id,
        params: { new_daily_budget_minor: (budget + step).toString(), test_id: t.id }, rationale: `Promote test ${t.id.slice(0, 8)}: ${t.state_reason ?? "met the rules"}. Raise ${formatMoney(budget, t.currency)} -> ${formatMoney(budget + step, t.currency)} (+${s.scaleStepPct}%).`,
        evidence: { test: t.id, baseline: { ...baseline, spendMinor: baseline.spendMinor.toString(), valueMinor: baseline.valueMinor.toString() } }, spendAtRiskMinor: step, currency: t.currency, ruleRef: "autopilot.promote",
        nextReviewAt: new Date(now.getTime() + Math.max(s.scaleCooldownHours, s.conversionLagHours) * 3_600_000) });
      await tx`update discovery_tests set state = 'scaling', state_reason = ${`Scaling: ${formatMoney(budget, t.currency)} -> ${formatMoney(budget + step, t.currency)} a day`}, updated_at = now() where id = ${t.id}`;
      await recordDecision(tx, { brandId: s.brandId, key: `promote:${t.id}`, kind: "promote", adAccountId: t.ad_account_meta_id, campaignMetaId: t.campaign_meta_id, adsetMetaId: t.adset_meta_id, adMetaId: t.ad_meta_id, testId: t.id,
        hypothesis: t.hypothesis, rationale: `Promoted to scaling. ${t.state_reason ?? ""}`.trim(), evidence: t.evidence, baseline: { ...baseline, spendMinor: baseline.spendMinor.toString(), valueMinor: baseline.valueMinor.toString(), before_budget: budget.toString() },
        oldValue: budget.toString(), newValue: (budget + step).toString(), budgetChangeMinor: step, currency: t.currency, expected: `Extra purchases at or below ${formatMoney(th.maxCppMinor, t.currency)} each`,
        uncertainty: `Based on ${baseline.purchases} purchase(s) over ${baseline.days} day(s)`, ruleRef: "autopilot.promote", policyVersion: policy.versionKey, status: r.queued ? "queued" : r.decision === "blocked" ? "rejected" : "planned",
        statusReason: r.reason, proposalId: r.proposal.id, nextEvaluationAt: new Date(now.getTime() + (Math.max(s.scaleCooldownHours, 24) + s.conversionLagHours) * 3_600_000) });
      res.promoted++;
      continue;
    }

    // scaling: protective pause when the last matured days clearly lose money
    const recent = await adsetWindow(tx, t.ad_account_meta_id, t.adset_meta_id!, s.goalEvent, addDaysLocal(maturedBy, -2), maturedBy, maturedBy);
    const perf = performance(recent, th);
    if (recent.days >= 2 && recent.spendMinor >= th.maxCppMinor * 3n && (recent.purchases === 0 || (perf.cppMinor !== null && perf.cppMinor > th.maxCppMinor * 2n))) {
      const r = await proposeChange(tx, { brandId: s.brandId, action: "pause", level: "adset", metaId: t.adset_meta_id!, adAccountId: t.ad_account_meta_id, params: { test_id: t.id },
        rationale: `Losing money: ${formatMoney(recent.spendMinor, t.currency)} for ${recent.purchases} purchase(s) over ${recent.days} matured day(s), CPP limit ${formatMoney(th.maxCppMinor, t.currency)}.`,
        evidence: { window: { ...recent, spendMinor: recent.spendMinor.toString(), valueMinor: recent.valueMinor.toString() } }, spendAtRiskMinor: 0n, currency: t.currency, ruleRef: "autopilot.scaling_loss" });
      await tx`update discovery_tests set state = 'stopped', state_reason = 'Paused: the scaled ad set stopped paying for itself', paused_at = now(), updated_at = now() where id = ${t.id}`;
      await recordDecision(tx, { brandId: s.brandId, key: `scaling-loss:${t.id}:${maturedBy}`, kind: "pause", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency,
        rationale: r.proposal.rationale, evidence: r.proposal.evidence, ruleRef: "autopilot.scaling_loss", policyVersion: policy.versionKey, status: r.queued ? "queued" : "planned", statusReason: r.reason, proposalId: r.proposal.id });
      res.paused++;
      continue;
    }

    // review the latest increase once it is due
    const inc = await lastIncrease(tx, t.id);
    if (!inc || !inc.next_evaluation_at || inc.next_evaluation_at > now || inc.outcome_label && inc.outcome_label !== "pending") continue;
    const executedAt = await proposalExecutedAt(tx, inc.proposal_id);
    if (!executedAt) {
      await recordOutcome(tx, s.brandId, inc.id, { note: "The increase has not reached Meta yet" }, "pending", new Date(now.getTime() + 6 * 3_600_000));
      continue;
    }
    const b = inc.baseline as { from: string; to: string } | null;
    // the increase day: the later of "the day after its baseline" and the day the executor confirmed it
    const execDay = localDate(tz, executedAt);
    const incDay = b?.to && addDaysLocal(b.to, 1) > execDay ? addDaysLocal(b.to, 1) : execDay;
    const before = await adsetWindow(tx, t.ad_account_meta_id, t.adset_meta_id!, s.goalEvent, b?.from ?? addDaysLocal(incDay, -3), b?.to ?? addDaysLocal(incDay, -1), maturedBy);
    const after = await adsetWindow(tx, t.ad_account_meta_id, t.adset_meta_id!, s.goalEvent, addDaysLocal(incDay, 1), maturedBy, maturedBy);
    const m = marginal(before, after, th, { minExtraSpendMinor: th.maxCppMinor, allowReverse: s.allowReverse });
    const outcome = { verdict: m.verdict, explanation: m.explanation, extra_spend: m.extraSpendMinor.toString(), extra_purchases: m.extraPurchases, incremental_cpp: m.incrementalCppMinor?.toString() ?? null,
      incremental_contribution: m.incrementalContributionMinor?.toString() ?? null, before: { ...before, spendMinor: before.spendMinor.toString(), valueMinor: before.valueMinor.toString() }, after: { ...after, spendMinor: after.spendMinor.toString(), valueMinor: after.valueMinor.toString() } };
    if (m.verdict === "insufficient_evidence") {
      await recordOutcome(tx, s.brandId, inc.id, outcome, "pending", new Date(now.getTime() + 24 * 3_600_000));
      continue;
    }
    await recordOutcome(tx, s.brandId, inc.id, outcome, m.verdict === "expand" ? "supported" : "contradicted");
    if (m.verdict === "hold") {
      await recordDecision(tx, { brandId: s.brandId, key: `hold:${inc.id}`, kind: "hold", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency, rationale: m.explanation, evidence: outcome,
        ruleRef: "autopilot.marginal", policyVersion: policy.versionKey, status: "held" });
      await tx`update discovery_tests set state_reason = ${`Holding at ${formatMoney(budget, t.currency)} a day: ${m.explanation}`}, updated_at = now() where id = ${t.id}`;
      res.held++;
    } else if (m.verdict === "reverse") {
      const old = BigInt(String(inc.old_value ?? budget));
      const r = await proposeChange(tx, { brandId: s.brandId, action: "change_budget", level: "adset", metaId: t.adset_meta_id!, adAccountId: t.ad_account_meta_id, params: { new_daily_budget_minor: old.toString(), test_id: t.id },
        rationale: `Reverse the last increase: ${m.explanation}`, evidence: outcome, spendAtRiskMinor: 0n, currency: t.currency, ruleRef: "autopilot.marginal" });
      await recordDecision(tx, { brandId: s.brandId, key: `reverse:${inc.id}`, kind: "reverse", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency, rationale: r.proposal.rationale, evidence: outcome,
        oldValue: budget.toString(), newValue: old.toString(), budgetChangeMinor: old - budget, ruleRef: "autopilot.marginal", policyVersion: policy.versionKey, status: r.queued ? "queued" : "planned", statusReason: r.reason, proposalId: r.proposal.id });
      res.reversed++;
    } else {
      // expand: one more step if it fits the scaling budget; the executor enforces the cooldown again
      if (env.scalingFreeMinor < step) {
        await recordDecision(tx, { brandId: s.brandId, key: `full:${inc.id}`, kind: "hold", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency,
          rationale: `${m.explanation} The scaling budget is fully used (${formatMoney(env.scalingCommittedMinor, t.currency)} of ${formatMoney(env.scalingMinor, t.currency)}); raise it in chat to scale further.`,
          evidence: outcome, ruleRef: "autopilot.scaling_envelope", policyVersion: policy.versionKey, status: "held" });
        res.held++;
        continue;
      }
      const baseline = after;
      const r = await proposeChange(tx, { brandId: s.brandId, action: "change_budget", level: "adset", metaId: t.adset_meta_id!, adAccountId: t.ad_account_meta_id, params: { new_daily_budget_minor: (budget + step).toString(), test_id: t.id },
        rationale: `Scale again: ${m.explanation} Raise ${formatMoney(budget, t.currency)} -> ${formatMoney(budget + step, t.currency)}.`, evidence: outcome, spendAtRiskMinor: step, currency: t.currency, ruleRef: "autopilot.marginal" });
      await recordDecision(tx, { brandId: s.brandId, key: `increase:${inc.id}`, kind: "increase", adAccountId: t.ad_account_meta_id, adsetMetaId: t.adset_meta_id, testId: t.id, currency: t.currency, rationale: r.proposal.rationale,
        evidence: outcome, baseline: { from: baseline.from, to: baseline.to, days: baseline.days, spendMinor: baseline.spendMinor.toString(), purchases: baseline.purchases }, oldValue: budget.toString(), newValue: (budget + step).toString(),
        budgetChangeMinor: step, expected: `Extra purchases at or below ${formatMoney(th.maxCppMinor, t.currency)} each`, ruleRef: "autopilot.marginal", policyVersion: policy.versionKey,
        status: r.queued ? "queued" : r.decision === "blocked" ? "rejected" : "planned", statusReason: r.reason, proposalId: r.proposal.id,
        nextEvaluationAt: new Date(now.getTime() + (Math.max(s.scaleCooldownHours, 24) + s.conversionLagHours) * 3_600_000) });
      res.increased++;
    }
  }
}

/** One Notion summary page per account-local day, updated in place through the day. Aggregates only. */
async function dailySummary(tx: Db, s: AutopilotSettings): Promise<void> {
  const now = await appNow(tx);
  const ctx = s.accountIds[0] ? await accountContext(tx, s.brandId, s.accountIds[0]) : null;
  const day = localDate(ctx?.timezone ?? "UTC", now);
  const [c] = await tx<{ open: number; scaling: number; decided: number; decisions: number }[]>`
    select (select count(*)::int from discovery_tests where brand_id = ${s.brandId} and state in ('launching', 'testing', 'awaiting_attribution')) as open,
      (select count(*)::int from discovery_tests where brand_id = ${s.brandId} and state = 'scaling') as scaling,
      (select count(*)::int from discovery_tests where brand_id = ${s.brandId} and decided_at::date = ${day}::date) as decided,
      (select count(*)::int from autopilot_decisions where brand_id = ${s.brandId} and created_at::date = ${day}::date) as decisions`;
  const slots = await slotView(tx, s);
  const env = await scalingEnvelope(tx, s);
  await queueNotion(tx, s.brandId, "daily_summary", `summary:${day}`, {
    title: `Ads Pilot: ${day}`, date: day, status: s.status, tests_running: c.open, scaling: c.scaling, tests_decided_today: c.decided, decisions_today: c.decisions,
    testing_committed: formatMoney(slots.committedMinor, s.currency), testing_budget: formatMoney(slots.allocationMinor, s.currency),
    scaling_committed: formatMoney(env.scalingCommittedMinor, s.currency), scaling_budget: formatMoney(env.scalingMinor, s.currency), reserve: formatMoney(s.reserveMinor, s.currency),
  });
}
