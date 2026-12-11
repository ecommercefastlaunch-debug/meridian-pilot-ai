import Link from "next/link";
import { saveLearningAction } from "@/app/actions-launch";
import { SubmitButton } from "@/ui/submit-button";
import { ATTRIBUTION_LAG_DAYS, RESULT_LABEL, ctr, perUnit, roas, type AudienceResult, type AudienceTestGroup, type Totals } from "@/audience/monitor";
import { Tag } from "@/ui/components";
import { adsManagerUrl, ago, money, num, pct, when } from "@/ui/format";

const STRATEGY: Record<string, string> = { broad: "Broad", interest: "Interests", lookalike: "Lookalike", retargeting: "Retargeting" };
const ATTR_LABEL: Record<string, string> = { account_default: "Account default", "7d_click_1d_view": "7-day click, 1-day view", "7d_click": "7-day click", "1d_click": "1-day click" };
const cell = "whitespace-nowrap px-3 py-2 text-right tabular-nums";
const head = "px-3 py-2 text-right font-medium";

function Metrics({ m, currency, event }: { m: Pick<Totals, "spend" | "impressions" | "linkClicks" | "purchases" | "value">; currency: string; event: string }) {
  const cpc = perUnit(m.spend, m.linkClicks);
  const cpp = perUnit(m.spend, m.purchases);
  const r = roas(m.value, m.spend);
  return (
    <>
      <td className={cell}>{money(m.spend, currency)}</td>
      <td className={cell}>{num(m.impressions)}</td>
      <td className={cell}>{m.impressions > 0n ? pct(ctr(m.linkClicks, m.impressions)) : "—"}</td>
      <td className={cell}>{cpc === null ? "—" : money(cpc, currency)}</td>
      <td className={cell}>{num(m.purchases)}</td>
      <td className={cell}>{cpp === null ? "—" : money(cpp, currency)}</td>
      <td className={cell}>{r === null || (event !== "purchase" && m.value === 0n) ? "—" : `${r.toFixed(2)}×`}</td>
    </>
  );
}

function Row({ r, event }: { r: AudienceResult; event: string }) {
  return (
    <>
      <tr className="border-t border-rule align-top">
        <th scope="row" className="px-3 py-2 text-left font-normal">
          <span className="font-medium">{r.name}</span>
          <span className="block text-[12px] text-ink-soft">{STRATEGY[r.strategy] ?? r.strategy} · {r.adsetId}{r.adsetId && r.adAccountId ? <> · <a className="text-steel underline" href={adsManagerUrl(r.adAccountId, r.adsetId)} target="_blank" rel="noreferrer">Ads Manager</a></> : null}</span>
        </th>
        <td className="px-3 py-2 text-left">{r.status ? r.status.toLowerCase().replace(/_/g, " ") : "—"}</td>
        <Metrics m={r} currency={r.currency} event={event} />
        <td className="px-3 py-2 text-left"><Tag tone={r.decision.tone}>{r.decision.label}</Tag></td>
      </tr>
      <tr>
        <td colSpan={10} className="px-3 pb-2">
          <details className="text-[13px]">
            <summary className="cursor-pointer text-steel">Targeting Meta applied, and why this decision</summary>
            <div className="mt-1 grid gap-1 rounded-[10px] bg-raised px-3 py-2">
              <p>{r.decision.why}</p>
              {r.readback?.lines.length ? <ul>{r.readback.lines.map((l) => <li key={l}>{l}</li>)}</ul> : <p className="text-ink-soft">No read-back saved for this ad set.</p>}
              {r.readback?.checked_at ? <p className="text-ink-soft">Read back from Meta {ago(r.readback.checked_at)}.</p> : null}
              {r.controls.strict?.length ? <p><span className="text-ink-soft">Strict:</span> {r.controls.strict.join(", ")}</p> : null}
              {r.controls.suggestions?.length ? <p><span className="text-ink-soft">Suggestions Meta may go beyond:</span> {r.controls.suggestions.join(", ")}</p> : null}
              {r.controls.expansion ? <p><span className="text-ink-soft">Expansion:</span> {r.controls.expansion}</p> : null}
            </div>
          </details>
        </td>
      </tr>
    </>
  );
}

