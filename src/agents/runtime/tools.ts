import { z } from "zod";
import { jsonSafe } from "@/lib/json";
import { audit } from "@/domain/audit";
import { createProposal } from "@/domain/proposals";
import { authorize, effectivePolicy } from "@/domain/policy";
import { enqueueExecution } from "@/domain/workflow";
import { listSlotsForTemplate } from "@/domain/schedule";
import { defineTool, type ToolDef } from "./runner";

/**
 * Tools the roles may call. Every tool runs inside a brand-scoped transaction (row-level security),
 * returns aggregates only (no customer-level data) and never touches Meta. The request_* tools
 * create proposals; deterministic code checks and executes them, or refuses with a reason.
 */

const uuid = z.string().uuid();

export const getOffer = defineTool({
  name: "get_offer",
  description: "The offer: name, description, type, language, markets, approved claims (with ids), forbidden phrases, special ad category and approved landing URLs.",
  input: z.object({ offer_id: uuid }),
  async run({ tx }, i) {
    const [o] = await tx`select id, name, description, offer_type, language, markets, approved_claims, forbidden_phrases, special_ad_category, approved_urls from offers where id = ${i.offer_id}`;
    if (!o) throw new Error("Offer not found for this brand");
    return o;
  },
});

export const getBrandRules = defineTool({
  name: "get_brand_rules",
  description: "Brand-level rules: language, outcome preset, primary event, automation mode, target cost, attribution maturity window and whether tracking is healthy.",
  input: z.object({}),
  async run({ tx, brandId }) {
    const [b] = await tx`select name, language, outcome_preset, primary_event from brands where id = ${brandId}`;
    const policy = await effectivePolicy(tx, brandId);
    const tracking = await tx`select signal, status, detail from tracking_health where brand_id = ${brandId}`;
    return {
      brand: b,
      mode: policy.mode,
      target_cost_minor: policy.brand?.target_cost_minor?.toString() ?? null,
      currency: policy.brand?.currency ?? null,
      attribution_maturity_hours: policy.brand?.attribution_maturity_hours ?? 72,
      tracking,
    };
  },
});

export const listEligibleSlots = defineTool({
  name: "list_eligible_slots",
  description: "Upcoming test slots for a launch template with their status (open, full, too_soon, ambiguous) and free capacity. Use only slots with status open.",
  input: z.object({ template_id: uuid, days: z.number().int().min(1).max(28).optional() }),
  async run({ tx }, i) {
    const slots = await listSlotsForTemplate(tx, i.template_id, i.days ?? 14);
    return slots.map((s) => ({ slot_start: s.start.toISOString(), slot_end: s.end.toISOString(), local: s.localLabel, status: s.status, free_capacity: s.freeCapacity, reason: s.reason }));
  },
});

export const listReadyCreatives = defineTool({
  name: "list_ready_creatives",
  description: "Creatives in a schedule batch: each video's analysis summary (hook, hook tag, proof, CTA) and its copy variants that passed internal screening.",
  input: z.object({ batch_id: uuid }),
  async run({ tx }, i) {
    const items = await tx<{ id: string; video_id: string; original_filename: string; analysis: Record<string, unknown> | null; status: string }[]>`
      select si.id, si.video_id, v.original_filename, v.analysis, si.status from schedule_items si join videos v on v.id = si.video_id where si.batch_id = ${i.batch_id} order by si.created_at`;
    const out = [];
    for (const it of items) {
      const variants = await tx`select id, label, headline, hook_tag, internal_screening from variants where video_id = ${it.video_id} and superseded_by is null and internal_screening in ('passed','needs_review') order by created_at desc limit 4`;
      const a = it.analysis ?? {};
      out.push({ item_id: it.id, video_id: it.video_id, file: it.original_filename, status: it.status, hook: a.hook ?? null, proof: a.proof ?? [], cta: a.cta ?? null, variants });
    }
    return out;
  },
});

