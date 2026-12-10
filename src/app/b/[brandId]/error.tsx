"use client";

export default function BrandError({ reset }: { error: Error; reset: () => void }) {
  return (
    <div role="alert" className="rounded-md border-l-4 border-stop bg-card p-4">
      <p className="font-medium">This page could not load.</p>
      <p className="mt-1 text-sm text-ink-soft">No changes were made. Try again; if it keeps failing, check the worker and database status in the operator guide.</p>
      <button onClick={reset} className="mt-3 rounded bg-ink px-3 py-1.5 text-sm text-white">Try again</button>
    </div>
  );
}
