import { z } from "zod";
import type { Db } from "@/lib/db";
import { formatMoney, bpOf } from "@/lib/money";
import { audit, raiseAlert } from "@/domain/audit";
import { accountLocalDate } from "@/domain/executor";
import { detectFatigue } from "@/domain/experiments";
import { EVENT_ACTION_TYPE, presetDef, type Preset } from "@/domain/measurement";
import { authorize, effectivePolicy } from "@/domain/policy";
import { createProposal } from "@/domain/proposals";
import { enqueueExecution } from "@/domain/workflow";
import { agentProvider } from "./llm";

/**
 * Media buyer. Optimises on the owner's business result, never on clicks.
 * Rules (all on attribution-matured days only, so one low-volume day never kills a creative):
 *   mb.pause.no_result  - >= 3 matured delivery days, zero primary results, spend >= 2.5x target cost
 *   mb.scale.under_target - cost per result <= 80% of target with >= min results and >= min spend,
 *                           tracking healthy; increase limited by the policy's per-change caps
 * The model (when enabled) may only choose among these rule-generated candidates and explain them.
 */

const RULES = { pause: "mb.pause.no_result", scale: "mb.scale.under_target" } as const;

export interface Candidate {
  action: "pause" | "change_budget";
  targetMetaId: string;
  targetLevel: "ad" | "adset" | "campaign";
  adAccountId: string;
  newDailyBudgetMinor?: bigint;
  currentDailyBudgetMinor?: bigint | null;
  rule: string;
  rationale: string;
  evidence: Record<string, unknown>;
  spendAtRiskMinor: bigint;
  currency: string;
}

