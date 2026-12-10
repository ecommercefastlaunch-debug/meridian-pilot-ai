"use client";

import { useEffect, useState } from "react";

/** The viewer's own local time for an instant (the owner-local view next to account-local time). */
export function LocalTime({ iso, prefix = "Your time: " }: { iso: string | null; prefix?: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!iso) return;
    const d = new Date(iso);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setText(`${d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} (${zone})`);
  }, [iso]);
  if (!iso || !text) return null;
  return <span className="text-xs text-ink-soft">{prefix}{text}</span>;
}
