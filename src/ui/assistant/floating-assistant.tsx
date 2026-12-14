"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { anchorPanel, clampButton, DEFAULT_POS, isCompact, moveBy, type Pos, type Viewport, BUTTON, toFraction } from "./placement";

type LiveState = { state: "waiting" | "queued" | "running" | "done" | "failed" | "cancelled"; detail: string | null; href: string | null };
interface Action { id: string; kind: string; status: string; statusReason: string | null; summary: string; account?: string | null; receipt?: { terms?: Terms }; live?: LiveState | null }
interface Terms { kind: string; amount: string; account: string; frequency: string; stop: string }
type Cards =
  | { kind: "candidates"; items: Array<{ assetId: string | null; name: string; source: string; hook: string | null; rank: number; evidence: string[]; href: string }> }
  | { kind: "activity"; account: string | null; items: Array<{ at: string; text: string; outcome: string; href: string }> }
  | { kind: "routines"; items: Array<{ id: string; summary: string; account: string; status: string; perTest: string | null; nextRunAt: string | null; lastRunAt: string | null; lastResult: { note?: string | null; started?: number; queued?: number } | null }> }
  | { kind: "tonight"; title: string; strip: string; actions: Array<{ text: string; href: string }>; notRunning?: Array<{ text: string; state: string; href: string }>; notRunningTitle?: string }
  | { kind: "held"; title: string; groups: Array<{ title: string; items: string[] }> };

/**
 * A card link is the server's, built from a stored action id: only an action card on this app's Autopilot page is followed. Any
 * other value (it can only come from a damaged stored row) is shown as plain text with no link.
 */
const ACTION_HREF = /^\/b\/[0-9a-f-]{36}\/autopilot#act-[0-9a-f-]{36}$/;
const actionHref = (href: string): string | null => (ACTION_HREF.test(href) ? href : null);
interface Msg { id: string; role: "user" | "assistant"; body: string; provider?: string; actions?: Action[]; cards?: Cards | null; pending?: boolean }
interface Account { metaId: string; name: string | null }

