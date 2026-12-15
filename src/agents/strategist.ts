import { z } from "zod";
import type { Db } from "@/lib/db";
import { hashObject } from "@/lib/crypto";
import { audit } from "@/domain/audit";
import { effectivePolicy } from "@/domain/policy";
import { presetDef, type Preset } from "@/domain/measurement";
import type { LaunchPlan } from "@/domain/launch";
import { urlTagsFor } from "@/domain/url-tags";
import { agentProvider } from "./llm";

/**
 * Strategist: turns approved variants into a complete launch plan and experiment definition.
 * It fills a field only from something a person set (offer defaults, brand default account,
 * policy allocation, or the wizard input). Anything else stays empty and becomes the launch's
 * single "missing input" request. Page, destination, budget and conversion event are never guessed.
 */

export interface StrategistInput {
  brandId: string;
  offerId: string;
  variantIds: string[];
  adAccountId?: string | null;
  pageId?: string | null;
  igId?: string | null;
  destinationUrl?: string | null;
  dailyBudgetMinor?: bigint | null;
  countries?: string[] | null;
  durationDays?: number;
  /** A person-edited campaign name from the New campaign draft. Blank keeps the generated name. */
  campaignName?: string | null;
  createdBy: string;
}

const HypothesisSchema = z.object({ hypothesis: z.string().min(10).max(400), primary_variable: z.string().min(2).max(60) });

