import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { withSystem } from "@/lib/db";
import { audit } from "@/domain/audit";
import { heuristicTags } from "@/media/process";
import { getObjectBuffer } from "@/media/storage";
import {
  applyAssignments, finishPreparation, getItems, getTemplate, nextSlotAssignments, ScheduleError, startOfNextWeek, type Assignment,
} from "@/domain/schedule";
import { appNow } from "@/lib/clock";
import { CTA, ctaFor, deterministicScreening, transcriptText, type OfferRow, type VideoRow } from "./copywriter";
import { ROLES } from "./runtime/roles";
import { recordHandoff, runAgent, AgentRunError, type Trigger } from "./runtime/runner";
import { toolsFor } from "./runtime/tools";

/**
 * The four-role pipeline for a schedule batch:
 *   Creative Analyst (per video) -> Campaign Strategist (per batch) -> Policy Reviewer (per item)
 * then deterministic code validates, reserves and asks for approval. Media Buyer & Analyst runs on
 * a schedule over matured results. A failed or invalid run leaves items unlaunched and recoverable:
 * the item records why, and "Retry" re-runs the step.
 */

const ms = z.number().int().min(0);
const Evidence = z.object({ t_ms: ms, note: z.string().max(200) });

export const AnalysisSchema = z.object({
  hook: z.object({ start_ms: ms, end_ms: ms, text: z.string().max(400), visual: z.string().max(400), tag: z.string().min(2).max(40) }),
  proof: z.array(Evidence).max(8),
  cta: z.object({ t_ms: ms, text: z.string().max(300) }).nullable(),
  claims: z.array(z.object({ t_ms: ms, text: z.string().max(300), source: z.enum(["spoken", "on_screen"]), approved_claim_id: z.string().nullable() })).max(12),
  on_screen_text: z.string().max(2000),
  first3s: z.string().max(600),
  variants: z.array(z.object({
    label: z.string().min(1).max(60),
    language: z.enum(["en", "taglish"]),
    primary_text: z.string().min(1).max(2200),
    headline: z.string().min(1).max(255),
    description: z.string().max(255),
    cta_type: z.enum(CTA),
    claim_ids: z.array(z.string()).max(6),
    evidence: z.array(Evidence).min(1).max(6),
  })).min(1).max(4),
  explanation: z.string().max(600),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

export const StrategySchema = z.object({
  assignments: z.array(z.object({
    item_id: z.string().uuid(),
    variant_id: z.string().uuid(),
    slot_start: z.string(),
    role: z.enum(["control", "challenger"]),
    rationale: z.string().min(5).max(500),
    evidence_ids: z.array(z.string()).max(10),
  })).max(20),
  waiting: z.array(z.object({ item_id: z.string().uuid(), reason: z.string().max(300) })).max(20),
  conversion_event: z.string().max(80),
  rationale: z.string().max(600),
});

export const PolicySchema = z.object({
  verdict: z.enum(["pass", "block", "needs_human_review"]),
  findings: z.array(z.object({ source: z.enum(["copy", "transcript", "on_screen_text", "landing_page", "category", "video"]), severity: z.enum(["block", "review", "note"]), detail: z.string().max(400), t_ms: ms.nullable() })).max(12),
  explanation: z.string().max(600),
});

const MAX_FRAMES = 10;

async function frameBlocks(frameKeys: Array<{ t_ms: number; key: string }>): Promise<Anthropic.ContentBlockParam[]> {
  const out: Anthropic.ContentBlockParam[] = [];
  for (const f of frameKeys.slice(0, MAX_FRAMES)) {
    try {
      const buf = await getObjectBuffer(f.key);
      out.push({ type: "text", text: `Frame at ${f.t_ms} ms:` });
      out.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: buf.toString("base64") } });
    } catch {
      out.push({ type: "text", text: `Frame at ${f.t_ms} ms: unavailable` });
    }
  }
  return out;
}

