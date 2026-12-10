import Anthropic from "@anthropic-ai/sdk";
import { env } from "@/lib/env";
import type { Db } from "@/lib/db";

/**
 * How the runtime talks to a model. Production always uses the Anthropic Messages API with the
 * owner's Console API key (a server-side secret). The fixture transport exists only in demo mode
 * and CI; every run it produces is recorded with provider "fixture" and shown as simulated.
 */

export interface ModelCall {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  maxTokens: number;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface ModelReply {
  message: Anthropic.Message;
  requestId: string | null;
}

export interface ModelTransport {
  readonly provider: "anthropic" | "fixture";
  readonly modelId: string;
  readonly workspace: string | null;
  call(c: ModelCall): Promise<ModelReply>;
}

export class ClaudeNotConnectedError extends Error {
  constructor(detail: string) {
    super(`Claude not connected: ${detail}`);
    this.name = "ClaudeNotConnectedError";
  }
}

class AnthropicTransport implements ModelTransport {
  readonly provider = "anthropic" as const;
  private client: Anthropic;
  constructor(apiKey: string, readonly modelId: string, readonly workspace: string | null, maxRetries: number) {
    this.client = new Anthropic({ apiKey, maxRetries });
  }
  async call(c: ModelCall): Promise<ModelReply> {
    const { data, request_id } = await this.client.messages
      .create(
        {
          model: this.modelId,
          max_tokens: c.maxTokens,
          system: c.system,
          messages: c.messages,
          tools: c.tools,
          thinking: { type: "adaptive" },
        },
        { signal: c.signal, timeout: c.timeoutMs },
      )
      .withResponse();
    return { message: data, requestId: request_id ?? null };
  }
}

export type FixturePlanner = (messages: Anthropic.MessageParam[], turn: number) => Anthropic.ContentBlock[];

/** Scripted replies for demo mode and CI. Never available outside APP_ENV=demo. */
export class FixtureTransport implements ModelTransport {
  readonly provider = "fixture" as const;
  readonly modelId = "fixture";
  readonly workspace = null;
  private turn = 0;
  constructor(private planner: FixturePlanner) {
    if (env().APP_ENV !== "demo") throw new Error("Fixture agents run only in demo mode");
  }
  async call(c: ModelCall): Promise<ModelReply> {
    if (c.signal.aborted) throw new Error("aborted");
    const content = this.planner(c.messages, this.turn++);
    const usesTool = content.some((b) => b.type === "tool_use");
    const message = {
      id: `fixture_${Date.now()}_${this.turn}`,
      type: "message",
      role: "assistant",
      model: "fixture",
      content,
      stop_reason: usesTool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    } as unknown as Anthropic.Message;
    return { message, requestId: null };
  }
}

export interface ClaudeConnection {
  connected: boolean;
  provider: "anthropic" | "fixture" | "none";
  modelId: string;
  detail: string;
  verifiedAt: Date | null;
}

/** What the UI shows. "Claude not connected" whenever a live run could not start. */
export async function claudeConnection(db: Db): Promise<ClaudeConnection> {
  const e = env();
  if (e.APP_ENV === "demo" && e.AGENT_PROVIDER !== "anthropic") {
    return { connected: false, provider: "fixture", modelId: "fixture", detail: "Demo mode: agents run scripted fixtures, not Claude. Nothing here is a live Claude result.", verifiedAt: null };
  }
  if (!e.ANTHROPIC_API_KEY) return { connected: false, provider: "none", modelId: e.AGENT_MODEL, detail: "ANTHROPIC_API_KEY is not set on the server.", verifiedAt: null };
  const [s] = await db<{ ok: boolean; detail: string; model_id: string; verified_at: Date }[]>`select ok, detail, model_id, verified_at from claude_status where environment = ${e.APP_ENV}`.catch(() => []);
  if (!s) return { connected: false, provider: "anthropic", modelId: e.AGENT_MODEL, detail: "Key present but model access not verified yet. Run npm run setup:claude.", verifiedAt: null };
  if (s.model_id !== e.AGENT_MODEL) return { connected: false, provider: "anthropic", modelId: e.AGENT_MODEL, detail: `Verified model ${s.model_id} differs from AGENT_MODEL ${e.AGENT_MODEL}; verify again.`, verifiedAt: s.verified_at };
  return { connected: s.ok, provider: "anthropic", modelId: s.model_id, detail: s.detail, verifiedAt: s.verified_at };
}

/** The transport for a live run, or a clear "not connected" error. Never falls back to fixtures. */
export function liveTransport(maxRetries: number): ModelTransport {
  const e = env();
  if (!e.ANTHROPIC_API_KEY) throw new ClaudeNotConnectedError("ANTHROPIC_API_KEY is not set on the server");
  return new AnthropicTransport(e.ANTHROPIC_API_KEY, e.AGENT_MODEL, e.ANTHROPIC_WORKSPACE_LABEL ?? null, maxRetries);
}

export function usesFixtures(): boolean {
  const e = env();
  return e.APP_ENV === "demo" && e.AGENT_PROVIDER !== "anthropic";
}

/**
 * Setup check: the configured model exists for this key, and one tiny Messages call succeeds.
 * Stores the result (never the key) so the UI can report the connection.
 */
export async function verifyClaude(db: Db): Promise<{ ok: boolean; detail: string; requestId: string | null }> {
  const e = env();
  let result: { ok: boolean; detail: string; requestId: string | null };
  if (!e.ANTHROPIC_API_KEY) result = { ok: false, detail: "ANTHROPIC_API_KEY is not set", requestId: null };
  else {
    const client = new Anthropic({ apiKey: e.ANTHROPIC_API_KEY, maxRetries: 1 });
    try {
      const model = await client.models.retrieve(e.AGENT_MODEL);
      const { data, request_id } = await client.messages
        .create({ model: e.AGENT_MODEL, max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word OK." }] }, { timeout: 60_000 })
        .withResponse();
      result = { ok: true, detail: `Model ${model.id} reachable; test call stop_reason ${data.stop_reason}`, requestId: request_id ?? null };
    } catch (err) {
      const detail =
        err instanceof Anthropic.AuthenticationError ? "The API key was rejected (401)"
        : err instanceof Anthropic.PermissionDeniedError ? "This key's workspace cannot use the model (403)"
        : err instanceof Anthropic.NotFoundError ? `Model ${e.AGENT_MODEL} not found for this key (404)`
        : err instanceof Anthropic.APIError ? `API error ${err.status}`
        : `Could not reach the API: ${(err as Error).name}`;
      result = { ok: false, detail, requestId: null };
    }
  }
  await db`insert into claude_status (environment, model_id, ok, detail, request_id, verified_at)
    values (${e.APP_ENV}, ${e.AGENT_MODEL}, ${result.ok}, ${result.detail}, ${result.requestId}, now())
    on conflict (environment) do update set model_id = excluded.model_id, ok = excluded.ok, detail = excluded.detail, request_id = excluded.request_id, verified_at = now()`;
  return result;
}

/** USD per million tokens (input, output). Estimates only; the Console bill is authoritative. */
const PRICES: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-fable-5-2": [8, 40],
};

export function costMicros(modelId: string, inputTokens: number, outputTokens: number): number {
  const [i, o] = PRICES[modelId] ?? PRICES["claude-opus-5-5"];
  return Math.ceil(inputTokens * i + outputTokens * o); // tokens * USD/MTok == micro-dollars
}
