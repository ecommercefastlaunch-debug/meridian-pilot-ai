import { requireUser } from "@/server/session";
import type { ExperimentAnalysis } from "@/domain/experiments";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead, Tag } from "@/ui/components";
import { money, num, pct, when } from "@/ui/format";

interface Exp {
  id: string; name: string; hypothesis: string; primary_variable: string; success_metric: string; method: string; allocation_bias_note: string | null; budget_minor: bigint | null; currency: string | null;
  duration_days: number; min_spend_minor: bigint; min_conversions: number; stop_rule: string | null; status: string; outcome: string | null; winner_variant_id: string | null;
  analysis: (Omit<ExperimentAnalysis, "observations"> & { observations: Array<Record<string, string | number | null> & { variantId: string; label: string }> }) | null;
  started_at: Date | null; ends_at: Date | null;
}
interface Finding { id: string; experiment_id: string; statement: string; kind: string; uncertainty: string; counterexamples: unknown[]; expires_at: Date | null; sample_sizes: Record<string, unknown> }

const OUTCOME: Record<string, { tone: "ok" | "warn" | "stop" | "neutral"; text: string }> = {
  winner: { tone: "ok", text: "winner found" }, inconclusive: { tone: "neutral", text: "inconclusive" }, evidence_incomplete: { tone: "stop", text: "evidence incomplete" }, stopped: { tone: "neutral", text: "stopped" },
};
const metric = (m: string) => m.replace(/_/g, " ");

