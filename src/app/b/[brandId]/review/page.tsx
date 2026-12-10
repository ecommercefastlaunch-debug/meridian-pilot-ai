import Link from "next/link";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead } from "@/ui/components";
import { DECISION_SELECT, DecisionCard, type DecisionRow } from "@/ui/decision-card";
import { FocusReturn } from "@/ui/dialog";
import { loadReviewQueue, ReviewPanel, ReviewRow } from "@/ui/review";
import { readScope } from "@/ui/scope";

const FILTERS = [
  ["all", "Everything"],
  ["decisions", "Decisions"],
  ["alerts", "Alerts"],
] as const;

/** The full review queue behind Home's "Show all": every open decision and alert for the scope, plus what already ran. */
export default async function ReviewQueue({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; show?: string; review?: string; days?: string; acct?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const scope = await readScope(brandId, ctx.accounts, sp);
  const show = sp.show === "decisions" || sp.show === "alerts" ? sp.show : "all";
  const { queue, queued, recent } = await brandRead(brandId, async (tx) => ({
    queue: await loadReviewQueue(tx, brandId, scope.accountIds),
    queued: await tx.unsafe<DecisionRow[]>(
      `select ${DECISION_SELECT} from proposals p left join meta_objects o on o.meta_id = p.target_meta_id where p.brand_id = $1 and p.status = 'pending'
        and exists (select 1 from jobs j where j.idempotency_key = 'exec:' || p.id || ':' || p.version and j.status in ('queued','running')) order by p.created_at`,
      [brandId],
    ),
    recent: await tx.unsafe<DecisionRow[]>(
      `select ${DECISION_SELECT} from proposals p left join meta_objects o on o.meta_id = p.target_meta_id where p.brand_id = $1 and p.status <> 'pending' and p.created_at > now() - interval '14 days' order by p.created_at desc limit 30`,
      [brandId],
    ),
  }));
  const shown = queue.filter((i) => show === "all" || (show === "decisions" ? i.kind === "decision" : i.kind === "alert"));
  const attention = recent.filter((r) => ["blocked", "failed", "ambiguous"].includes(r.status));
  const base = `/b/${brandId}/review`;
  const q = (extra: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ show: show === "all" ? undefined : show, days: sp.days, acct: sp.acct, ...extra })) if (v) u.set(k, v);
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const open = sp.review ? queue.find((i) => i.key === sp.review) ?? null : null;
  return (
    <>
      <PageHead
        title="Needs review"
        intro={<>Mode: <strong className="font-medium text-ink">{ctx.policy.mode}</strong>. Agents and rules propose; only people approve, and the executor re-checks limits and live state before anything reaches Meta.</>}
        actions={<Link href={`/b/${brandId}`} className="inline-flex min-h-11 items-center text-[14px] text-steel hover:underline">Back to Home</Link>}
      />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <nav aria-label="Filter" className="mb-3 flex flex-wrap gap-1.5">
        {FILTERS.map(([k, label]) => (
          <Link key={k} href={q({ show: k === "all" ? undefined : k })} aria-current={show === k ? "true" : undefined} className={`inline-flex min-h-11 items-center rounded-[10px] border px-3.5 text-[14px] ${show === k ? "border-steel bg-steel/15" : "border-rule text-ink-soft hover:text-ink"}`}>
            {label} <span className="ml-1.5 text-ink-soft">{k === "all" ? queue.length : queue.filter((i) => (k === "decisions" ? i.kind === "decision" : i.kind === "alert")).length}</span>
          </Link>
        ))}
      </nav>
      <section aria-labelledby="pending">
        <h2 id="pending" className="sr-only">Open items</h2>
        {shown.length === 0 ? (
          <Empty title="Nothing open here">New items appear after each review cycle, when tracking or delivery needs you, or when someone proposes a change.</Empty>
        ) : (
          <ul className="rounded-[10px] border border-rule bg-card px-5">
            {shown.map((item) => (
              <ReviewRow key={item.key} item={item} href={`${base}${q({ review: item.key })}`} />
            ))}
          </ul>
        )}
      </section>
      {queued.length ? (
        <section aria-labelledby="queued" className="mt-8 space-y-3">
          <h2 id="queued" className="text-[19px] font-semibold">Approved, waiting to run ({queued.length})</h2>
          <p className="text-[14px] text-ink-soft">The executor re-checks limits and live state, sends the change, and reads it back from Meta.</p>
          {queued.map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
        </section>
      ) : null}
      {attention.length ? (
        <section aria-labelledby="attention" className="mt-8 space-y-3">
          <h2 id="attention" className="text-[19px] font-semibold">Could not run ({attention.length})</h2>
          <p className="text-[14px] text-ink-soft">Blocked changes were stopped by a limit or a safety check. Ambiguous ones were sent but Meta did not confirm; they are never retried automatically.</p>
          {attention.map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
        </section>
      ) : null}
      <details className="mt-8">
        <summary className="inline-flex min-h-11 cursor-pointer list-none items-center text-[15px] font-semibold hover:text-steel">Decided in the last 14 days ({recent.filter((r) => !attention.includes(r)).length})</summary>
        <div className="mt-3 space-y-3">
          {recent.filter((r) => !attention.includes(r)).map((d) => <DecisionCard key={d.id} d={d} brandId={brandId} canDecide={false} userId={user.id} />)}
        </div>
      </details>
      {open ? <ReviewPanel item={open} ctx={ctx} brandId={brandId} userId={user.id} closeHref={`${base}${q({})}`} /> : null}
      <FocusReturn open={!!open} />
    </>
  );
}
