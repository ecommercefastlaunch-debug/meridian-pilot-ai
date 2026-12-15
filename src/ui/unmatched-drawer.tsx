import Link from "next/link";
import { correctMatchAction } from "@/app/actions-attribution";
import { dateRange } from "@/cycle/numbers";
import { SidePanel } from "@/ui/dialog";
import { SubmitButton } from "@/ui/submit-button";
import { manilaTimeText } from "@/attribution/report";
import type { UnmatchedFilter } from "@/attribution/report";
import { FILTER_LABEL, FILTERS, LEAVE_UNMATCHED, orderRefText, REVIEW_UNMATCHED, ROUTE_TEXT, STAGE_LABEL, type posUnmatched } from "@/ui/pos-data";

type Drawer = Awaited<ReturnType<typeof posUnmatched>>;

const SMALL = "inline-flex min-h-11 items-center rounded-[10px] border border-rule px-3 text-[14px] hover:border-steel disabled:opacity-50";

/**
 * Review unmatched (design §12.5): a drawer over the current page (`?unmatched=1`, filter `&uf=`), for the page's dates. One
 * row per order: number, date, stage, route and the reason in plain words; no customer field exists to show. Only conflicts
 * have actions, and only for an owner (`canCorrect`): one "Use <ad name>" per ad id the order carried, and "Leave unmatched".
 * Anyone else sees the same rows and no control.
 */
export function UnmatchedDrawer(props: {
  data: Drawer;
  window: { from: string; to: string };
  filter: UnmatchedFilter;
  closeHref: string;
  filterHref: (f: UnmatchedFilter) => string;
  brandId: string;
  returnTo: string;
  canCorrect: boolean;
}) {
  const { data: d, filter } = props;
  const n = d.counts.all;
  const title = `${REVIEW_UNMATCHED} · ${dateRange(props.window)} · ${n === null ? "orders not all synced" : `${n} orders`}`;
  return (
    <SidePanel titleId="unmatched-title" closeHref={props.closeHref}>
      <div className="flex items-start gap-3 px-5 pb-3 pt-5 md:px-6">
        <h2 id="unmatched-title" tabIndex={-1} className="min-w-0 flex-1 break-words text-[20px] font-semibold leading-snug outline-none">{title}</h2>
        <Link href={props.closeHref} scroll={false} aria-label="Close" className="-mr-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink">
          <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </Link>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 pb-5 text-[14px] md:px-6">
        {d.error ? <p className="text-ink-soft">{d.error}</p> : (
          <>
            <nav aria-label="Filter" className="flex flex-wrap gap-1">
              {FILTERS.map((f) => (
                <Link key={f} href={props.filterHref(f)} scroll={false} aria-current={filter === f ? "true" : undefined}
                  className={`inline-flex min-h-11 items-center rounded-[10px] border px-3 text-[14px] ${filter === f ? "border-steel bg-steel/15" : "border-rule text-ink-soft hover:text-ink"}`}>
                  {FILTER_LABEL[f]}{f === "all" ? "" : ` (${d.counts[f] ?? "unavailable"})`}
                </Link>
              ))}
            </nav>
            {d.unavailable ? <p className="rounded-[10px] border border-amber/40 px-3 py-2">{d.unavailable}. Orders of the dates not synced yet are not listed.</p> : null}
            {(d.rows ?? []).length === 0 ? (
              <p className="text-ink-soft">{d.unavailable ? "No synced order of these dates is unmatched in this filter." : "No unmatched order in this filter."}</p>
            ) : (
              <ul className="divide-y divide-rule rounded-[10px] border border-rule">
                {d.rows!.map((o) => {
                  const conflict = d.conflicts.includes(o.orderId);
                  return (
                    <li key={o.orderId} className="space-y-1 px-3 py-2.5">
                      <p className="flex flex-wrap gap-x-3 gap-y-0.5">
                        <span className="font-medium">{orderRefText(o)}</span>
                        <span className="text-ink-soft">{manilaTimeText(o.placedAt).replace(/,.*$/, "")}</span>
                        <span>{STAGE_LABEL[o.stage] ?? o.stage}</span>
                        <span>{ROUTE_TEXT[o.route] ?? o.route}</span>
                      </p>
                      <p className="break-words">{o.reasonText}</p>
                      {conflict && props.canCorrect ? (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {o.candidates.map((ad) => (
                            <form key={ad} action={correctMatchAction}>
                              <input type="hidden" name="brandId" value={props.brandId} />
                              <input type="hidden" name="returnTo" value={props.returnTo} />
                              <input type="hidden" name="orderId" value={o.orderId} />
                              <input type="hidden" name="choice" value={`ad:${ad}`} />
                              <SubmitButton className={SMALL} pendingLabel="Saving…">Use {d.adNames[ad] ?? `ad ${ad}`}</SubmitButton>
                            </form>
                          ))}
                          <form action={correctMatchAction}>
                            <input type="hidden" name="brandId" value={props.brandId} />
                            <input type="hidden" name="returnTo" value={props.returnTo} />
                            <input type="hidden" name="orderId" value={o.orderId} />
                            <input type="hidden" name="choice" value="unattributed" />
                            <SubmitButton className={SMALL} pendingLabel="Saving…">{LEAVE_UNMATCHED}</SubmitButton>
                          </form>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </SidePanel>
  );
}
