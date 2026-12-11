"use client";

import { useEffect, useRef, useState } from "react";
import { addDays, customRangeProblem, localToday, MAX_LOOKBACK_DAYS, parseRange, PRESETS, rangeValue, shortRange } from "./range";

/**
 * The top bar's date range: 1d (today), 7d, 14d, 30d, or Custom, which opens From and To date fields.
 * Dates are the ad account's local days, like Meta's. The chosen value is reported with onChange.
 */
export function DateRangePicker({ value, tz, onChange }: { value: string; tz: string | null; onChange: (v: string) => void }) {
  const today = localToday(tz);
  const current = parseRange(value, today) ?? { kind: "preset" as const, days: 7 };
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(current.kind === "custom" ? current.since : addDays(today, -6));
  const [to, setTo] = useState(current.kind === "custom" ? current.until : today);
  const [tried, setTried] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const problem = customRangeProblem(from, to, today);

  useEffect(() => {
    if (!open) return;
    first.current?.focus();
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const btn = (active: boolean) => `min-h-10 min-w-11 rounded-[8px] px-2.5 text-[14px] font-medium ${active ? "bg-steel/20 text-ink" : "text-ink-soft hover:text-ink"}`;
  const apply = () => {
    setTried(true);
    if (problem) return;
    onChange(rangeValue({ kind: "custom", since: from, until: to }));
    setOpen(false);
  };
  const field = "min-h-10 w-full rounded-md border border-rule bg-paper px-2 text-[14px] text-ink [color-scheme:dark] focus:border-steel";

  return (
    <div ref={wrap} className="relative shrink-0">
      <div className="flex rounded-[10px] border border-rule p-0.5" role="radiogroup" aria-label="Date range">
        {PRESETS.map((d) => (
          <button key={d} type="button" role="radio" aria-checked={current.kind === "preset" && current.days === d}
            title={d === 1 ? "Today so far" : `Last ${d} days, today included`}
            onClick={() => onChange(String(d))} className={btn(current.kind === "preset" && current.days === d)}>
            {d}d
          </button>
        ))}
        <button type="button" role="radio" aria-checked={current.kind === "custom"} aria-haspopup="dialog" aria-expanded={open}
          onClick={() => { setTried(false); setOpen((o) => !o); }} className={`${btn(current.kind === "custom")} whitespace-nowrap`}>
          {current.kind === "custom" ? shortRange(current.since, current.until) : "Custom"}
        </button>
      </div>
      {open ? (
        <div role="dialog" aria-label="Pick dates" className="absolute right-0 top-full z-40 mt-1 w-[17rem] rounded-[10px] border border-rule bg-card p-3 shadow-lg shadow-black/40">
          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-[13px] text-ink-soft">From
              <input ref={first} type="date" value={from} min={addDays(today, -MAX_LOOKBACK_DAYS)} max={today} onChange={(e) => setFrom(e.target.value)} className={field} />
            </label>
            <label className="grid gap-1 text-[13px] text-ink-soft">To
              <input type="date" value={to} min={addDays(today, -MAX_LOOKBACK_DAYS)} max={today} onChange={(e) => setTo(e.target.value)} className={field} />
            </label>
          </div>
          <p className="mt-2 min-h-5 text-[13px]" role={tried && problem ? "alert" : undefined}>
            {tried && problem ? <span className="text-stop">{problem}</span> : <span className="text-ink-soft">Days in {tz ?? "UTC"}, like Ads Manager.</span>}
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="min-h-10 rounded-[8px] px-3 text-[14px] text-ink-soft hover:text-ink">Cancel</button>
            <button type="button" onClick={apply} className="min-h-10 rounded-[8px] bg-mint px-3 text-[14px] font-semibold text-navy hover:bg-[#c3f9ea]">Show these dates</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
