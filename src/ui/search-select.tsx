"use client";

import { useState } from "react";
import { matchesSearch } from "@/ui/account-filter";
import { inputCls } from "@/ui/components";

export interface SearchOption {
  value: string; text: string; disabled?: boolean;
  /** Extra words the search also looks at, not shown (e.g. a Business Manager's ad account names). */
  keywords?: string;
}
export interface SearchGroup { label?: string; options: SearchOption[] }

/**
 * A select with a search box above it: typing narrows the list by any words in the option's text.
 * The chosen option always stays in the list, so filtering never silently changes the choice.
 */
export function SearchSelect({ id, name, label, value, onChange, groups, placeholder, required, disabled, searchLabel }: {
  id: string; name: string; label: string; value: string; onChange: (v: string) => void;
  groups: SearchGroup[];
  /** Text of the empty first option, e.g. "Choose a Page…". */
  placeholder: string;
  required?: boolean; disabled?: boolean;
  /** What the search box looks for, e.g. "Search Business Managers". */
  searchLabel: string;
}) {
  const [q, setQ] = useState("");
  const total = groups.reduce((n, g) => n + g.options.length, 0);
  const hit = (o: SearchOption) => matchesSearch(o.keywords ? `${o.text} ${o.keywords}` : o.text, q);
  const shown = groups
    .map((g) => ({ ...g, options: g.options.filter((o) => o.value === value || hit(o)) }))
    .filter((g) => g.options.length > 0);
  const count = shown.reduce((n, g) => n + g.options.filter((o) => o.value !== value || hit(o)).length, 0);
  const pickFirst = () => {
    const first = shown.flatMap((g) => g.options).find((o) => !o.disabled && hit(o));
    if (first) onChange(first.value);
  };
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">{label}</label>
      {!disabled ? (
        <div className="relative">
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            // Enter picks the first match instead of submitting the form
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); pickFirst(); } }}
            placeholder={`${searchLabel}…`}
            aria-label={searchLabel}
            aria-controls={id}
            className={`${inputCls} min-h-9 py-1.5 pr-24 text-[14px]`}
          />
          {q ? <span aria-live="polite" className="pointer-events-none absolute right-9 top-1/2 -translate-y-1/2 text-xs text-ink-soft">{count} of {total}</span> : null}
        </div>
      ) : null}
      <select id={id} name={name} required={required} disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)} className={inputCls}>
        <option value={required ? "" : ""} disabled={required}>{q && count === 0 ? `Nothing matches “${q}”` : placeholder}</option>
        {shown.map((g, i) =>
          g.label ? (
            <optgroup key={g.label} label={g.label}>
              {g.options.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.text}</option>)}
            </optgroup>
          ) : (
            g.options.map((o) => <option key={`${i}-${o.value}`} value={o.value} disabled={o.disabled}>{o.text}</option>)
          ),
        )}
      </select>
    </div>
  );
}
