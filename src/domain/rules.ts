import { z } from "zod";
import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { audit } from "./audit";
import { EVENT_ACTION_TYPE } from "./measurement";
import { authorize, effectivePolicy } from "./policy";
import { createProposal } from "./proposals";
import { enqueueExecution } from "./workflow";

/**
 * Owner-defined automation rules (Birch-style), always routed through the normal proposal,
 * policy and executor path. A rule never calls Meta itself.
 *
 *  - Conditions: nested AND / OR groups over windowed metrics computed as ratios of totals.
 *  - Scope: ad accounts + level (ad sets). Only managed objects can be acted on.
 *  - Priority: lower number first. For one object in one run, a stop/decrease always wins over an
 *    increase, whatever the priority.
 *  - Cooldown: no second application to the same object within the rule's cooldown.
 *  - Increases are skipped while tracking is down or degraded, or when automation is stopped.
 *  - Every evaluation (matched or skipped) is logged with old and new values and a one-sentence reason.
 *  - Applying the same rule version for the same day twice creates no duplicate proposals.
 *  - Dry run replays the rule on stored history and changes nothing.
 */

export class RuleError extends UserError {}

const METRICS = ["spend", "impressions", "link_clicks", "ctr", "cpm", "results", "cost_per_result", "roas", "video_3s_rate"] as const;
type Metric = (typeof METRICS)[number];
const Leaf = z.object({ metric: z.enum(METRICS), cmp: z.enum([">", ">=", "<", "<="]), value: z.number(), window_days: z.number().int().min(1).max(30) });
type Cond = z.infer<typeof Leaf> | { op: "and" | "or"; items: Cond[] };
const CondSchema: z.ZodType<Cond> = z.lazy(() => z.union([Leaf, z.object({ op: z.enum(["and", "or"]), items: z.array(CondSchema).min(1).max(10) })]));
const ActionSchema = z.union([
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("decrease_budget"), pct: z.number().min(1).max(90) }),
  z.object({ type: z.literal("increase_budget"), pct: z.number().min(1).max(100) }),
]);
const ScopeSchema = z.object({ ad_account_ids: z.array(z.string()).default([]), level: z.literal("adset").default("adset"), event: z.string().default("purchase") });

export interface RuleRow {
  id: string;
  brand_id: string;
  name: string;
  version: number;
  enabled: boolean;
  scope: z.infer<typeof ScopeSchema>;
  condition: Cond;
  action: z.infer<typeof ActionSchema>;
  priority: number;
  cooldown_hours: number;
}

export function parseRule(input: { condition: unknown; action: unknown; scope: unknown }) {
  const c = CondSchema.safeParse(input.condition);
  if (!c.success) throw new RuleError("The rule's conditions are incomplete: every line needs a metric, comparison, value and window.");
  const a = ActionSchema.safeParse(input.action);
  if (!a.success) throw new RuleError("Choose what the rule does (pause, or change the budget by a percentage).");
  const s = ScopeSchema.safeParse(input.scope ?? {});
  if (!s.success) throw new RuleError("Choose which ad accounts the rule applies to.");
  return { condition: c.data, action: a.data, scope: s.data };
}

export async function saveRule(db: Db, brandId: string, i: { id?: string; name: string; condition: unknown; action: unknown; scope: unknown; priority: number; cooldownHours: number; enabled: boolean }, userId: string): Promise<RuleRow> {
  const p = parseRule(i);
  if (!(i.cooldownHours >= 1 && i.cooldownHours <= 24 * 14)) throw new RuleError("Cooldown must be 1 hour to 14 days");
  let row: RuleRow;
  if (i.id) {
    [row] = await db<RuleRow[]>`update rules set name = ${i.name}, version = version + 1, condition = ${db.json(p.condition as never)}, action = ${db.json(p.action as never)}, scope = ${db.json(p.scope as never)},
      priority = ${i.priority}, cooldown_hours = ${i.cooldownHours}, enabled = ${i.enabled}, updated_at = now() where id = ${i.id} and brand_id = ${brandId} returning *`;
    if (!row) throw new RuleError("Rule not found");
  } else {
    [row] = await db<RuleRow[]>`insert into rules (brand_id, name, condition, action, scope, priority, cooldown_hours, enabled, created_by)
      values (${brandId}, ${i.name}, ${db.json(p.condition as never)}, ${db.json(p.action as never)}, ${db.json(p.scope as never)}, ${i.priority}, ${i.cooldownHours}, ${i.enabled}, ${userId}) returning *`;
  }
  await audit(db, { brandId, actor: `user:${userId}`, action: i.id ? "rule.updated" : "rule.created", target: row.id, detail: { version: row.version, enabled: row.enabled } });
  return row;
}