export async function proposeLaunch(db: Db, i: StrategistInput): Promise<{ launchId: string; experimentId: string | null }> {
  const [brand] = await db<{ id: string; outcome_preset: Preset | null; primary_event: string | null }[]>`select id, outcome_preset, primary_event from brands where id = ${i.brandId}`;
  const [offer] = await db<{
    id: string;
    name: string;
    approved_urls: string[];
    markets: string[];
    special_ad_category: string;
    default_page_meta_id: string | null;
    default_ig_meta_id: string | null;
    conversion_event: string | null;
    dataset_meta_id: string | null;
    currency: string | null;
  }[]>`select * from offers where id = ${i.offerId} and brand_id = ${i.brandId}`;
  if (!brand || !offer) throw new Error("Offer not found for this brand");
  const variants = await db<{ id: string; label: string; video_id: string }[]>`select id, label, video_id from variants where id = any(${i.variantIds}) and brand_id = ${i.brandId}`;
  if (variants.length !== i.variantIds.length) throw new Error("Every variant must belong to this brand");

  // ad account: explicit, else the brand's default grant, else the only mapped account
  let adAccountId = i.adAccountId ?? null;
  if (!adAccountId) {
    const accts = await db<{ meta_id: string; is_default: boolean }[]>`select meta_id, is_default from asset_grants where brand_id = ${i.brandId} and kind = 'ad_account'`;
    adAccountId = accts.find((a) => a.is_default)?.meta_id ?? (accts.length === 1 ? accts[0].meta_id : null);
  }
  const [acct] = adAccountId ? await db<{ currency: string | null }[]>`select currency from meta_assets where kind = 'ad_account' and meta_id = ${adAccountId} limit 1` : [];
  const policy = await effectivePolicy(db, i.brandId, adAccountId);

  const preset = presetDef(brand.outcome_preset ?? "ecommerce");
  const isLeadForm = preset.optimizationGoal === "LEAD_GENERATION";
  const destination = i.destinationUrl ?? (offer.approved_urls.length === 1 ? offer.approved_urls[0] : null);
  const budget = i.dailyBudgetMinor ?? policy.brand?.experiment_allocation_minor ?? null;
  const countries = i.countries?.length ? i.countries : offer.markets;
  const sac = offer.special_ad_category;

  const facts = { offer: offer.name, preset: preset.label, primary_metric: preset.primary.costLabel, variants: variants.map((v) => v.label) };
  const h = await agentProvider().run(
    {
      role: "strategist",
      brandId: i.brandId,
      actor: i.createdBy,
      system: "You write one falsifiable test hypothesis for a Meta ad experiment. One variable only. Do not mention budgets or targeting.",
      task: "Write the hypothesis and name the single variable being tested.",
      facts,
      schema: HypothesisSchema,
      maxTokens: 2_000,
    },
    () => ({
      hypothesis:
        variants.length > 1
          ? `The opening hook changes ${preset.primary.costLabel.toLowerCase()} for "${offer.name}": ${variants.map((v) => v.label).join(" vs ")}.`
          : `"${variants[0]?.label}" can reach the target ${preset.primary.costLabel.toLowerCase()} for "${offer.name}".`,
      primary_variable: variants.length > 1 ? "hook (opening 3 seconds)" : "baseline",
    }),
  );

  const plan: LaunchPlan = {
    objective: preset.objective,
    optimization_goal: preset.optimizationGoal,
    custom_event_type: preset.metaOptimizationEvent,
    countries,
    age_min: 18,
    age_max: 65,
    placements: "advantage",
    special_ad_categories: sac === "NONE" || sac === "REVIEW_REQUIRED" ? [] : [sac],
    campaign_name: i.campaignName?.trim() ? i.campaignName.trim().slice(0, 200) : `${offer.name} · ${h.primary_variable} test`,
    adset_name_prefix: offer.name.slice(0, 40),
    url_tags: (await urlTagsFor(db, i.brandId, destination)).tags,
    hypothesis: h.hypothesis,
  };

  const key = `launch:${i.brandId}:${hashObject({ offer: i.offerId, variants: [...i.variantIds].sort(), account: adAccountId, budget: budget?.toString() ?? null, dest: destination })}`;
  const currency = acct?.currency ?? null;
  const duration = i.durationDays ?? 7;

  let experimentId: string | null = null;
  if (variants.length > 1 && budget && currency) {
    const [e] = await db<{ id: string }[]>`insert into experiments (brand_id, offer_id, name, hypothesis, primary_variable, success_metric, control_variant_id, variant_ids,
        budget_minor, currency, duration_days, min_spend_minor, min_conversions, stop_rule, method, allocation_bias_note)
      values (${i.brandId}, ${offer.id}, ${plan.campaign_name}, ${h.hypothesis}, ${h.primary_variable}, ${`cost_per_${preset.primary.event}`}, ${variants[0].id}, ${variants.map((v) => v.id)},
        ${budget * BigInt(duration)}, ${currency}, ${duration},
        ${policy.brand?.min_spend_minor ?? budget}, ${policy.brand?.min_conversions ?? 10},
        ${`Decide only at the end of ${duration} days and after ${policy.brand?.attribution_maturity_hours ?? 72}h attribution maturity. No mid-test edits. A variant wins only if P(best) >= 0.95 on ${preset.primary.costLabel.toLowerCase()}; otherwise the result is inconclusive.`},
        'directional',
        'Each variant runs in its own ad set with an equal daily budget (ABO). Meta still optimises delivery inside each ad set and audiences can overlap, so this is a directional comparison, not a randomised split test.')
      returning id`;
    experimentId = e.id;
  }

  const [l] = await db<{ id: string }[]>`insert into launches (brand_id, experiment_id, offer_id, ad_account_meta_id, page_meta_id, ig_meta_id, dataset_meta_id, conversion_event,
      destination_url, daily_budget_minor, currency, plan, variant_ids, status, idempotency_key, created_by)
    values (${i.brandId}, ${experimentId}, ${offer.id}, ${adAccountId}, ${i.pageId ?? offer.default_page_meta_id}, ${i.igId ?? offer.default_ig_meta_id},
      ${isLeadForm ? null : offer.dataset_meta_id}, ${offer.conversion_event}, ${destination}, ${budget}, ${currency}, ${db.json(plan as never)}, ${variants.map((v) => v.id)},
      'draft', ${key}, ${i.createdBy})
    on conflict (idempotency_key) do update set updated_at = now()
    returning id`;
  await audit(db, { brandId: i.brandId, actor: i.createdBy, action: "launch.planned", target: l.id, detail: { experiment_id: experimentId, plan, provider: agentProvider().name } });
  return { launchId: l.id, experimentId };
}