/** Fixture analysis for demo/CI: derived only from the transcript and cues, labelled as a fixture run. */
function fixtureAnalysis(offer: OfferRow, video: VideoRow & { cues: Record<string, unknown> }): Analysis {
  const segs = (video.transcript as { segments?: Array<{ start_ms: number; end_ms: number; text: string }> } | null)?.segments ?? [];
  const hookSeg = segs.find((s) => s.start_ms < 3000) ?? segs[0];
  const tag = heuristicTags(transcriptText(video)).angle;
  const ctaSeg = segs.find((s) => /\b(register|mag-register|enroll|sign up|join)\b/i.test(s.text));
  const proofSeg = segs.find((s) => /\b(student|years|taon|built|ginawa)\b/i.test(s.text));
  const claim = offer.approved_claims[0];
  const hook = hookSeg?.text ?? offer.name;
  const taglish = offer.language === "taglish";
  return {
    hook: { start_ms: hookSeg?.start_ms ?? 0, end_ms: Math.min(3000, hookSeg?.end_ms ?? 3000), text: hook, visual: video.first3s_description ?? "", tag },
    proof: proofSeg ? [{ t_ms: proofSeg.start_ms, note: proofSeg.text.slice(0, 180) }] : [],
    cta: ctaSeg ? { t_ms: ctaSeg.start_ms, text: ctaSeg.text.slice(0, 200) } : null,
    claims: [],
    on_screen_text: video.on_screen_text ?? "",
    first3s: video.first3s_description ?? "",
    variants: [0, 1].map((i) => ({
      label: `${tag} · v${i + 1}`,
      language: taglish ? "taglish" as const : "en" as const,
      primary_text: [hook, claim && i === 0 ? claim.text : null, taglish ? (i === 0 ? "Panoorin hanggang dulo." : "Simulan mo na.") : i === 0 ? "Watch to the end." : "Start here."].filter(Boolean).join("\n\n"),
      headline: offer.name.slice(0, 80),
      description: "",
      cta_type: ctaFor(offer.offer_type),
      claim_ids: claim && i === 0 ? [claim.id] : [],
      evidence: [{ t_ms: hookSeg?.start_ms ?? 0, note: "opening line" }],
    })),
    explanation: "Fixture analysis (demo/CI): hook and tag from the transcript's first 3 seconds; copy uses only approved claims.",
  };
}

/** Creative Analyst: frames + timestamped transcript + cues -> analysis and screened copy variants. */
export async function analyzeVideo(videoId: string, offerId: string, opts: { trigger: Trigger; actor: string; batchId?: string | null }): Promise<{ runId: string; variantIds: string[] }> {
  const { video, offer, evidenceKinds } = await withSystem(async (tx) => {
    const [video] = await tx<(VideoRow & { frame_keys: Array<{ t_ms: number; key: string }>; cues: Record<string, unknown>; duration_ms: number | null })[]>`select * from videos where id = ${videoId}`;
    const [offer] = await tx<OfferRow[]>`select * from offers where id = ${offerId}`;
    if (!video || !offer || video.brand_id !== offer.brand_id) throw new ScheduleError("Video and offer must belong to the same brand");
    if (video.status !== "ready") throw new ScheduleError(`Video is ${video.status}; it is analysed after processing`);
    const ev = await tx<{ kind: string }[]>`select kind from evidence where offer_id = ${offerId} and approved_at is not null and (valid_until is null or valid_until > now())`;
    return { video, offer, evidenceKinds: ev.map((e) => e.kind) };
  });
  const segs = (video.transcript as { segments?: Array<{ start_ms: number; end_ms: number; text: string }> } | null)?.segments ?? [];
  const { runId, output } = await runAgent({
    role: "creative_analyst",
    brandId: offer.brand_id,
    trigger: opts.trigger,
    actor: opts.actor,
    subject: { type: "video", id: videoId },
    batchId: opts.batchId ?? null,
    task: `Analyse this video for the offer (offer_id ${offer.id}) and draft 2 copy variants in ${offer.language === "taglish" ? "Taglish" : "English"}. Call get_offer first for the approved claims.`,
    facts: { offer_id: offer.id, duration_ms: video.duration_ms, cues: video.cues, frames: video.frame_keys.map((f) => f.t_ms) },
    untrusted: {
      file_name: video.original_filename,
      transcript: segs.map((s) => `[${s.start_ms}-${s.end_ms}ms] ${s.text}`).join("\n"),
    },
    content: await frameBlocks(video.frame_keys ?? []),
    tools: toolsFor(ROLES.creative_analyst.tools),
    output: AnalysisSchema,
    maxTokens: 6_000,
    fixture: { reads: [{ name: "get_offer", input: { offer_id: offer.id } }], result: () => fixtureAnalysis(offer, video) },
  });

  const allowed = new Set(offer.approved_claims.map((c) => c.id));
  const variantIds = await withSystem(async (tx) => {
    await tx`update videos set analysis = ${tx.json(output as never)}, on_screen_text = coalesce(nullif(${output.on_screen_text}, ''), on_screen_text),
      first3s_description = coalesce(nullif(${output.first3s}, ''), first3s_description) where id = ${videoId}`;
    // earlier unlaunched drafts for this video are superseded, never deleted
    const ids: string[] = [];
    for (const v of output.variants) {
      const claimIds = v.claim_ids.filter((c) => allowed.has(c)); // unapproved claim ids are dropped
      const screening = deterministicScreening(offer, { ...video, on_screen_text: output.on_screen_text || video.on_screen_text }, { ...v, claim_ids: claimIds }, evidenceKinds);
      const [row] = await tx<{ id: string }[]>`insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids,
          internal_screening, screening, created_by, evidence, hook_tag, agent_run_id)
        values (${offer.brand_id}, ${videoId}, ${offer.id}, ${v.label}, ${v.primary_text}, ${v.headline}, ${v.description}, ${v.cta_type}, ${v.language}, ${claimIds},
          ${screening.status}, ${tx.json(screening as never)}, ${`agent:creative_analyst:${runId}`}, ${tx.json(v.evidence as never)}, ${output.hook.tag}, ${runId}) returning id`;
      ids.push(row.id);
    }
    await tx`update variants set superseded_by = ${ids[0]} where video_id = ${videoId} and id <> all(${ids}) and superseded_by is null
      and not exists (select 1 from launches l where variants.id = any(l.variant_ids))`;
    await audit(tx, { brandId: offer.brand_id, actor: `agent:creative_analyst`, action: "video.analysed", target: videoId, detail: { run_id: runId, variants: ids } });
    return ids;
  });
  return { runId, variantIds };
}

