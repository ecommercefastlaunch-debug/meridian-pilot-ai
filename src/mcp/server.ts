import { z } from "zod";
import { withBrandScope, withSystem, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { formatMoney } from "@/lib/money";
import { log } from "@/lib/log";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { createBatch, getTemplate, listSlotsForTemplate, matchingStandingAuthorization, startOfNextWeek, TERMINAL, DELIVERY_NOTES } from "@/domain/schedule";
import { formatLocal, maxCommitmentMinor } from "@/domain/slots";
import { baseUrl, type McpPrincipal } from "./oauth";
import { callCycleTool, cycleToolList, isCycleTool } from "./cycle-tools";

/**
 * Remote MCP server (Streamable HTTP, JSON responses). Five scheduling tools plus eight daily cycle tools
 * (./cycle-tools), all bound to the token's user, tenant and consented brands; the user's current role is
 * re-checked on every call. submit_schedule_request only creates a batch that the normal pipeline prepares
 * and a person (or a standing authorization) approves.
 *
 * With the cycle:operate scope and the owner role, the connector can trigger the daily cycle's routines,
 * including the 10 PM run (run_cutoff). That run writes to Meta only within the owner's standing
 * authorization and only for actions the owner didn't disapprove; refresh_data reads from Meta and never
 * writes. The connector still cannot approve or disapprove, change limits, authorizations or settings, or
 * reach Meta any other way. Arguments from chat are data; they never widen what the token can do. Work that
 * submit_schedule_request starts continues in the durable worker if the chat disconnects. The cycle tools run
 * inline in the request; if one is cut short, a repeat call for the same slot resumes it rather than replaying it.
 */

export const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

class ToolError extends Error {}

const link = (path: string) => `${baseUrl()}${path}`;
const simulated = () => env().APP_ENV === "demo";

function brandIdsFor(p: McpPrincipal, minRole?: "operator") {
  const ok = [...p.roles.entries()].filter(([, r]) => !minRole || r === "owner" || r === "operator").map(([b]) => b);
  if (!ok.length) throw new ToolError(minRole ? "Your role on the brands you connected does not allow scheduling requests (owner or operator needed)." : "This connection has no brands you can still access.");
  return ok;
}

async function resolveTarget(p: McpPrincipal, brand: string | undefined, offer: string | undefined, minRole?: "operator") {
  const allowed = brandIdsFor(p, minRole);
  return withSystem(async (tx) => {
    const offers = await tx<{ id: string; name: string; brand_id: string; brand: string }[]>`select o.id, o.name, o.brand_id, b.name as brand from offers o join brands b on b.id = o.brand_id where o.brand_id = any(${allowed}) order by b.name, o.name`;
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
    let cand = [...offers];
    if (brand) cand = cand.filter((o) => o.brand_id === brand || norm(o.brand).includes(norm(brand)) || norm(o.name).includes(norm(brand)));
    if (offer) cand = cand.filter((o) => o.id === offer || norm(o.name).includes(norm(offer)));
    if (cand.length === 0) throw new ToolError(`No offer matched. Offers you can use: ${offers.map((o) => `${o.brand} / ${o.name}`).join("; ") || "none"}.`);
    if (cand.length > 1) throw new ToolError(`More than one offer matched; say which: ${cand.map((o) => `${o.brand} / ${o.name}`).join("; ")}.`);
    const o = cand[0];
    const templates = await tx<{ id: string; name: string }[]>`select id, name from launch_templates where offer_id = ${o.id} and status = 'active' and (expires_at is null or expires_at > now())`;
    const mapped = await tx<{ template_id: string }[]>`select distinct template_id from drive_mappings where offer_id = ${o.id} and status <> 'disabled'`;
    const pick = templates.length === 1 ? templates[0] : templates.find((t) => mapped.length === 1 && t.id === mapped[0].template_id);
    if (!pick) throw new ToolError(templates.length ? `This offer has several launch templates; set one up as the Drive inbox template or ask in the dashboard: ${templates.map((t) => t.name).join(", ")}.` : "This offer has no launch template yet. Create one on the Schedule screen; approved slots, budget and Page come only from a template.");
    return { brandId: o.brand_id, brand: o.brand, offerId: o.id, offer: o.name, templateId: pick.id };
  });
}

async function candidateVideos(db: Db, brandId: string, offerId: string, videos: "new_drive" | string[]) {
  if (videos === "new_drive") {
    return db<{ id: string; filename: string; drive_version_id: string | null }[]>`select v.id, v.original_filename as filename, v.drive_file_version_id as drive_version_id from videos v
      join drive_file_versions dv on dv.id = v.drive_file_version_id join drive_files f on f.id = dv.drive_file_row_id
      where v.brand_id = ${brandId} and v.offer_id = ${offerId} and v.status = 'ready' and dv.status = 'imported' and f.current_version_id = dv.id
        and not exists (select 1 from schedule_items si where si.video_id = v.id and si.status <> all(${TERMINAL})) order by v.created_at`;
  }
  const rows = await db<{ id: string; filename: string; drive_version_id: string | null; brand_id: string; status: string }[]>`select id, original_filename as filename, drive_file_version_id as drive_version_id, brand_id, status from videos where id = any(${videos})`;
  if (rows.length !== new Set(videos).size || rows.some((r) => r.brand_id !== brandId)) throw new ToolError("One or more video ids are not videos of this brand.");
  const notReady = rows.filter((r) => r.status !== "ready");
  if (notReady.length) throw new ToolError(`Not ready yet: ${notReady.map((r) => `${r.filename} (${r.status})`).join(", ")}.`);
  return rows;
}

const Target = { brand: z.string().max(120).optional().describe("Brand or offer name, e.g. 'Masterclass'"), offer: z.string().max(120).optional() };
const Videos = z.union([z.literal("new_drive"), z.array(z.string().uuid()).min(1).max(20)]).describe("'new_drive' for ready Drive inbox videos not yet scheduled, or a list of video ids");
const When = z.string().max(40).default("next").describe("'next' (next eligible slots), 'next_week' (next week's approved slots), or an exact ISO start time");

const TOOLS = {
  list_brand_runs: {
    description: "List recent Claude agent runs and schedule batches for the brands this connection can see, with their states and dashboard links. Read-only.",
    input: z.object({ brand: z.string().max(120).optional(), limit: z.number().int().min(1).max(20).default(10) }),
    scope: "schedule:read",
    async run(p: McpPrincipal, i: { brand?: string; limit: number }) {
      const ids = brandIdsFor(p);
      const out = [];
      for (const b of ids) {
        const data = await withBrandScope([b], async (tx) => {
          const [brand] = await tx<{ name: string }[]>`select name from brands where id = ${b}`;
          if (i.brand && !brand.name.toLowerCase().includes(i.brand.toLowerCase())) return null;
          const runs = await tx<{ id: string; role: string; status: string; provider: string; outcome: string | null; created_at: Date }[]>`select id, role, status, provider, outcome, created_at from agent_runs where brand_id = ${b} order by created_at desc limit ${i.limit}`;
          const batches = await tx<{ id: string; status: string; source: string; created_at: Date }[]>`select id, status, source, created_at from schedule_batches where brand_id = ${b} order by created_at desc limit ${i.limit}`;
          return { brand: brand.name, brand_id: b, runs: runs.map((r) => ({ ...r, simulated: r.provider === "fixture", link: link(`/b/${b}/agents/${r.id}`) })), batches: batches.map((x) => ({ ...x, link: link(`/b/${b}/schedule/${x.id}`) })) };
        });
        if (data) out.push(data);
      }
      return { brands: out, note: "Agent activity is separate from Meta delivery; use get_delivery_status for what Meta accepted and delivered." };
    },
  },
  inspect_video: {
    description: "Describe one uploaded video: processing state, hook (first 3 seconds), proof, CTA and claims found by the Creative Analyst, drafted copy and its screening. No media files or links are returned.",
    input: z.object({ video_id: z.string().uuid() }),
    scope: "schedule:read",
    async run(p: McpPrincipal, i: { video_id: string }) {
      const ids = brandIdsFor(p);
      const [v] = await withSystem((tx) => tx<{ brand_id: string }[]>`select brand_id from videos where id = ${i.video_id}`);
      if (!v || !ids.includes(v.brand_id)) throw new ToolError("Video not found for the brands this connection can access.");
      return withBrandScope([v.brand_id], async (tx) => {
        const [x] = await tx<{ original_filename: string; status: string; failure_reason: string | null; duration_ms: number | null; source: string; first3s_description: string | null; opening_line: string | null; analysis: Record<string, unknown> | null }[]>`
          select original_filename, status, failure_reason, duration_ms, source, first3s_description, opening_line, analysis from videos where id = ${i.video_id}`;
        const variants = await tx<{ label: string; headline: string; primary_text: string; internal_screening: string; hook_tag: string | null }[]>`select label, headline, primary_text, internal_screening, hook_tag from variants where video_id = ${i.video_id} and superseded_by is null order by created_at`;
        return { video_id: i.video_id, file: x.original_filename, source: x.source, status: x.status, failure_reason: x.failure_reason, duration_s: x.duration_ms ? x.duration_ms / 1000 : null, first_3s: x.first3s_description, opening_line: x.opening_line, analysis: x.analysis, variants, screening_note: "Screening is internal; Meta reviews ads separately after submission." };
      });
    },
  },
  preview_schedule: {
    description: "Preview (no changes) what scheduling would do: the offer's launch template, which videos, which approved slots in account-local time, daily budget and maximum commitment per test, and whether a standing authorization would cover it.",
    input: z.object({ ...Target, videos: Videos, when: When }),
    scope: "schedule:read",
    async run(p: McpPrincipal, i: { brand?: string; offer?: string; videos: "new_drive" | string[]; when: string }) {
      const tgt = await resolveTarget(p, i.brand, i.offer);
      return withBrandScope([tgt.brandId], async (tx) => {
        const t = await getTemplate(tx, tgt.templateId);
        const vids = await candidateVideos(tx, tgt.brandId, tgt.offerId, i.videos);
        const now = await appNow(tx);
        const notBefore = i.when === "next_week" ? startOfNextWeek(now, t.timezone) : i.when !== "next" ? new Date(i.when) : now;
        if (Number.isNaN(notBefore.getTime())) throw new ToolError("'when' must be next, next_week or an ISO time.");
        const slots = (await listSlotsForTemplate(tx, t.id, 21)).filter((s) => s.status === "open" && s.start >= notBefore);
        const plan = vids.map((v, k) => {
          const s = slots[k];
          const c = s ? maxCommitmentMinor(t.test_daily_budget_minor, s.start, s.end, t.timezone) : null;
          return { video_id: v.id, file: v.filename, slot: s ? { start_utc: s.start.toISOString(), end_utc: s.end.toISOString(), account_local: formatLocal(s.start, t.timezone), timezone: t.timezone } : null, daily_budget: formatMoney(t.test_daily_budget_minor, t.currency), max_commitment: c ? formatMoney(c.maxMinor, t.currency) : null, note: s ? null : "No free approved slot yet: it would wait for capacity." };
        });
        return {
          brand: tgt.brand, offer: tgt.offer, template: { id: t.id, name: t.name, version: t.version, account: t.ad_account_meta_id, page: t.page_meta_id, destination: t.destination_url, event: t.conversion_event, duration_hours: t.duration_hours, max_simultaneous_tests: t.max_simultaneous_tests },
          videos: plan, approval: "A person approves in the dashboard unless an active standing authorization for this template version covers it. This chat cannot approve spend.",
          expectations: [DELIVERY_NOTES.review, DELIVERY_NOTES.minute], simulated: simulated(),
        };
      });
    },
  },
  submit_schedule_request: {
    description: "Ask the dashboard to prepare a batch of scheduled paid tests for the given videos and slots. Claude in the dashboard reviews the footage, drafts copy, places slots and screens policy; nothing reaches Meta until the batch is approved there (or a matching standing authorization applies). Returns the batch id and dashboard link. Idempotent for the same videos and timing.",
    input: z.object({ ...Target, videos: Videos, when: When, note: z.string().max(500).optional().describe("The owner's request in their own words, kept for the record") }),
    scope: "schedule:request",
    async run(p: McpPrincipal, i: { brand?: string; offer?: string; videos: "new_drive" | string[]; when: string; note?: string }) {
      const tgt = await resolveTarget(p, i.brand, i.offer, "operator");
      if (!["next", "next_week"].includes(i.when) && Number.isNaN(new Date(i.when).getTime())) throw new ToolError("'when' must be next, next_week or an ISO time.");
      const r = await withSystem(async (tx) => {
        const vids = await candidateVideos(tx, tgt.brandId, tgt.offerId, i.videos);
        if (!vids.length) throw new ToolError("There are no ready, unscheduled Drive videos for this offer right now.");
        const b = await createBatch(tx, { brandId: tgt.brandId, templateId: tgt.templateId, videoIds: vids.map((v) => v.id), source: "mcp", requestedBy: `mcp:${p.clientId}:user:${p.userId}`, requestText: i.note ?? null, when: i.when, driveVersionIds: Object.fromEntries(vids.filter((v) => v.drive_version_id).map((v) => [v.id, v.drive_version_id!])) });
        await audit(tx, { brandId: tgt.brandId, actor: `user:${p.userId}`, action: "mcp.schedule_requested", target: b.batchId, detail: { client: p.clientId, videos: vids.length, when: i.when, created: b.created } });
        const auth = await matchingStandingAuthorization(tx, b.batchId).catch(() => ({ ok: false as const, reason: "checked after preparation" }));
        return { b, vids, auth };
      });
      return {
        batch_id: r.b.batchId, created: r.b.created, dashboard_link: link(`/b/${tgt.brandId}/schedule/${r.b.batchId}`), videos: r.vids.map((v) => v.filename),
        status: "preparing", next: "Claude is reviewing the footage and drafting copy in the dashboard. Previews with per-ad cost appear at the link within a few minutes; call get_delivery_status to follow it.",
        approval: r.auth.ok ? "A standing authorization may cover this batch once it is prepared; it is re-checked then." : "Needs approval by an owner or approver in the dashboard.",
        simulated: simulated(),
      };
    },
  },
  get_delivery_status: {
    description: "State of one batch: each test's schedule state, whether Meta accepted it, Meta review state, and whether delivery has been observed in Insights (never assumed). Read-only.",
    input: z.object({ batch_id: z.string().uuid() }),
    scope: "schedule:read",
    async run(p: McpPrincipal, i: { batch_id: string }) {
      const ids = brandIdsFor(p);
      const [b] = await withSystem((tx) => tx<{ brand_id: string }[]>`select brand_id from schedule_batches where id = ${i.batch_id}`);
      if (!b || !ids.includes(b.brand_id)) throw new ToolError("Batch not found for the brands this connection can access.");
      return withBrandScope([b.brand_id], async (tx) => {
        const [batch] = await tx<{ status: string; version: number; created_at: Date }[]>`select status, version, created_at from schedule_batches where id = ${i.batch_id}`;
        const items = await tx<{ id: string; status: string; status_reason: string | null; slot_start: Date | null; slot_end: Date | null; timezone: string; daily_budget_minor: bigint; max_commitment_minor: bigint; currency: string; ad_meta_id: string | null; meta_review: string | null; first_delivery_at: Date | null; insights_fetched_at: Date | null; filename: string; headline: string | null }[]>`
          select i.id, i.status, i.status_reason, i.slot_start, i.slot_end, i.timezone, i.daily_budget_minor, i.max_commitment_minor, i.currency, i.ad_meta_id, i.meta_review, i.first_delivery_at, i.insights_fetched_at,
            v.original_filename as filename, va.headline from schedule_items i join videos v on v.id = i.video_id left join variants va on va.id = i.variant_id where i.batch_id = ${i.batch_id} order by i.slot_start nulls last`;
        return {
          batch_id: i.batch_id, status: batch.status, version: batch.version, dashboard_link: link(`/b/${b.brand_id}/schedule/${i.batch_id}`),
          items: items.map((x) => ({
            file: x.filename, headline: x.headline, state: x.status, reason: x.status_reason,
            starts: x.slot_start ? formatLocal(x.slot_start, x.timezone) : null, ends: x.slot_end ? formatLocal(x.slot_end, x.timezone) : null,
            daily_budget: formatMoney(x.daily_budget_minor, x.currency), max_commitment: formatMoney(x.max_commitment_minor, x.currency),
            meta_accepted: !!x.ad_meta_id, meta_review: x.meta_review, delivering_observed: !!x.first_delivery_at, insights_as_of: x.insights_fetched_at?.toISOString() ?? null,
          })),
          notes: [DELIVERY_NOTES.insights], simulated: simulated(),
        };
      });
    },
  },
} as const;

type ToolName = keyof typeof TOOLS;

export function toolList() {
  return [
    ...Object.entries(TOOLS).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.input, { target: "draft-7", io: "input" }),
      annotations: { readOnlyHint: t.scope === "schedule:read", destructiveHint: false, idempotentHint: true, openWorldHint: false },
    })),
    ...cycleToolList(),
  ];
}

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