export const getHistory = defineTool({
  name: "get_history",
  description: "Aggregated past results per ad for this brand over the last N days: spend, impressions, 3-second plays, link clicks and the primary result count, with an evidence_id to cite. No customer-level data.",
  input: z.object({ days: z.number().int().min(7).max(120).optional() }),
  async run({ tx, brandId }, i) {
    const days = i.days ?? 30;
    const rows = await tx<{ object_meta_id: string; spend: bigint; impressions: bigint; plays: bigint; clicks: bigint; regs: bigint; purchases: bigint; since: string; until: string; currency: string }[]>`
      select object_meta_id, sum(spend_minor)::bigint as spend, sum(impressions)::bigint as impressions, sum(video_3s_plays)::bigint as plays, sum(link_clicks)::bigint as clicks,
        sum(coalesce((actions->>'complete_registration')::bigint, 0))::bigint as regs, sum(coalesce((actions->>'purchase')::bigint, 0))::bigint as purchases,
        min(date)::text as since, max(date)::text as until, min(currency) as currency
      from insights_daily where brand_id = ${brandId} and level = 'ad' and date >= current_date - ${days}::int group by object_meta_id order by sum(spend_minor) desc limit 40`;
    const names = await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and level = 'ad'`;
    return rows.map((r) => ({ evidence_id: `ins:${r.object_meta_id}:${r.since}..${r.until}`, ad: names.find((n) => n.meta_id === r.object_meta_id)?.name ?? r.object_meta_id, ...(jsonSafe(r) as object) }));
  },
});

export const getItemMaterials = defineTool({
  name: "get_item_materials",
  description: "Everything a policy review needs for one scheduled item: ad copy, transcript, on-screen text, opening description, landing URL, offer category and the internal screening findings.",
  input: z.object({ item_id: uuid }),
  async run({ tx }, i) {
    const [it] = await tx<{ variant_id: string | null; video_id: string; template_id: string }[]>`select variant_id, video_id, template_id from schedule_items where id = ${i.item_id}`;
    if (!it) throw new Error("Item not found for this brand");
    const [v] = await tx`select primary_text, headline, description, cta_type, claim_ids, screening from variants where id = ${it.variant_id}`;
    const [vid] = await tx<{ transcript: { segments?: Array<{ start_ms: number; text: string }> } | null; on_screen_text: string | null; first3s_description: string | null }[]>`select transcript, on_screen_text, first3s_description from videos where id = ${it.video_id}`;
    const [t] = await tx`select t.destination_url, o.special_ad_category, o.markets from launch_templates t join offers o on o.id = t.offer_id where t.id = ${it.template_id}`;
    return {
      copy: v ?? null,
      // returned as data; the runner shows tool results to the model, which treats them as untrusted
      transcript: (vid?.transcript?.segments ?? []).map((s) => `[${s.start_ms}ms] ${s.text}`).join("\n").slice(0, 8000),
      on_screen_text: vid?.on_screen_text ?? null,
      opening: vid?.first3s_description ?? null,
      landing_url: t?.destination_url ?? null,
      special_ad_category: t?.special_ad_category ?? null,
      markets: t?.markets ?? [],
    };
  },
});

export const getMaturedResults = defineTool({
  name: "get_matured_results",
  description: "Results of scheduled tests whose windows ended at least the attribution maturity window ago, per item: spend, 3-second plays, completions, link clicks and the primary result, with evidence ids.",
  input: z.object({}),
  async run({ tx, brandId }) {
    const policy = await effectivePolicy(tx, brandId);
    const maturityH = policy.brand?.attribution_maturity_hours ?? 72;
    const items = await tx<{ id: string; ad_meta_id: string | null; status: string; slot_start: Date; slot_end: Date; variant_id: string | null; hook_tag: string | null; video_id: string }[]>`
      select si.id, si.ad_meta_id, si.status, si.slot_start, si.slot_end, si.variant_id, va.hook_tag, si.video_id from schedule_items si left join variants va on va.id = si.variant_id
      where si.brand_id = ${brandId} and si.ad_meta_id is not null and si.slot_end <= now() - (${maturityH}::int * interval '1 hour')`;
    const out = [];
    for (const it of items) {
      const [m] = await tx<{ spend: bigint | null; plays: bigint | null; p100: bigint | null; imps: bigint | null; clicks: bigint | null; regs: bigint | null }[]>`
        select sum(spend_minor)::bigint as spend, sum(video_3s_plays)::bigint as plays, sum(video_p100)::bigint as p100, sum(impressions)::bigint as imps, sum(link_clicks)::bigint as clicks,
          sum(coalesce((actions->>'complete_registration')::bigint, 0))::bigint as regs
        from insights_daily where brand_id = ${brandId} and level = 'ad' and object_meta_id = ${it.ad_meta_id}`;
      const [paid] = await tx<{ n: bigint }[]>`select count(*)::bigint as n from crm_events where brand_id = ${brandId} and ad_meta_id = ${it.ad_meta_id} and event_type = 'paid_enrollment'`;
      out.push({ evidence_id: `item:${it.id}`, item_id: it.id, video_id: it.video_id, hook_tag: it.hook_tag, status: it.status, ...(jsonSafe(m) as object), paid_enrollments: Number(paid.n) });
    }
    return { maturity_hours: maturityH, items: out };
  },
});

export const getScheduleStatus = defineTool({
  name: "get_schedule_status",
  description: "Current scheduled tests and their delivery states (queued, meta_scheduled, eligible, delivering, completed, missed, held).",
  input: z.object({}),
  async run({ tx, brandId }) {
    return tx`select id as item_id, status, status_reason, slot_start, slot_end, daily_budget_minor::text, currency, adset_meta_id from schedule_items where brand_id = ${brandId} order by slot_start nulls last limit 50`;
  },
});

export const requestScheduleAction = defineTool({
  name: "request_schedule_action",
  description: "Ask to cancel or hold a scheduled test. Creates a proposal; owner limits decide whether it runs or waits for a person.",
  input: z.object({ item_id: uuid, action: z.enum(["cancel", "hold"]), reason: z.string().min(5).max(400) }),
  async run({ tx, brandId, actor }, i) {
    const [it] = await tx<{ id: string; status: string; adset_meta_id: string | null; currency: string; version: number }[]>`select id, status, adset_meta_id, currency, version from schedule_items where id = ${i.item_id}`;
    if (!it) return { accepted: false, reason: "Item not found for this brand" };
    if (["completed", "cancelled", "failed", "excluded"].includes(it.status)) return { accepted: false, reason: `Item is already ${it.status}` };
    const { proposal } = await createProposal(tx, {
      brandId, action: "cancel_schedule", params: { schedule_item_id: it.id, schedule_version: it.version, mode: i.action }, rationale: i.reason,
      evidence: {}, dataWindow: {}, spendAtRiskMinor: 0n, currency: it.currency, ruleRef: "agent.media_buyer.schedule_action", proposedBy: "agent:media_buyer",
    });
    await audit(tx, { brandId, actor, action: "agent.requested_schedule_action", target: it.id, proposalId: proposal.id, detail: { action: i.action } });
    return { accepted: true, proposal_id: proposal.id, next: "A person reviews this on the Decisions screen unless Autopilot allows it." };
  },
});

export const requestBudgetChange = defineTool({
  name: "request_budget_change",
  description: "Ask to change a managed ad set's daily budget. Refused while tracking for the judged event is down, during cooldown, or above the owner's per-change limit.",
  input: z.object({ adset_meta_id: z.string().min(3), new_daily_budget_minor: z.number().int().positive(), reason: z.string().min(5).max(400) }),
  async run({ tx, brandId }, i) {
    const [o] = await tx<{ daily_budget_minor: bigint | null; ad_account_meta_id: string; management: string }[]>`select daily_budget_minor, ad_account_meta_id, management from meta_objects where meta_id = ${i.adset_meta_id} and level = 'adset'`;
    if (!o) return { accepted: false, reason: "Ad set not found for this brand" };
    if (o.management !== "managed") return { accepted: false, reason: "Ad set is monitor-only" };
    const next = BigInt(i.new_daily_budget_minor);
    if (next > (o.daily_budget_minor ?? 0n)) {
      const down = await tx<{ signal: string }[]>`select signal from tracking_health where brand_id = ${brandId} and status in ('down','degraded')`;
      if (down.length) return { accepted: false, reason: `Increases are blocked while tracking is ${down.map((d) => d.signal).join(", ")} down or degraded` };
    }
    const [acct] = await tx<{ currency: string | null }[]>`select currency from meta_assets where kind = 'ad_account' and meta_id = ${o.ad_account_meta_id} limit 1`;
    const { proposal, created } = await createProposal(tx, {
      brandId, action: "change_budget", targetLevel: "adset", targetMetaId: i.adset_meta_id, adAccountId: o.ad_account_meta_id,
      params: { new_daily_budget_minor: next.toString(), previous_daily_budget_minor: o.daily_budget_minor?.toString() ?? null }, rationale: i.reason,
      evidence: {}, dataWindow: {}, spendAtRiskMinor: next > (o.daily_budget_minor ?? 0n) ? next - (o.daily_budget_minor ?? 0n) : 0n, currency: acct?.currency ?? null,
      ruleRef: "agent.media_buyer.budget_request", proposedBy: "agent:media_buyer",
    });
    let queued = false;
    if (created) {
      const policy = await effectivePolicy(tx, brandId, o.ad_account_meta_id);
      if (authorize(policy, "change_budget", { kind: "agent", id: "media_buyer" }, false).decision === "execute") {
        await enqueueExecution(tx, proposal, { kind: "agent", id: "media_buyer" });
        queued = true;
      }
    }
    return { accepted: true, proposal_id: proposal.id, queued, next: queued ? "Queued: limits are re-checked right before Meta is called." : "Waiting for a person on the Decisions screen." };
  },
});

export const writeCreativeBrief = defineTool({
  name: "write_creative_brief",
  description: "Save the next filming brief: title, the suggested opening line, the one variable to change, the control to compare against, and the evidence behind it.",
  input: z.object({
    title: z.string().min(3).max(120),
    opening_line: z.string().min(3).max(300),
    variable_to_change: z.string().min(3).max(200),
    body: z.string().min(10).max(2000),
    control_variant_id: uuid.nullable(),
    source_video_id: uuid.nullable(),
    evidence: z.array(z.object({ evidence_id: z.string(), note: z.string().max(300) })).min(1).max(10),
  }),
  async run({ tx, brandId, runId }, i) {
    const [row] = await tx<{ id: string }[]>`insert into creative_briefs (brand_id, agent_run_id, source_video_id, control_variant_id, title, opening_line, variable_to_change, body, evidence)
      values (${brandId}, ${runId}, ${i.source_video_id}, ${i.control_variant_id}, ${i.title}, ${i.opening_line}, ${i.variable_to_change}, ${i.body}, ${tx.json(i.evidence as never)}) returning id`;
    return { saved: true, brief_id: row.id };
  },
});

export const TOOLS: Record<string, ToolDef> = Object.fromEntries(
  [getOffer, getBrandRules, listEligibleSlots, listReadyCreatives, getHistory, getItemMaterials, getMaturedResults, getScheduleStatus, requestScheduleAction, requestBudgetChange, writeCreativeBrief].map((t) => [t.name, t]),
);

export function toolsFor(names: readonly string[]): ToolDef[] {
  return names.filter((n) => n !== "submit_result").map((n) => {
    const t = TOOLS[n];
    if (!t) throw new Error(`Unknown tool ${n}`);
    return t;
  });
}