/** Policy Reviewer for one item. Deterministic screening always applies; the model can only escalate. */
export async function reviewItemPolicy(itemId: string, opts: { trigger: Trigger; actor: string; parentRunId?: string }): Promise<{ verdict: "pass" | "block" | "needs_human_review"; runId: string }> {
  const it = await withSystem(async (tx) => (await tx<{ id: string; brand_id: string; batch_id: string; variant_id: string; status: string; version: number }[]>`select * from schedule_items where id = ${itemId}`)[0]);
  const det = await withSystem(async (tx) => (await tx<{ internal_screening: string; screening: { findings?: Array<{ detail: string; severity: string }> } }[]>`select internal_screening, screening from variants where id = ${it.variant_id}`)[0]);
  const fixtureVerdict: "pass" | "block" | "needs_human_review" = det.internal_screening === "failed" ? "block" : det.internal_screening === "needs_review" ? "needs_human_review" : "pass";
  const { runId, output } = await runAgent({
    role: "policy_reviewer",
    brandId: it.brand_id,
    trigger: opts.trigger,
    actor: opts.actor,
    subject: { type: "schedule_item", id: itemId },
    batchId: it.batch_id,
    parentRunId: opts.parentRunId ?? null,
    task: `Review scheduled item ${itemId} before it can be scheduled. Call get_item_materials. Internal screening said: ${det.internal_screening}.`,
    facts: { deterministic_findings: det.screening.findings ?? [] },
    tools: toolsFor(ROLES.policy_reviewer.tools),
    output: PolicySchema,
    maxTokens: 3_000,
    fixture: {
      reads: [{ name: "get_item_materials", input: { item_id: itemId } }],
      result: () => ({ verdict: fixtureVerdict, findings: (det.screening.findings ?? []).slice(0, 5).map((f) => ({ source: "copy" as const, severity: f.severity === "block" ? "block" as const : "review" as const, detail: f.detail.slice(0, 300), t_ms: null })), explanation: `Fixture review mirrors internal screening (${det.internal_screening}).` }),
    },
  });
  // the model can never downgrade a deterministic block
  const verdict = fixtureVerdict === "block" ? "block" : output.verdict === "pass" && fixtureVerdict === "needs_human_review" ? "needs_human_review" : output.verdict;
  await withSystem(async (tx) => {
    const [cur] = await tx<{ status: string; version: number; brand_id: string }[]>`select status, version, brand_id from schedule_items where id = ${itemId}`;
    const reason = `Policy review: ${verdict}. ${output.explanation}`.slice(0, 600);
    if (verdict === "block") {
      await tx`update schedule_items set status = 'held', status_reason = ${reason}, updated_at = now() where id = ${itemId}`;
      await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, evidence, actor) values (${itemId}, ${cur.brand_id}, ${cur.status}, 'held', ${cur.version}, ${reason}, ${tx.json(output.findings as never)}, 'agent:policy_reviewer')`;
    } else {
      await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, evidence, actor) values (${itemId}, ${cur.brand_id}, ${cur.status}, ${cur.status}, ${cur.version}, ${reason}, ${tx.json(output.findings as never)}, 'agent:policy_reviewer')`;
    }
  });
  return { verdict, runId };
}

