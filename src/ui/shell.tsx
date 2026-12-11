"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";

const ICONS: Record<string, ReactNode> = {
  home: <path d="M4 11.5 12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z" />,
  campaigns: <path d="M5 19V9m7 10V5m7 14v-7" />,
  creatives: (
    <>
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <path d="m4 16 4.5-4.5 3.5 3.5 2.5-2.5L20 18" />
    </>
  ),
  account: (
    <>
      <circle cx="12" cy="9" r="3.5" />
      <path d="M5.5 19.5c1.2-3 3.6-4.5 6.5-4.5s5.3 1.5 6.5 4.5" />
    </>
  ),
};

export function Icon({ name, className = "h-5 w-5" }: { name: keyof typeof ICONS | string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {ICONS[name]}
    </svg>
  );
}

function sections(brandId: string) {
  const base = `/b/${brandId}`;
  return [
    { key: "home", label: "Home", href: base, match: (p: string) => p === base || p.startsWith(`${base}/review`) },
    { key: "campaigns", label: "Campaigns", href: `${base}/campaigns`, match: (p: string) => p.startsWith(`${base}/campaigns`) },
    { key: "creatives", label: "Creatives", href: `${base}/creatives`, match: (p: string) => p.startsWith(`${base}/creatives`) },
  ];
}

/** Desktop rail and mobile bottom bar share the same three destinations. */
export function NavLinks({ brandId, badge, variant }: { brandId: string; badge: number; variant: "rail" | "bottom" }) {
  const path = usePathname();
  return (
    <>
      {sections(brandId).map((s) => {
        const active = s.match(path);
        const count = s.key === "home" && badge > 0 ? badge : 0;
        return (
          <li key={s.key} className={variant === "bottom" ? "flex-1" : ""}>
            <Link
              href={s.href}
              aria-current={active ? "page" : undefined}
              aria-label={count ? `${s.label}, ${count} need review` : undefined}
              className={`relative flex min-h-11 flex-col items-center justify-center gap-1 rounded-[10px] px-1 text-[12px] font-medium transition-colors ${
                variant === "rail" ? "w-[64px] py-2.5" : "py-1.5"
              } ${active ? "bg-steel/15 text-ink" : "text-ink-soft hover:bg-raised hover:text-ink"}`}
            >
              {active && variant === "rail" ? <span aria-hidden className="absolute -left-[10px] top-2.5 bottom-2.5 w-[3px] rounded-r bg-steel" /> : null}
              <span className={active ? "text-steel" : ""}><Icon name={s.key} /></span>
              {s.label}
              {count ? <span aria-hidden className="absolute right-2 top-1.5 min-w-[18px] rounded-full bg-mint px-1 text-center text-[11px] font-semibold leading-[18px] text-navy">{count}</span> : null}
            </Link>
          </li>
        );
      })}
    </>
  );
}

const setCookie = (name: string, value: string) => {
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${60 * 60 * 24 * 180}; samesite=lax`;
};

/**
 * The persistent scope: brand, ad account and date range. Choices are saved in a cookie so every
 * page opens with the same scope, and written to the URL so the current view can be bookmarked.
 */
export function ScopeBar({
  brandId,
  brands,
  accounts,
  saved,
  acctCookieName,
}: {
  brandId: string;
  brands: Array<{ id: string; name: string; is_demo: boolean }>;
  accounts: Array<{ metaId: string; name: string | null; label?: string | null; currency: string | null; timezone: string | null }>;
  saved: { days: number; acct: string | null };
  acctCookieName: string;
}) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const days = Number(sp.get("days")) || saved.days;
  const acctParam = sp.get("acct") ?? saved.acct;
  const acct = accounts.length === 1 ? accounts[0].metaId : accounts.some((a) => a.metaId === acctParam) ? acctParam! : "";

  const go = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) (v === null ? next.delete(k) : next.set(k, v));
    ["msg", "error", "review"].forEach((k) => next.delete(k));
    const qs = next.toString();
    router.replace(qs ? `${path}?${qs}` : path, { scroll: false });
    router.refresh();
  };
  const section = path.replace(`/b/${brandId}`, "").split("/")[1] ?? "";
  const sel = "min-h-11 max-w-[11rem] sm:max-w-[15rem] truncate rounded-[10px] border border-rule bg-paper pl-3 pr-8 text-[14px] text-ink hover:border-steel focus:border-steel";

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Scope">
      <label className="shrink-0">
        <select aria-label="Brand" className={sel} value={brandId} onChange={(e) => router.push(`/b/${e.target.value}${["campaigns", "creatives", "settings"].includes(section) ? `/${section}` : ""}`)}>
          {brands.map((b) => (
            <option key={b.id} value={b.id}>{b.name}{b.is_demo && !/demo/i.test(b.name) ? " (demo)" : ""}</option>
          ))}
        </select>
      </label>
      {accounts.length > 1 ? (
        <label className="order-last shrink-0 sm:order-none">
          <select
            aria-label="Ad account"
            className={sel}
            value={acct}
            onChange={(e) => {
              setCookie(acctCookieName, e.target.value);
              go({ acct: e.target.value || null });
            }}
          >
            <option value="">All accounts · read-only</option>
            {accounts.map((a) => (
              <option key={a.metaId} value={a.metaId}>{a.label ? `${a.label} · ` : ""}{a.name ?? a.metaId} · {a.currency ?? "?"} · {a.timezone ?? "UTC"}</option>
            ))}
          </select>
        </label>
      ) : accounts.length === 1 ? (
        <p className="order-last flex min-h-11 min-w-0 items-center whitespace-nowrap sm:order-none rounded-[10px] border border-rule px-3 text-[14px]" title={`${accounts[0].name ?? accounts[0].metaId} · ${accounts[0].currency ?? "?"} · ${accounts[0].timezone ?? "UTC"}`}>
          <span className="min-w-0 max-w-[10rem] truncate sm:max-w-[16rem]">{accounts[0].label ? `${accounts[0].label} · ` : ""}{accounts[0].name ?? accounts[0].metaId}</span>
          <span className="ml-2 whitespace-nowrap text-ink-soft">{accounts[0].currency ?? "?"}<span className="hidden sm:inline"> · {accounts[0].timezone ?? "UTC"}</span></span>
        </p>
      ) : null}
      <div className="flex shrink-0 rounded-[10px] border border-rule p-0.5" role="radiogroup" aria-label="Date range">
        {[7, 14, 30].map((d) => (
          <button
            key={d}
            type="button"
            role="radio"
            aria-checked={days === d}
            onClick={() => {
              setCookie("ap_days", String(d));
              go({ days: String(d) });
            }}
            className={`min-h-10 min-w-11 rounded-[8px] px-2.5 text-[14px] font-medium ${days === d ? "bg-steel/20 text-ink" : "text-ink-soft hover:text-ink"}`}
          >
            {d}d
          </button>
        ))}
      </div>
    </div>
  );
}
