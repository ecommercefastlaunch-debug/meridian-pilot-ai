import Link from "next/link";
import type { SortDir, SortKey } from "./campaign-data";
import { FIRST_DIR } from "./campaign-data";

export const SORT_WORDS: Record<SortKey, Record<SortDir, string>> = {
  spend: { desc: "highest first", asc: "lowest first" },
  results: { desc: "most first", asc: "fewest first" },
  cpr: { asc: "cheapest first", desc: "most expensive first" },
  status: { asc: "active first", desc: "paused first" },
};

/** A column title that sorts the list, with an up/down arrow. Clicking the sorted column flips it. */
export function SortHeader({ label, k, active, dir, href, right }: { label: string; k: SortKey; active: SortKey | null; dir: SortDir; href: (k: SortKey, d: SortDir) => string; right?: boolean }) {
  const on = active === k;
  const next: SortDir = on ? (dir === "asc" ? "desc" : "asc") : FIRST_DIR[k];
  return (
    <Link href={href(k, next)} scroll={false} aria-label={`${label}: sort ${SORT_WORDS[k][next]}${on ? `, now ${SORT_WORDS[k][dir]}` : ""}`}
      className={`group inline-flex min-h-8 items-center gap-1 ${right ? "justify-self-end" : ""} ${on ? "font-semibold text-ink" : "hover:text-ink"}`}>
      {label}
      <svg aria-hidden viewBox="0 0 12 16" className={`h-3.5 w-2.5 shrink-0 ${on ? "text-mint" : "text-ink-soft/50 group-hover:text-ink-soft"}`}>
        <path d="M6 1 10.5 6h-9z" fill="currentColor" opacity={on && dir === "desc" ? 0.25 : 1} />
        <path d="M6 15 1.5 10h9z" fill="currentColor" opacity={on && dir === "asc" ? 0.25 : 1} />
      </svg>
    </Link>
  );
}
