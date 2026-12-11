"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { addDays, customRangeProblem, localToday, MAX_CUSTOM_DAYS, MAX_LOOKBACK_DAYS, parseRange, presetLabel, QUICK, rangeValue, shortRange, spanDays } from "./range";

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const monthOf = (d: string) => d.slice(0, 7); // "2026-12"
function shiftMonth(m: string, n: number): string {
  const d = new Date(`${m}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}
const monthTitle = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const longDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
/** The month's days, padded with nulls so the first day sits under its weekday. */
function monthCells(m: string): (string | null)[] {
  const first = new Date(`${m}-01T00:00:00Z`);
  const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return [...Array<null>(first.getUTCDay()).fill(null), ...Array.from({ length: days }, (_, i) => `${m}-${String(i + 1).padStart(2, "0")}`)];
}

/**
 * The top bar's date range. One button shows the range; it opens two months (one on a phone) where a
 * click picks the first day and a second click the last, with 1D, 3D, 7D and Max underneath.
 * Days are the ad account's local days, like Ads Manager. The chosen value is reported with onChange.
 */
export function DateRangePicker({ value, tz, onChange }: { value: string; tz: string | null; onChange: (v: string) => void }) {
  const today = localToday(tz);
  const oldest = addDays(today, -MAX_LOOKBACK_DAYS);
  const current = parseRange(value, today) ?? { kind: "preset" as const, days: 7 };
  const curSince = current.kind === "custom" ? current.since : addDays(today, -(current.days - 1));
  const curUntil = current.kind === "custom" ? current.until : today;

  const [open, setOpen] = useState(false);
  // "Max" is longer than a range you can pick by hand, so the calendar opens with nothing selected
  const pickable = current.kind === "custom" || current.days <= MAX_CUSTOM_DAYS;
  const draftSince = pickable ? curSince : null;
  const draftUntil = pickable ? curUntil : null;
  const [start, setStart] = useState<string | null>(draftSince);
  const [end, setEnd] = useState<string | null>(draftUntil);
  const [hover, setHover] = useState<string | null>(null);
  const [view, setView] = useState(monthOf(curUntil)); // the right-hand month
  const [focus, setFocus] = useState(curUntil);
  const wrap = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const [shift, setShift] = useState(0);

  const reset = () => {
    setStart(draftSince); setEnd(draftUntil); setHover(null); setView(monthOf(curUntil)); setFocus(curUntil);
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // keep the open calendar clear of the side navigation and inside the window
  useLayoutEffect(() => {
    if (!open) { setShift(0); return; }
    const el = pop.current;
    if (!el || getComputedStyle(el).position === "fixed") return;
    const r = el.getBoundingClientRect();
    const nav = document.querySelector<HTMLElement>("nav[aria-label=Main]");
    const navRight = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().right : 0;
    const minLeft = navRight + 8;
    const maxRight = window.innerWidth - 8;
    const left = r.left - shift;
    const right = r.right - shift;
    setShift(left < minLeft ? minLeft - left : right > maxRight ? maxRight - right : 0);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusDay = (d: string) => grid.current?.querySelector<HTMLButtonElement>(`[data-date="${d}"]`)?.focus();
  // on opening, focus the range's last day; after an arrow key, the day moved to
  useLayoutEffect(() => { if (open) focusDay(focus); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    focusDay(focus);
  }, [focus, view]);

  const pick = (d: string) => {
    if (!start || end) { setStart(d); setEnd(null); }
    else if (d < start) { setEnd(start); setStart(d); }
    else setEnd(d);
    setFocus(d);
  };
  // while choosing the last day, the band follows the pointer (or keyboard focus)
  const lo = start && !end && hover ? (hover < start ? hover : start) : start;
  const hi = start && !end && hover ? (hover < start ? start : hover) : end;
  const since = start;
  const until = end ?? start;
  const problem = since && until ? customRangeProblem(since, until, today) : "Pick the first day.";
  const apply = () => {
    if (!since || !until || problem) return;
    // a range ending today that matches a quick choice is saved as that choice, so it keeps rolling forward
    const preset = until === today ? QUICK.find((q) => spanDays(since, until) === q.days) : undefined;
    onChange(preset ? String(preset.days) : rangeValue({ kind: "custom", since, until }));
    close();
  };

  const onGridKey = (e: ReactKeyboardEvent) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, PageUp: -30, PageDown: 30 };
    if (!(e.key in step)) return;
    e.preventDefault();
    let next = addDays(focus, step[e.key]);
    if (next > today) next = today;
    if (next < oldest) next = oldest;
    if (monthOf(next) > view) setView(monthOf(next));
    else if (monthOf(next) < shiftMonth(view, -1)) setView(shiftMonth(monthOf(next), 1));
    moved.current = true;
    setFocus(next);
    if (start && !end) setHover(next);
  };

  const label = current.kind === "preset" ? presetLabel(current.days) : shortRange(current.since, current.until);
  const quickActive = (days: number) => current.kind === "preset" && current.days === days;

  const month = (m: string, className = "") => (
    <div key={m} className={className}>
      <p className="mb-2 text-center text-[14px] font-semibold">{monthTitle(m)}</p>
      <div className="grid grid-cols-7 text-center text-[12px] text-ink-soft" aria-hidden>
        {WEEKDAYS.map((w) => <span key={w} className="py-1">{w}</span>)}
      </div>
      <div className="grid grid-cols-7 gap-y-0.5">
        {monthCells(m).map((d, i) => {
          if (!d) return <span key={`x${i}`} />;
          const off = d > today || d < oldest;
          const edge = d === lo || d === hi;
          const inside = !!lo && !!hi && d > lo && d < hi;
          const band = !!lo && !!hi && lo !== hi && (inside || edge);
          return (
            <div key={d} className={`flex h-9 items-center justify-center ${band ? "bg-steel/20" : ""} ${band && d === lo ? "rounded-l-full" : ""} ${band && d === hi ? "rounded-r-full" : ""}`}>
              <button type="button" data-date={d} disabled={off} tabIndex={d === focus ? 0 : -1}
                aria-label={`${longDate(d)}${d === today ? ", today" : ""}`} aria-pressed={edge}
                onClick={() => pick(d)} onMouseEnter={() => setHover(d)}
                className={`relative h-9 w-9 rounded-full text-[14px] tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-mint ${
                  off ? "cursor-default text-ink-soft/30" : edge ? "bg-mint font-semibold text-navy" : "text-ink hover:bg-steel/30"}`}>
                {Number(d.slice(8))}
                {d === today && !edge ? <span aria-hidden className="absolute bottom-1 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-mint" /> : null}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );

  const summary = since && until && !problem
    ? `${shortRange(since, until)} · ${spanDays(since, until) === 1 ? "1 day" : `${spanDays(since, until)} days`} · ${tz ?? "UTC"}${!end ? ". Click another day to end the range, or show this one day." : ""}`
    : null;

  return (
    <div ref={wrap} className="relative shrink-0">
      <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open}
        aria-label={`Date range: ${label}. Change dates`}
        onClick={() => { if (!open) reset(); setOpen((o) => !o); }}
        className={`inline-flex min-h-10 items-center gap-2 rounded-[10px] border px-3 text-[14px] font-medium text-ink ${open ? "border-steel" : "border-rule hover:border-steel"}`}>
        <svg aria-hidden viewBox="0 0 24 24" className="h-4 w-4 text-ink-soft" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <rect x="3.5" y="5" width="17" height="15" rx="2" /><path d="M3.5 10h17M8 3v4M16 3v4" />
        </svg>
        <span className="whitespace-nowrap">{label}</span>
        <svg aria-hidden viewBox="0 0 12 12" className={`h-3 w-3 text-ink-soft transition-transform ${open ? "rotate-180" : ""}`}><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
      </button>

      {open ? (
        <div ref={pop} role="dialog" aria-label="Choose dates" style={shift ? { transform: `translateX(${shift}px)` } : undefined}
          className="fixed inset-x-2 top-24 z-50 rounded-[12px] border border-rule bg-card p-4 shadow-xl shadow-black/50 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[21rem] lg:w-[38rem]">
          <div className="relative">
            <button type="button" aria-label="Previous month" onClick={() => setView(shiftMonth(view, -1))}
              disabled={shiftMonth(view, -1) < monthOf(oldest)}
              className="absolute -top-1.5 left-0 grid h-9 w-9 place-items-center rounded-full text-ink-soft hover:bg-steel/20 hover:text-ink disabled:opacity-30">
              <svg aria-hidden viewBox="0 0 12 12" className="h-3.5 w-3.5"><path d="M7.5 2.5 4 6l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
            </button>
            <button type="button" aria-label="Next month" onClick={() => setView(shiftMonth(view, 1))} disabled={view >= monthOf(today)}
              className="absolute -top-1.5 right-0 grid h-9 w-9 place-items-center rounded-full text-ink-soft hover:bg-steel/20 hover:text-ink disabled:opacity-30">
              <svg aria-hidden viewBox="0 0 12 12" className="h-3.5 w-3.5"><path d="M4.5 2.5 8 6 4.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
            </button>
            <div ref={grid} onKeyDown={onGridKey} onMouseLeave={() => setHover(null)} className="grid gap-6 lg:grid-cols-2">
              {month(shiftMonth(view, -1), "hidden lg:block")}
              {month(view)}
            </div>
          </div>

          <p className="mt-3 min-h-5 text-[13px]" aria-live="polite">
            {summary ? <span className="text-ink-soft">{summary}</span> : since && until && problem ? <span className="text-stop">{problem}</span> : <span className="text-ink-soft">Click the first day, then the last.</span>}
          </p>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
            <div className="flex rounded-[10px] border border-rule p-0.5" role="group" aria-label="Quick ranges">
              {QUICK.map((q) => (
                <button key={q.days} type="button" title={q.title} aria-pressed={quickActive(q.days)}
                  onClick={() => { onChange(String(q.days)); close(); }}
                  className={`min-h-9 min-w-11 rounded-[8px] px-2.5 text-[14px] font-medium ${quickActive(q.days) ? "bg-steel/20 text-ink" : "text-ink-soft hover:text-ink"}`}>
                  {q.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => close()} className="min-h-9 rounded-[8px] px-3 text-[14px] text-ink-soft hover:text-ink">Cancel</button>
              <button type="button" onClick={apply} disabled={!!problem}
                className="min-h-9 rounded-[8px] bg-mint px-3 text-[14px] font-semibold text-navy hover:bg-[#c3f9ea] disabled:cursor-not-allowed disabled:opacity-40">
                Show these dates
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