// ---------------------------------------------------------------------------- evaluation

type Totals = { spend: number; impressions: number; link_clicks: number; results: number | null; value: number | null; v3s: number | null };

async function totals(db: Db, adsetId: string, asOf: string, days: number, actionType: string): Promise<Totals> {
  const [r] = await db<{ spend: string | null; impressions: string | null; link_clicks: string | null; results: string | null; value: string | null; v3s: string | null; n: number }[]>`
    select sum(spend_minor)::text as spend, sum(impressions)::text as impressions, sum(link_clicks)::text as link_clicks,
      sum((actions->>${actionType})::numeric)::text as results, sum((action_values->>${actionType})::numeric)::text as value, sum(video_3s_plays)::text as v3s, count(*)::int as n
    from insights_daily where level = 'adset' and object_meta_id = ${adsetId} and date > (${asOf}::date - ${days}::int) and date <= ${asOf}::date`;
  return { spend: Number(r.spend ?? 0), impressions: Number(r.impressions ?? 0), link_clicks: Number(r.link_clicks ?? 0), results: r.results === null ? null : Number(r.results), value: r.value === null ? null : Number(r.value), v3s: r.v3s === null ? null : Number(r.v3s) };
}

function metricValue(t: Totals, m: Metric, minorDigits: number): number | null {
  const major = (minor: number) => minor / 10 ** minorDigits;
  switch (m) {
    case "spend": return major(t.spend);
    case "impressions": return t.impressions;
    case "link_clicks": return t.link_clicks;
    case "ctr": return t.impressions ? (t.link_clicks / t.impressions) * 100 : null;
    case "cpm": return t.impressions ? major(t.spend) / (t.impressions / 1000) : null;
    case "results": return t.results;
    case "cost_per_result": return t.results ? major(t.spend) / t.results : null; // no results: unknown, not zero
    case "roas": return t.spend && t.value !== null ? t.value / t.spend : null;
    case "video_3s_rate": return t.impressions && t.v3s !== null ? (t.v3s / t.impressions) * 100 : null;
  }
}

async function evalCond(c: Cond, get: (m: Metric, days: number) => Promise<number | null>, trail: string[]): Promise<boolean | null> {
  if ("op" in c) {
    const rs = [];
    for (const x of c.items) rs.push(await evalCond(x, get, trail));
    if (c.op === "and") return rs.some((r) => r === false) ? false : rs.some((r) => r === null) ? null : true;
    return rs.some((r) => r === true) ? true : rs.some((r) => r === null) ? null : false;
  }
  const v = await get(c.metric, c.window_days);
  if (v === null) {
    trail.push(`${c.metric} over ${c.window_days} d is unavailable`);
    return null;
  }
  const ok = c.cmp === ">" ? v > c.value : c.cmp === ">=" ? v >= c.value : c.cmp === "<" ? v < c.value : v <= c.value;
  trail.push(`${c.metric} over ${c.window_days} d = ${Number(v.toFixed(4))} ${ok ? "" : "not "}${c.cmp} ${c.value}`);
  return ok;
}

export interface Evaluation {
  rule_id: string;
  rule_name: string;
  object_meta_id: string;
  object_name: string;
  matched: boolean;
  applied: boolean;
  skipped_reason: string | null;
  old_value: string | null;
  proposed_value: string | null;
  trail: string[];
  proposal_id?: string | null;
}

const minorDigitsOf = (currency: string) => (["JPY", "KRW", "VND", "CLP", "ISK"].includes(currency) ? 0 : 2);

/**
 * Evaluate the brand's rules for one account-local day. dryRun=true writes evaluations marked as dry
 * runs and never creates proposals. Rules are processed by priority; per object, the strongest
 * action wins (pause > decrease > increase).
 */