const ChoiceSchema = z.object({ chosen: z.array(z.object({ index: z.number().int().min(0), rationale: z.string().max(600) })) });

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function buildCandidates(db: Db, brandId: string, now = new Date()): Promise<{ candidates: Candidate[]; notes: string[] }> {
  const notes: string[] = [];
  const [brand] = await db<{ outcome_preset: Preset | null }[]>`select outcome_preset from brands where id = ${brandId}`;
  const preset = presetDef(brand?.outcome_preset ?? "ecommerce");
  const accounts = await db<{ meta_id: string; currency: string | null; timezone_name: string | null }[]>`
    select ag.meta_id, ma.currency, ma.timezone_name from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ag.brand_id = ${brandId} and ag.kind = 'ad_account'`;
  const tracking = await db<{ signal: string; status: string }[]>`select signal, status from tracking_health where brand_id = ${brandId}`;
  const trackingDown = tracking.some((t) => t.status === "down" || t.status === "degraded");
  // a CRM-sourced result is measurable only while that signal is confirmed healthy; unknown is never zero
  const crmMeasurable = (event: string) => tracking.some((t) => t.signal === `crm:${event}` && t.status === "healthy") && !trackingDown;
  const candidates: Candidate[] = [];

  for (const acct of accounts) {
    if (!acct.currency) {
      notes.push(`${acct.meta_id}: currency unknown, no decisions`);
      continue;
    }
    const policy = await effectivePolicy(db, brandId, acct.meta_id);
    const pv = policy.account ?? policy.brand;
    if (!pv?.target_cost_minor) {
      notes.push(`${acct.meta_id}: no target cost set; the media buyer only reports`);
      continue;
    }
    const matureDays = Math.ceil(pv.attribution_maturity_hours / 24);
    const today = accountLocalDate(acct.timezone_name, now);
    const until = addDays(today, -matureDays);
    const since = addDays(until, -6);
    const actionType = EVENT_ACTION_TYPE[preset.primary.event];

    const ads = await db<{ meta_id: string; name: string; parent_meta_id: string | null; campaign_meta_id: string | null }[]>`
      select meta_id, name, parent_meta_id, campaign_meta_id from meta_objects
      where brand_id = ${brandId} and ad_account_meta_id = ${acct.meta_id} and level = 'ad' and management = 'managed' and status = 'ACTIVE'`;
    const perf = await db<{ object_meta_id: string; days: bigint; spend: bigint; results: bigint | null }[]>`
      select object_meta_id, count(*) filter (where spend_minor > 0)::bigint as days, coalesce(sum(spend_minor),0)::bigint as spend,
        ${actionType ? db`sum(coalesce((actions->>${actionType})::bigint, 0))::bigint` : db`null::bigint`} as results
      from insights_daily where brand_id = ${brandId} and ad_account_meta_id = ${acct.meta_id} and level = 'ad' and date between ${since} and ${until}
      group by object_meta_id`;
    const crm = preset.primary.source === "crm"
      ? new Map((await db<{ ad_meta_id: string; n: bigint }[]>`select ad_meta_id, count(*)::bigint as n from crm_events where brand_id = ${brandId}
          and event_type = ${preset.primary.event} and ad_meta_id is not null and (occurred_at at time zone ${acct.timezone_name ?? "UTC"})::date between ${since} and ${until} group by 1`).map((r) => [r.ad_meta_id, Number(r.n)]))
      : null;

    // results per ad, null when the result is not measurable (tracking down / no source)
    const resultsOf = (adId: string, p?: { results: bigint | null }) => {
      if (preset.primary.source === "crm") return crmMeasurable(preset.primary.event) ? (crm!.get(adId) ?? 0) : null;
      return p?.results == null ? null : Number(p.results);
    };

    for (const ad of ads) {
      const p = perf.find((x) => x.object_meta_id === ad.meta_id);
      if (!p) continue;
      const results = resultsOf(ad.meta_id, p);
      if (results === null) {
        notes.push(`${ad.name}: ${preset.primary.label.toLowerCase()} not measurable (tracking ${trackingDown ? "down" : "not confirmed"}); no pause decision`);
        continue;
      }
      if (Number(p.days) >= 3 && results === 0 && p.spend >= (pv.target_cost_minor * 5n) / 2n) {
        candidates.push({
          action: "pause",
          targetMetaId: ad.meta_id,
          targetLevel: "ad",
          adAccountId: acct.meta_id,
          rule: RULES.pause,
          rationale: `${ad.name} spent ${formatMoney(p.spend, acct.currency)} over ${p.days} matured days with no ${preset.primary.label.toLowerCase()} (target cost ${formatMoney(pv.target_cost_minor, acct.currency)}; threshold 2.5x).`,
          evidence: { window: { since, until }, spend_minor: p.spend, results, delivery_days: Number(p.days), target_cost_minor: pv.target_cost_minor },
          spendAtRiskMinor: 0n,
          currency: acct.currency,
        });
      }
    }

    // scale: budget owners (ABO ad sets / CBO campaigns) that are managed
    const owners = await db<{ meta_id: string; level: "adset" | "campaign"; name: string; daily_budget_minor: bigint | null }[]>`
      select meta_id, level, name, daily_budget_minor from meta_objects where brand_id = ${brandId} and ad_account_meta_id = ${acct.meta_id}
        and is_budget_owner and management = 'managed' and status = 'ACTIVE' and daily_budget_minor is not null`;
    for (const o of owners) {
      if (trackingDown) {
        notes.push(`${o.name}: scaling blocked while tracking is down`);
        continue;
      }
      const childAds = ads.filter((a) => (o.level === "adset" ? a.parent_meta_id === o.meta_id : a.campaign_meta_id === o.meta_id));
      let spend = 0n;
      let results = 0;
      for (const a of childAds) {
        const p = perf.find((x) => x.object_meta_id === a.meta_id);
        spend += p?.spend ?? 0n;
        results += resultsOf(a.meta_id, p) ?? 0;
      }
      const minSpend = pv.min_spend_minor ?? pv.target_cost_minor * 3n;
      const minResults = pv.min_conversions ?? 10;
      if (results < minResults || spend < minSpend) continue;
      const cpa = spend / BigInt(results);
      if (cpa * 10n > pv.target_cost_minor * 8n) continue;
      const caps: bigint[] = [];
      if (pv.max_increase_minor != null) caps.push(pv.max_increase_minor);
      if (pv.max_increase_pct_bp != null) caps.push(bpOf(o.daily_budget_minor!, pv.max_increase_pct_bp));
      if (!caps.length) {
        notes.push(`${o.name}: under target but no per-change cap is set, so no increase is authorised`);
        continue;
      }
      const inc = caps.reduce((a, b) => (a < b ? a : b));
      if (inc <= 0n) continue;
      candidates.push({
        action: "change_budget",
        targetMetaId: o.meta_id,
        targetLevel: o.level,
        adAccountId: acct.meta_id,
        newDailyBudgetMinor: o.daily_budget_minor! + inc,
        currentDailyBudgetMinor: o.daily_budget_minor,
        rule: RULES.scale,
        rationale: `${o.name}: ${preset.primary.costLabel.toLowerCase()} ${formatMoney(cpa, acct.currency)} vs target ${formatMoney(pv.target_cost_minor, acct.currency)} on ${results} results over matured days ${since}..${until}. Increase ${formatMoney(inc, acct.currency)}/day (policy cap).`,
        evidence: { window: { since, until }, spend_minor: spend, results, cpa_minor: cpa, target_cost_minor: pv.target_cost_minor },
        spendAtRiskMinor: inc,
        currency: acct.currency,
      });
    }

    const fatigued = await detectFatigue(db, brandId, today, pv.min_spend_minor ?? pv.target_cost_minor);
    for (const f of fatigued) {
      await raiseAlert(db, { brandId, severity: "info", kind: "fatigue", title: "Possible creative fatigue (hypothesis)", body: `${f.adId}: ${f.signals.join("; ")}. Consider a fresh hook; this is a hypothesis, not proof.`, dedupeKey: `fatigue:${f.adId}`, targetMetaId: f.adId, adAccountMetaId: acct.meta_id });
    }
  }
  return { candidates, notes };
}

