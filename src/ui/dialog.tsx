"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";

const RETURN_KEY = "ap-return-focus";

/** A Review link that remembers itself, so focus can come back to it when the panel closes. */
export function ReviewTrigger({ href, id, children, className, label }: { href: string; id: string; children: ReactNode; className: string; label: string }) {
  return (
    <Link id={id} href={href} scroll={false} aria-label={label} className={className} onClick={() => sessionStorage.setItem(RETURN_KEY, id)}>
      {children}
    </Link>
  );
}

/** Put focus back on the Review button that opened the last panel (after it closes or after a decision). */
export function FocusReturn({ open }: { open: boolean }) {
  useEffect(() => {
    if (open) return;
    const id = sessionStorage.getItem(RETURN_KEY);
    if (!id) return;
    sessionStorage.removeItem(RETURN_KEY);
    const el = document.getElementById(id);
    (el ?? document.getElementById("main"))?.focus({ preventScroll: false });
  }, [open]);
  return null;
}

/**
 * Side panel on desktop, full screen on phones. Opening moves focus to the title, Tab stays inside,
 * Escape or the backdrop closes it. The URL holds the open item so a review can be shared or reloaded.
 */
export function SidePanel({ titleId, closeHref, children }: { titleId: string; closeHref: string; children: ReactNode }) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    document.getElementById(titleId)?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        router.push(closeHref, { scroll: false });
      } else if (e.key === "Tab" && ref.current) {
        const items = ref.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])');
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [titleId, closeHref, router]);
  return (
    <div className="fixed inset-0 z-50">
      <Link href={closeHref} scroll={false} aria-label="Close review" tabIndex={-1} className="absolute inset-0 hidden bg-[#050a12]/70 md:block" />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="absolute inset-0 flex flex-col overflow-hidden bg-card md:inset-y-0 md:left-auto md:right-0 md:w-[min(560px,100%)] md:border-l md:border-rule">
        {children}
      </div>
    </div>
  );
}

const LIST_KEY = "ap-from-list";

/** A row link that remembers the list it came from, so "Back" can restore filters and scroll position. */
export function ListLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <Link href={href} className={className} onClick={() => sessionStorage.setItem(LIST_KEY, window.location.pathname + window.location.search)}>
      {children}
    </Link>
  );
}

/** Back to the list: uses browser history when we came from it (keeps scroll), else the saved filters. */
export function BackToList({ fallback, className, children }: { fallback: string; className?: string; children: ReactNode }) {
  const router = useRouter();
  return (
    <Link
      href={fallback}
      className={className}
      onClick={(e) => {
        const from = sessionStorage.getItem(LIST_KEY);
        if (from && from.split("?")[0] === fallback.split("?")[0] && window.history.length > 1) {
          e.preventDefault();
          sessionStorage.removeItem(LIST_KEY);
          router.back();
        }
      }}
    >
      {children}
    </Link>
  );
}
