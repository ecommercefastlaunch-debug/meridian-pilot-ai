import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { audit, raiseAlert, resolveAlert } from "./audit";
import { EVENT_ACTION_TYPE, isoDate } from "./measurement";

/**
 * Experiments are defined before launch: one primary variable, a success metric, a control,
 * budget, duration, minimum evidence and a stop rule. Without Meta's randomized split test the
 * result is labelled a directional comparison and the allocation bias is recorded.
 *
 * Decisions avoid peeking: a winner is chosen once, only after the minimum evidence is met and
 * conversions have matured, and "inconclusive" is a legitimate outcome.
 */

export interface VariantObservation {
  variantId: string;
  label: string;
  adIds: string[];
  spendMinor: bigint;
  impressions: bigint;
  outboundClicks: bigint;
  ctr: number | null;
  registrations: number;
  paidEnrollments: number | null; // null = not measurable (tracking down / not connected)
  successCount: number | null;
  costPerSuccessMinor: number | null;
}

export interface ExperimentAnalysis {
  evaluatedAt: string;
  window: { since: string; until: string; maturityCutoff: string };
  method: "native_split" | "directional";
  observations: VariantObservation[];
  evidenceComplete: boolean;
  evidenceNotes: string[];
  minEvidenceMet: boolean;
  probabilityBest: Record<string, number> | null;
  decision: "collecting" | "winner" | "inconclusive" | "evidence_incomplete" | "stopped";
  winnerVariantId: string | null;
  narrative: string[];
}

