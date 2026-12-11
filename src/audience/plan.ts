import { z } from "zod";

/**
 * The media-buyer plan schema (skills/media-buyer/SKILL.md) and its server-side validation.
 * A plan may come from Claude or from the deterministic rules; either way this file decides what is
 * kept. Ids that did not come from Meta (Targeting Search, the account's audience list) are moved to
 * `unresolved`, never used. Budgets are recomputed here, never taken from the plan.
 */

export const STRATEGIES = ["broad", "interest", "lookalike", "retargeting"] as const;
export type Strategy = (typeof STRATEGIES)[number];

const Id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_:$-]+$/);

export const StrategySchema = z.object({
  key: z.string().min(1).max(40).regex(/^[a-z0-9_]+$/),
  strategy: z.enum(STRATEGIES),
  funnel: z.enum(["prospecting", "retargeting"]),
  name: z.string().min(1).max(80),
  interest_ids: z.array(Id).max(10).default([]),
  audience_ids: z.array(Id).max(10).default([]),
  exclude_audience_ids: z.array(Id).max(10).default([]),
  create: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("lookalike"), seed_audience_id: Id, ratio: z.number().min(0.01).max(0.2) }),
    z.object({ kind: z.literal("website"), retention_days: z.number().int().min(1).max(180), event: z.string().max(40).nullable().default(null) }),
  ])).max(2).default([]),
  unresolved: z.array(z.string().max(300)).max(10).default([]),
  expansion: z.enum(["none", "advantage_audience", "advantage_detailed_targeting", "advantage_lookalike"]).default("none"),
  evidence: z.array(z.string().max(80)).max(20).default([]),
  reasoning: z.string().min(1).max(600),
});

export const PlanSchema = z.object({
  post_id: z.string().max(80).nullable(),
  account_id: z.string().regex(/^act_[A-Za-z0-9_]+$/),
  objective: z.string().max(40),
  strategies: z.array(StrategySchema).min(1).max(6),
  omitted: z.array(z.object({ strategy: z.enum(STRATEGIES), reason: z.string().max(300) })).max(8).default([]),
  budget: z.object({ per_adset_daily_minor: z.string().regex(/^\d+$/), currency: z.string().length(3), allocation: z.literal("equal"), max_exposure_minor: z.string().regex(/^\d+$/) }),
  schedule: z.object({ start: z.string(), end: z.string(), timezone: z.string() }),
  isolation: z.string().max(400),
  assumptions: z.array(z.string().max(300)).max(10).default([]),
  decision_rules: z.array(z.string().max(300)).min(1).max(8),
  flags: z.array(z.string().max(40)).max(10).default([]),
  approval_state: z.literal("draft"),
});
export type MediaPlan = z.infer<typeof PlanSchema>;
export type PlanStrategy = z.infer<typeof StrategySchema>;

/** The verified facts a plan is checked against: only what came back from Meta (and the brand's settings). */
export interface PlanFacts {
  account_id: string;
  currency: string;
  special_ad_category: string;
  dataset_id: string | null;
  daily_budget_minor: bigint;
  days: number;
  start: string;
  end: string;
  timezone: string;
  target_cpa_minor: bigint | null;
  interests: Array<{ id: string; name: string; path: string[]; size: number | null }>;
  audiences: Array<{ id: string; name: string; subtype: string; size_lower: number | null; ready: boolean; populating: boolean; customer_list: boolean; approved: boolean; retention_days: number | null; rule_event: string | null }>;
}

export interface PlanIssue {
  strategy: string | null;
  severity: "error" | "removed" | "warning";
  message: string;
}

/** Topics Ads Pilot never targets: they imply personal or protected characteristics. */
const SENSITIVE = /\b(health|medical|disease|diabet|cancer|hiv|depress|anxiety|disab|pregnan|religio|church|islam|muslim|christian|jewish|hindu|buddh|politic|democrat|republican|liberal|conservative|gay|lesbian|lgbt|transgender|sexual|ethnic|race|racial|african.american|hispanic|latino|asian.american|immigra|debt|bankrupt|unemploy|poverty|low.income|payday|criminal|addict|alcohol(ism)?)\b/i;

export function isSensitiveInterest(name: string, path: string[] = []): boolean {
  return SENSITIVE.test(name) || path.some((p) => SENSITIVE.test(p));
}

export const LOOKALIKE_MIN_SEED = 100;
const RETARGET_WINDOWS = [7, 14, 30];

/**
 * Check a plan against the facts. Returns the plan with anything unverifiable removed (into
 * `unresolved` or `omitted`), the budget recomputed, and every change listed as an issue.
 */
