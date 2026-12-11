import { z } from "zod";
import { withSystem, type Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";
import { formatMoney } from "@/lib/money";
import { adapterForConnection } from "@/meta";
import type { CustomAudienceInfo, InterestResult, MetaAdapter } from "@/meta/types";
import { audit } from "@/domain/audit";
import type { AdapterFactory } from "@/domain/executor";
import { accountContext } from "@/domain/guards";
import { buildTargeting, type LaunchPlan } from "@/domain/launch";
import { agentProvider } from "@/agents/llm";
import { bumpBatch, getFolderBatch, refreshReadiness } from "@/launch/batch";
import { postSource, recheckPosts } from "@/reuse/post";
import { isSensitiveInterest, PlanSchema, validatePlan, type MediaPlan, type PlanFacts, type PlanIssue, type PlanStrategy } from "./plan";
import { loadMediaBuyerSkill } from "./skill";

/**
 * Audience test proposals. Runs as a job (it reads Meta): the account's audiences, Targeting Search
 * for the offer's topics, then a plan from the media-buyer skill, validated on the server, then one
 * proposed ad set per strategy with Meta's own delivery estimate when Meta gives one.
 * Nothing is created on Meta here. Audiences a plan needs (lookalike, website) are only created
 * after the person approves the whole test.
 */

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

interface Tpl {
  id: string; ad_account_meta_id: string; page_meta_id: string; dataset_meta_id: string | null; objective: string; optimization_goal: string; custom_event_type: string;
  countries: string[]; age_min: number; age_max: number; placements: LaunchPlan["placements"]; test_daily_budget_minor: bigint; currency: string; timezone: string; start_at: Date; end_at: Date; conversion_event: string;
}

/** Keywords for Targeting Search: from the offer's own name, description and category (trusted brand data), never from the post text. */
export function searchKeywords(offer: { name: string; description: string | null; offer_type: string | null; category_rationale: string | null }): string[] {
  const stop = new Set(["the", "and", "for", "with", "your", "you", "our", "from", "this", "that", "masterclass", "course", "program", "offer", "free", "online", "class", "ph", "demo"]);
  const words = `${offer.name} ${offer.description ?? ""} ${offer.offer_type ?? ""}`.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 3 && !stop.has(w));
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  const phrases: string[] = [];
  const name = offer.name.replace(/\(.*?\)/g, "").trim();
  if (name.split(/\s+/).length <= 4) phrases.push(name);
  return [...new Set([...phrases, ...top.slice(0, 4)])].slice(0, 5);
}

