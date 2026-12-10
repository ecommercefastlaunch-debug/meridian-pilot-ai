"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function BrandNav({ brandId, pending, critical }: { brandId: string; pending: number; critical: number }) {
  const path = usePathname();
  const base = `/b/${brandId}`;
  const items: Array<[string, string, number?]> = [
    ["", "Overview"],
    ["/decisions", "Decisions", pending + critical],
    ["/campaigns", "Campaigns"],
    ["/schedule", "Schedule"],
    ["/drive", "Drive inbox"],
    ["/agents", "Agents"],
    ["/creative", "Creative"],
    ["/videos", "Videos"],
    ["/launch", "Launch"],
    ["/experiments", "Experiments"],
    ["/rules", "Rules"],
    ["/profit", "Profit"],
    ["/research", "Research"],
    ["/history", "History"],
    ["/autopilot", "Autopilot"],
    ["/setup", "Brand setup"],
  ];
  return (
    <nav aria-label="Brand sections">
      <ul className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
        {items.map(([suffix, label, count]) => {
          const href = base + suffix;
          const active = suffix === "" ? path === base : path.startsWith(href);
          return (
            <li key={label}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={`flex items-center justify-between gap-3 whitespace-nowrap rounded px-3 py-1.5 text-sm ${active ? "bg-ink text-white" : "hover:bg-card"}`}
              >
                {label}
                {count ? <span className={`rounded-full px-1.5 text-xs ${active ? "bg-white text-ink" : "bg-amber-soft text-amber"}`}>{count}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
