import Link from "next/link";
import type { ReactNode } from "react";

export const LEGAL_UPDATED = "December 11, 2026";
export const LEGAL_CONTACT = "ecommercefastlaunch@gmail.com";

/** Plain public page for the privacy policy and terms: readable without signing in. */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-12 text-[15px] leading-relaxed">
      <p className="mb-6 text-sm"><Link className="text-steel underline underline-offset-2" href="/login">Ads Pilot</Link></p>
      <h1 className="text-2xl font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-ink-soft">Last updated {LEGAL_UPDATED}</p>
      <div className="legal mt-6 space-y-4 [&_h2]:mt-8 [&_h2]:text-lg [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_ul]:space-y-1">{children}</div>
      <p className="mt-10 border-t border-rule pt-4 text-sm text-ink-soft">
        <Link className="underline underline-offset-2" href="/privacy">Privacy policy</Link> · <Link className="underline underline-offset-2" href="/terms">Terms of use</Link>
      </p>
    </main>
  );
}
