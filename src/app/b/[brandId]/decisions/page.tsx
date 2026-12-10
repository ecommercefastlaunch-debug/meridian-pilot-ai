import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead } from "@/ui/components";
import { DECISION_SELECT, DecisionCard, type DecisionRow } from "@/ui/decision-card";

export default async function Decisions({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const { pending, recent } = await brandRead(brandId, async (tx) => ({
    pending: await tx.unsafe<DecisionRow[]>(`select ${DECISION_SELECT} from proposals p left join meta_objects o on o.meta_id = p.target_meta_id where p.brand_id = $1 and p.status = 'pending' order by p.created_at`, [brandId]),
    recent: await tx.unsafe<DecisionRow[]>(`select ${DECISION_SELECT} from proposals p left join meta_objects o on o.meta_id = p.target_meta_id where p.brand_id = $1 and p.status <> 'pending' and p.created_at > now() - interval '14 days' order by p.created_at desc limit 30`, [brandId]),
  }));
  const canDecide = ctx.role === "owner" || ctx.role === "approver";
  const waiting = pending.filter((d) => !d.queued);
  const queued = pending.filter((d) => d.queued);
  const attention = recent.filter((r) => ["blocked", "failed", "ambiguous"].includes(r.status));
  return (
    <>
      <PageHead title="Decisions" intro={`Mode: ${ctx.policy.mode}. Agents propose; only people approve, and only the executor sends changes to Meta after re-checking limits and live state.`} />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <section aria-labelledby="pending" className="space-y-3">
        <h2 id="pending" className="text-lg font-semibold">Waiting for a decision ({waiting.length})</h2>
        {waiting.length === 0 ? <Empty title="Nothing waiting">New proposals appear here after each hourly review or when someone asks for a change.</Empty> : waiting.map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={canDecide} userId={user.id} />)}
      </section>
      {queued.length ? (
        <section aria-labelledby="queued" className="mt-8 space-y-3">
          <h2 id="queued" className="text-lg font-semibold">Queued to run ({queued.length})</h2>
          <p className="text-sm text-ink-soft">Allowed by role or Autopilot rules. The executor re-checks limits and live state, sends the change, and reads it back from Meta.</p>
          {queued.map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
        </section>
      ) : null}
      {attention.length ? (
        <section aria-labelledby="attention" className="mt-8 space-y-3">
          <h2 id="attention" className="text-lg font-semibold">Could not run ({attention.length})</h2>
          <p className="text-sm text-ink-soft">Blocked changes were stopped by a limit or a safety check. Ambiguous ones were sent but Meta did not confirm; they are never retried automatically.</p>
          {attention.map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
        </section>
      ) : null}
      <section aria-labelledby="recent" className="mt-8 space-y-3">
        <h2 id="recent" className="text-lg font-semibold">Recent (14 days)</h2>
        {recent.filter((r) => !attention.includes(r)).map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
      </section>
    </>
  );
}