function Table({ rows, caption, totals, event }: { rows: AudienceResult[]; caption: string; totals: Totals[] | null; event: string }) {
  const L = RESULT_LABEL[event] ?? { one: "result", many: "Results" };
  return (
    <div className="overflow-x-auto rounded-[10px] border border-rule bg-card">
      <table className="w-full min-w-[960px] text-[14px]">
        <caption className="px-3 pt-2 text-left text-[13px] font-semibold text-ink-soft">{caption}</caption>
        <thead>
          <tr className="text-[13px] text-ink-soft">
            <th scope="col" className="px-3 py-2 text-left font-medium">Audience</th>
            <th scope="col" className="px-3 py-2 text-left font-medium">Status</th>
            <th scope="col" className={head}>Spend</th>
            <th scope="col" className={head}>Impressions</th>
            <th scope="col" className={head}>Link CTR</th>
            <th scope="col" className={head}>Link CPC</th>
            <th scope="col" className={head}>{L.many}</th>
            <th scope="col" className={head}>Cost per {L.one}</th>
            <th scope="col" className={head}>ROAS</th>
            <th scope="col" className="px-3 py-2 text-left font-medium">Decision</th>
          </tr>
        </thead>
        <tbody>{rows.map((r) => <Row key={r.audienceId} r={r} event={event} />)}</tbody>
        {totals?.length ? (
          <tfoot>
            {totals.map((t) => (
              <tr key={t.currency} className="border-t-2 border-rule font-medium">
                <th scope="row" className="px-3 py-2 text-left">Total{totals.length > 1 ? ` in ${t.currency}` : ""}</th>
                <td className="px-3 py-2 text-left text-[12px] font-normal text-ink-soft">weighted</td>
                <Metrics m={t} currency={t.currency} event={event} />
                <td />
              </tr>
            ))}
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

/** "Audience test": each test's ad sets side by side, grouped by post and by test. */
export function AudienceTests({ groups, attribution, choices, filterHref, since, until, brandId, back, canEdit, learnings }: {
  groups: AudienceTestGroup[]; attribution: string; choices: string[]; filterHref: (attr: string) => string; since: string; until: string; brandId: string; back: string; canEdit: boolean;
  learnings: Array<{ version: number; batch_id: string | null; finding: string; created_at: Date }>;
}) {
  if (!groups.length) return null;
  const byPost = new Map<string, AudienceTestGroup[]>();
  for (const g of groups) byPost.set(g.postId ?? "unknown", [...(byPost.get(g.postId ?? "unknown") ?? []), g]);
  const lagFrom = new Date(Date.parse(`${until}T00:00:00Z`) - (ATTRIBUTION_LAG_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  return (
    <section id="audience-test" aria-labelledby="c-aud" className="mb-7 scroll-mt-24">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="c-aud" className="text-[19px] font-semibold">Audience test</h2>
        <nav aria-label="Attribution" className="flex flex-wrap items-center gap-1 text-[13px]">
          <span className="text-ink-soft">Attribution:</span>
          {choices.map((a) => (
            <Link key={a} href={filterHref(a)} aria-current={a === attribution ? "true" : undefined} className={`rounded-[10px] border px-2 py-1 ${a === attribution ? "border-steel font-medium" : "border-rule hover:border-steel"}`}>{ATTR_LABEL[a] ?? a}</Link>
          ))}
        </nav>
      </div>
      <p className="mb-3 text-[13px] text-ink-soft">
        {since} to {until}, from Meta&apos;s numbers per ad set. Totals are weighted (from summed spend, clicks and purchases) and never mix currencies. Results and ROAS are Meta-attributed (ROAS from purchase value), not revenue or profit.
        {" "}Days from {lagFrom} can still change as Meta attributes late conversions.
      </p>
      {[...byPost.entries()].map(([post, tests]) => (
        <div key={post} className="mb-5">
          <h3 className="mb-2 text-[15px] font-semibold">Post {post}</h3>
          {tests.map((g) => (
            <article key={g.batchId} className="mb-4">
              <p className="mb-1.5 flex flex-wrap items-center gap-x-2 text-[13px] text-ink-soft">
                <span className="font-medium text-ink">{g.name}</span>
                <span>{g.startAt ? `${when(g.startAt)} to ${when(g.endAt)}` : ""}</span>
                {g.targetCpaMinor ? <span>· judged on {(RESULT_LABEL[g.event]?.many ?? "results").toLowerCase()}, target {money(g.targetCpaMinor, g.prospecting[0]?.currency ?? g.retargeting[0]?.currency ?? null)} each</span> : null}
                {g.targetRoas ? <span>· target ROAS {g.targetRoas}×</span> : null}
                <span>· last synced {g.lastSync ? ago(g.lastSync) : "not yet"}</span>
                <span>· planned with media-buyer {g.skillVersion ?? "?"} ({g.planSource === "model" ? "Claude" : "rules"})</span>
              </p>
              {g.prospecting.length ? <Table rows={g.prospecting} totals={g.totals} event={g.event} caption="New people: compared with each other (observational unless run as a Meta A/B test)" /> : null}
              {g.retargeting.length ? <div className="mt-2"><Table rows={g.retargeting} totals={null} event={g.event} caption="People who already know you: read on their own" /></div> : null}
              {learnings.filter((l) => l.batch_id === g.batchId).map((l) => <p key={l.version} className="mt-2 text-[13px]"><span className="font-medium">Learning {l.version}</span> <span className="text-ink-soft">({when(l.created_at)})</span>: {l.finding}</p>)}
              {canEdit && g.prospecting.some((r) => r.spend > 0n) ? (
                <form action={saveLearningAction} className="mt-2">
                  <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="batchId" value={g.batchId} /><input type="hidden" name="back" value={back} />
                  <SubmitButton className="text-[13px] text-steel underline-offset-2 hover:underline" pendingLabel="Saving…">Save what this test showed as a learning</SubmitButton>
                  <span className="ml-2 text-[12px] text-ink-soft">Uses the whole test window; the next proposals for this brand see it.</span>
                </form>
              ) : null}
            </article>
          ))}
        </div>
      ))}
      <p className="text-[13px] text-ink-soft">Decisions are suggestions from the test&apos;s rules. Pausing or moving budget goes through Needs review above and waits for your approval.</p>
    </section>
  );
}
