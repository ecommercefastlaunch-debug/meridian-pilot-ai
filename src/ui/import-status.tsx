import type { CoverageRow } from "@/library/query";
import { ago } from "@/ui/format";

/** The Status cell of one import source in the Creatives page's Details: its error, or how far it got, what the owner can
 * act on (a completed read that left something out) and its notes. */
export function ImportSourceStatus({ row: r }: { row: Pick<CoverageRow, "lastError" | "complete" | "lastSuccessAt" | "note" | "attention"> }) {
  return (
    <>
      {r.lastError ? <span className="text-amber">{r.lastError}</span> : r.complete ? <span className="text-ink-soft">Complete{r.lastSuccessAt ? `, ${ago(r.lastSuccessAt)}` : ""}</span> : <span>Reading…</span>}
      {r.attention ? <span className="block text-amber">{r.attention}</span> : null}
      {r.note ? <span className="block text-ink-soft">{r.note}</span> : null}
    </>
  );
}