const STATUS_TEXT: Record<string, string> = {
  needs_confirmation: "Waiting for your Confirm", needs_clarification: "Needs one detail", needs_review: "Waiting in Needs review", refused: "Not done", cancelled: "Cancelled", failed: "Failed", planned: "Planned", done: "Done", queued: "Queued",
};
const LIVE_TEXT: Record<LiveState["state"], string> = { waiting: "Waiting for review", queued: "Queued", running: "Running", done: "Confirmed", failed: "Failed", cancelled: "Stopped" };
const UNFINISHED = new Set(["waiting", "queued", "running"]);
// Claude answers on RD's Mac: the question waits in the thread while the chat polls for the answer
const WAIT_TEXT = "Asking Claude on your Mac…";
const NO_ANSWER = "No answer yet. Your Mac may be busy or offline.";
const MAC_FAILED = "Your Mac couldn't answer this one. Ask again in a moment.";
const POLL_MS = 2_000;
const POLL_LIMIT_MS = 120_000;
interface ThreadData {
  threadId: string | null;
  messages: Array<{ id: string; role: "user" | "assistant"; body: string; facts: { provider?: string; actions?: string[]; cards?: Cards | null } | null }>;
  actions?: Array<{ id: string; kind: string; status: string; status_reason: string | null; receipt: { summary?: string; terms?: Terms }; ad_account_meta_id: string | null; live: LiveState | null }>;
  pending?: Array<{ messageId: string; state: "waiting" | "failed" }>;
}
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const when = (iso: string) => new Date(iso).toLocaleString("en-PH", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const humanTimes = (t: string | null | undefined) => (t ? t.replace(ISO, (m) => when(m)) : t ?? "");

function readCookie(name: string): string | null {
  const m = document.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

function viewport(): Viewport {
  const vv = window.visualViewport;
  return { w: window.innerWidth, h: window.innerHeight, vvTop: vv?.offsetTop ?? 0, vvH: vv?.height ?? window.innerHeight, bottomInset: window.innerWidth < 768 ? 76 : 0 };
}

/**
 * Ask Ads Pilot as one floating button and a compact chat anchored to it. Mounted once in the brand
 * layout, so the thread and pending results survive navigation. Opening, closing or dragging it never
 * sends anything: only Send and the Confirm/Cancel buttons on an action talk to the server.
 */
export function FloatingAssistant({ brandId, userId, accounts, acctCookieName }: { brandId: string; userId: string; accounts: Account[]; acctCookieName: string }) {
  const storeKey = `adspilot.assistant.pos.${userId}`;
  const [mounted, setMounted] = useState(false);
  const [vp, setVp] = useState<Viewport | null>(null);
  const [pos, setPos] = useState<Pos>(DEFAULT_POS);
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [threadId, setThreadId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acct, setAcct] = useState<string | null>(null);
  /** Questions the Mac is still answering, polled every 2 s for up to 2 minutes. */
  const [waiting, setWaiting] = useState<{ threadId: string; ids: string[]; since: number } | null>(null);
  const timedOut = useRef<Set<string>>(new Set());
  const polling = useRef(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; bx: number; by: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const sending = useRef(false);
  const path = usePathname();
  const sp = useSearchParams();
  const router = useRouter();

  // ---------------------------------------------------------------- position, saved per user on this device
  useEffect(() => {
    setMounted(true);
    setVp(viewport());
    try {
      const saved = JSON.parse(localStorage.getItem(storeKey) ?? "null") as Pos | null;
      if (saved && typeof saved.fx === "number" && typeof saved.fy === "number") setPos({ fx: Math.min(1, Math.max(0, saved.fx)), fy: Math.min(1, Math.max(0, saved.fy)) });
    } catch { /* a broken saved value falls back to the default spot */ }
    const on = () => setVp(viewport());
    window.addEventListener("resize", on);
    window.addEventListener("orientationchange", on);
    window.visualViewport?.addEventListener("resize", on);
    window.visualViewport?.addEventListener("scroll", on);
    return () => {
      window.removeEventListener("resize", on);
      window.removeEventListener("orientationchange", on);
      window.visualViewport?.removeEventListener("resize", on);
      window.visualViewport?.removeEventListener("scroll", on);
    };
  }, [storeKey]);
  const save = useCallback((p: Pos) => { try { localStorage.setItem(storeKey, JSON.stringify(p)); } catch { /* private mode: position lasts this visit */ } }, [storeKey]);

  // the account the page works on: the URL wins, then the top bar's saved choice
  useEffect(() => { setAcct(sp.get("acct") ?? readCookie(acctCookieName)); }, [sp, path, acctCookieName]);
  const acctLabel = acct ? (accounts.find((a) => a.metaId === acct)?.name ?? acct) : accounts.length === 1 ? (accounts[0].name ?? accounts[0].metaId) : "All accounts";

  // ---------------------------------------------------------------- the thread
  /** Shows a thread as the server has it, with a waiting line under each question the Mac has not answered. Returns those questions. */
  const apply = useCallback((d: ThreadData): string[] => {
    setThreadId(d.threadId);
    const acts = new Map((d.actions ?? []).map((a) => [a.id, { id: a.id, kind: a.kind, status: a.status, statusReason: a.status_reason, summary: a.receipt.summary ?? a.kind, receipt: a.receipt, account: a.ad_account_meta_id, live: a.live }]));
    const pend = new Map((d.pending ?? []).map((p) => [p.messageId, p.state]));
    const out: Msg[] = [];
    for (const m of d.messages) {
      out.push({ id: m.id, role: m.role, body: m.body, provider: m.facts?.provider, cards: m.facts?.cards ?? null, actions: (m.facts?.actions ?? []).map((id) => acts.get(id)).filter((x): x is NonNullable<typeof x> => !!x) });
      const st = m.role === "user" ? pend.get(m.id) : undefined;
      if (st) {
        const late = timedOut.current.has(m.id);
        out.push({ id: `${m.id}-r`, role: "assistant", body: st === "failed" ? MAC_FAILED : late ? NO_ANSWER : WAIT_TEXT, pending: st === "waiting" && !late });
      }
    }
    setMsgs(out);
    return (d.pending ?? []).filter((p) => p.state === "waiting" && !timedOut.current.has(p.messageId)).map((p) => p.messageId);
  }, []);

  const load = useCallback(async () => {
    const r = await fetch(`/api/b/${brandId}/chat`, { cache: "no-store" });
    if (!r.ok) return;
    const d = (await r.json()) as ThreadData;
    if (sending.current) return; // a message in flight owns the thread until its answer lands
    const w = apply(d);
    // reopened while the Mac is still answering: keep following it
    const tid = d.threadId;
    if (w.length && tid) setWaiting((cur) => cur ?? { threadId: tid, ids: w, since: Date.now() });
  }, [brandId, apply]);

  // follow the Mac's answer: every 2 s, for up to 2 minutes; reading the thread never changes anything
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(async () => {
      if (sending.current || polling.current) return;
      if (Date.now() - waiting.since > POLL_LIMIT_MS) {
        waiting.ids.forEach((id) => timedOut.current.add(id));
        setMsgs((m) => m.map((x) => (x.pending && waiting.ids.some((id) => x.id === `${id}-r`) ? { ...x, body: NO_ANSWER, pending: false } : x)));
        setWaiting(null);
        return;
      }
      polling.current = true;
      try {
        const r = await fetch(`/api/b/${brandId}/chat/${waiting.threadId}`, { cache: "no-store" });
        if (!r.ok) return;
        const d = (await r.json()) as ThreadData;
        if (sending.current) return;
        const still = apply(d);
        if (!still.some((id) => waiting.ids.includes(id))) {
          setWaiting(null);
          if ((d.actions ?? []).some((a) => a.status === "done" || a.status === "queued")) router.refresh();
        }
      } catch { /* a failed poll is retried on the next tick */ } finally {
        polling.current = false;
      }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [waiting, brandId, apply, router]);

  // reopening shows what finished while it was closed
  useEffect(() => { if (open) void load(); }, [open, load]);
  // while open, follow unfinished work until it settles
  // the live state, when the server has one, decides (a stale "queued" run-now is mapped to its real outcome)
  const unfinished = msgs.some((m) => m.actions?.some((a) => (a.live ? UNFINISHED.has(a.live.state) : a.status === "queued")));
  useEffect(() => {
    if (!open || !unfinished) return;
    const t = setInterval(() => { if (!sending.current) void load(); }, 5000);
    return () => clearInterval(t);
  }, [open, unfinished, load]);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [msgs, open]);
  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30); }, [open]);

  const close = useCallback(() => { setOpen(false); setTimeout(() => btnRef.current?.focus(), 0); }, []);
  // Escape inside the chat closes only the chat: it never reaches a page drawer open underneath
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!open || !el) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, [open, close, mounted]);

  async function send(body: string) {
    const t = body.trim();
    if (!t || sending.current || waiting) return; // a double click or Enter+click sends once; one question at a time while the Mac answers
    sending.current = true;
    const clientId = crypto.randomUUID();
    setBusy(true);
    setError(null);
    setText("");
    setMsgs((m) => [...m, { id: clientId, role: "user", body: t }, { id: `${clientId}-r`, role: "assistant", body: "Working on it…", pending: true }]);
    try {
      const r = await fetch(`/api/b/${brandId}/chat`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, clientId, text: t, path, assetId: path.startsWith(`/b/${brandId}/creatives`) ? sp.get("open") : null, acct, days: sp.get("days") }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? "That did not work. Nothing was changed.");
      setThreadId(d.threadId);
      if (d.pending) {
        // queued for the Mac: the answer arrives by polling the thread
        setMsgs((m) => m.map((x) => (x.id === clientId ? { ...x, id: d.messageId } : x.id === `${clientId}-r` ? { ...x, id: `${d.messageId}-r`, body: WAIT_TEXT } : x)));
        setWaiting({ threadId: d.threadId, ids: [d.messageId], since: Date.now() });
        return;
      }
      setMsgs((m) => m.map((x) => (x.id === `${clientId}-r` ? { id: d.messageId, role: "assistant", body: d.question ? `${d.reply}\n\n${d.question}` : d.reply, provider: d.provider, actions: d.actions, cards: d.cards } : x)));
      if ((d.actions as Action[]).some((a) => a.status === "done" || a.status === "queued")) router.refresh();
    } catch (e) {
      setMsgs((m) => m.filter((x) => x.id !== `${clientId}-r` && x.id !== clientId));
      setError((e as Error).message);
      setText(t);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function decide(a: Action, op: "confirm" | "cancel") {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/b/${brandId}/chat/actions/${a.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? "That did not work. Nothing was changed.");
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      sending.current = false;
      setBusy(false);
    }
    void load();
  }

  // ---------------------------------------------------------------- tap versus drag
  const btn = vp ? clampButton(pos, vp) : null;
  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || !btn) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, bx: btn.x, by: btn.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || !vp) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 6) return; // below 6 px it is still a tap
    d.moved = true;
    setPos(toFraction({ x: d.bx + dx, y: d.by + dy }, vp));
  }
  function onPointerUp(e: React.PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.moved) {
      suppressClick.current = true; // the click that follows a drag must not open the chat
      setPos((p) => { save(p); return p; });
      setAnnounce("Ask Ads Pilot button moved");
    }
  }
  function onClick() {
    if (suppressClick.current) { suppressClick.current = false; return; }
    setOpen((o) => !o);
  }
  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "Escape" && open) { e.preventDefault(); e.nativeEvent.stopPropagation(); setOpen(false); return; }
    if (!vp || !e.altKey) return;
    const step = e.shiftKey ? 64 : 16;
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (e.key in delta) {
      e.preventDefault();
      const next = moveBy(pos, delta[e.key][0], delta[e.key][1], vp);
      setPos(next);
      save(next);
      setAnnounce("Ask Ads Pilot button moved");
    } else if (e.key === "Home") {
      e.preventDefault();
      setPos(DEFAULT_POS);
      try { localStorage.removeItem(storeKey); } catch { /* nothing saved */ }
      setAnnounce("Ask Ads Pilot button back in its starting spot");
    }
  }

  if (!mounted || !vp || !btn) return null;
  const compact = isCompact(vp);
  const panel = anchorPanel(btn, vp);

  return createPortal(
    <>
      <p className="sr-only" aria-live="polite">{announce}</p>
      <button
        ref={btnRef}
        type="button"
        aria-label="Ask Ads Pilot"
        aria-expanded={open}
        aria-controls="ads-pilot-chat"
        aria-describedby="ads-pilot-move-hint"
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Home"
        data-testid="assistant-button"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => { drag.current = null; }}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onFocus={(e) => setHint(e.currentTarget.matches(":focus-visible"))}
        onBlur={() => setHint(false)}
        style={{ left: btn.x, top: btn.y, width: BUTTON, height: BUTTON, touchAction: "none" }}
        className={`fixed z-[60] flex select-none items-center justify-center rounded-full border border-steel/40 bg-navy text-mint shadow-[0_8px_24px_rgba(0,0,0,0.45)] hover:border-mint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mint ${open ? "ring-2 ring-mint" : ""} ${open && compact ? "pointer-events-none opacity-0" : ""}`}
      >
        <svg viewBox="0 0 24 24" aria-hidden className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M5 18.5V6.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9z" /><path d="M9 9.5h6M9 12h4" /></svg>
      </button>
      <span id="ads-pilot-move-hint" role="tooltip"
        style={{ left: Math.max(8, Math.min(btn.x + BUTTON / 2 - 120, vp.w - 248)), top: btn.y > 60 ? btn.y - 40 : btn.y + BUTTON + 8 }}
        className={`fixed z-[60] w-[240px] rounded-lg bg-card px-2.5 py-1.5 text-center text-[12px] text-ink shadow ${hint && !open ? "" : "sr-only"}`}>
        Alt + arrow keys move this button. Alt + Home puts it back.
      </span>
      {open ? (
        <section
          ref={panelRef}
          id="ads-pilot-chat"
          role="dialog"
          aria-modal="false"
          aria-labelledby="ads-pilot-chat-title"
          data-testid="assistant-panel"
          style={compact ? { left: 8, right: 8, top: panel.y, height: panel.h } : { left: panel.x, top: panel.y, width: panel.w, height: panel.h }}
          className="fixed z-[61] flex flex-col overflow-hidden rounded-[14px] border border-rule bg-paper shadow-[0_16px_48px_rgba(0,0,0,0.55)]"
        >
          <header className="flex items-start justify-between gap-2 border-b border-rule px-3.5 py-2.5">
            <div className="min-w-0">
              <h2 id="ads-pilot-chat-title" className="text-[16px] font-semibold leading-tight">Ask Ads Pilot</h2>
              <p className="truncate text-[12px] text-ink-soft" data-testid="assistant-account">{acctLabel}</p>
            </div>
            <button type="button" onClick={close} className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink" aria-label="Close">✕</button>
          </header>
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto overscroll-contain px-3.5 py-3" aria-live="polite" data-testid="assistant-thread">
            {msgs.length === 0 ? (
              <p className="text-[14px] text-ink-soft">Waiting for your instructions. Ask a question, give a one-time order, or tell me what to keep doing.</p>
            ) : null}
            {msgs.map((m) => (
              <div key={m.id} className={m.role === "user" ? "ml-8 rounded-[10px] bg-steel/15 px-3 py-2 text-[14px]" : "mr-2 text-[14px]"}>
                <p className={`whitespace-pre-wrap ${m.pending ? "text-ink-soft" : ""}`}>{m.body}</p>
                {m.provider === "fixture" ? <p className="mt-1 text-[11px] text-amber">Demo answer from the built-in fixture, not Claude.</p> : null}
                {m.cards ? <CardsView cards={m.cards} /> : null}
                {m.actions?.map((a) => <ActionCard key={a.id} a={a} busy={busy} onDecide={decide} accounts={accounts} />)}
              </div>
            ))}
          </div>
          {error ? <p role="alert" className="border-t border-rule px-3.5 py-2 text-[13px] text-stop">{error}</p> : null}
          <form className="flex items-end gap-2 border-t border-rule p-2.5" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
            <label htmlFor="ads-pilot-input" className="sr-only">Message</label>
            <textarea id="ads-pilot-input" ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={4000} enterKeyHint="send"
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(text); } }}
              placeholder="Ask, or say what to do" className="min-h-11 flex-1 resize-none rounded-[10px] border border-rule bg-paper px-3 py-2 text-[16px] leading-snug focus:border-steel md:text-[15px]" />
            <button type="submit" disabled={busy || !!waiting || !text.trim()} className="inline-flex min-h-11 items-center rounded-[10px] bg-mint px-4 text-[14px] font-semibold text-navy disabled:opacity-50">{busy ? "Working…" : "Send"}</button>
          </form>
        </section>
      ) : null}
    </>,
    document.body,
  );
}

