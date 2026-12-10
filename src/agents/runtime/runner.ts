import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { withBrandScope, withSystem, type Db, type Tx } from "@/lib/db";
import { redact } from "@/lib/log";
import { ROLES, type RoleName } from "./roles";
import { ClaudeNotConnectedError, costMicros, FixtureTransport, liveTransport, usesFixtures, type ModelTransport } from "./transport";

/**
 * One persisted agent run: a manual Messages API tool loop.
 *
 * - Tools run inside a brand-scoped transaction (row-level security), so a tool can never read or
 *   write another brand's rows, whatever the model asks for.
 * - Every model call, tool call and result is stored as a redacted event the Agents screen streams.
 * - Ceilings: turns, tokens per run, monthly cost per brand, wall-clock timeout, invalid outputs.
 * - Cancellation is checked before every model call and every tool call.
 * - Any failure leaves the subject unlaunched; the caller decides how to recover.
 */

export interface ToolCtx {
  tx: Tx;
  brandId: string;
  tenantId: string;
  runId: string;
  actor: string;
}

export interface ToolDef<I = unknown> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  run(ctx: ToolCtx, input: I): Promise<unknown>;
}

export function defineTool<I>(t: ToolDef<I>): ToolDef<unknown> {
  return t as unknown as ToolDef<unknown>;
}

export type Trigger = "dashboard" | "scheduler" | "mcp" | "drive" | "system";

export interface RunSpec<O> {
  role: RoleName;
  legacyRole?: string;
  brandId: string;
  trigger: Trigger;
  actor: string;
  subject?: { type: string; id: string };
  batchId?: string | null;
  parentRunId?: string | null;
  jobId?: string | null;
  /** Reuse a run row created earlier with status 'queued' (e.g. by the dashboard or MCP). */
  runId?: string;
  task: string;
  facts?: Record<string, unknown>;
  untrusted?: Record<string, string | null | undefined>;
  /** Extra user content, e.g. sampled frames as images. */
  content?: Anthropic.ContentBlockParam[];
  tools?: ToolDef[];
  output: z.ZodType<O>;
  maxTokens?: number;
  /** Demo/CI only: tools to call first, then the output to submit. Never used for a live run. */
  fixture?: { reads?: Array<{ name: string; input: unknown }>; result: (reads: Record<string, unknown>) => O };
}

export class AgentRunError extends Error {
  constructor(readonly runId: string, message: string, readonly kind: "not_connected" | "ceiling" | "timeout" | "cancelled" | "invalid_output" | "refusal" | "api" | "tool") {
    super(message);
    this.name = "AgentRunError";
  }
}

const SUBMIT = "submit_result";