/**
 * Job: prepare a batch. Analyse unanalysed videos, ask the strategist for assignments, validate
 * them deterministically, review policy per assigned item, then ask for approval (or apply a
 * matching standing authorization).
 */
export async function prepareBatch(batchId: string, when: string = "next"): Promise<{ status: string; runs: string[] }> {
  const runs: string[] = [];
  const { batch, items, t } = await withSystem(async (tx) => {
    const [batch] = await tx<{ id: string; brand_id: string; template_id: string; requested_by: string; source: string; status: string }[]>`select * from schedule_batches where id = ${batchId}`;
    const items = await getItems(tx, batchId);
    const t = await getTemplate(tx, batch.template_id);
    return { batch, items, t };
  });
  if (batch.status !== "preparing" && batch.status !== "awaiting_approval") return { status: batch.status, runs };
  const trigger: Trigger = batch.source === "mcp" ? "mcp" : batch.source === "drive" ? "drive" : batch.source === "agent" ? "system" : "dashboard";

  // 1. Creative Analyst per video that has no current analysis
  for (const it of items.filter((i) => i.status === "draft")) {
    const [v] = await withSystem((tx) => tx<{ status: string; analysis: unknown }[]>`select status, analysis from videos where id = ${it.video_id}`);
    if (v.status === "processing" || v.status === "uploaded" || v.status === "awaiting_upload") throw new ScheduleError("A video is still processing; the batch is prepared when it is ready");
    if (v.status !== "ready") {
      await withSystem((tx) => tx`update schedule_items set status = 'held', status_reason = ${`Video is ${v.status}; unsupported or failed media cannot be scheduled`} where id = ${it.id}`);
      continue;
    }
    if (!v.analysis) {
      try {
        const r = await analyzeVideo(it.video_id, t.offer_id, { trigger, actor: batch.requested_by, batchId });
        runs.push(r.runId);
      } catch (err) {
        if (err instanceof AgentRunError) {
          await withSystem((tx) => tx`update schedule_items set status = 'held', status_reason = ${`Creative Analyst did not finish: ${err.message}. Nothing was launched; retry from the batch.`} where id = ${it.id}`);
          continue;
        }
        throw err;
      }
    }
  }

  // 2. Campaign Strategist (or an exact slot asked for by a person)
  let assignments: Assignment[];
  const pending = (await withSystem((tx) => getItems(tx, batchId))).filter((i) => i.status === "draft");
  if (pending.length === 0) {
    const r = await withSystem((tx) => finishPreparation(tx, batchId, batch.requested_by));
    return { status: r.status, runs };
  }
  const tNow = await withSystem((tx) => appNow(tx));
  const notBefore = when === "next_week" ? startOfNextWeek(tNow, t.timezone) : null;
  if (when !== "next" && when !== "next_week") {
    assignments = (await withSystem((tx) => nextSlotAssignments(tx, batchId))).map((a) => ({ ...a, slot_start: new Date(when).toISOString(), rationale: "Exact slot requested by a person" }));
  } else {
    const fallback = await withSystem((tx) => nextSlotAssignments(tx, batchId, notBefore));
    try {
      const { runId, output } = await runAgent({
        role: "campaign_strategist",
        brandId: batch.brand_id,
        trigger,
        actor: batch.requested_by,
        subject: { type: "schedule_batch", id: batchId },
        batchId,
        task: `Assign the creatives of batch ${batchId} to open test slots of launch template ${t.id}. Use list_ready_creatives and list_eligible_slots. One creative per assignment; leave the rest waiting for capacity. Choose one control (the strongest evidence) and challengers.${notBefore ? ` The owner asked for next week's slots: use only slots starting at or after ${notBefore.toISOString()}.` : ""}`,
        facts: { template: { id: t.id, max_simultaneous_tests: t.max_simultaneous_tests, duration_hours: t.duration_hours, conversion_event: t.conversion_event, ad_account: t.ad_account_meta_id, page: t.page_meta_id, timezone: t.timezone, daily_budget_minor: t.test_daily_budget_minor.toString(), currency: t.currency } },
        tools: toolsFor(ROLES.campaign_strategist.tools),
        output: StrategySchema,
        maxTokens: 4_000,
        fixture: {
          reads: [{ name: "list_ready_creatives", input: { batch_id: batchId } }, { name: "list_eligible_slots", input: { template_id: t.id } }],
          result: () => ({ assignments: fallback, waiting: [], conversion_event: t.conversion_event, rationale: "Fixture strategy (demo/CI): earliest open slots in upload order; the first is the control." }),
        },
      });
      runs.push(runId);
      assignments = notBefore ? output.assignments.filter((a) => new Date(a.slot_start) >= notBefore) : output.assignments;
      await withSystem((tx) => recordHandoff(tx, batch.brand_id, runId, "policy_reviewer", { assignments: assignments.map((a) => a.item_id) }));
    } catch (err) {
      if (!(err instanceof AgentRunError)) throw err;
      await withSystem(async (tx) => {
        await tx`update schedule_items set status_reason = ${`Campaign Strategist did not finish: ${err.message}. Nothing was launched; retry from the batch.`} where batch_id = ${batchId} and status = 'draft'`;
        await tx`update schedule_batches set status = 'failed', updated_at = now() where id = ${batchId}`;
      });
      return { status: "failed", runs };
    }
  }
  await withSystem((tx) => applyAssignments(tx, batchId, assignments, "agent:campaign_strategist"));

  // 3. Policy Reviewer per assigned item
  for (const it of (await withSystem((tx) => getItems(tx, batchId))).filter((i) => i.status === "review_pending")) {
    try {
      const r = await reviewItemPolicy(it.id, { trigger, actor: batch.requested_by });
      runs.push(r.runId);
    } catch (err) {
      if (!(err instanceof AgentRunError)) throw err;
      await withSystem((tx) => tx`update schedule_items set status = 'held', status_reason = ${`Policy Reviewer did not finish: ${err.message}. Held for a person.`} where id = ${it.id}`);
    }
  }
  const r = await withSystem((tx) => finishPreparation(tx, batchId, batch.requested_by));
  return { status: r.status, runs };
}