function ActionCard({ a, busy, onDecide, accounts }: { a: Action; busy: boolean; onDecide: (a: Action, op: "confirm" | "cancel") => void; accounts: Account[] }) {
  const acctName = (id: string | null | undefined) => (id ? accounts.find((x) => x.metaId === id)?.name ?? id : null);
  const live = a.live;
  const label = live && a.status !== "needs_confirmation" && a.status !== "refused" ? LIVE_TEXT[live.state] : STATUS_TEXT[a.status] ?? a.status;
  const tone = (live?.state === "failed" || a.status === "refused" || a.status === "failed") ? "text-stop" : (live?.state === "done" || a.status === "done") ? "text-ledger" : "text-ink-soft";
  const terms = a.receipt?.terms;
  return (
    <div className="mt-2 rounded-[10px] border border-rule bg-card px-3 py-2" data-testid="assistant-action" data-status={a.status} data-live={live?.state ?? ""}>
      <p className="font-medium">{a.summary}</p>
      {a.account ? <p className="text-[12px] text-ink-soft">Account: {acctName(a.account)}</p> : null}
      {terms && a.status === "needs_confirmation" ? (
        <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[12px]">
          <dt className="text-ink-soft">Type</dt><dd>Ongoing instruction</dd>
          <dt className="text-ink-soft">Amount</dt><dd>{terms.amount}</dd>
          <dt className="text-ink-soft">Account</dt><dd>{acctName(terms.account)}</dd>
          <dt className="text-ink-soft">How often</dt><dd>{humanTimes(terms.frequency)}</dd>
          <dt className="text-ink-soft">Stops</dt><dd>{terms.stop}</dd>
        </dl>
      ) : null}
      <p className={`mt-1 text-[13px] ${tone}`}>
        {label}{(live?.detail ?? a.statusReason) ? `: ${humanTimes(live?.detail ?? a.statusReason)}` : ""}
        {live?.href ? <> <Link href={live.href} className="text-steel underline">Open record</Link></> : null}
      </p>
      {a.status === "needs_confirmation" ? (
        <div className="mt-2 flex gap-2">
          <button type="button" disabled={busy} onClick={() => onDecide(a, "confirm")} className="inline-flex min-h-10 items-center rounded-[10px] bg-mint px-3 text-[14px] font-semibold text-navy disabled:opacity-50">Confirm</button>
          <button type="button" disabled={busy} onClick={() => onDecide(a, "cancel")} className="inline-flex min-h-10 items-center rounded-[10px] border border-rule px-3 text-[14px] disabled:opacity-50">Cancel</button>
        </div>
      ) : null}
    </div>
  );
}