export default async function Experiments({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  await loadBrand(user, brandId);
  const { exps, findings, history } = await brandRead(brandId, async (tx) => ({
    exps: await tx<Exp[]>`select * from experiments where brand_id = ${brandId} order by created_at desc limit 30`,
    findings: await tx<Finding[]>`select id, experiment_id, statement, kind, uncertainty, counterexamples, expires_at, sample_sizes from findings where brand_id = ${brandId} order by created_at desc`,
    history: await tx<{ target: string; created_at: Date; detail: { decision: string; evidence_notes?: string[] } }[]>`select target, created_at, detail from audit_log
      where brand_id = ${brandId} and action = 'experiment.evaluated' order by id desc limit 300`,
  }));
  return (
    <>
      <PageHead title="Experiments" intro="Each test is set up before launch with one variable, one success metric, a control, a budget, a length, minimum evidence and a stop rule. A winner is chosen once, at the end, from matured data. Inconclusive is a real result." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {exps.length === 0 ? <Empty title="No experiments yet">Launching two or more variants from the Launch page sets one up.</Empty> : (
        <ul className="space-y-4">
          {exps.map((e) => {
            const a = e.analysis;
            const o = e.outcome ? OUTCOME[e.outcome] : null;
            const evals = history.filter((h) => h.target === e.id);
            return (
              <li key={e.id} id={e.id} className="scroll-mt-24 rounded-[10px] border border-rule bg-card p-4 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h2 className="text-base font-semibold">{e.name}</h2>
                  <span className="flex gap-1"><Tag tone={e.status === "running" ? "warn" : "neutral"}>{e.status}</Tag>{o ? <Tag tone={o.tone}>{o.text}</Tag> : null}</span>
                </div>
                <p className="mt-1">{e.hypothesis}</p>
                <dl className="mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-3">
                  <div><dt className="text-ink-soft">Variable</dt><dd>{e.primary_variable}</dd></div>
                  <div><dt className="text-ink-soft">Judged on</dt><dd>{metric(e.success_metric)}</dd></div>
                  <div><dt className="text-ink-soft">Method</dt><dd>{e.method === "native_split" ? "Meta split test (randomised)" : "Directional comparison"}</dd></div>
                  <div><dt className="text-ink-soft">Budget</dt><dd>{money(e.budget_minor, e.currency)} a day for {e.duration_days} days</dd></div>
                  <div><dt className="text-ink-soft">Minimum evidence</dt><dd>{money(e.min_spend_minor, e.currency)} per variant and {e.min_conversions} results</dd></div>
                  <div><dt className="text-ink-soft">Runs</dt><dd>{when(e.started_at)} to {when(e.ends_at)}</dd></div>
                  {e.stop_rule ? <div className="sm:col-span-3"><dt className="text-ink-soft">Stop rule</dt><dd>{e.stop_rule}</dd></div> : null}
                  {e.allocation_bias_note ? <div className="sm:col-span-3"><dt className="text-ink-soft">Allocation bias</dt><dd>{e.allocation_bias_note}</dd></div> : null}
                </dl>
                {a ? (
                  <div className="mt-4 border-t border-rule pt-3">
                    <h3 className="font-semibold">Latest evaluation ({when(a.evaluatedAt)}, matured data to {a.window.maturityCutoff})</h3>
                    {!a.evidenceComplete ? (
                      <p role="alert" className="mt-2 border-l-4 border-stop pl-3">{a.evidenceNotes.join(" ")} Scaling is blocked until the outcome data is complete.</p>
                    ) : null}
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full min-w-[36rem] text-left">
                        <caption className="sr-only">Observations per variant</caption>
                        <thead className="text-xs text-ink-soft"><tr><th className="py-1 font-normal">Variant</th><th className="font-normal">Spend</th><th className="font-normal">Outbound clicks</th><th className="font-normal">CTR</th><th className="font-normal">Registrations</th><th className="font-normal">Paid</th><th className="font-normal">Cost per result</th><th className="font-normal">P(best)</th></tr></thead>
                        <tbody>
                          {a.observations.map((ob) => (
                            <tr key={ob.variantId} className="border-t border-rule">
                              <th scope="row" className="py-1 font-medium">{ob.label}{e.winner_variant_id === ob.variantId ? " (winner)" : ""}</th>
                              <td>{money(BigInt(String(ob.spendMinor ?? 0)), e.currency)}</td>
                              <td>{num(Number(ob.outboundClicks ?? 0))}</td>
                              <td>{pct(ob.ctr as number | null)}</td>
                              <td>{num(Number(ob.registrations ?? 0))}</td>
                              <td>{ob.paidEnrollments === null ? <span className="text-amber">Unknown</span> : num(Number(ob.paidEnrollments))}</td>
                              <td>{ob.costPerSuccessMinor === null ? "Unavailable" : money(Math.round(Number(ob.costPerSuccessMinor)), e.currency)}</td>
                              <td>{a.probabilityBest ? `${Math.round((a.probabilityBest[ob.variantId] ?? 0) * 100)}%` : "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <ul className="mt-2 list-disc space-y-0.5 pl-5 text-ink-soft">{a.narrative.map((n, i) => <li key={i}>{n}</li>)}</ul>
                  </div>
                ) : <p className="mt-3 text-ink-soft">Not evaluated yet. Evaluations run hourly once delivery starts.</p>}
                {evals.length ? (
                  <details className="mt-3">
                    <summary className="cursor-pointer">Evaluation history ({evals.length})</summary>
                    <ol className="mt-1 space-y-0.5 text-ink-soft">{evals.map((h, i) => <li key={i}>{when(h.created_at)}: {h.detail.decision.replace(/_/g, " ")}{h.detail.evidence_notes?.length ? ` (${h.detail.evidence_notes.join(" ")})` : ""}</li>)}</ol>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <h2 className="mb-3 mt-8 text-lg font-semibold">What this brand has learned</h2>
      {findings.length === 0 ? <Empty title="No findings yet">Findings are recorded when an experiment finishes, including inconclusive ones.</Empty> : (
        <ul className="space-y-3">
          {findings.map((f) => (
            <li key={f.id} className="rounded-md border border-rule bg-card p-4 text-sm">
              <p className="font-medium">{f.statement}</p>
              <p className="mt-1 text-ink-soft">{f.kind === "evidence" ? "Evidence from this brand's test" : "Hypothesis to test"} · {f.uncertainty} · valid until {when(f.expires_at)}</p>
              {f.counterexamples?.length ? <p className="mt-1">Counterexamples: {JSON.stringify(f.counterexamples).slice(0, 240)}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
