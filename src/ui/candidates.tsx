import { EXPLORE_NOTE, NEXT_TO_TEST, NO_PREVIEW, noNewTest, REVIEW_CANDIDATE, SOURCE_LABEL, STATUS, thumbAttrs, type CandidateRow } from "@/ui/candidates-data";

/**
 * "Next to test" (decision D20): the stored candidates in the noon plan's order, read only. One row each: its picture, then
 * label and value pairs stacked on a phone and side by side from 640 px. "Review candidate" opens the details in place
 * (no request, no change). No ids are shown. The picture is a plain image with no referrer in a fixed box; "No preview"
 * sits behind it, so it shows when there is no picture or the picture fails to load (an image with an empty alt draws
 * nothing when broken), with no script and no copy of the picture kept by us.
 */
export function NextToTest({ rows, source, hold, notSetUp }: { rows: CandidateRow[]; source?: string; hold?: string | null; notSetUp?: string | null }) {
  return (
    <section aria-labelledby="next-to-test" className="mb-6 rounded-[10px] border border-rule bg-card px-4 py-3">
      <h2 id="next-to-test" className="text-[18px] font-semibold">{NEXT_TO_TEST}</h2>
      {source ? <p className="mt-0.5 text-[13px] text-ink-soft">{source}</p> : null}
      {hold ? <p className="mt-2 break-words text-[14px] text-amber">{noNewTest(hold)}</p> : null}
      {notSetUp ? <p className="mt-2 break-words text-[14px] text-ink-soft">{notSetUp}</p> : null}
      {rows.length === 0 ? (
        <p className="mt-2 text-[14px] text-ink-soft">Nothing is ranked to test yet.</p>
      ) : (
        <ol className="mt-3 divide-y divide-rule">
          {rows.map((r) => (
            <li key={r.key} className="flex flex-col gap-3 py-3 sm:flex-row">
              <Thumb thumb={r.thumb} />
              <div className="min-w-0 flex-1 text-[14px]">
                <p className="break-words font-medium">
                  <span className="text-ink-soft">{r.rank}. </span>
                  {r.name}
                </p>
                {r.route === "explore" ? <p className="mt-0.5 text-[13px] text-ink-soft">{EXPLORE_NOTE}</p> : null}
                <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
                  <Pair label="Source">{SOURCE_LABEL[r.source]}</Pair>
                  {r.organic ? <Pair label="Organic signal">{r.organic}</Pair> : null}
                  {r.paid ? <Pair label="Paid results">{r.paid}</Pair> : null}
                  <Pair label="Status"><span className={statusTone(r.status)}>{r.status}</span></Pair>
                  {r.slot ? <Pair label="Next slot">{r.slot}</Pair> : null}
                </dl>
                <details className="mt-2">
                  <summary className="inline-flex min-h-11 cursor-pointer list-none items-center rounded-[8px] border border-rule px-3 text-[14px] font-medium hover:border-steel">
                    {REVIEW_CANDIDATE}
                  </summary>
                  <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
                    {r.why ? <Pair label="Why it ranks here">{r.why}</Pair> : null}
                    {r.hypothesis ? <Pair label="What a test checks">{r.hypothesis}</Pair> : null}
                  </dl>
                </details>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Pair({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-[13px] text-ink-soft">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

const statusTone = (s: string) => (s === STATUS.eligible ? "font-medium text-ledger" : s.startsWith("Blocked: ") ? "text-amber" : "");

function Thumb({ thumb }: { thumb: CandidateRow["thumb"] }) {
  return (
    <span className="relative block h-24 w-24 shrink-0 overflow-hidden rounded-[8px] border border-rule bg-paper">
      <span aria-hidden className="absolute inset-0 flex items-center justify-center px-1 text-center text-[11px] leading-tight text-ink-soft">{NO_PREVIEW}</span>
      {thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img {...thumbAttrs(thumb.src)} decoding="async" className="absolute inset-0 h-full w-full object-cover" />
      ) : null}
    </span>
  );
}