export const BriefSchema = z.object({ notes: z.array(z.string().max(300)).max(10), explanation: z.string().max(600) });

/** Media Buyer & Analyst: matured results -> requests through tools and the next filming brief. */
export async function runMediaBuyerReview(brandId: string, trigger: Trigger = "scheduler"): Promise<{ runId: string }> {
  const { runId } = await runAgent({
    role: "media_buyer",
    brandId,
    trigger,
    actor: "system:media_buyer",
    task: "Review matured results of scheduled tests. Compare hooks within the same original footage and matching windows. Request actions only where the evidence supports them. If one variable clearly mattered, write one creative brief for the next video.",
    tools: toolsFor(ROLES.media_buyer.tools),
    output: BriefSchema,
    maxTokens: 4_000,
    fixture: {
      reads: [{ name: "get_matured_results", input: {} }, { name: "get_schedule_status", input: {} }],
      result: (reads) => {
        const items = ((reads.get_matured_results as { items?: Array<{ hook_tag: string | null }> })?.items ?? []);
        return { notes: items.length ? [`${items.length} matured test(s) reviewed`] : ["No matured tests yet; nothing requested"], explanation: "Fixture review (demo/CI): no actions requested." };
      },
    },
  });
  return { runId };
}

// ---------------------------------------------------------------------------- regenerate one headline

