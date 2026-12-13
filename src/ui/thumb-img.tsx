"use client";

import { useEffect, useRef, useState } from "react";

export const NO_PREVIEW = "No preview";

/**
 * The attributes every thumbnail is drawn with: the address as given, sent with no referrer (a Meta picture address is loaded
 * in the owner's browser only, and the page it is shown on is never told to Meta), and no alternative text of its own (the card
 * names what it shows).
 */
export function thumbImgAttrs(src: string): { src: string; referrerPolicy: "no-referrer"; alt: string } {
  return { src, referrerPolicy: "no-referrer", alt: "" };
}

/** A lazy thumbnail in a fixed box that falls back to a plain label when the image cannot load (expired CDN link, missing file). */
export function ThumbImg({ src, fallback = NO_PREVIEW }: { src: string; fallback?: string }) {
  const [broken, setBroken] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // the image may have failed before this component hydrated, when onError was not attached yet
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setBroken(true);
  }, [src]);
  if (broken) return <span className="flex h-full items-center justify-center px-1 text-center text-[11px] leading-tight text-ink-soft">{fallback}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img ref={ref} {...thumbImgAttrs(src)} loading="lazy" decoding="async" onError={() => setBroken(true)} className="h-full w-full object-cover" />;
}
