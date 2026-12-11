import { shortRange } from "./range";

/**
 * Says plainly when the chosen dates reach back before what has been downloaded from Meta, instead of
 * showing those days as zero. Older days are added a month at a time with each hourly sync.
 */
export function HistoryNote({ from, since, prevSince }: { from: string | null; since: string; prevSince?: string }) {
  if (!from) return null;
  const f = shortRange(from, from);
  if (from > since)
    return <p className="mt-1 text-[14px] text-amber">Only days from {f} are downloaded from Meta so far, so these totals leave out the days before it. Older days are added a month at a time, once an hour.</p>;
  if (prevSince && from > prevSince)
    return <p className="mt-1 text-[14px] text-ink-soft">No comparison yet: the days before {f} are still being downloaded from Meta, a month at a time, once an hour.</p>;
  return null;
}