export async function gatherFacts(tx: Db, adapter: MetaAdapter, batchId: string): Promise<{ facts: PlanFacts; tpl: Tpl; offer: { name: string; special_ad_category: string }; post: Awaited<ReturnType<typeof postSource>>; keywords: string[] }> {
  const b = await getFolderBatch(tx, batchId);
  if (!b.template_id) throw new Error("Save the test settings first");
  const [tpl] = await tx<Tpl[]>`select * from launch_templates where id = ${b.template_id}`;
  const [offer] = await tx<{ name: string; description: string | null; offer_type: string | null; category_rationale: string | null; special_ad_category: string }[]>`select * from offers where id = ${b.offer_id}`;
  const [extra] = await tx<{ target_cpa_minor: bigint | null }[]>`select target_cpa_minor from schedule_batches where id = ${batchId}`;
  const post = b.source_asset_id ? await postSource(tx, b.brand_id, b.source_asset_id) : null;

  // every page of the account's audiences
  const audiences: CustomAudienceInfo[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const page = await adapter.listCustomAudiences(tpl.ad_account_meta_id, cursor);
    audiences.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  const keywords = searchKeywords(offer);
  const found = new Map<string, InterestResult>();
  for (const k of keywords) for (const r of await adapter.searchInterests(tpl.ad_account_meta_id, k)) if (!found.has(r.id)) found.set(r.id, r);
  // names change; ids are checked again with adinterestvalid
  const valid = await adapter.validateInterests(tpl.ad_account_meta_id, [...found.keys()].slice(0, 25));
  const interests = valid.filter((v) => v.valid).map((v) => ({ id: v.id, name: found.get(v.id)?.name ?? v.name, path: found.get(v.id)?.path ?? [], size: v.audienceSize ?? found.get(v.id)?.audienceSize ?? null }));

  const days = Math.max(1, Math.ceil((tpl.end_at.getTime() - tpl.start_at.getTime()) / 86_400_000));
  const facts: PlanFacts = {
    account_id: tpl.ad_account_meta_id, currency: tpl.currency, special_ad_category: offer.special_ad_category, dataset_id: tpl.dataset_meta_id,
    daily_budget_minor: BigInt(tpl.test_daily_budget_minor), days, start: tpl.start_at.toISOString(), end: tpl.end_at.toISOString(), timezone: tpl.timezone,
    target_cpa_minor: extra?.target_cpa_minor ? BigInt(extra.target_cpa_minor) : null,
    interests: interests.filter((i) => !isSensitiveInterest(i.name, i.path)),
    audiences: audiences.map((a) => ({
      id: a.id, name: a.name, subtype: a.subtype, size_lower: a.approxLower, ready: a.deliveryStatus === 200, populating: a.operationStatus === 441,
      // no list-approval workflow exists yet, so no customer list is ever approved for targeting
      customer_list: a.customerFile, approved: false, retention_days: a.retentionDays, rule_event: a.ruleEvent,
    })),
  };
  return { facts, tpl, offer, post, keywords };
}

const CONVERSION_EVENTS: Record<string, string[]> = {
  purchase: ["Purchase"], registration: ["CompleteRegistration", "Lead"], lead: ["Lead", "CompleteRegistration"],
};

/** The deterministic plan: what the evidence supports, nothing more. Also the fallback when Claude is not connected. */
export function rulesPlan(f: PlanFacts, ctx: { objective: string; conversionEvent: string; postId: string | null }): MediaPlan {
  const special = !["NONE", "REVIEW_REQUIRED"].includes(f.special_ad_category);
  const events = CONVERSION_EVENTS[ctx.conversionEvent] ?? ["Purchase"];
  const ready = f.audiences.filter((a) => a.ready && !(a.customer_list && !a.approved));
  const converters = ready.filter((a) => a.subtype === "WEBSITE" && a.rule_event && events.includes(a.rule_event)).sort((a, b) => (b.size_lower ?? 0) - (a.size_lower ?? 0));
  const excl = converters[0] ? [converters[0].id] : [];
  const strategies: PlanStrategy[] = [];
  const omitted: MediaPlan["omitted"] = [];
  strategies.push({
    key: "broad", strategy: "broad", funnel: "prospecting", name: "Broad (Advantage+ audience)", interest_ids: [], audience_ids: [], exclude_audience_ids: excl, create: [], unresolved: [],
    expansion: "advantage_audience", evidence: ["countries", "age"], reasoning: "Location and minimum age only; Meta finds the people. A fair control for the other audiences.",
  });
  if (special) omitted.push({ strategy: "interest", reason: "Detailed targeting is restricted for this special ad category" });
  else if (f.interests.length) {
    const top = f.interests.slice(0, 5);
    strategies.push({
      key: "interest", strategy: "interest", funnel: "prospecting", name: `Interests: ${top.slice(0, 2).map((i) => i.name).join(", ")}${top.length > 2 ? " +" : ""}`.slice(0, 80),
      interest_ids: top.map((i) => i.id), audience_ids: [], exclude_audience_ids: excl, create: [], unresolved: [], expansion: "advantage_detailed_targeting",
      evidence: top.map((i) => `interest:${i.id}`), reasoning: "Related interests from Meta Targeting Search, in one group (people with any of them).",
    });
  } else omitted.push({ strategy: "interest", reason: "Meta Targeting Search returned no usable interest for this offer's topics" });
  if (special) omitted.push({ strategy: "lookalike", reason: "Lookalikes are not available for this special ad category" });
  else {
    const lal = ready.filter((a) => a.subtype === "LOOKALIKE").sort((a, b) => (b.size_lower ?? 0) - (a.size_lower ?? 0))[0];
    const seed = converters.find((a) => (a.size_lower ?? 0) >= 100) ?? null;
    if (lal) strategies.push({ key: "lookalike", strategy: "lookalike", funnel: "prospecting", name: lal.name.slice(0, 80), interest_ids: [], audience_ids: [lal.id], exclude_audience_ids: excl, create: [], unresolved: [], expansion: "none", evidence: [`audience:${lal.id}`], reasoning: "An existing lookalike in this account that Meta says is ready." });
    else if (seed) strategies.push({ key: "lookalike", strategy: "lookalike", funnel: "prospecting", name: `Lookalike 1% of ${seed.name}`.slice(0, 80), interest_ids: [], audience_ids: [], exclude_audience_ids: excl, create: [{ kind: "lookalike", seed_audience_id: seed.id, ratio: 0.01 }], unresolved: [], expansion: "none", evidence: [`audience:${seed.id}`], reasoning: "Made after approval from people who already converted; Meta needs up to 6 hours to fill it, and the test waits for it." });
    else omitted.push({ strategy: "lookalike", reason: "No ready lookalike and no ready seed of at least 100 converters in this account" });
  }
  const visitors = ready.filter((a) => a.subtype === "WEBSITE" && !a.rule_event && a.retention_days && [7, 14, 30].includes(a.retention_days)).sort((a, b) => (a.retention_days ?? 0) - (b.retention_days ?? 0));
  const viewers = ready.filter((a) => a.subtype === "ENGAGEMENT");
  const pick = visitors.find((a) => a.retention_days === 30) ?? visitors[0];
  if (pick || viewers.length) {
    const ids = [...(pick ? [pick.id] : []), ...viewers.slice(0, 1).map((a) => a.id)];
    strategies.push({
      key: `retargeting_${pick?.retention_days ?? 30}`, strategy: "retargeting", funnel: "retargeting", name: `Retargeting: ${[pick?.name, viewers[0]?.name].filter(Boolean).join(" + ")}`.slice(0, 80),
      interest_ids: [], audience_ids: ids, exclude_audience_ids: excl, create: [], unresolved: [], expansion: "none", evidence: ids.map((i) => `audience:${i}`),
      reasoning: "People who already visited or watched; judged on its own, never against the prospecting audiences.",
    });
  } else if (f.dataset_id) {
    strategies.push({ key: "retargeting_30", strategy: "retargeting", funnel: "retargeting", name: "Retargeting: website visitors 30 days", interest_ids: [], audience_ids: [], exclude_audience_ids: excl, create: [{ kind: "website", retention_days: 30, event: null }], unresolved: [], expansion: "none", evidence: ["pixel"], reasoning: "Made from the pixel after approval; judged on its own." });
  } else omitted.push({ strategy: "retargeting", reason: "No website, video or engagement audience and no pixel to make one" });
  const per = f.daily_budget_minor;
  return {
    post_id: ctx.postId, account_id: f.account_id, objective: ctx.objective, strategies, omitted,
    budget: { per_adset_daily_minor: per.toString(), currency: f.currency, allocation: "equal", max_exposure_minor: (per * BigInt(strategies.length) * BigInt(f.days)).toString() },
    schedule: { start: f.start, end: f.end, timezone: f.timezone },
    isolation: "Same post, objective, optimisation event, placements, schedule and daily budget in every ad set; only the audience differs. Each ad set owns its budget (no campaign budget).",
    assumptions: ["Results are observational (ad sets compete in the same auction and audiences can overlap) unless Meta's A/B test tool is used."],
    decision_rules: [
      "Judge only on days past the 7-day click / 1-day view attribution window, after at least 7 days.",
      "Compare cost per result across the prospecting ad sets; retargeting is read on its own.",
      "Pause an ad set only when it has spent at least 2.5x the target cost per result with no result; changes need approval.",
    ],
    flags: special ? ["special_ad_category"] : [], approval_state: "draft",
  };
}

/** Targeting for one strategy, built by the server from the base settings. Placeholders "$requires:N" are filled after the audiences exist. */
export function strategyTargeting(base: Record<string, unknown>, s: PlanStrategy): { targeting: Record<string, unknown>; controls: Record<string, unknown> } {
  const t: Record<string, unknown> = structuredClone(base);
  const auto = { ...(t.targeting_automation as Record<string, unknown> ?? {}) };
  const custom = [...s.audience_ids.map((id) => ({ id })), ...s.create.map((_, i) => ({ id: `$requires:${i}` }))];
  if (custom.length) t.custom_audiences = custom;
  if (s.exclude_audience_ids.length) t.excluded_custom_audiences = s.exclude_audience_ids.map((id) => ({ id }));
  if (s.interest_ids.length) t.flexible_spec = [{ interests: s.interest_ids.map((id) => ({ id })) }];
  auto.advantage_audience = s.strategy === "broad" ? 1 : 0;
  t.targeting_automation = auto;
  const strict = ["Location", s.exclude_audience_ids.length ? "Excluded audiences" : null, custom.length ? "Included custom audiences" : null, s.strategy === "broad" ? "Minimum age" : "Age range"].filter(Boolean);
  const suggestions = s.strategy === "broad" ? ["Age range above the minimum", "Gender"] : [];
  const expansion = s.strategy === "broad"
    ? "Advantage+ audience is on: Meta may show ads to people outside the age suggestion when it expects better results."
    : s.strategy === "interest"
      ? "Advantage+ audience is off. For some objectives Meta can still widen interests (Advantage detailed targeting); the read-back shows what Meta applied."
      : "Advantage+ audience is off; only the listed audiences are targeted.";
  return { targeting: t, controls: { strict, suggestions, expansion } };
}

const ModelOut = z.object({ plan: PlanSchema });

/**
 * Plan with the media-buyer skill through the app's AI adapter (Claude when connected; a labelled
 * rules plan otherwise). The model sees aggregated facts only: audience names, sizes and ids,
 * interest names and ids, budgets. No customer data, no token, no write tool.
 */
async function modelPlan(brandId: string, batchId: string, facts: PlanFacts, base: MediaPlan, post: { message: string | null } | null, learnings: unknown[] = []): Promise<{ plan: unknown; source: "model" | "rules" }> {
  const skill = loadMediaBuyerSkill();
  const provider = agentProvider();
  try {
    const out = await provider.run({
      role: "media_buyer", brandId, actor: "system:audience", trigger: "system", subject: { type: "schedule_batch", id: batchId },
      system: `Follow the media-buyer skill below (version ${skill.version}). Return the plan object only.\n\n${skill.text}`,
      task: "Propose an audience test for this post. Start from the baseline plan in the facts; keep, drop or adjust strategies using only ids that appear in the facts. Explain omissions.",
      // earlier tests' findings for this brand: aggregated ad set numbers only
      facts: jsonSafe({ facts, baseline_plan: base, brand_learnings: learnings }) as Record<string, unknown>,
      untrusted: { post_text: post?.message ?? null },
      schema: ModelOut,
      maxTokens: 6_000,
    }, () => ({ plan: base }));
    return { plan: out.plan, source: provider.name === "anthropic" ? "model" : "rules" };
  } catch {
    // Claude unavailable: the rules plan stands, and is labelled as such
    return { plan: base, source: "rules" };
  }
}

/** Job: research and propose (or regenerate) the audiences of an audience-test batch. */
export async function proposeAudiences(batchId: string, factory: AdapterFactory = defaultFactory, opts: { fresh?: boolean } = {}): Promise<{ proposals: number; source: string; issues: PlanIssue[] }> {
  const pre = await withSystem(async (tx) => {
    const b = await getFolderBatch(tx, batchId);
    if (b.purpose !== "audience_test") return null;
    if (!["awaiting_approval", "failed"].includes(b.status)) return null;
    if (!b.template_id) return null;
    const [t] = await tx<{ ad_account_meta_id: string }[]>`select ad_account_meta_id from launch_templates where id = ${b.template_id}`;
    const ctx = await accountContext(tx, b.brand_id, t.ad_account_meta_id);
    return ctx ? { brandId: b.brand_id, connectionId: ctx.connectionId } : null;
  });
  if (!pre) return { proposals: 0, source: "none", issues: [] };
  const adapter = await factory(pre.connectionId, "read");
  const data = await withSystem((tx) => gatherFacts(tx, adapter, batchId));
  const { facts, tpl, post } = data;
  const base = rulesPlan(facts, { objective: tpl.objective, conversionEvent: tpl.conversion_event, postId: post?.postId ?? null });
  const learnings = await withSystem(async (tx) => (await import("./learn")).recentLearnings(tx, pre.brandId));
  const proposed = await modelPlan(pre.brandId, batchId, facts, base, post, learnings);
  let { plan, issues } = validatePlan(proposed.plan, facts);
  let source = proposed.source;
  if (!plan) {
    // a model plan that fails validation is not retried blindly: the rules plan is used and the reasons kept
    const fallback = validatePlan(base, facts);
    issues = [...issues.map((i) => ({ ...i, message: `Claude's plan was rejected: ${i.message}` })), ...fallback.issues];
    plan = fallback.plan;
    source = "rules";
  }
  const skill = loadMediaBuyerSkill();
  const baseTargeting = buildTargeting({ countries: tpl.countries, age_min: tpl.age_min, age_max: tpl.age_max, placements: tpl.placements, special_ad_categories: ["NONE", "REVIEW_REQUIRED"].includes(facts.special_ad_category) ? [] : [facts.special_ad_category] } as LaunchPlan);

  // Meta's delivery estimate for each, only when Meta gives one (never for audiences that do not exist yet)
  const estimates = new Map<string, unknown>();
  for (const s of plan?.strategies ?? []) {
    if (s.create.length) continue;
    const { targeting } = strategyTargeting(baseTargeting, s);
    const e = await adapter.deliveryEstimate(tpl.ad_account_meta_id, targeting, tpl.optimization_goal, tpl.dataset_meta_id ? { pixel_id: tpl.dataset_meta_id, custom_event_type: tpl.custom_event_type } : null).catch(() => null);
    if (e?.ready && (e.mau !== null || e.lower !== null)) estimates.set(s.key, e);
  }

  return withSystem(async (tx) => {
    const b = await getFolderBatch(tx, batchId);
    if (!["awaiting_approval", "failed"].includes(b.status)) return { proposals: 0, source, issues };
    await tx`update media_plans set approval_state = 'superseded' where batch_id = ${batchId} and approval_state in ('draft','awaiting_approval')`;
    const [mp] = await tx<{ id: string }[]>`insert into media_plans (brand_id, batch_id, skill_version, skill_sha256, source, plan, validation, approval_state)
      values (${b.brand_id}, ${batchId}, ${skill.version}, ${skill.sha256}, ${source}, ${tx.json(jsonSafe(plan ?? proposed.plan) as never)}, ${tx.json(issues as never)}, ${plan ? "awaiting_approval" : "rejected"}) returning id`;
    await tx`update schedule_batches set plan_id = ${mp.id} where id = ${batchId}`;
    // the earlier proposals and their rows go (nothing was sent: the batch is not approved)
    // a person's choices on the earlier proposals (ticked or not, ad set name) carry over to the same strategy, unless they asked for fresh proposals
    const kept = new Map<string, { included: boolean; name: string }>();
    if (!opts.fresh) {
      for (const o of await tx<{ strategy: string; funnel: string; included: boolean; name: string; version: number }[]>`
        select strategy, funnel, included, name, version from launch_audiences where batch_id = ${batchId} and status = 'proposed' and version > 1`) kept.set(`${o.strategy}:${o.funnel}`, { included: o.included, name: o.name });
    }
    const [base0] = await tx<{ id: string; source_post_id: string | null; source_creative_id: string | null; eligibility: unknown; template_id: string | null; timezone: string; currency: string; slot_start: Date | null; slot_end: Date | null }[]>`
      select id, source_post_id, source_creative_id, eligibility, template_id, timezone, currency, slot_start, slot_end from schedule_items where batch_id = ${batchId} and source_post_id is not null order by audience_row_id nulls first, created_at limit 1`;
    const old = await tx<{ id: string }[]>`update launch_audiences set status = 'removed', included = false, updated_at = now() where batch_id = ${batchId} and status = 'proposed' returning id`;
    if (old.length) await tx`delete from schedule_items where audience_row_id = any(${old.map((o) => o.id)}) and status in ('draft','review_pending','excluded')`;
    let n = 0;
    for (const s of plan?.strategies ?? []) {
      const { targeting, controls } = strategyTargeting(baseTargeting, s);
      const resolved = [
        ...s.interest_ids.map((id) => ({ kind: "interest", id, name: facts.interests.find((i) => i.id === id)?.name ?? id, source: "Meta Targeting Search" })),
        ...s.audience_ids.map((id) => ({ kind: "audience", id, name: facts.audiences.find((a) => a.id === id)?.name ?? id, source: "This ad account" })),
        ...s.exclude_audience_ids.map((id) => ({ kind: "exclude", id, name: facts.audiences.find((a) => a.id === id)?.name ?? id, source: "This ad account" })),
      ];
      const requires = s.create.map((c) => c.kind === "lookalike"
        ? { kind: "lookalike", name: `Lookalike ${Math.round(c.ratio * 100)}% of ${facts.audiences.find((a) => a.id === c.seed_audience_id)?.name ?? c.seed_audience_id}`.slice(0, 100), origin_audience_id: c.seed_audience_id, ratio: c.ratio }
        : { kind: "website", name: `Website visitors ${c.retention_days} days`, pixel_id: facts.dataset_id, retention_days: c.retention_days, event: c.event });
      const carry = kept.get(`${s.strategy}:${s.funnel}`);
      const included = carry?.included ?? s.funnel === "prospecting";
      const [row] = await tx<{ id: string }[]>`insert into launch_audiences (brand_id, batch_id, key, strategy, funnel, included, name, targeting, targeting_before, resolved, unresolved, requires, estimate, reasoning, expansion, budget_minor, created_by, controls)
        values (${b.brand_id}, ${batchId}, ${`${s.key}_${mp.id.slice(0, 6)}`}, ${s.strategy}, ${s.funnel}, ${included}, ${carry?.name ?? s.name}, ${tx.json(targeting as never)}, ${tx.json(baseTargeting as never)},
          ${tx.json(resolved as never)}, ${tx.json(s.unresolved as never)}, ${tx.json(requires as never)}, ${tx.json((estimates.get(s.key) ?? null) as never)}, ${s.reasoning}, ${s.expansion}, ${facts.daily_budget_minor},
          ${source === "model" ? "claude:media_buyer" : "rules:media_buyer"}, ${tx.json(controls as never)}) returning id`;
      if (base0) {
        const days = facts.days;
        const [it] = await tx<{ id: string }[]>`insert into schedule_items (batch_id, brand_id, template_id, video_id, timezone, daily_budget_minor, currency, max_commitment_minor, status, status_reason, source_post_id, source_creative_id, eligibility, audience_row_id, slot_start, slot_end)
          values (${batchId}, ${b.brand_id}, ${base0.template_id}, null, ${base0.timezone}, ${facts.daily_budget_minor}, ${base0.currency}, ${facts.daily_budget_minor * BigInt(days)}, ${included ? "draft" : "excluded"},
            ${included ? "Checking the post" : s.funnel === "prospecting" ? "Left out of this test" : "Retargeting is read on its own: include it to run it in this test"}, ${base0.source_post_id}, ${base0.source_creative_id}, ${tx.json((base0.eligibility ?? null) as never)}, ${row.id}, ${base0.slot_start}, ${base0.slot_end}) returning id`;
        await refreshReadiness(tx, it.id);
      }
      n++;
    }
    // the single post row without an audience is replaced by one row per audience
    if (n && base0) await tx`delete from schedule_items where batch_id = ${batchId} and audience_row_id is null and source_post_id is not null and status in ('draft','review_pending','excluded')`;
    await bumpBatch(tx, batchId, "system:audience", "audiences proposed");
    await audit(tx, { brandId: b.brand_id, actor: "system:audience", action: "audience.proposed", target: batchId, detail: { plan: mp.id, source, skill: skill.version, proposals: n, omitted: plan?.omitted ?? [], issues: issues.length, max: plan ? formatMoney(BigInt(plan.budget.max_exposure_minor), facts.currency) : null } });
    return { proposals: n, source, issues };
  });
}

/** Job: check the batch's post live with Meta (exists, readable, eligible, link) against the saved settings. */
export async function checkReusePost(batchId: string, factory: AdapterFactory = defaultFactory): Promise<{ ok: number; blocked: number }> {
  const pre = await withSystem(async (tx) => {
    const b = await getFolderBatch(tx, batchId);
    if (!b.template_id || b.kind !== "reuse") return null;
    const [t] = await tx<{ ad_account_meta_id: string }[]>`select ad_account_meta_id from launch_templates where id = ${b.template_id}`;
    const ctx = await accountContext(tx, b.brand_id, t.ad_account_meta_id);
    return ctx ? { brandId: b.brand_id, connectionId: ctx.connectionId } : null;
  });
  if (!pre) return { ok: 0, blocked: 0 };
  const adapter = await factory(pre.connectionId, "read");
  const res = await withSystem((tx) => recheckPosts(tx, pre.brandId, batchId, adapter));
  return { ok: res.filter((r) => r.ok).length, blocked: res.filter((r) => !r.ok).length };
}