export async function runMediaBuyer(db: Db, brandId: string, now = new Date()): Promise<{ proposals: string[]; enqueued: number; notes: string[] }> {
  const { candidates, notes } = await buildCandidates(db, brandId, now);
  let chosen = candidates.map((c, index) => ({ index, rationale: c.rationale }));
  const provider = agentProvider();
  if (provider.name !== "fixture" && candidates.length) {
    const r = await provider.run(
      {
        role: "media_buyer",
        brandId,
        actor: "system:media_buyer",
        trigger: "scheduler",
        system: "You are a careful media buyer. Choose which rule-generated candidate actions to propose and explain each in one or two plain sentences. You may drop candidates; you cannot add new ones or change amounts.",
        task: "Pick candidates by index and write the rationale.",
        facts: { candidates: candidates.map((c, i) => ({ index: i, action: c.action, rule: c.rule, rationale: c.rationale, evidence: c.evidence })) },
        schema: ChoiceSchema,
        maxTokens: 3_000,
      },
      () => ({ chosen }),
    );
    chosen = r.chosen.filter((c) => c.index < candidates.length);
  }

  const ids: string[] = [];
  let enqueued = 0;
  for (const ch of chosen) {
    const c = candidates[ch.index];
    const { proposal, created } = await createProposal(db, {
      brandId,
      action: c.action,
      targetLevel: c.targetLevel,
      targetMetaId: c.targetMetaId,
      adAccountId: c.adAccountId,
      params: c.newDailyBudgetMinor !== undefined ? { new_daily_budget_minor: c.newDailyBudgetMinor.toString(), previous_daily_budget_minor: c.currentDailyBudgetMinor?.toString() ?? null } : {},
      rationale: `${c.rationale}${ch.rationale !== c.rationale ? `\n\n${ch.rationale}` : ""}`,
      evidence: c.evidence,
      dataWindow: (c.evidence.window as Record<string, unknown>) ?? {},
      spendAtRiskMinor: c.spendAtRiskMinor,
      currency: c.currency,
      ruleRef: c.rule,
      nextReviewAt: new Date(now.getTime() + 24 * 3_600_000),
      proposedBy: "agent:media_buyer",
    });
    ids.push(proposal.id);
    if (!created) continue;
    const policy = await effectivePolicy(db, brandId, c.adAccountId);
    const auth = authorize(policy, c.action, { kind: "agent", id: "media_buyer" }, false);
    if (auth.decision === "execute") {
      await enqueueExecution(db, proposal, { kind: "agent", id: "media_buyer" });
      enqueued += 1;
    }
  }
  await audit(db, { brandId, actor: "agent:media_buyer", action: "media_buyer.run", detail: { candidates: candidates.length, proposals: ids.length, enqueued, notes } });
  return { proposals: ids, enqueued, notes };
}