export function validatePlan(raw: unknown, f: PlanFacts): { plan: MediaPlan | null; issues: PlanIssue[] } {
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) return { plan: null, issues: parsed.error.issues.slice(0, 10).map((i) => ({ strategy: null, severity: "error" as const, message: `${i.path.join(".")}: ${i.message}` })) };
  const plan = structuredClone(parsed.data) as MediaPlan;
  const issues: PlanIssue[] = [];
  if (plan.account_id !== f.account_id) issues.push({ strategy: null, severity: "error", message: `The plan is for ${plan.account_id}, not the chosen account ${f.account_id}` });
  const special = !["NONE", "REVIEW_REQUIRED"].includes(f.special_ad_category);
  const aud = new Map(f.audiences.map((a) => [a.id, a]));
  const ints = new Map(f.interests.map((i) => [i.id, i]));
  const seen = new Set<string>();
  const kept: PlanStrategy[] = [];
  for (const s of plan.strategies) {
    if (seen.has(s.key)) { issues.push({ strategy: s.key, severity: "removed", message: "Duplicate strategy key" }); continue; }
    seen.add(s.key);
    const note = (m: string) => { s.unresolved.push(m); issues.push({ strategy: s.key, severity: "warning", message: m }); };
    // interests: only ids Targeting Search returned, never sensitive ones
    s.interest_ids = s.interest_ids.filter((id) => {
      const i = ints.get(id);
      if (!i) { note(`Interest ${id} was not returned by Meta Targeting Search, so it is not used`); return false; }
      if (isSensitiveInterest(i.name, i.path)) { note(`"${i.name}" is a sensitive topic and is never targeted`); return false; }
      return true;
    });
    const usable = (id: string, role: string) => {
      const a = aud.get(id);
      if (!a) { note(`Audience ${id} is not in this ad account, so it is not used as ${role}`); return false; }
      if (a.customer_list && !a.approved) { note(`"${a.name}" is a customer list the brand has not approved for targeting`); return false; }
      if (!a.ready && !a.populating) { note(`"${a.name}" is not ready on Meta (too small or not usable)`); return false; }
      return true;
    };
    s.audience_ids = s.audience_ids.filter((id) => usable(id, "an included audience"));
    s.exclude_audience_ids = s.exclude_audience_ids.filter((id) => usable(id, "an exclusion"));
    s.create = s.create.filter((c) => {
      if (c.kind === "lookalike") {
        if (special) { note("Lookalikes are not allowed for this special ad category"); return false; }
        const seed = aud.get(c.seed_audience_id);
        if (!seed) { note(`Seed ${c.seed_audience_id} is not in this ad account`); return false; }
        if (seed.customer_list && !seed.approved) { note(`Seed "${seed.name}" is a customer list the brand has not approved`); return false; }
        if (!seed.ready || (seed.size_lower ?? 0) < LOOKALIKE_MIN_SEED) { note(`Seed "${seed.name}" is too small or not ready (Meta needs at least ${LOOKALIKE_MIN_SEED} people)`); return false; }
        return true;
      }
      if (!f.dataset_id) { note("No pixel is set, so a website audience cannot be made"); return false; }
      if (!RETARGET_WINDOWS.includes(c.retention_days)) { note(`A ${c.retention_days}-day window is not one of the tested windows (7, 14, 30 days)`); return false; }
      return true;
    });
    if (special && s.strategy === "interest") { note("Detailed targeting is restricted for this special ad category"); s.interest_ids = []; }
    if (s.strategy === "lookalike" && s.funnel !== "prospecting") s.funnel = "prospecting";
    if (s.strategy === "retargeting" && s.funnel !== "retargeting") s.funnel = "retargeting";
    const has = s.interest_ids.length + s.audience_ids.length + s.create.length;
    if (s.strategy !== "broad" && has === 0) {
      plan.omitted.push({ strategy: s.strategy, reason: s.unresolved[0] ?? "Nothing verified to target" });
      issues.push({ strategy: s.key, severity: "removed", message: `${s.name}: nothing verified is left to target, so it is not proposed` });
      continue;
    }
    if (s.strategy === "broad") { s.interest_ids = []; s.audience_ids = []; s.create = []; s.expansion = "advantage_audience"; }
    kept.push(s);
  }
  plan.strategies = kept;
  if (!kept.length) issues.push({ strategy: null, severity: "error", message: "No strategy is left after checking it against Meta's data" });
  // the budget is the server's, never the plan's
  const per = f.daily_budget_minor;
  plan.budget = { per_adset_daily_minor: per.toString(), currency: f.currency, allocation: "equal", max_exposure_minor: (per * BigInt(kept.length) * BigInt(f.days)).toString() };
  plan.schedule = { start: f.start, end: f.end, timezone: f.timezone };
  plan.approval_state = "draft";
  if (f.target_cpa_minor && per < f.target_cpa_minor * 2n && !plan.flags.includes("insufficient_budget")) {
    plan.flags.push("insufficient_budget");
    issues.push({ strategy: null, severity: "warning", message: `Each ad set gets less than twice the target cost per result per day; expect few results per audience` });
  }
  if (special && !plan.flags.includes("special_ad_category")) plan.flags.push("special_ad_category");
  return { plan: issues.some((i) => i.severity === "error") ? null : plan, issues };
}