export async function handleRpc(msg: Rpc, p: McpPrincipal, startedAtMs: number = Date.now()): Promise<Record<string, unknown> | null> {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // notification: nothing to answer
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? PROTOCOL_VERSION);
      return ok({
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ads-autopilot", version: "1.0.0" },
        instructions: "Schedules paid Meta test ads for the brands this connection was granted. Use preview_schedule first, then submit_schedule_request; approval happens in the dashboard. Always give the owner the dashboard link. The daily cycle tools (refresh_data, publish_morning_summary, get_decision_evidence, submit_plan, publish_evening_review, run_cutoff, run_daily_learning) are called at their Manila slots; cycle_status shows where the day stands. Review of the plan belongs to the owner in the app.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: toolList() });
    case "tools/call": {
      const name = String(msg.params?.name ?? "") as ToolName;
      if (isCycleTool(name)) return ok(await callCycleTool(name, p, msg.params?.arguments ?? {}, startedAtMs));
      if (!Object.hasOwn(TOOLS, name)) return fail(-32602, `Unknown tool ${name}`);
      const tool = TOOLS[name];
      if (!p.scopes.has(tool.scope)) return ok({ isError: true, content: [{ type: "text", text: `This connection was not granted ${tool.scope}. Reconnect and allow it.` }] });
      const parsed = tool.input.safeParse(msg.params?.arguments ?? {});
      if (!parsed.success) return ok({ isError: true, content: [{ type: "text", text: `Invalid arguments: ${parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}` }] });
      try {
        const result = await (tool.run as (p: McpPrincipal, i: unknown) => Promise<unknown>)(p, parsed.data);
        const safe = JSON.parse(JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
        return ok({ content: [{ type: "text", text: JSON.stringify(safe, null, 2) }], structuredContent: safe });
      } catch (e) {
        if (e instanceof ToolError || e instanceof UserError) return ok({ isError: true, content: [{ type: "text", text: e.message }] });
        log.error("mcp tool failed", { tool: name, error: e });
        return ok({ isError: true, content: [{ type: "text", text: "The tool failed on the server. Nothing was changed; try again or open the dashboard." }] });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}
