import type { Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { jsonSafe } from "@/lib/json";
import { queueNotion } from "./notion-outbox";

/**
 * The decisions log: every decision (by the loop, a chat command or a person) with its evidence,
 * old and new values, the money it moves, what was expected and when it will be looked at again.
 * The later outcome is written to the same row. Each row is also queued for the Notion Brain under a
 * stable key, so a retry or a replayed job updates the same Notion entry instead of adding another.
 */
export interface DecisionInput {
  brandId: string;
  key: string;
  kind: "continue" | "pause" | "resume" | "reduce" | "increase" | "reverse" | "launch_test" | "stop_test" | "promote" | "hold" | "no_action" | "suppress_tests" | "resume_tests";
  adAccountId?: string | null;
  campaignMetaId?: string | null;
  adsetMetaId?: string | null;
  adMetaId?: string | null;
  postId?: string | null;
  testId?: string | null;
  hypothesis?: string;
  rationale: string;
  evidence?: Record<string, unknown>;
  baseline?: Record<string, unknown> | null;
  oldValue?: unknown;
  newValue?: unknown;
  budgetChangeMinor?: bigint | null;
  currency?: string | null;
  expected?: string | null;
  uncertainty?: string | null;
  ruleRef: string;
  policyVersion?: string | null;
  lessonsUsed?: Array<{ id: string; text: string; source: string }>;
  source?: "loop" | "chat" | "manual";
  status?: "planned" | "rejected" | "queued" | "executed" | "failed" | "held";
  statusReason?: string | null;
  proposalId?: string | null;
  nextEvaluationAt?: Date | null;
  /** When the decision was made; defaults to the application clock. */
  createdAt?: Date;
}

export interface DecisionRow {
  id: string;
  brand_id: string;
  key: string;
  kind: string;
  ad_account_meta_id: string | null;
  rationale: string;
  hypothesis: string;
  evidence: Record<string, unknown>;
  baseline: Record<string, unknown> | null;
  old_value: unknown;
  new_value: unknown;
  expected: string | null;
  uncertainty: string | null;
  status: string;
  status_reason: string | null;
  budget_change_minor: bigint | null;
  currency: string | null;
  campaign_meta_id: string | null;
  adset_meta_id: string | null;
  ad_meta_id: string | null;
  post_id: string | null;
  test_id: string | null;
  proposal_id: string | null;
  next_evaluation_at: Date | null;
  outcome: Record<string, unknown> | null;
  outcome_label: string | null;
  lessons_used: Array<{ id: string; text: string; source: string }>;
  source: string;
  created_at: Date;
}

/**
 * Upsert by (brand, key): the same decision recorded twice stays one row. `notion: false` keeps a record-only row (a hold, an
 * omitted move, a day with no plan, src/cycle/records.ts) out of the one-by-one Notion entries: the day entry carries their counts.
 */
export async function recordDecision(db: Db, d: DecisionInput, opts: { notion?: boolean } = {}): Promise<DecisionRow> {
  const j = (v: unknown) => db.json(jsonSafe(v ?? null) as never);
  const [row] = await db<DecisionRow[]>`
    insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, campaign_meta_id, adset_meta_id, ad_meta_id, post_id, test_id, hypothesis, rationale, evidence, baseline,
      old_value, new_value, budget_change_minor, currency, expected, uncertainty, rule_ref, policy_version, lessons_used, source, status, status_reason, proposal_id, next_evaluation_at, outcome_label, created_at)
    values (${d.brandId}, ${d.key}, ${d.kind}, ${d.adAccountId ?? null}, ${d.campaignMetaId ?? null}, ${d.adsetMetaId ?? null}, ${d.adMetaId ?? null}, ${d.postId ?? null}, ${d.testId ?? null},
      ${d.hypothesis ?? ""}, ${d.rationale}, ${j(d.evidence ?? {})}, ${d.baseline ? j(d.baseline) : null}, ${d.oldValue === undefined ? null : j(d.oldValue)}, ${d.newValue === undefined ? null : j(d.newValue)},
      ${d.budgetChangeMinor ?? null}, ${d.currency ?? null}, ${d.expected ?? null}, ${d.uncertainty ?? null}, ${d.ruleRef}, ${d.policyVersion ?? null}, ${j(d.lessonsUsed ?? [])}, ${d.source ?? "loop"},
      ${d.status ?? "planned"}, ${d.statusReason ?? null}, ${d.proposalId ?? null}, ${d.nextEvaluationAt ?? null}, ${d.nextEvaluationAt ? "pending" : null}, ${await clockOf(db, d.createdAt)})
    on conflict (brand_id, key) do update set status = excluded.status, status_reason = excluded.status_reason, evidence = excluded.evidence, proposal_id = coalesce(excluded.proposal_id, autopilot_decisions.proposal_id)
    returning *`;
  if (opts.notion !== false) await queueNotion(db, d.brandId, "decisions", `decision:${row.id}`, decisionPayload(row));
  return row;
}

export async function recordOutcome(db: Db, brandId: string, decisionId: string, outcome: Record<string, unknown>, label: "supported" | "contradicted" | "inconclusive" | "observational" | "pending", nextEvaluationAt: Date | null = null): Promise<DecisionRow> {
  const [row] = await db<DecisionRow[]>`update autopilot_decisions set outcome = ${db.json(jsonSafe(outcome) as never)}, outcome_label = ${label}, evaluated_at = ${await clockOf(db)}, next_evaluation_at = ${nextEvaluationAt}
    where id = ${decisionId} and brand_id = ${brandId} returning *`;
  await queueNotion(db, brandId, "decisions", `decision:${row.id}`, decisionPayload(row));
  return row;
}

/**
 * The latest decisions, the lessons the planner and the chat read. Records of decisions that did not run (keys `cycle-…`:
 * holds, omitted and refused moves, actions not run, tests judged or retired, days with no plan) are left out, so a day of
 * holds never pushes real lessons out. A change that ran (`cycle:<action id>`) is kept.
 */
export async function recentDecisions(db: Db, brandId: string, limit = 10): Promise<DecisionRow[]> {
  return db<DecisionRow[]>`select * from autopilot_decisions where brand_id = ${brandId} and key not like 'cycle-%' order by created_at desc, id desc limit ${limit}`;
}

/** The Notion entry for a decision. Aggregates only: windows, budgets and figures, never customer-level data. */
function decisionPayload(r: DecisionRow): Record<string, unknown> {
  const outcome = r.outcome ?? null;
  const window = (w: unknown) => (w && typeof w === "object" && "from" in w && "to" in w ? `${String((w as { from: unknown }).from)} to ${String((w as { to: unknown }).to)}` : null);
  const skillVersion = (outcome?.skill_version ?? r.evidence?.skill_version ?? null) as string | null;
  return jsonSafe({
    title: `${r.kind.replace(/_/g, " ")}: ${r.rationale.slice(0, 80)}`,
    kind: r.kind, status: r.status, rationale: r.rationale, hypothesis: r.hypothesis, account: r.ad_account_meta_id ?? null, campaign: r.campaign_meta_id, adset: r.adset_meta_id, ad: r.ad_meta_id, post: r.post_id,
    audience: (r.evidence?.audience ?? null) as string | null, baseline_window: window(r.baseline) ?? window(outcome?.before), old_value: r.old_value ?? null, new_value: r.new_value ?? null,
    budget_change: r.budget_change_minor, currency: r.currency, expected: r.expected, uncertainty: (outcome?.uncertainty ?? r.uncertainty ?? null) as string | null,
    evidence: r.evidence, outcome, outcome_text: typeof outcome?.explanation === "string" ? outcome.explanation : null, outcome_label: r.outcome_label, next_evaluation: r.next_evaluation_at,
    skill_version: skillVersion, lessons_used: r.lessons_used, source: r.source, created_at: r.created_at, ads_pilot_id: r.id,
  }) as Record<string, unknown>;
}
