/**
 * Meridian AI parent mark with the Ads Pilot product name. The only decorative element in the
 * product: one meridian arc (a line of longitude) with a mint fix point, drawn near the mark.
 */
export function BrandMark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <svg viewBox="0 0 32 32" aria-hidden="true" className="h-8 w-8 shrink-0">
        <circle cx="16" cy="16" r="12.5" fill="none" stroke="#719EBB" strokeOpacity="0.35" strokeWidth="1.25" />
        <path d="M16 3.5C9.8 8.2 9.8 23.8 16 28.5" fill="none" stroke="#719EBB" strokeWidth="1.75" strokeLinecap="round" />
        <path d="M16 3.5C22.2 8.2 22.2 23.8 16 28.5" fill="none" stroke="#719EBB" strokeOpacity="0.35" strokeWidth="1.25" strokeLinecap="round" />
        <circle cx="11.4" cy="12.2" r="2.4" fill="#A8F5DF" />
      </svg>
      <span className="leading-tight">
        <span className="block text-[15px] font-semibold tracking-[-0.01em] text-ink">Ads Pilot</span>
        {compact ? null : <span className="block text-[11px] text-ink-soft">Meridian AI</span>}
      </span>
    </span>
  );
}
