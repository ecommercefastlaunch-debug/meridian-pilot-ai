"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * While something runs in the background (an import, a download), keep the page current without re-reading all of it
 * every few seconds: ask the server for a short fingerprint of the brand's background work (Postgres only) and re-read the
 * page only when it changes. The re-read keeps the address, so filters, the date range and the scroll position stay, and
 * the last good figures stay on screen until new ones arrive. Without a brand, or when the check fails, it falls back to
 * re-reading the page on the same interval.
 */
export function AutoRefresh({ active, brandId, everyMs = 5000 }: { active: boolean; brandId?: string; everyMs?: number }) {
  const router = useRouter();
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const t = setInterval(async () => {
      if (document.visibilityState !== "visible") return;
      if (!brandId) return router.refresh();
      try {
        const res = await fetch(`/api/b/${brandId}/sync-version`, { cache: "no-store", credentials: "same-origin" });
        if (!res.ok) throw new Error(String(res.status));
        const { v } = (await res.json()) as { v: string };
        if (stopped) return;
        if (last.current !== null && v !== last.current) router.refresh();
        last.current = v;
      } catch {
        if (!stopped) router.refresh();
      }
    }, everyMs);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [active, brandId, everyMs, router]);
  return null;
}