const HeadlineSchema = z.object({ headline: z.string().min(3).max(40), rationale: z.string().max(400) });

/**
 * Madgicx-style single edit: ask the Creative Analyst for one new headline for one scheduled item,
 * keep everything else, screen it again, and amend the item (which invalidates its approval).
 */
export async function regenerateHeadline(itemId: string, actor: { id: string; role: string }, hint: string): Promise<{ variantId: string; headline: string }> {
  const ctx = await withSystem(async (tx) => {
    const [it] = await tx<{ id: string; brand_id: string; video_id: string; variant_id: string | null; batch_id: string; status: string }[]>`select id, brand_id, video_id, variant_id, batch_id, status from schedule_items where id = ${itemId}`;
    if (!it?.variant_id) throw new AgentRunError("", "This item has no copy yet", "tool");
    const [v] = await tx<{ id: string; offer_id: string; label: string; primary_text: string; headline: string; description: string; cta_type: string; language: string; claim_ids: string[]; evidence: unknown; hook_tag: string | null }[]>`select * from variants where id = ${it.variant_id}`;
    const [video] = await tx<VideoRow[]>`select * from videos where id = ${it.video_id}`;
    const [offer] = await tx<OfferRow[]>`select * from offers where id = ${v.offer_id}`;
    const ev = await tx<{ kind: string }[]>`select kind from evidence where offer_id = ${offer.id} and approved_at is not null and (valid_until is null or valid_until > now())`;
    return { it, v, video, offer, evidenceKinds: ev.map((e) => e.kind) };
  });
  const { it, v, video, offer } = ctx;
  const { runId, output } = await runAgent({
    role: "creative_analyst",
    brandId: it.brand_id,
    trigger: "dashboard",
    actor: `user:${actor.id}`,
    subject: { type: "schedule_item", id: itemId },
    batchId: it.batch_id,
    task: `Write ONE alternative headline (max 40 characters, ${v.language === "taglish" ? "Taglish" : "English"}) for this ad. Keep the same promise and approved claims; do not add new claims.`,
    facts: { current_headline: v.headline, hook_tag: v.hook_tag, claim_ids: v.claim_ids },
    untrusted: { primary_text: v.primary_text, owner_hint: hint.slice(0, 300) },
    tools: toolsFor(["get_offer", "get_brand_rules", "submit_result"]),
    output: HeadlineSchema,
    maxTokens: 1_500,
    fixture: { reads: [{ name: "get_offer", input: { offer_id: offer.id } }], result: () => ({ headline: `${v.headline.replace(/\s*\(v\d+\)$/, "").slice(0, 34)} (v2)`, rationale: "Simulated alternative for demo mode." }) },
  });
  const screening = deterministicScreening(offer, video, { ...v, headline: output.headline }, ctx.evidenceKinds);
  const variantId = await withSystem(async (tx) => {
    const [row] = await tx<{ id: string }[]>`insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids,
        internal_screening, screening, created_by, evidence, hook_tag, agent_run_id)
      values (${it.brand_id}, ${it.video_id}, ${offer.id}, ${`${v.label} · new headline`}, ${v.primary_text}, ${output.headline}, ${v.description}, ${v.cta_type}, ${v.language}, ${v.claim_ids},
        ${screening.status}, ${tx.json(screening as never)}, ${`agent:creative_analyst:${runId}`}, ${tx.json((v.evidence ?? []) as never)}, ${v.hook_tag}, ${runId}) returning id`;
    await tx`update variants set superseded_by = ${row.id} where id = ${v.id} and not exists (select 1 from launches l where variants.id = any(l.variant_ids))`;
    const { amendItem } = await import("@/domain/schedule");
    await amendItem(tx, itemId, { variantId: row.id }, actor);
    await audit(tx, { brandId: it.brand_id, actor: `user:${actor.id}`, action: "schedule.headline_regenerated", target: itemId, detail: { old: v.headline, new: output.headline, run_id: runId } });
    return row.id;
  });
  return { variantId, headline: output.headline };
}
