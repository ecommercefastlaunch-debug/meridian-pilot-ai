import Link from "next/link";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, PageHead } from "@/ui/components";
import { when } from "@/ui/format";

const WHO: Record<string, string> = { user: "Person", agent: "Agent", system: "System" };

export default async function History({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ before?: string; who?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  await loadBrand(user, brandId);
  const before = sp.before && /^\d+$/.test(sp.before) ? BigInt(sp.before) : null;
  const who = sp.who && ["user", "agent", "system"].includes(sp.who) ? sp.who : null;
  const rows = await brandRead(brandId, (tx) => tx<{ id: bigint; actor: string; action: string; target: string | null; detail: Record<string, unknown>; created_at: Date; actor_name: string | null }[]>`
    select a.id, a.actor, a.action, a.target, a.detail, a.created_at, u.name as actor_name from audit_log a
    left join users u on a.actor like 'user:%' and u.id::text = substring(a.actor from 6)
    where a.brand_id = ${brandId} ${before ? tx`and a.id < ${before}` : tx``} ${who ? tx`and a.actor like ${who + ":%"}` : tx``}
    order by a.id desc limit 50`);
  const last = rows[rows.length - 1];
  return (
    <>
      <PageHead title="Activity history" intro="Every change, approval, block and evaluation, by person, agent or system. Entries cannot be edited or deleted." />
      <nav className="mb-4 flex gap-2 text-sm" aria-label="Filter by who acted">
        {[null, "user", "agent", "system"].map((w) => (
          <Link key={w ?? "all"} href={w ? `?who=${w}` : "?"} aria-current={who === w ? "true" : undefined} className={`rounded border px-2 py-1 ${who === w ? "border-steel bg-steel/20 text-ink" : "border-rule bg-card"}`}>{w ? `${WHO[w]}s` : "Everyone"}</Link>
        ))}
      </nav>
      {rows.length === 0 ? <Empty title="Nothing recorded yet" /> : (
        <ol className="divide-y divide-rule rounded-md border border-rule bg-card">
          {rows.map((r) => {
            const [kind, id] = r.actor.split(":");
            return (
              <li key={String(r.id)} className="grid gap-1 px-4 py-2 text-sm sm:grid-cols-[10rem_10rem_1fr]">
                <time className="text-ink-soft" dateTime={r.created_at.toISOString()}>{when(r.created_at)}</time>
                <span>{WHO[kind] ?? kind}: {r.actor_name ?? id?.replace(/_/g, " ")}</span>
                <span>
                  <strong className="font-medium">{r.action.replace(/[._]/g, " ")}</strong>
                  {r.target ? <span className="text-ink-soft"> · {r.target.length > 40 ? `${r.target.slice(0, 8)}…` : r.target}</span> : null}
                  {Object.keys(r.detail ?? {}).length ? <span className="block break-words text-xs text-ink-soft">{JSON.stringify(r.detail).slice(0, 220)}</span> : null}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {rows.length === 50 && last ? <p className="mt-3"><Link className="underline" href={`?before=${last.id}${who ? `&who=${who}` : ""}`}>Older entries</Link></p> : null}
    </>
  );
}
