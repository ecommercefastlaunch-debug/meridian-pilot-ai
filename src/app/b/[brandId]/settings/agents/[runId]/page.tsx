import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { PageHead, Panel, Tag } from "@/ui/components";
import { AgentFeed } from "@/ui/agent-feed";
import { when } from "@/ui/format";
import { ROLES } from "@/agents/runtime/roles";
import { STATUS_LABEL, STATUS_TONE } from "@/ui/agent-labels";

export default async function AgentRun({ params }: { params: Promise<{ brandId: string; runId: string }> }) {
  const { brandId, runId } = await params;
  if (!/^[0-9a-f-]{36}$/.test(runId)) notFound();
  const user = await requireUser();
  await loadBrand(user, brandId);
  const data = await brandRead(brandId, async (tx) => {
    const [run] = await tx<Record<string, unknown>[]>`select * from agent_runs where id = ${runId} and brand_id = ${brandId}`;
    if (!run) return null;
    const events = await tx<{ id: bigint; kind: string; tool_name: string | null; request_id: string | null; summary: string; data: unknown; usage: unknown; created_at: Date }[]>`
      select id, kind, tool_name, request_id, summary, data, usage, created_at from agent_events where run_id = ${runId} order by id`;
    const handoffs = await tx<{ to_role: string; to_run_id: string | null; created_at: Date }[]>`select to_role, to_run_id, created_at from agent_handoffs where from_run_id = ${runId}`;
    return { run, events, handoffs };
  });
  if (!data) notFound();
  const r = data.run as { role: keyof typeof ROLES; status: string; provider: string; model_id: string; prompt_version: string; actor: string; workspace: string | null; trigger_source: string; output: unknown; explanation: string | null; error: string | null; turns: number; input_tokens: number; output_tokens: number; cost_estimate_micros: bigint; created_at: Date; started_at: Date | null; finished_at: Date | null; subject_type: string | null; subject_id: string | null; batch_id: string | null };
  const last = data.events[data.events.length - 1];
  return (
    <>
      <PageHead title={`${ROLES[r.role]?.label ?? r.role} run`} intro={<>{r.explanation ?? r.error ?? "In progress"} <Link className="underline" href={`/b/${brandId}/settings/agents`}>All runs</Link></>} />
      <div className="mb-4 flex flex-wrap gap-2"><Tag tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status] ?? r.status}</Tag>{r.provider === "fixture" ? <Tag tone="warn">simulated fixture, not Claude</Tag> : <Tag>Claude</Tag>}</div>
      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="Run record">
          <dl className="grid grid-cols-[9rem_1fr] gap-1 text-sm">
            <dt className="text-ink-soft">Model</dt><dd>{r.model_id}</dd>
            <dt className="text-ink-soft">Instructions</dt><dd>{r.prompt_version}</dd>
            <dt className="text-ink-soft">Started by</dt><dd>{r.actor} ({r.trigger_source})</dd>
            <dt className="text-ink-soft">Workspace</dt><dd>{r.workspace ?? "—"}</dd>
            <dt className="text-ink-soft">Subject</dt><dd>{r.subject_type ?? "—"} {r.batch_id ? <Link className="underline" href={`/b/${brandId}/campaigns/scheduled/${r.batch_id}`}>open batch</Link> : null}</dd>
            <dt className="text-ink-soft">Turns</dt><dd>{r.turns}</dd>
            <dt className="text-ink-soft">Tokens</dt><dd>{r.input_tokens} in / {r.output_tokens} out</dd>
            <dt className="text-ink-soft">Cost estimate</dt><dd>US${(Number(r.cost_estimate_micros) / 1e6).toFixed(4)}</dd>
            <dt className="text-ink-soft">Queued</dt><dd>{when(r.created_at)}</dd>
            <dt className="text-ink-soft">Finished</dt><dd>{when(r.finished_at)}</dd>
          </dl>
        </Panel>
        <Panel title="Structured result">
          {r.output ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(r.output, null, 2)}</pre> : <p className="text-sm text-ink-soft">{r.error ? `No result: ${r.error}` : "Not submitted yet."}</p>}
          {data.handoffs.length ? <p className="mt-2 text-sm">Handed off to {data.handoffs.map((h) => ROLES[h.to_role as keyof typeof ROLES]?.label ?? h.to_role).join(", ")}.</p> : null}
        </Panel>
      </div>
      <Panel title="Recorded events" className="mt-4">
        <ol className="divide-y divide-rule text-sm">
          {data.events.map((e) => (
            <li key={String(e.id)} className="py-2">
              <div className="flex flex-wrap gap-2"><time className="text-ink-soft">{when(e.created_at)}</time><Tag>{e.kind}</Tag>{e.tool_name ? <code className="text-xs">{e.tool_name}</code> : null}{e.request_id ? <span className="text-xs text-ink-soft">request {e.request_id}</span> : null}</div>
              <p className="mt-1 break-words">{e.summary}</p>
              {e.kind === "tool_call" || e.kind === "tool_result" ? <details><summary className="cursor-pointer text-xs underline">Redacted data</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(e.data, null, 2)}</pre></details> : null}
            </li>
          ))}
        </ol>
      </Panel>
      {r.status === "queued" || r.status === "working" ? <div className="mt-4"><AgentFeed brandId={brandId} after={String(last?.id ?? 0)} runId={runId} /></div> : null}
    </>
  );
}
