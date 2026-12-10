export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-3">
      <p className="text-sm text-ink-soft">Loading saved data…</p>
      <div className="h-24 rounded-md border border-rule bg-card" />
      <div className="h-48 rounded-md border border-rule bg-card" />
    </div>
  );
}
