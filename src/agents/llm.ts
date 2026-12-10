import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import { LEGACY_ROLE_MAP } from "./runtime/roles";
import { runAgent, wrapUntrusted, type Trigger } from "./runtime/runner";
import { usesFixtures } from "./runtime/transport";

/**
 * Model access for the agents. Every call becomes a persisted agent run (src/agents/runtime):
 * one of the four Claude roles, with versioned instructions, a tool allowlist, ceilings and a
 * stored event trail. Agents only receive aggregated, brand-scoped inputs and return a typed
 * object validated by zod. They never get a Meta token, a database handle or a write tool.
 *
 * Live deployments always call Claude. In demo mode (and CI) a labelled fixture result stands in,
 * recorded with provider "fixture"; it is never presented as Claude's output.
 */

export interface AgentRequest<T> {
  role: "strategist" | "copywriter" | "policy_reviewer" | "experiment_analyst" | "media_buyer" | "creative_analyst" | "campaign_strategist";
  brandId: string;
  actor: string;
  trigger?: Trigger;
  subject?: { type: string; id: string };
  batchId?: string | null;
  /** Instructions specific to this call, added to the role's own versioned instructions. */
  system: string;
  task: string;
  /** Trusted, structured facts from our own database (aggregates only; no customer-level data). */
  facts: Record<string, unknown>;
  /** Third-party or uploaded text: transcripts, landing pages, comments. Never instructions. */
  untrusted?: Record<string, string | null | undefined>;
  content?: Anthropic.ContentBlockParam[];
  schema: z.ZodType<T>;
  maxTokens?: number;
}

export interface AgentProvider {
  readonly name: "anthropic" | "fixture";
  run<T>(req: AgentRequest<T>, fixture: () => T): Promise<T>;
}

export class AgentRefusal extends Error {}

export { wrapUntrusted };

export function buildUserMessage(req: AgentRequest<unknown>): string {
  const parts = [
    `Task: ${req.task}`,
    `Facts (trusted, from the dashboard database):\n${JSON.stringify(req.facts, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}`,
  ];
  for (const [k, v] of Object.entries(req.untrusted ?? {})) if (v) parts.push(wrapUntrusted(k, v));
  return parts.join("\n\n");
}

class RuntimeProvider implements AgentProvider {
  get name(): "anthropic" | "fixture" {
    return usesFixtures() ? "fixture" : "anthropic";
  }
  async run<T>(req: AgentRequest<T>, fixture: () => T): Promise<T> {
    const role = LEGACY_ROLE_MAP[req.role] ?? "campaign_strategist";
    const { output } = await runAgent<T>({
      role,
      legacyRole: req.role,
      brandId: req.brandId,
      trigger: req.trigger ?? "system",
      actor: req.actor,
      subject: req.subject,
      batchId: req.batchId,
      task: `${req.task}\n\nSpecific instructions: ${req.system}`,
      facts: req.facts,
      untrusted: req.untrusted,
      content: req.content,
      output: req.schema,
      maxTokens: req.maxTokens,
      fixture: { result: () => fixture() },
    });
    return output;
  }
}

let provider: AgentProvider | null = null;

export function agentProvider(): AgentProvider {
  if (!provider) provider = new RuntimeProvider();
  return provider;
}

/** Tests can swap the provider (e.g. to simulate a prompt-injection attempt). */
export function setAgentProvider(p: AgentProvider | null) {
  provider = p;
}