export function wrapUntrusted(source: string, text: string | null | undefined, maxChars = 12_000): string {
  const clean = (text ?? "").slice(0, maxChars).replace(/<\/?untrusted_content[^>]*>/gi, "[tag removed]");
  return `<untrusted_content source="${source.replace(/[^a-z0-9_]/gi, "")}">\n${clean}\n</untrusted_content>`;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

function toolSchema(schema: z.ZodType): Anthropic.Tool.InputSchema {
  const js = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
  delete js.$schema;
  if (js.type !== "object") return { type: "object", properties: { value: js }, required: ["value"] };
  return js as Anthropic.Tool.InputSchema;
}

async function event(db: Db, runId: string, brandId: string, kind: string, summary: string, data: unknown = {}, extra: { tool?: string; requestId?: string | null; usage?: unknown } = {}) {
  const safe = redact(data) as Record<string, unknown>;
  const text = json(safe);
  const stored = text.length > 8_000 ? { truncated: true, preview: text.slice(0, 8_000) } : safe;
  await db`insert into agent_events (run_id, brand_id, kind, tool_name, request_id, summary, data, usage)
    values (${runId}, ${brandId}, ${kind}, ${extra.tool ?? null}, ${extra.requestId ?? null}, ${summary.slice(0, 500)}, ${db.json(stored as never)}, ${extra.usage ? db.json(extra.usage as never) : null})`;
}

async function setStatus(runId: string, brandId: string, status: string, summary: string, patch: Record<string, unknown> = {}) {
  await withSystem(async (tx) => {
    await tx`update agent_runs set status = ${status},
      started_at = case when ${status} = 'working' then coalesce(started_at, now()) else started_at end,
      finished_at = case when ${status} in ('failed','completed','cancelled','awaiting_approval') then now() else finished_at end,
      error = coalesce(${(patch.error as string) ?? null}, error),
      outcome = coalesce(${(patch.outcome as string) ?? null}, outcome)
      where id = ${runId}`;
    await event(tx, runId, brandId, "status", summary, { status });
  });
}

/** Create a run row in 'queued' so the UI can show it before the worker picks it up. */
export async function queueRun(db: Db, r: { brandId: string; role: RoleName; trigger: Trigger; actor: string; subject?: { type: string; id: string }; batchId?: string | null; summary: Record<string, unknown> }): Promise<string> {
  const [b] = await db<{ tenant_id: string }[]>`select tenant_id from brands where id = ${r.brandId}`;
  const fixture = usesFixtures();
  const [row] = await db<{ id: string }[]>`insert into agent_runs (tenant_id, brand_id, role, status, trigger_source, actor, provider, model_id, prompt_version, subject_type, subject_id, batch_id, input_summary)
    values (${b.tenant_id}, ${r.brandId}, ${r.role}, 'queued', ${r.trigger}, ${r.actor}, ${fixture ? "fixture" : "anthropic"}, ${fixture ? "fixture" : process.env.AGENT_MODEL ?? "claude-opus-5-5"},
      ${ROLES[r.role].promptVersion}, ${r.subject?.type ?? null}, ${r.subject?.id ?? null}, ${r.batchId ?? null}, ${db.json(r.summary as never)}) returning id`;
  await event(db, row.id, r.brandId, "status", `${ROLES[r.role].label} queued`, { status: "queued" });
  return row.id;
}

export async function requestCancel(db: Db, runId: string): Promise<void> {
  await db`update agent_runs set cancel_requested = true where id = ${runId} and status in ('queued','working')`;
}

export async function runAgent<O>(spec: RunSpec<O>, transportOverride?: ModelTransport): Promise<{ runId: string; output: O }> {
  const role = ROLES[spec.role];
  const tools = spec.tools ?? [];
  for (const t of tools) if (!role.tools.includes(t.name)) throw new Error(`Tool ${t.name} is not on the ${role.label} allowlist`);

  // limits and the run row
  const setup = await withSystem(async (tx) => {
    const [b] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${spec.brandId}`;
    if (!b) throw new Error("Brand not found");
    await tx`insert into agent_limits (brand_id) values (${spec.brandId}) on conflict do nothing`;
    const [limits] = await tx<{ monthly_cost_ceiling_micros: bigint; run_token_ceiling: number; max_turns: number; timeout_ms: number; max_retries: number }[]>`select * from agent_limits where brand_id = ${spec.brandId}`;
    const [spent] = await tx<{ micros: bigint }[]>`select coalesce(sum(cost_estimate_micros), 0)::bigint as micros from agent_runs where brand_id = ${spec.brandId} and created_at >= date_trunc('month', now())`;
    return { tenantId: b.tenant_id, limits, spentMicros: Number(spent.micros) };
  });

  let transport: ModelTransport | null = transportOverride ?? null;
  let notConnected: string | null = null;
  if (!transport) {
    try {
      transport = usesFixtures() ? null : liveTransport(setup.limits.max_retries);
    } catch (err) {
      if (err instanceof ClaudeNotConnectedError) notConnected = err.message;
      else throw err;
    }
  }
  const fixtureMode = !transport && !notConnected;
  if (fixtureMode && !spec.fixture) notConnected = "Claude not connected: no fixture exists for this run and live runs need ANTHROPIC_API_KEY";

  const provider = transport?.provider ?? (fixtureMode ? "fixture" : "anthropic");
  const modelId = transport?.modelId ?? (fixtureMode ? "fixture" : process.env.AGENT_MODEL ?? "claude-opus-5-5");
  const runId = await withSystem(async (tx) => {
    if (spec.runId) {
      await tx`update agent_runs set provider = ${provider}, model_id = ${modelId}, prompt_version = ${role.promptVersion}, job_id = coalesce(${spec.jobId ?? null}, job_id) where id = ${spec.runId}`;
      return spec.runId;
    }
    const [row] = await tx<{ id: string }[]>`insert into agent_runs (tenant_id, brand_id, role, legacy_role, status, trigger_source, actor, workspace, provider, model_id, prompt_version,
        subject_type, subject_id, batch_id, parent_run_id, job_id, input_summary)
      values (${setup.tenantId}, ${spec.brandId}, ${spec.role}, ${spec.legacyRole ?? null}, 'queued', ${spec.trigger}, ${spec.actor}, ${transport?.workspace ?? null}, ${provider}, ${modelId}, ${role.promptVersion},
        ${spec.subject?.type ?? null}, ${spec.subject?.id ?? null}, ${spec.batchId ?? null}, ${spec.parentRunId ?? null}, ${spec.jobId ?? null},
        ${tx.json({ task: spec.task.slice(0, 300), tools: tools.map((t) => t.name), facts: Object.keys(spec.facts ?? {}) } as never)}) returning id`;
    return row.id;
  });

  const fail = async (kind: AgentRunError["kind"], message: string): Promise<never> => {
    await setStatus(runId, spec.brandId, kind === "cancelled" ? "cancelled" : "failed", message, { error: message, outcome: kind });
    throw new AgentRunError(runId, message, kind);
  };

  if (notConnected) return fail("not_connected", notConnected);
  if (setup.spentMicros >= Number(setup.limits.monthly_cost_ceiling_micros)) return fail("ceiling", "Monthly Claude cost ceiling for this brand is reached; raise it on the Agents screen to continue");

  if (fixtureMode) {
    const reads = spec.fixture!.reads ?? [];
    let collected: Record<string, unknown> = {};
    transport = new FixtureTransport((messages, turn) => {
      if (turn === 0 && reads.length) return reads.map((r, i) => ({ type: "tool_use", id: `fx_${i}`, name: r.name, input: r.input, caller: undefined }) as unknown as Anthropic.ContentBlock);
      const last = messages[messages.length - 1];
      if (Array.isArray(last?.content)) {
        for (const b of last.content) if (b.type === "tool_result" && typeof b.content === "string") {
          const idx = Number(b.tool_use_id.replace("fx_", ""));
          if (reads[idx]) collected = { ...collected, [reads[idx].name]: safeParse(b.content) };
        }
      }
      return [{ type: "tool_use", id: `fx_submit_${turn}`, name: SUBMIT, input: spec.fixture!.result(collected) } as unknown as Anthropic.ContentBlock];
    });
  }
  const t = transport!;

  await setStatus(runId, spec.brandId, "working", `${role.label} working (${t.provider === "fixture" ? "simulated fixture, not Claude" : t.modelId})`);

  const toolDefs: Anthropic.Tool[] = [
    ...tools.map((d) => ({ name: d.name, description: d.description, input_schema: toolSchema(d.input) })),
    { name: SUBMIT, description: "Submit the final result. Call exactly once when done.", input_schema: toolSchema(spec.output) },
  ];
  const userText = [
    `Task: ${spec.task}`,
    spec.facts ? `Facts (trusted, from the dashboard database):\n${json(spec.facts)}` : "",
    ...Object.entries(spec.untrusted ?? {}).filter(([, v]) => v).map(([k, v]) => wrapUntrusted(k, v)),
  ].filter(Boolean).join("\n\n");
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: [...(spec.content ?? []), { type: "text", text: userText }] }];

  const controller = new AbortController();
  const deadline = Date.now() + setup.limits.timeout_ms;
  const timer = setTimeout(() => controller.abort(), setup.limits.timeout_ms);
  let inTok = 0;
  let outTok = 0;
  let invalid = 0;
  let nudged = false;

  const cancelled = async () => {
    const [r] = await withSystem((tx) => tx<{ cancel_requested: boolean }[]>`select cancel_requested from agent_runs where id = ${runId}`);
    return r?.cancel_requested ?? false;
  };

  try {
    for (let turn = 1; turn <= setup.limits.max_turns; turn++) {
      if (await cancelled()) return await fail("cancelled", "Cancelled by a person before completion");
      if (Date.now() > deadline) return await fail("timeout", `Timed out after ${setup.limits.timeout_ms} ms`);
      let reply;
      try {
        reply = await t.call({ system: role.system, messages, tools: toolDefs, maxTokens: spec.maxTokens ?? 8_000, signal: controller.signal, timeoutMs: Math.max(1_000, deadline - Date.now()) });
      } catch (err) {
        if (controller.signal.aborted) return await fail("timeout", `Timed out after ${setup.limits.timeout_ms} ms`);
        return await fail("api", `Model call failed: ${(err as Error).name}: ${String(redact((err as Error).message)).slice(0, 300)}`);
      }
      const m = reply.message;
      inTok += m.usage?.input_tokens ?? 0;
      outTok += m.usage?.output_tokens ?? 0;
      const cost = t.provider === "fixture" ? 0 : costMicros(t.modelId, inTok, outTok);
      await withSystem(async (tx) => {
        await tx`update agent_runs set turns = ${turn}, input_tokens = ${inTok}, output_tokens = ${outTok}, cost_estimate_micros = ${cost} where id = ${runId}`;
        await event(tx, runId, spec.brandId, "model_call", `${t.provider === "fixture" ? "Fixture" : "Claude"} call ${turn}: ${m.usage?.input_tokens ?? 0} in / ${m.usage?.output_tokens ?? 0} out tokens, stop ${m.stop_reason}`, { stop_reason: m.stop_reason, model: m.model }, { requestId: reply.requestId, usage: m.usage });
      });
      if (inTok + outTok > setup.limits.run_token_ceiling) return await fail("ceiling", `Token ceiling for one run (${setup.limits.run_token_ceiling}) exceeded`);
      if (setup.spentMicros + cost > Number(setup.limits.monthly_cost_ceiling_micros)) return await fail("ceiling", "Monthly Claude cost ceiling for this brand reached during the run");
      if (m.stop_reason === "refusal") return await fail("refusal", "The model declined this request");
      if (m.stop_reason === "max_tokens") return await fail("invalid_output", "Output was cut off (max_tokens); nothing was submitted");

      const calls = m.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (calls.length === 0) {
        if (nudged) return await fail("invalid_output", "The model ended without submitting a result");
        nudged = true;
        messages.push({ role: "assistant", content: m.content as unknown as Anthropic.ContentBlockParam[] });
        messages.push({ role: "user", content: `Call ${SUBMIT} with the result now.` });
        continue;
      }
      messages.push({ role: "assistant", content: m.content as unknown as Anthropic.ContentBlockParam[] });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        if (call.name === SUBMIT) {
          const parsed = spec.output.safeParse(call.input);
          if (parsed.success) {
            const output = parsed.data;
            const explanation = typeof (output as Record<string, unknown>)?.explanation === "string" ? String((output as Record<string, unknown>).explanation).slice(0, 600)
              : typeof (output as Record<string, unknown>)?.rationale === "string" ? String((output as Record<string, unknown>).rationale).slice(0, 600) : null;
            await withSystem(async (tx) => {
              await tx`update agent_runs set output = ${tx.json(redact(output) as never)}, explanation = ${explanation} where id = ${runId}`;
              await event(tx, runId, spec.brandId, "output", explanation ?? `${role.label} submitted a result`, { keys: Object.keys(output as object) });
            });
            await setStatus(runId, spec.brandId, "completed", `${role.label} completed`, { outcome: "submitted" });
            return { runId, output };
          }
          invalid++;
          await withSystem((tx) => event(tx, runId, spec.brandId, "error", `Invalid result (${invalid}): ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`));
          if (invalid > setup.limits.max_retries) return await fail("invalid_output", "Result failed validation repeatedly; nothing was submitted");
          results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: `Invalid result: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
          continue;
        }
        const def = tools.find((d) => d.name === call.name);
        if (!def) {
          await withSystem((tx) => event(tx, runId, spec.brandId, "error", `Refused tool ${call.name}: not on the allowlist`, {}, { tool: call.name }));
          results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: `Tool ${call.name} is not available to this role.` });
          continue;
        }
        if (await cancelled()) return await fail("cancelled", "Cancelled by a person before completion");
        const input = def.input.safeParse(call.input);
        if (!input.success) {
          results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: `Invalid input: ${input.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
          continue;
        }
        await withSystem((tx) => event(tx, runId, spec.brandId, "tool_call", `${call.name}`, { input: input.data }, { tool: call.name }));
        let out: unknown;
        let isError = false;
        try {
          out = await withBrandScope([spec.brandId], (tx) => def.run({ tx, brandId: spec.brandId, tenantId: setup.tenantId, runId, actor: spec.actor }, input.data));
        } catch (err) {
          isError = true;
          out = { error: (err as Error).message.slice(0, 300) };
        }
        const text = json(out);
        await withSystem((tx) => event(tx, runId, spec.brandId, "tool_result", `${call.name} ${isError ? "failed" : "returned"} ${text.length} chars`, out, { tool: call.name }));
        results.push({ type: "tool_result", tool_use_id: call.id, is_error: isError, content: text.slice(0, 20_000) });
      }
      messages.push({ role: "user", content: results });
    }
    return await fail("ceiling", `Reached the turn limit (${setup.limits.max_turns}) without a result`);
  } finally {
    clearTimeout(timer);
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Persist a handoff from one role's run to the next. */
export async function recordHandoff(db: Db, brandId: string, fromRunId: string, toRole: RoleName, payload: unknown, toRunId?: string) {
  await db`insert into agent_handoffs (brand_id, from_run_id, to_role, to_run_id, payload) values (${brandId}, ${fromRunId}, ${toRole}, ${toRunId ?? null}, ${db.json(redact(payload) as never)})`;
  await event(db, fromRunId, brandId, "handoff", `Handed off to ${ROLES[toRole].label}`, { to_run_id: toRunId ?? null });
}
