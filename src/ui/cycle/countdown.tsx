"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** "Review closes in 1 h 12 m". Counts on the app clock (the server's now), so a simulated demo clock reads right. */
export function Countdown({ closesAt, serverNow }: { closesAt: string; serverNow: string }) {
  const router = useRouter();
  const [left, setLeft] = useState(() => new Date(closesAt).getTime() - new Date(serverNow).getTime());
  useEffect(() => {
    const skew = new Date(serverNow).getTime() - Date.now();
    const tick = () => setLeft(new Date(closesAt).getTime() - (Date.now() + skew));
    const t = setInterval(tick, 15_000);
    return () => clearInterval(t);
  }, [closesAt, serverNow]);
  useEffect(() => {
    if (left <= 0) router.refresh();
  }, [left <= 0, router]); // eslint-disable-line react-hooks/exhaustive-deps
  if (left <= 0) return <span>Review closed</span>;
  const mins = Math.max(1, Math.ceil(left / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return <span>{`Review closes in ${h ? `${h} h ` : ""}${m} m`}</span>;
}
