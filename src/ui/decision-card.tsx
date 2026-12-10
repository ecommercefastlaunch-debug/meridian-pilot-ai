import { decideAction } from "@/app/actions";
import { Button, Tag } from "./components";
import { ACTION_LABEL, adsManagerUrl, money, when } from "./format";

export interface DecisionRow {
  id: string;
  action: string;
  target_meta_id: string | null;
  target_name: string | null;
  target_level: string | null;
  ad_account_meta_id: string | null;
  current_budget_minor: bigint | null;
  params: Record<string, unknown>;
  rationale: string;
  evidence: Record<string, unknown>;
  data_window: Record<string, unknown>;
  spend_at_risk_minor: bigint | null;
  currency: string | null;
  rule_ref: string;
  next_review_at: Date | null;
  proposed_by: string;
  version: number;
  input_hash: string;
  status: string;
  status_reason: string | null;
  created_at: Date;
  queued: boolean;
  proposer_name: string | null;
}

const STATUS_TONE: Record<string, "ok" | "warn" | "stop" | "neutral"> = {
  pending: "warn", approved: "ok", executed: "ok", executing: "neutral", blocked: "stop", failed: "stop", ambiguous: "stop", expired: "neutral", rejected: "neutral", superseded: "neutral", cancelled: "neutral",
};

export function whatChanges(d: DecisionRow): string {
  const target = d.target_name ?? d.target_meta_id ?? null;
  if (d.action === "change_budget") {
    const next = d.params.new_daily_budget_minor ? BigInt(String(d.params.new_daily_budget_minor)) : null;
    return `Daily budget of ${target}: ${money(d.current_budget_minor, d.currency)} → ${money(next, d.currency)}`;
  }
  if (d.action === "launch_test") return `Turn on the paused test${target ? ` "${target}"` : ""} at ${money(d.spend_at_risk_minor, d.currency)} a day`;
  if (d.action === "schedule_delivery") return `Schedule a paid test, up to ${money(d.spend_at_risk_minor, d.currency)} in total`;
  return `${ACTION_LABEL[d.action] ?? d.action}${target ? `: ${target}` : ""}${d.target_level ? ` (${d.target_level})` : ""}`;
}

export function DecisionCard({ d, brandId, canDecide, userId }: { d: DecisionRow; brandId: string; canDecide: boolean; userId: string }) {
  const win = d.data_window as { since?: string; until?: string; matured_until?: string };
  const own = d.proposed_by === `user:${userId}`;
  return (
    <article className="rounded-md border border-rule bg-card p-4" aria-labelledby={`d-${d.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={`d-${d.id}`} className="min-w-0 break-words font-semibold">{whatChanges(d)}</h3>
        <Tag tone={d.queued ? "neutral" : STATUS_TONE[d.status] ?? "neutral"}>{d.queued ? "queued to run" : d.status}</Tag>
      </div>
      <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div className="sm:col-span-2"><dt className="text-ink-soft">Why</dt><dd>{d.rationale}</dd></div>
        <div><dt className="text-ink-soft">Data window</dt><dd>{win.since ? `${win.since} to ${win.until}` : "Not time-based"}{win.matured_until ? ` (matured to ${win.matured_until})` : ""}</dd></div>
        <div><dt className="text-ink-soft">Spend at risk</dt><dd>{d.spend_at_risk_minor ? `${money(d.spend_at_risk_minor, d.currency)}${d.action === "schedule_delivery" ? " in total (maximum commitment)" : " a day"}` : "None (reduces or keeps spend)"}</dd></div>
        <div><dt className="text-ink-soft">Rule</dt><dd><code className="text-xs">{d.rule_ref}</code> · proposed by {d.proposed_by === `user:${userId}` ? "you" : d.proposer_name ?? d.proposed_by.replace(/^(agent|user):/, "$1 ").replace(/_/g, " ")}</dd></div>
        <div><dt className="text-ink-soft">Next review</dt><dd>{when(d.next_review_at)}</dd></div>
        {d.status_reason ? <div className="sm:col-span-2"><dt className="text-ink-soft">Status detail</dt><dd>{d.status_reason}</dd></div> : null}
      </dl>
      {d.target_meta_id && d.ad_account_meta_id ? (
        <p className="mt-2 text-xs"><a className="underline" target="_blank" rel="noreferrer" href={adsManagerUrl(d.ad_account_meta_id, d.target_meta_id)}>Open in Ads Manager</a></p>
      ) : null}
      {d.status === "pending" && !d.queued && canDecide ? (
        <form action={decideAction} className="mt-3 flex flex-wrap items-end gap-2 border-t border-rule pt-3">
          <input type="hidden" name="brandId" value={brandId} />
          <input type="hidden" name="returnTo" value={`/b/${brandId}/review`} />
          <input type="hidden" name="proposalId" value={d.id} />
          <input type="hidden" name="inputHash" value={d.input_hash} />
          <label className="min-w-48 flex-1 text-sm">
            <span className="sr-only">Note</span>
            <input name="note" placeholder="Note (optional)" className="w-full rounded border border-rule px-2 py-1.5" />
          </label>
          <Button name="decision" value="approve" disabled={own}>Approve version {d.version}</Button>
          <Button name="decision" value="reject" tone="quiet">Reject</Button>
          {own ? <p className="w-full text-xs text-ink-soft">You proposed this, so another approver must decide.</p> : <p className="w-full text-xs text-ink-soft">Approval covers this exact version only. If the numbers, limits or the object change, it expires.</p>}
        </form>
      ) : null}
    </article>
  );
}

export const DECISION_SELECT = `p.id, p.action, p.target_meta_id, p.target_level, p.params, p.rationale, p.evidence, p.data_window, p.spend_at_risk_minor, p.currency, p.rule_ref,
  p.next_review_at, p.proposed_by, p.version, p.input_hash, p.status, p.status_reason, p.created_at, o.name as target_name, o.daily_budget_minor as current_budget_minor,
  coalesce(o.ad_account_meta_id, p.params->>'ad_account_id') as ad_account_meta_id,
  exists (select 1 from jobs j where j.idempotency_key = 'exec:' || p.id || ':' || p.version and j.status in ('queued','running')) as queued,
  (select u.name from users u where 'user:' || u.id = p.proposed_by) as proposer_name`;
