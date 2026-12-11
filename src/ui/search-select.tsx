"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { matchesSearch } from "@/ui/account-filter";

export interface SearchOption {
  value: string; text: string; disabled?: boolean;
  /** Extra words the search also looks at, not shown (e.g. a Business Manager's ad account names). */
  keywords?: string;
}
export interface SearchGroup { label?: string; options: SearchOption[] }

/**
 * A dropdown that shows a search box when opened: click the field, type to narrow the list by any
 * words of the option's text, then click an option or use the arrow keys and Enter. Escape or a
 * click outside closes it. The value is submitted through a hidden field named `name`.
 */
export function SearchSelect({ id, name, label, value, onChange, groups, placeholder, required, disabled, searchLabel }: {
  id: string; name: string; label: string; value: string; onChange: (v: string) => void;
  groups: SearchGroup[];
  /** Shown when nothing is chosen, e.g. "Choose a Page…". */
  placeholder: string;
  required?: boolean; disabled?: boolean;
  /** Placeholder of the search box, e.g. "Search Business Managers". */
  searchLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const uid = useId();
  const listId = `${id}-list`;

  const all = useMemo(() => groups.flatMap((g) => g.options), [groups]);
  const chosen = all.find((o) => o.value === value);
  // a non-required field can be cleared back to "none"
  const shown = useMemo(() => groups
    .map((g) => ({ ...g, options: g.options.filter((o) => matchesSearch(o.keywords ? `${o.text} ${o.keywords}` : o.text, q)) }))
    .filter((g) => g.options.length > 0), [groups, q]);
  const flat = useMemo(() => [...(required ? [] : [{ value: "", text: placeholder }]), ...shown.flatMap((g) => g.options)], [shown, required, placeholder]);
  const pickable = (i: number) => !!flat[i] && !(flat[i] as SearchOption).disabled;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => {
    if (open) search.current?.focus();
  }, [open]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const openList = () => {
    if (disabled) return;
    setQ("");
    const at = flat.findIndex((o) => o.value === value);
    setActive(at >= 0 ? at : flat.findIndex((_, i) => pickable(i)));
    setOpen(true);
  };
  const choose = (i: number) => {
    if (!pickable(i)) return;
    onChange(flat[i].value);
    setOpen(false);
    document.getElementById(id)?.focus();
  };
  const move = (step: number) => {
    let i = active;
    for (let n = 0; n < flat.length; n++) {
      i = (i + step + flat.length) % flat.length;
      if (pickable(i)) return setActive(i);
    }
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") { e.preventDefault(); choose(active); }
    else if (e.key === "Escape") { e.preventDefault(); setOpen(false); document.getElementById(id)?.focus(); }
    else if (e.key === "Tab") setOpen(false);
  };

  let i = required ? 0 : 1;
  const optionEl = (o: SearchOption) => {
    const n = i++;
    const isActive = n === active;
    return (
      <li key={`${n}-${o.value}`} id={`${uid}-o${n}`} data-i={n} role="option" aria-selected={o.value === value} aria-disabled={o.disabled || undefined}
        onMouseEnter={() => !o.disabled && setActive(n)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(n)}
        className={`cursor-pointer rounded-md px-3 py-2 text-[14px] ${o.disabled ? "cursor-not-allowed text-ink-soft opacity-60" : isActive ? "bg-raised text-ink" : "text-ink"} ${o.value === value ? "font-semibold" : ""}`}>
        {o.text}
      </li>
    );
  };

  return (
    <div ref={wrap} className="relative grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1 text-sm">
      <span id={`${id}-label`} className="font-medium">{label}</span>
      <input type="hidden" name={name} value={value} />
      {/* lets the browser stop a submit with nothing chosen, as a required select would */}
      {required ? <input tabIndex={-1} aria-hidden required value={value} onChange={() => {}} className="pointer-events-none absolute bottom-0 left-4 h-px w-px opacity-0" /> : null}
      <button type="button" id={id} disabled={disabled} onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={(e) => { if (!open && (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ")) { e.preventDefault(); openList(); } }}
        aria-haspopup="listbox" aria-expanded={open} aria-labelledby={`${id}-label ${id}`}
        className="flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-[10px] border border-rule bg-paper px-3 py-2 text-left text-[15px] hover:border-steel focus:border-steel disabled:cursor-not-allowed disabled:opacity-60">
        <span className={`min-w-0 truncate ${chosen ? "" : "text-ink-soft"}`}>{chosen?.text ?? placeholder}</span>
        <svg aria-hidden viewBox="0 0 20 20" className={`h-4 w-4 shrink-0 text-ink-soft transition-transform ${open ? "rotate-180" : ""}`}><path fill="currentColor" d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4Z" /></svg>
      </button>
      {open ? (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 rounded-[10px] border border-rule bg-card p-2 shadow-lg shadow-black/40">
          <input ref={search} type="search" value={q} onChange={(e) => { setQ(e.target.value); setActive(required ? 0 : 1); }} onKeyDown={onKey}
            placeholder={`${searchLabel}…`} aria-label={searchLabel} role="combobox" aria-expanded aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={flat[active] ? `${uid}-o${active}` : undefined}
            className="w-full min-h-10 rounded-md border border-rule bg-paper px-3 py-1.5 text-[14px] focus:border-steel" />
          <p aria-live="polite" className="px-1 pt-1.5 text-xs text-ink-soft">
            {q ? `${shown.reduce((n, g) => n + g.options.length, 0)} of ${all.length} match` : `${all.length} to choose from`}
          </p>
          <ul ref={list} id={listId} role="listbox" aria-labelledby={`${id}-label`} className="mt-1 max-h-72 overflow-y-auto">
            {required ? null : (
              <li id={`${uid}-o0`} data-i={0} role="option" aria-selected={value === ""} onMouseEnter={() => setActive(0)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(0)}
                className={`cursor-pointer rounded-md px-3 py-2 text-[14px] text-ink-soft ${active === 0 ? "bg-raised" : ""}`}>{placeholder}</li>
            )}
            {shown.map((g, gi) => g.label ? (
              <li key={`g${gi}`} role="presentation">
                <p className="px-3 pb-1 pt-2 text-xs font-semibold text-ink-soft">{g.label}</p>
                <ul role="group" aria-label={g.label}>{g.options.map(optionEl)}</ul>
              </li>
            ) : g.options.map(optionEl))}
            {q && shown.length === 0 ? <li role="presentation" className="px-3 py-2 text-[14px] text-ink-soft">Nothing matches “{q}”.</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