// ---------------------------------------------------------------- deterministic Gamma sampling (Marsaglia–Tsang)
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normal(rand: () => number) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function gamma(shape: number, rand: () => number): number {
  if (shape < 1) return gamma(shape + 1, rand) * Math.pow(Math.max(rand(), 1e-12), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do {
      x = normal(rand);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/**
 * Probability that each arm has the highest conversion rate per unit of spend.
 * Model: conversions ~ Poisson(rate × spend); rate ~ Gamma(1 + conversions, spend) posterior.
 */
export function probabilityBest(arms: Array<{ id: string; conversions: number; spend: number }>, draws = 20_000, seed = 42): Record<string, number> {
  const rand = mulberry32(seed);
  const wins: Record<string, number> = Object.fromEntries(arms.map((a) => [a.id, 0]));
  for (let i = 0; i < draws; i++) {
    let best = "";
    let bestRate = -1;
    for (const a of arms) {
      const rate = gamma(1 + a.conversions, rand) / Math.max(a.spend, 1);
      if (rate > bestRate) {
        bestRate = rate;
        best = a.id;
      }
    }
    wins[best] += 1;
  }
  return Object.fromEntries(Object.entries(wins).map(([k, v]) => [k, v / draws]));
}

interface ExperimentRow {
  id: string;
  brand_id: string;
  name: string;
  success_metric: string;
  variant_ids: string[];
  control_variant_id: string | null;
  budget_minor: bigint;
  currency: string;
  duration_days: number;
  min_spend_minor: bigint;
  min_conversions: number;
  stop_rule: string;
  method: "native_split" | "directional";
  status: string;
  outcome: string | null;
  winner_variant_id: string | null;
  winner_selected_at: Date | null;
  started_at: Date | null;
  ends_at: Date | null;
}

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function analyzeExperiment(db: Db, experimentId: string, now = new Date()): Promise<ExperimentAnalysis> {
  const [e] = await db<ExperimentRow[]>`select * from experiments where id = ${experimentId}`;
  if (!e) throw new Error("Experiment not found");
  const [policy] = await db<{ attribution_maturity_hours: number }[]>`
    select pv.attribution_maturity_hours from policies p join policy_versions pv on pv.id = p.current_version_id where p.brand_id = ${e.brand_id} and p.scope = 'brand'`;
  const maturityHours = policy?.attribution_maturity_hours ?? 72;
  const since = e.started_at ? isoDate(e.started_at) : isoDate(now);
  const until = isoDate(now);
  const maturityCutoff = isoDate(new Date(now.getTime() - maturityHours * 3_600_000));

  const variants = await db<{ id: string; label: string }[]>`select id, label from variants where id = any(${e.variant_ids}) order by created_at`;
  const steps = await db<{ step_key: string; meta_id: string }[]>`
    select ls.step_key, ls.meta_id from launch_steps ls join launches l on l.id = ls.launch_id
    where l.experiment_id = ${e.id} and ls.step_key like 'ad:%' and ls.status = 'done'`;
  const adsByVariant = new Map<string, string[]>();
  for (const s of steps) {
    const vid = s.step_key.split(":")[1];
    adsByVariant.set(vid, [...(adsByVariant.get(vid) ?? []), s.meta_id]);
  }

  const needsCrm = e.success_metric === "cost_per_paid_enrollment" || e.success_metric === "cost_per_qualified_lead";
  const crmType = e.success_metric === "cost_per_paid_enrollment" ? "paid_enrollment" : "qualified_lead";
  const evidenceNotes: string[] = [];
  let evidenceComplete = true;
  if (needsCrm) {
    const [th] = await db<{ status: string; detail: string }[]>`select status, detail from tracking_health where brand_id = ${e.brand_id} and signal = ${`crm:${crmType}`}`;
    if (!th || th.status !== "healthy") {
      evidenceComplete = false;
      evidenceNotes.push(`${crmType.replace("_", " ")} tracking is ${th?.status ?? "not connected"}${th?.detail ? ` (${th.detail})` : ""}. Paid outcomes are unknown, not zero.`);
    }
  }

  const observations: VariantObservation[] = [];
  for (const v of variants) {
    const adIds = adsByVariant.get(v.id) ?? [];
    // only matured days count toward the decision
    const [m] = await db<{ spend: bigint | null; imps: bigint | null; clicks: bigint | null; regs: bigint | null }[]>`
      select sum(spend_minor)::bigint as spend, sum(impressions)::bigint as imps, sum(outbound_clicks)::bigint as clicks,
        sum(coalesce((actions->>${EVENT_ACTION_TYPE.registration})::bigint, 0))::bigint as regs
      from insights_daily where brand_id = ${e.brand_id} and level = 'ad' and object_meta_id = any(${adIds}) and date between ${since} and ${maturityCutoff}`;
    let paid: number | null = null;
    if (needsCrm && evidenceComplete) {
      const [c] = await db<{ n: bigint }[]>`select count(*)::bigint as n from crm_events where brand_id = ${e.brand_id} and event_type = ${crmType}
        and ad_meta_id = any(${adIds}) and occurred_at < (${maturityCutoff}::date + 1)`;
      paid = Number(c.n);
    }
    const spend = m.spend ?? 0n;
    const regs = Number(m.regs ?? 0n);
    const success = needsCrm ? paid : e.success_metric === "cost_per_registration" ? regs : regs;
    observations.push({
      variantId: v.id,
      label: v.label,
      adIds,
      spendMinor: spend,
      impressions: m.imps ?? 0n,
      outboundClicks: m.clicks ?? 0n,
      ctr: m.imps && m.imps > 0n ? Number(m.clicks ?? 0n) / Number(m.imps) : null,
      registrations: regs,
      paidEnrollments: paid,
      successCount: success,
      costPerSuccessMinor: success && success > 0 ? Number(spend) / success : null,
    });
  }

  const narrative: string[] = [];
  const byClicks = [...observations].sort((a, b) => Number(b.outboundClicks - a.outboundClicks))[0];
  const byRegs = [...observations].sort((a, b) => b.registrations - a.registrations)[0];
  if (byClicks && byClicks.outboundClicks > 0n) narrative.push(`${byClicks.label} has the most outbound clicks (${byClicks.outboundClicks}). Clicks alone never decide a purchase or enrollment test.`);
  if (byRegs && byRegs.registrations > 0) narrative.push(`${byRegs.label} has the most registrations (${byRegs.registrations}).`);
  narrative.push(...evidenceNotes);

  const minEvidenceMet =
    observations.length > 1 &&
    observations.every((o) => o.spendMinor >= e.min_spend_minor) &&
    evidenceComplete &&
    observations.reduce((a, o) => a + (o.successCount ?? 0), 0) >= e.min_conversions;

  let probs: Record<string, number> | null = null;
  if (evidenceComplete && observations.every((o) => o.successCount !== null)) {
    probs = probabilityBest(observations.map((o) => ({ id: o.variantId, conversions: o.successCount!, spend: Number(o.spendMinor) })), 20_000, hashSeed(e.id));
  }

  const ended = !!e.ends_at && e.ends_at <= now;
  let decision: ExperimentAnalysis["decision"] = "collecting";
  let winner: string | null = null;
  if (!evidenceComplete) decision = "evidence_incomplete";
  else if (minEvidenceMet && probs) {
    const [bestId, p] = Object.entries(probs).sort((a, b) => b[1] - a[1])[0];
    if (p >= 0.95 && ended) {
      decision = "winner";
      winner = bestId;
    } else if (ended) decision = "inconclusive";
  } else if (ended) decision = "inconclusive";
  if (probs) narrative.push(`Probability each variant is best on ${e.success_metric.replace(/_/g, " ")}: ${observations.map((o) => `${o.label} ${(probs![o.variantId] * 100).toFixed(0)}%`).join(", ")}.`);
  if (e.method === "directional") narrative.push("Directional comparison: Meta's delivery, not randomisation, decided who saw each variant (audience overlap and allocation bias possible).");

  return {
    evaluatedAt: now.toISOString(),
    window: { since, until, maturityCutoff },
    method: e.method,
    observations,
    evidenceComplete,
    evidenceNotes,
    minEvidenceMet,
    probabilityBest: probs,
    decision,
    winnerVariantId: winner,
    narrative,
  };
}

function hashSeed(id: string): number {
  let h = 2166136261;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

/**
 * Evaluate on schedule and record the result. Never re-picks a winner, never rewrites the rule,
 * and keeps every evaluation in the audit trail so the decision history is complete.
 */
export async function evaluateAndRecord(db: Db, experimentId: string, now = new Date()): Promise<ExperimentAnalysis> {
  const a = await analyzeExperiment(db, experimentId, now);
  const [e] = await db<ExperimentRow[]>`select * from experiments where id = ${experimentId}`;
  await audit(db, { brandId: e.brand_id, actor: "agent:experiment_analyst", action: "experiment.evaluated", target: e.id, detail: { decision: a.decision, window: a.window, probability_best: a.probabilityBest, evidence_notes: a.evidenceNotes } });
  await db`update experiments set analysis = ${db.json(jsonSafe(a) as never)} where id = ${e.id}`;

  if (a.decision === "evidence_incomplete") {
    await db`update experiments set outcome = 'evidence_incomplete' where id = ${e.id} and winner_selected_at is null`;
    await raiseAlert(db, {
      brandId: e.brand_id,
      severity: "critical",
      kind: "evidence_incomplete",
      title: `${e.name}: success metric cannot be measured`,
      body: `${a.evidenceNotes.join(" ")} Observations so far: ${a.narrative.slice(0, 2).join(" ")} Scaling is blocked until fresh outcome data matures.`,
      dedupeKey: `evidence:${e.id}`,
      link: `/experiments/${e.id}`,
      evidence: { observations: jsonSafe(a.observations) as Record<string, unknown> },
      suggestedAction: "Check the payment/CRM tracking connection, then re-run the import. The original rule will be re-evaluated once data matures.",
    });
    return a;
  }
  await resolveAlert(db, e.brand_id, `evidence:${e.id}`);
  if (e.winner_selected_at) return a; // decided once; no repeated winner selection
  if (a.decision === "winner" || a.decision === "inconclusive") {
    await db`update experiments set status = 'completed', outcome = ${a.decision}, winner_variant_id = ${a.winnerVariantId},
      winner_selected_at = ${a.decision === "winner" ? now : null}, ended_at = ${now} where id = ${e.id}`;
    await recordFinding(db, e, a);
  }
  return a;
}

async function recordFinding(db: Db, e: ExperimentRow, a: ExperimentAnalysis) {
  const winner = a.observations.find((o) => o.variantId === a.winnerVariantId);
  const counter = a.observations.filter((o) => o.variantId !== a.winnerVariantId && o.outboundClicks > (winner?.outboundClicks ?? 0n));
  const statement =
    a.decision === "winner" && winner
      ? `${winner.label} produced more ${e.success_metric.replace("cost_per_", "").replace(/_/g, " ")}s per peso than the alternatives in this ${a.method === "directional" ? "directional comparison" : "split test"}.`
      : `No variant was reliably better on ${e.success_metric.replace(/_/g, " ")} (inconclusive).`;
  await db`insert into findings (brand_id, experiment_id, statement, kind, supporting_ad_ids, sample_sizes, uncertainty, counterexamples, comparable_context, expires_at)
    values (${e.brand_id}, ${e.id}, ${statement}, ${a.decision === "winner" ? "evidence" : "hypothesis"}, ${a.observations.flatMap((o) => o.adIds)},
      ${db.json(jsonSafe(Object.fromEntries(a.observations.map((o) => [o.label, { spend_minor: o.spendMinor, success: o.successCount, impressions: o.impressions }]))) as never)},
      ${a.probabilityBest ? `P(best) ${Object.entries(a.probabilityBest).map(([k, v]) => `${a.observations.find((o) => o.variantId === k)?.label}: ${(v * 100).toFixed(0)}%`).join(", ")}; ${a.method}` : "not computed"},
      ${db.json(jsonSafe(counter.map((c) => ({ variant: c.label, note: "more clicks but fewer outcomes" }))) as never)},
      ${db.json({ window: a.window, method: a.method } as never)}, ${addDays(isoDate(new Date()), 90)})`;
}

/**
 * Creative fatigue is a hypothesis, not evidence: frequency rising while CTR / conversion rate
 * falls and cost per result rises, over two comparable 7-day windows with enough spend.
 */
export async function detectFatigue(db: Db, brandId: string, today: string, minSpendMinor: bigint): Promise<Array<{ adId: string; signals: string[] }>> {
  const rows = await db<{ object_meta_id: string; window: string; spend: bigint; imps: bigint; clicks: bigint; results: bigint }[]>`
    select object_meta_id, case when date > ${addDays(today, -7)} then 'recent' else 'prior' end as window,
      sum(spend_minor)::bigint as spend, sum(impressions)::bigint as imps, sum(outbound_clicks)::bigint as clicks,
      sum(coalesce((actions->>'complete_registration')::bigint, 0) + coalesce((actions->>'purchase')::bigint, 0))::bigint as results
    from insights_daily where brand_id = ${brandId} and level = 'ad' and date > ${addDays(today, -14)} and date <= ${today}
    group by 1, 2`;
  const windows = await db<{ object_meta_id: string; since: Date; frequency_milli: bigint | null }[]>`
    select object_meta_id, since, frequency_milli from insights_window where brand_id = ${brandId} and level = 'ad' and until >= ${addDays(today, -1)}`;
  const out: Array<{ adId: string; signals: string[] }> = [];
  const ids = new Set(rows.map((r) => r.object_meta_id));
  for (const id of ids) {
    const r = rows.find((x) => x.object_meta_id === id && x.window === "recent");
    const p = rows.find((x) => x.object_meta_id === id && x.window === "prior");
    if (!r || !p || r.spend < minSpendMinor || p.spend < minSpendMinor) continue;
    const signals: string[] = [];
    const ctrR = Number(r.clicks) / Math.max(1, Number(r.imps));
    const ctrP = Number(p.clicks) / Math.max(1, Number(p.imps));
    if (ctrR < ctrP * 0.75) signals.push(`CTR fell ${(100 - (ctrR / ctrP) * 100).toFixed(0)}%`);
    const cpaR = r.results > 0n ? Number(r.spend) / Number(r.results) : null;
    const cpaP = p.results > 0n ? Number(p.spend) / Number(p.results) : null;
    if (cpaR !== null && cpaP !== null && cpaR > cpaP * 1.3) signals.push(`Cost per result rose ${((cpaR / cpaP) * 100 - 100).toFixed(0)}%`);
    const crR = Number(r.results) / Math.max(1, Number(r.clicks));
    const crP = Number(p.results) / Math.max(1, Number(p.clicks));
    if (crR < crP * 0.75) signals.push(`Conversion rate fell ${(100 - (crR / Math.max(crP, 1e-9)) * 100).toFixed(0)}%`);
    const f = windows.filter((w) => w.object_meta_id === id).sort((a, b) => b.since.getTime() - a.since.getTime());
    if (f.length >= 2 && f[0].frequency_milli && f[1].frequency_milli && f[0].frequency_milli > (f[1].frequency_milli * 13n) / 10n) signals.push("Frequency rose >30%");
    if (signals.length >= 2) out.push({ adId: id, signals });
  }
  return out;
}