function CardsView({ cards }: { cards: Cards }) {
  if (cards.kind === "tonight") {
    // every word and link here is the server's: the strip from the stored plan, each action's link to its own card
    return (
      <div className="mt-2 rounded-[10px] border border-rule bg-card px-3 py-2 text-[13px]" data-testid="assistant-cards">
        <p className="font-medium">{cards.title}</p>
        <p className="whitespace-pre-line text-ink-soft">{cards.strip}</p>
        {cards.actions.length ? (
          <ul className="mt-1.5 space-y-1">
            {cards.actions.map((a) => {
              const href = actionHref(a.href);
              return <li key={a.href} className="break-words">{href ? <Link href={href} className="text-steel underline">{a.text}</Link> : a.text}</li>;
            })}
          </ul>
        ) : null}
        {cards.notRunning?.length ? (
          <>
            <p className="mt-2 font-medium">{cards.notRunningTitle}</p>
            <ul className="mt-1 space-y-1 text-ink-soft">
              {cards.notRunning.map((a) => {
                const href = actionHref(a.href);
                return <li key={a.href} className="break-words">{href ? <Link href={href} className="text-steel underline">{a.text}</Link> : a.text}: {a.state}</li>;
              })}
            </ul>
          </>
        ) : null}
      </div>
    );
  }
  if (cards.kind === "held") {
    return (
      <div className="mt-2 rounded-[10px] border border-rule bg-card px-3 py-2 text-[13px]" data-testid="assistant-cards">
        <p className="font-medium">{cards.title}</p>
        {cards.groups.length ? cards.groups.map((g) => (
          <section key={g.title} className="mt-1.5">
            <p className="font-medium">{g.title}</p>
            <ul className="list-disc pl-4 text-ink-soft">{g.items.map((i, n) => <li key={n} className="break-words">{i}</li>)}</ul>
          </section>
        )) : <p className="text-ink-soft">Nothing is held today.</p>}
      </div>
    );
  }
  if (cards.kind === "candidates") {
    if (!cards.items.length) return <p className="mt-2 text-[13px] text-ink-soft">No creative is ready to test yet: each needs an approved file or post and copy for an offer Autopilot may advertise.</p>;
    return (
      <ol className="mt-2 space-y-1.5" data-testid="assistant-cards">
        {cards.items.map((c) => (
          <li key={c.href + c.name} className="rounded-[10px] border border-rule bg-card px-3 py-2">
            <Link href={c.href} className="font-medium text-steel underline">{c.name}</Link>
            <span className="text-[12px] text-ink-soft"> · {c.source}</span>
            <ul className="mt-0.5 list-disc pl-4 text-[12px] text-ink-soft">{c.evidence.slice(0, 3).map((e) => <li key={e}>{e}</li>)}</ul>
          </li>
        ))}
      </ol>
    );
  }
  if (cards.kind === "activity") {
    if (!cards.items.length) return <p className="mt-2 text-[13px] text-ink-soft">Nothing was done today{cards.account ? ` on ${cards.account}` : ""}.</p>;
    return (
      <ul className="mt-2 space-y-1.5" data-testid="assistant-cards">
        {cards.items.map((i) => (
          <li key={i.at + i.text} className="rounded-[10px] border border-rule bg-card px-3 py-2 text-[13px]">
            <span className="text-ink-soft">{when(i.at)}</span> · {i.text} <span className="text-ledger">{i.outcome}</span> <Link href={i.href} className="text-steel underline">Record</Link>
          </li>
        ))}
      </ul>
    );
  }
  if (!cards.items.length) return null;
  return (
    <ul className="mt-2 space-y-1.5" data-testid="assistant-cards">
      {cards.items.map((r) => (
        <li key={r.id} className="rounded-[10px] border border-rule bg-card px-3 py-2 text-[13px]">
          <p className="font-medium">{r.summary}</p>
          <p className="text-ink-soft">{r.perTest ? `${r.perTest} a day per test. ` : ""}{r.nextRunAt ? `Next run ${when(r.nextRunAt)}.` : "Not scheduled."}{r.lastRunAt ? ` Last run ${when(r.lastRunAt)}${r.lastResult?.note ? `: ${r.lastResult.note}` : ""}.` : ""}</p>
        </li>
      ))}
    </ul>
  );
}