export async function evaluateRules(db: Db, brandId: string, asOf: string, opts: { dryRun: boolean; ruleIds?: string[]; actor: string }): Promise<Evaluation[]> {
  const rules = await db<RuleRow[]>`select * from rules where brand_id = ${brandId} ${opts.ruleIds ? db`and id = any(${opts.ruleIds})` : db`and enabled`} order by priority, created_at`;
  const [stopped] = await db<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
  const tracking = await db<{ signal: string; status: string }[]>`select signal, status from tracking_health where brand_id = ${brandId} and status in ('down','degraded')`;
  const strength = (t: string) => (t === "pause" ? 3 : t === "decrease_budget" ? 2 : 1);
  const claimed = new Map<string, { strength: number; rule: string }>();
  const out: Evaluation[] = [];

  for (const rule of rules) {
    const objects = await db<{ meta_id: string; name: string; ad_account_meta_id: string; status: string | null; daily_budget_minor: bigint | null; management: string; pause_reason: string | null; manual_override_until: Date | null }[]>`
      select meta_id, name, ad_account_meta_id, status, daily_budget_minor, management, pause_reason, manual_override_until from meta_objects
      where brand_id = ${brandId} and level = 'adset' and status = 'ACTIVE' ${rule.scope.ad_account_ids?.length ? db`and ad_account_meta_id = any(${rule.scope.ad_account_ids})` : db``} order by meta_id`;
    const actionType = EVENT_ACTION_TYPE[rule.scope.event ?? "purchase"] ?? rule.scope.event ?? "purchase";
    for (const o of objects) {
      const [acct] = await db<{ currency: string | null }[]>`select currency from meta_assets where kind = 'ad_account' and meta_id = ${o.ad_account_meta_id} limit 1`;
      const currency = acct?.currency ?? "USD";
      const cache = new Map<number, Totals>();
      const get = async (m: Metric, days: number) => {
        if (!cache.has(days)) cache.set(days, await totals(db, o.meta_id, asOf, days, actionType));
        return metricValue(cache.get(days)!, m, minorDigitsOf(currency));
      };
      const trail: string[] = [];
      const res = await evalCond(rule.condition, get, trail);
      const old = o.daily_budget_minor;
      let proposed: bigint | null = null;
      if (rule.action.type === "increase_budget" && old !== null) proposed = (old * BigInt(100 + rule.action.pct)) / 100n;
      if (rule.action.type === "decrease_budget" && old !== null) proposed = (old * BigInt(100 - rule.action.pct)) / 100n;
      const ev: Evaluation = {
        rule_id: rule.id, rule_name: rule.name, object_meta_id: o.meta_id, object_name: o.name, matched: res === true, applied: false, skipped_reason: null, trail,
        old_value: rule.action.type === "pause" ? "ACTIVE" : old === null ? null : formatMoney(old, currency),
        proposed_value: rule.action.type === "pause" ? "PAUSED" : proposed === null ? null : formatMoney(proposed, currency),
      };
      const skip = (why: string) => { ev.skipped_reason = why; };
      let holds = false;
      if (res === null) skip("Skipped because a metric the rule needs is unavailable for this window.");
      else if (!res) skip(null as never);
      else if (o.management !== "managed") skip("Matched, but this ad set is monitor-only, so the rule does not act on it.");
      else if (o.pause_reason === "human" || (o.manual_override_until && o.manual_override_until > new Date())) skip("Matched, but a person's manual change takes precedence until their override ends.");
      else if (rule.action.type !== "pause" && old === null) skip("Matched, but the budget is set on the campaign, not this ad set.");
      else if (rule.action.type === "increase_budget" && tracking.length) skip(`Matched, but increases are blocked while ${tracking.map((t) => t.signal).join(", ")} tracking is ${tracking[0].status}.`);
      else if (rule.action.type === "increase_budget" && stopped?.automation_stopped) skip("Matched, but automation is stopped for this brand.");
      else {
        const prior = claimed.get(o.meta_id);
        if (prior && prior.strength >= strength(rule.action.type)) skip(`Matched, but rule "${prior.rule}" already asked for a stronger or equal change to this ad set in this run.`);
        else {
          const [recent] = await db<{ created_at: Date }[]>`select created_at from rule_evaluations where rule_id = ${rule.id} and object_meta_id = ${o.meta_id} and applied and not dry_run
            and created_at > now() - ${`${rule.cooldown_hours} hours`}::interval order by created_at desc limit 1`;
          if (recent && !opts.dryRun) {
            skip(`Matched, but the rule acted on this ad set less than ${rule.cooldown_hours} hours ago (cooldown).`);
            holds = true; // its earlier change still stands: weaker rules must not act on this ad set either
          }
          claimed.set(o.meta_id, { strength: strength(rule.action.type), rule: rule.name });
        }
      }
      if (ev.matched && (!ev.skipped_reason || holds)) {
        // a weaker earlier claim on the same object is overridden
        for (const prev of out) if (prev.object_meta_id === o.meta_id && prev.matched && !prev.skipped_reason && prev.rule_id !== rule.id && strength(rules.find((r) => r.id === prev.rule_id)!.action.type) < strength(rule.action.type)) prev.skipped_reason = `Overridden by rule "${rule.name}", which asks for a stronger change (stop beats increase).`;
      }
      out.push(ev);
    }
  }

  // persist and (when not a dry run) propose
  for (const ev of out) {
    const rule = rules.find((r) => r.id === ev.rule_id)!;
    if (!opts.dryRun && ev.matched && !ev.skipped_reason) {
      const [dupe] = await db<{ proposal_id: string | null }[]>`select proposal_id from rule_evaluations where rule_id = ${rule.id} and rule_version = ${rule.version} and as_of = ${asOf} and object_meta_id = ${ev.object_meta_id} and applied and not dry_run`;
      if (dupe) {
        ev.skipped_reason = "Already applied for this rule version and day; no duplicate created.";
      } else {
        const [o] = await db<{ ad_account_meta_id: string; daily_budget_minor: bigint | null }[]>`select ad_account_meta_id, daily_budget_minor from meta_objects where meta_id = ${ev.object_meta_id} and level = 'adset'`;
        const [acct] = await db<{ currency: string | null }[]>`select currency from meta_assets where kind = 'ad_account' and meta_id = ${o.ad_account_meta_id} limit 1`;
        const isPause = rule.action.type === "pause";
        const a = rule.action;
        const delta = a.type === "increase_budget" ? a.pct : a.type === "decrease_budget" ? -a.pct : 0;
        const next = !isPause && o.daily_budget_minor !== null ? (o.daily_budget_minor * BigInt(100 + delta)) / 100n : null;
        const { proposal, created } = await createProposal(db, {
          brandId, action: isPause ? "pause" : "change_budget", targetLevel: "adset", targetMetaId: ev.object_meta_id, adAccountId: o.ad_account_meta_id,
          params: isPause ? {} : { new_daily_budget_minor: next!.toString(), previous_daily_budget_minor: o.daily_budget_minor!.toString() },
          rationale: `Rule "${rule.name}" (v${rule.version}): ${ev.trail.join("; ")}.`, evidence: { rule_id: rule.id, as_of: asOf, trail: ev.trail }, dataWindow: { as_of: asOf },
          spendAtRiskMinor: next !== null && o.daily_budget_minor !== null && next > o.daily_budget_minor ? next - o.daily_budget_minor : 0n, currency: acct?.currency ?? null,
          ruleRef: `rule:${rule.id}:v${rule.version}:${asOf}`, proposedBy: `rule:${rule.id}`,
        });
        ev.proposal_id = proposal.id;
        ev.applied = true;
        if (created) {
          const policy = await effectivePolicy(db, brandId, o.ad_account_meta_id);
          const action = isPause ? "pause" : "change_budget";
          if (authorize(policy, action, { kind: "agent", id: "rules" }, false).decision === "execute") await enqueueExecution(db, proposal, { kind: "agent", id: "rules" });
        }
      }
    }
    await db`insert into rule_evaluations (rule_id, brand_id, rule_version, dry_run, as_of, object_meta_id, matched, applied, skipped_reason, old_value, proposed_value, proposal_id)
      values (${rule.id}, ${brandId}, ${rule.version}, ${opts.dryRun}, ${asOf}, ${ev.object_meta_id}, ${ev.matched}, ${ev.applied}, ${ev.matched ? ev.skipped_reason : ev.skipped_reason ?? "Conditions not met."}, ${ev.old_value}, ${ev.proposed_value}, ${ev.proposal_id ?? null})`;
  }
  if (!opts.dryRun) await audit(db, { brandId, actor: opts.actor, action: "rules.evaluated", detail: { as_of: asOf, matched: out.filter((e) => e.matched).length, applied: out.filter((e) => e.applied).length } });
  return out;
}

/** Dry run over stored history: how often each rule would have matched on each of the last N days. */
export async function dryRunHistory(db: Db, brandId: string, ruleId: string, days: number, today: string, actor: string) {
  const out: Array<{ date: string; matched: number; evaluated: number; examples: Evaluation[] }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    const date = d.toISOString().slice(0, 10);
    const evs = await evaluateRules(db, brandId, date, { dryRun: true, ruleIds: [ruleId], actor });
    out.push({ date, matched: evs.filter((e) => e.matched).length, evaluated: evs.length, examples: evs.filter((e) => e.matched).slice(0, 3) });
  }
  return out;
}
