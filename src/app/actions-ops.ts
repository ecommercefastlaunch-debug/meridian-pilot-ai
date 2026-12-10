"use server";

import { withSystem } from "@/lib/db";
import { audit } from "@/domain/audit";
import { UserError } from "@/lib/errors";
import { requestCancel } from "@/agents/runtime/runner";
import { field, runAction } from "@/server/action-runner";

/** Agent runtime controls. Every action re-checks the session and the brand role on the server. */

export async function cancelAgentRunAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    await withSystem(async (tx) => {
      const [r] = await tx<{ brand_id: string }[]>`select brand_id from agent_runs where id = ${field(fd, "runId")}`;
      if (!r || r.brand_id !== brandId) throw new UserError("Run not found");
      await requestCancel(tx, field(fd, "runId"));
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "agent.cancel_requested", target: field(fd, "runId"), detail: {} });
    });
    return "Cancellation requested. The run stops before its next model or tool call; nothing it was working on is launched.";
  });
}

export async function saveAgentLimitsAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const usd = Number(field(fd, "monthlyUsd"));
    const tokens = Number(field(fd, "tokens"));
    const turns = Number(field(fd, "turns"));
    const timeoutS = Number(field(fd, "timeoutS"));
    if (!(usd >= 0 && usd <= 5000)) throw new UserError("Monthly ceiling must be between 0 and 5,000 US$");
    if (!(tokens >= 1000 && tokens <= 2_000_000)) throw new UserError("Tokens per run must be 1,000 to 2,000,000");
    if (!(turns >= 1 && turns <= 30)) throw new UserError("Max turns must be 1 to 30");
    if (!(timeoutS >= 10 && timeoutS <= 1800)) throw new UserError("Timeout must be 10 to 1,800 seconds");
    await withSystem(async (tx) => {
      await tx`insert into agent_limits (brand_id, monthly_cost_ceiling_micros, run_token_ceiling, max_turns, timeout_ms, updated_by)
        values (${brandId}, ${Math.round(usd * 1e6)}, ${tokens}, ${turns}, ${timeoutS * 1000}, ${u.id})
        on conflict (brand_id) do update set monthly_cost_ceiling_micros = excluded.monthly_cost_ceiling_micros, run_token_ceiling = excluded.run_token_ceiling,
          max_turns = excluded.max_turns, timeout_ms = excluded.timeout_ms, updated_by = excluded.updated_by, updated_at = now()`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "agent.limits_changed", detail: { usd, tokens, turns, timeoutS } });
    });
    return "Agent limits saved. They apply from the next run.";
  });
}
