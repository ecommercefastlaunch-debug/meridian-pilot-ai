"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/** Settings sections. Connections is tenant-wide, so it lives outside the brand path. */
export function SettingsNav({ brandId }: { brandId: string }) {
  const path = usePathname();
  const base = `/b/${brandId}/settings`;
  const items: Array<[string, string]> = [
    [`${base}/brand`, "Brand and offers"],
    [`${base}/automation`, "Automation and limits"],
    [`${base}/rules`, "Rules"],
    [`${base}/costs`, "Costs and margin"],
    [`${base}/research`, "Research"],
    [`${base}/agents`, "Agent activity"],
    [`${base}/activity`, "Activity history"],
    ["/connections", "Connections"],
  ];
  return (
    <nav aria-label="Settings">
      <ul className="flex gap-1 overflow-x-auto pb-1 md:flex-col md:overflow-visible">
        {items.map(([href, label]) => {
          const active = path.startsWith(href);
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={`flex min-h-11 items-center whitespace-nowrap rounded-[10px] px-3 text-[14px] ${active ? "bg-steel/15 text-ink" : "text-ink-soft hover:bg-raised hover:text-ink"}`}
              >
                {active ? <span aria-hidden className="mr-2 h-4 w-[3px] rounded bg-steel" /> : null}
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Tabs inside a section (Campaigns, Creatives). Hidden on pages that are a single item or a flow. */
export function SectionTabs({ label, items, hideOn }: { label: string; items: Array<{ href: string; label: string; exact?: boolean }>; hideOn?: string }) {
  const path = usePathname();
  if (hideOn && new RegExp(hideOn).test(path)) return null;
  return (
    <nav aria-label={label} className="mb-5 border-b border-rule">
      <ul className="-mb-px flex gap-1 overflow-x-auto">
        {items.map((t) => {
          const active = t.exact ? path === t.href : path.startsWith(t.href);
          return (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={active ? "page" : undefined}
                className={`inline-flex min-h-11 items-center whitespace-nowrap border-b-2 px-3 text-[14px] font-medium ${active ? "border-steel text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
              >
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
