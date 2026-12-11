"use client";

import { useEffect, useRef, useState } from "react";

/** A lazy thumbnail that falls back to a plain label when the image cannot load (expired CDN link, missing file). */
export function ThumbImg({ src, fallback }: { src: string; fallback: string }) {
  const [broken, setBroken] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // the image may have failed before this component hydrated, when onError was not attached yet
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setBroken(true);
  }, [src]);
  if (broken) return <span className="flex h-full items-center justify-center px-1 text-center text-[11px] leading-tight text-ink-soft">{fallback}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img ref={ref} src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} className="h-full w-full object-cover" />;
}
