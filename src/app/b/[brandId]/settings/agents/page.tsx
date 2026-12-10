import Link from "next/link";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead, Panel, Tag, Notice, Field, inputCls, Button } from "@/ui/components";
import { AgentFeed } from "@/ui/agent-feed";
import { when } from "@/ui/format";
import { claudeConnection } from "@/agents/runtime/transport";
import { ROLES } from "@/agents/runtime/roles";
import { STATUS_LABEL, STATUS_TONE } from "@/ui/agent-labels";
import { cancelAgentRunAction, saveAgentLimitsAction } from "@/app/actions-ops";


const usd = (micros: bigint | number) => `US$${(Number(micros) / 1_000_000).toFixed(Number(micros) < 10_000 ? 4 : 2)}`;

export default async function Agents({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; status?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const status = sp.status && STATUS_LABEL[sp.status] ? sp.status : null;
  const data = await brandRead(brandId, async (tx) => {
    const runs = await tx<{ id: string; role: string; status: string; provider: string; model_id: string; prompt_version: string; trigger_source: string; actor: string; subject_type: string | null; explanation: string | null; error: string | null; cost_estimate_micros: bigint; input_tokens: number; output_tokens: number; created_at: Date; finished_at: Date | null; batch_id: string | null }[]>`
      select id, role, status, provider, model_id, prompt_version, trigger_source, actor, subject_type, explanation, error, cost_estimate_micros, input_tokens, output_tokens, created_at, finished_at, batch_id
      from agent_runs where brand_id = ${brandId} ${status ? tx`and status = ${status}` : tx``} order by created_at desc limit 40`;
    const counts = await tx<{ status: string; n: number }[]>`select status, count(*)::int as n from agent_runs where brand_id = ${brandId} and created_at > now() - interval '7 days' group by status`;
    const [spent] = await tx<{ micros: bigint }[]>`select coalesce(sum(cost_estimate_micros), 0)::bigint as micros from agent_runs where brand_id = ${brandId} and created_at >= date_trunc('month', now())`;
    const [limits] = await tx<{ monthly_cost_ceiling_micros: bigint; run_token_ceiling: number; max_turns: number; timeout_ms: number; max_retries: number }[]>`select * from agent_limits where brand_id = ${brandId}`;
    const [last] = await tx<{ id: bigint }[]>`select coalesce(max(id), 0)::bigint as id from agent_events where brand_id = ${brandId}`;
    const conn = await claudeConnection(tx);
    return { runs, counts, spent: spent.micros, limits, lastEventId: String(last.id), conn };
  });
  const ceiling = data.limits?.monthly_cost_ceiling_micros ?? 25_000_000n;
  const canEdit = ctx.role === "owner";
  return (
    <>
      <PageHead title="Agent activity" intro="What the four Claude roles did for this brand, as it happens. This is agent activity only: whether Meta accepted or delivered an ad is on the Schedule screen." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {data.conn.provider === "fixture" ? (
        <Notice tone="warn" title="Claude not connected (demo mode)">{data.conn.detail} Runs below are marked “simulated”.</Notice>
      ) : !data.conn.connected ? (
        <Notice tone="stop" title="Claude not connected">{data.conn.detail} Agent work waits, and nothing is launched without it. See docs/claude-setup.md.</Notice>
      ) : (
        <Notice tone="ok" title={`Claude connected: ${data.conn.modelId}`}>Verified {when(data.conn.verifiedAt)}. {data.conn.detail}</Notice>
      )}

      <div className="mb-6 grid gap-4 md:grid-cols-[1fr_20rem]">
        <AgentFeed brandId={brandId} after={data.lastEventId} />
        <Panel title="Cost this month">
          <p className="text-2xl font-semibold tabular-nums">{usd(data.spent)}</p>
          <p className="text-sm text-ink-soft">of {usd(ceiling)} ceiling (estimate from token counts; your Anthropic Console bill is authoritative). Runs stop when the ceiling is reached.</p>
          <dl className="mt-3 grid grid-cols-2 gap-1 text-sm">
            <dt className="text-ink-soft">Max turns</dt><dd>{data.limits?.max_turns ?? 8}</dd>
            <dt className="text-ink-soft">Tokens per run</dt><dd>{(data.limits?.run_token_ceiling ?? 200000).toLocaleString()}</dd>
            <dt className="text-ink-soft">Timeout</dt><dd>{Math.round((data.limits?.timeout_ms ?? 180000) / 1000)} s</dd>
            <dt className="text-ink-soft">Retries</dt><dd>{data.limits?.max_retries ?? 2}</dd>
          </dl>
          {canEdit ? (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm underline">Change limits</summary>
              <form action={saveAgentLimitsAction} className="mt-2 grid gap-2">
                <input type="hidden" name="brandId" value={brandId} />
                <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/agents`} />
                <Field label="Monthly ceiling (US$)"><input className={inputCls} name="monthlyUsd" inputMode="decimal" defaultValue={(Number(ceiling) / 1e6).toFixed(2)} /></Field>
                <Field label="Tokens per run"><input className={inputCls} name="tokens" inputMode="numeric" defaultValue={data.limits?.run_token_ceiling ?? 200000} /></Field>
                <Field label="Max turns"><input className={inputCls} name="turns" inputMode="numeric" defaultValue={data.limits?.max_turns ?? 8} /></Field>
                <Field label="Timeout (seconds)"><input className={inputCls} name="timeoutS" inputMode="numeric" defaultValue={Math.round((data.limits?.timeout_ms ?? 180000) / 1000)} /></Field>
                <Button>Save limits</Button>
              </form>
            </details>
          ) : null}
        </Panel>
      </div>

      <nav className="mb-3 flex flex-wrap gap-2 text-sm" aria-label="Filter runs by state">
        {[null, "queued", "working", "awaiting_approval", "failed", "completed"].map((s) => (
          <Link key={s ?? "all"} href={s ? `?status=${s}` : "?"} aria-current={status === s ? "true" : undefined} className={`rounded border px-2 py-1 ${status === s ? "border-steel bg-steel/20 text-ink" : "border-rule bg-card"}`}>
            {s ? STATUS_LABEL[s] : "All"} {s ? <span className="text-xs">({data.counts.find((c) => c.status === s)?.n ?? 0})</span> : null}
          </Link>
        ))}
      </nav>
      {data.runs.length === 0 ? <Empty title="No agent runs yet">Runs start when a batch is prepared, a Drive video arrives, or the scheduled Media Buyer review runs.</Empty> : (
        <ol className="divide-y divide-rule rounded-md border border-rule bg-card">
          {data.runs.map((r) => (
            <li key={r.id} className="grid gap-2 px-4 py-3 text-sm md:grid-cols-[12rem_1fr_10rem]">
              <div>
                <Link className="font-medium underline-offset-2 hover:underline" href={`/b/${brandId}/settings/agents/${r.id}`}>{ROLES[r.role as keyof typeof ROLES]?.label ?? r.role}</Link>
                <div className="mt-1 flex flex-wrap gap-1"><Tag tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status] ?? r.status}</Tag>{r.provider === "fixture" ? <Tag tone="warn">simulated</Tag> : null}</div>
              </div>
              <div className="min-w-0">
                <p className="break-words">{r.error ?? r.explanation ?? (r.status === "working" ? "Working…" : "—")}</p>
                <p className="mt-1 text-xs text-ink-soft">{r.trigger_source} · {r.model_id} · {r.prompt_version}{r.batch_id ? <> · <Link className="underline" href={`/b/${brandId}/campaigns/scheduled/${r.batch_id}`}>batch</Link></> : null}</p>
              </div>
              <div className="text-xs text-ink-soft md:text-right">
                <time dateTime={r.created_at.toISOString()}>{when(r.created_at)}</time>
                <div>{r.input_tokens + r.output_tokens} tokens · {usd(r.cost_estimate_micros)}</div>
                {(r.status === "queued" || r.status === "working") && ctx.role !== "viewer" ? (
                  <form action={cancelAgentRunAction} className="mt-1">
                    <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="runId" value={r.id} /><input type="hidden" name="returnTo" value={`/b/${brandId}/settings/agents`} />
                    <button className="underline">Cancel run</button>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
