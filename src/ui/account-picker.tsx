"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { chosenAccounts, chosenValue } from "./chosen-accounts";

type Acct = { metaId: string; name: string | null; label?: string | null; currency: string | null; timezone: string | null };
const nameOf = (a: Acct) => `${a.label ? `${a.label} · ` : ""}${a.name ?? a.metaId}`;

/**
 * The top bar's ad accounts: a button that opens a checkbox list. One ticked account can be changed;
 * two or more are shown together, read-only. The chosen ids are reported with onChange ("" = all).
 */
export function AccountPicker({ accounts, value, onChange }: { accounts: Acct[]; value: string; onChange: (v: string) => void }) {
  const current = chosenAccounts(accounts, value).map((a) => a.metaId);
  const all = accounts.map((a) => a.metaId);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>(current);
  const [shift, setShift] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const allBox = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // keep the list clear of the side navigation and inside the window; focus the first box
  useLayoutEffect(() => {
    if (!open) { setShift(0); return; }
    allBox.current?.focus();
    const el = pop.current;
    if (!el || getComputedStyle(el).position === "fixed") return;
    const r = el.getBoundingClientRect();
    const nav = document.querySelector<HTMLElement>("nav[aria-label=Main]");
    const minLeft = (nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().right : 0) + 8;
    const maxRight = window.innerWidth - 8;
    setShift(r.left < minLeft ? minLeft - r.left : r.right > maxRight ? maxRight - r.right : 0);
  }, [open]);

  const some = picked.length > 0 && picked.length < all.length;
  useEffect(() => { if (allBox.current) allBox.current.indeterminate = some; }, [some, open]);

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : all.filter((x) => x === id || p.includes(x))));
  const apply = () => {
    if (picked.length === 0) return;
    onChange(chosenValue(all, picked));
    setOpen(false);
    trigger.current?.focus();
  };

  const one = current.length === 1 ? accounts.find((a) => a.metaId === current[0])! : null;
  const label = one ? nameOf(one) : current.length === all.length ? `All ${all.length} accounts` : `${current.length} of ${all.length} accounts`;

  return (
    <div ref={wrap} className="relative min-w-0 shrink">
      <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={`Ad accounts: ${label}${one ? "" : ", read-only"}. Change accounts`}
        onClick={() => { if (!open) setPicked(current); setOpen((o) => !o); }}
        className={`inline-flex min-h-11 max-w-full items-center gap-2 rounded-[10px] border bg-paper px-3 text-[14px] text-ink ${open ? "border-steel" : "border-rule hover:border-steel"}`}>
        <span className="min-w-0 max-w-[10rem] truncate sm:max-w-[16rem]">{label}</span>
        {one ? (
          <span className="whitespace-nowrap text-ink-soft">{one.currency ?? "?"}<span className="hidden sm:inline"> · {one.timezone ?? "UTC"}</span></span>
        ) : (
          <span className="whitespace-nowrap rounded-full border border-rule px-2 text-[12px] leading-5 text-ink-soft">read-only</span>
        )}
        <svg aria-hidden viewBox="0 0 12 12" className={`h-3 w-3 shrink-0 text-ink-soft transition-transform ${open ? "rotate-180" : ""}`}><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
      </button>

      {open ? (
        <div ref={pop} role="dialog" aria-label="Choose ad accounts" style={shift ? { transform: `translateX(${shift}px)` } : undefined}
          className="fixed inset-x-2 top-24 z-50 rounded-[12px] border border-rule bg-card p-2 shadow-xl shadow-black/50 sm:absolute sm:inset-x-auto sm:left-0 sm:top-full sm:mt-2 sm:w-[24rem]">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-[8px] px-3 hover:bg-steel/10">
            <input ref={allBox} type="checkbox" checked={picked.length === all.length} onChange={() => setPicked(picked.length === all.length ? [] : all)}
              className="h-4 w-4 shrink-0 accent-[var(--color-mint)]" />
            <span className="font-medium">All accounts</span>
            <span className="ml-auto text-[13px] text-ink-soft">{picked.length} of {all.length}</span>
          </label>
          <ul className="mt-1 max-h-[50vh] overflow-y-auto border-t border-rule pt-1">
            {accounts.map((a) => (
              <li key={a.metaId}>
                <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-[8px] px-3 py-1.5 hover:bg-steel/10">
                  <input type="checkbox" checked={picked.includes(a.metaId)} onChange={() => toggle(a.metaId)} className="h-4 w-4 shrink-0 accent-[var(--color-mint)]" />
                  <span className="min-w-0">
                    <span className="block truncate text-[14px]">{nameOf(a)}</span>
                    <span className="block truncate text-[12px] text-ink-soft">{a.metaId} · {a.currency ?? "?"} · {a.timezone ?? "UTC"}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-rule px-1 pt-2">
            <p className="text-[13px]" aria-live="polite">
              {picked.length === 0 ? <span className="text-stop">Tick at least one account.</span>
                : picked.length === 1 ? <span className="text-ink-soft">One account: you can make changes.</span>
                : <span className="text-ink-soft">{picked.length} accounts together: read-only.</span>}
            </p>
            <div className="ml-auto flex gap-2">
              <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); }} className="min-h-9 rounded-[8px] px-3 text-[14px] text-ink-soft hover:text-ink">Cancel</button>
              <button type="button" onClick={apply} disabled={picked.length === 0}
                className="min-h-9 rounded-[8px] bg-mint px-3 text-[14px] font-semibold text-navy hover:bg-[#c3f9ea] disabled:cursor-not-allowed disabled:opacity-40">
                Show
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
