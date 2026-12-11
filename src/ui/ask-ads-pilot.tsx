"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface Action { id: string; kind: string; status: string; statusReason: string | null; summary: string }
interface Msg { id: string; role: "user" | "assistant"; body: string; provider?: string; actions?: Action[]; pending?: boolean }

const STATUS_TEXT: Record<string, string> = {
  done: "Done", queued: "Sending to Meta", needs_confirmation: "Waiting for your confirmation", needs_review: "Waiting in Needs review", refused: "Not done", cancelled: "Cancelled", failed: "Failed", planned: "Planned",
};
const SUGGESTIONS = ["How are we doing this week?", "Start three tests", "Stop all testing until Monday 8:00", "Which ad should get more budget?"];

/**
 * Ask Ads Pilot: a chat beside every brand page. Questions are answered from the dashboard's own
 * numbers; requested changes come back as action cards. Anything that raises spend or changes the
 * limits needs a Confirm click, and the server checks the role again when it is clicked.
 */
export function AskAdsPilot({ brandId }: { brandId: string }) {
  const [open, setOpen] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const path = usePathname();
  const router = useRouter();

  const load = useCallback(async () => {
    const r = await fetch(`/api/b/${brandId}/chat`, { cache: "no-store" });
    if (!r.ok) return;
    const d = (await r.json()) as { threadId: string | null; messages: Array<{ id: string; role: "user" | "assistant"; body: string; facts: { provider?: string; actions?: string[] } | null }>; actions?: Array<{ id: string; message_id: string; kind: string; status: string; status_reason: string | null; receipt: { summary?: string } }> };
    setThreadId(d.threadId);
    const acts = new Map((d.actions ?? []).map((a) => [a.id, { id: a.id, kind: a.kind, status: a.status, statusReason: a.status_reason, summary: a.receipt.summary ?? a.kind }]));
    setMsgs(d.messages.map((m) => ({ id: m.id, role: m.role, body: m.body, provider: m.facts?.provider, actions: (m.facts?.actions ?? []).map((id) => acts.get(id)).filter((x): x is Action => !!x) })));
  }, [brandId]);

  useEffect(() => {
    if (open && !loaded.current) { loaded.current = true; void load(); }
    if (open) setTimeout(() => inputRef.current?.focus(), 50);
  }, [open, load]);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [msgs]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    if (open) window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  async function send(body: string) {
    const t = body.trim();
    if (!t || busy) return;
    const clientId = crypto.randomUUID();
    setBusy(true);
    setError(null);
    setText("");
    setMsgs((m) => [...m, { id: clientId, role: "user", body: t }, { id: `${clientId}-r`, role: "assistant", body: "Reading the numbers…", pending: true }]);
    try {
      const r = await fetch(`/api/b/${brandId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId, clientId, text: t, path }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? "That did not work");
      setThreadId(d.threadId);
      setMsgs((m) => m.map((x) => (x.id === `${clientId}-r` ? { id: d.messageId, role: "assistant", body: d.question ? `${d.reply}\n\n${d.question}` : d.reply, provider: d.provider, actions: d.actions } : x)));
      if ((d.actions as Action[]).some((a) => a.status === "done" || a.status === "queued")) router.refresh();
    } catch (e) {
      setMsgs((m) => m.filter((x) => x.id !== `${clientId}-r`));
      setError((e as Error).message);
      setText(t);
    } finally {
      setBusy(false);
    }
  }

  async function decide(a: Action, op: "confirm" | "cancel") {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/b/${brandId}/chat/actions/${a.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? "That did not work");
      const next: Partial<Action> = op === "cancel" ? { status: "cancelled", statusReason: null } : { status: d.status, statusReason: d.statusReason };
      setMsgs((m) => m.map((x) => ({ ...x, actions: x.actions?.map((y) => (y.id === a.id ? { ...y, ...next } : y)) })));
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="ask-ads-pilot"
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-[10px] border border-rule px-3 text-[14px] font-medium text-ink hover:border-steel">
        <svg viewBox="0 0 24 24" aria-hidden className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round"><path d="M5 18.5V6.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9z" /><path d="M9 9.5h6M9 12h4" /></svg>
        Ask Ads Pilot
      </button>
      {open && typeof document !== "undefined" ? createPortal(
        <aside id="ask-ads-pilot" aria-label="Ask Ads Pilot" className="fixed inset-0 z-50 flex flex-col border-l border-rule bg-paper shadow-[0_0_40px_rgba(0,0,0,0.5)] md:inset-y-0 md:left-auto md:right-0 md:w-[420px]">
          <header className="flex items-center justify-between gap-3 border-b border-rule px-4 py-3">
            <div>
              <h2 className="text-[17px] font-semibold">Ask Ads Pilot</h2>
              <p className="text-[12px] text-ink-soft">Answers from this dashboard&rsquo;s numbers. Spend changes wait for your Confirm.</p>
            </div>
            <button type="button" onClick={() => setOpen(false)} className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink" aria-label="Close Ask Ads Pilot">✕</button>
          </header>
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4" aria-live="polite">
            {msgs.length === 0 ? (
              <div className="space-y-2">
                <p className="text-[14px] text-ink-soft">Ask about results, or tell it what to do. For example:</p>
                {SUGGESTIONS.map((s) => (
                  <button key={s} type="button" onClick={() => void send(s)} className="block min-h-11 w-full rounded-[10px] border border-rule px-3 text-left text-[14px] hover:border-steel">{s}</button>
                ))}
              </div>
            ) : null}
            {msgs.map((m) => (
              <div key={m.id} className={m.role === "user" ? "ml-8 rounded-[10px] bg-steel/15 px-3 py-2 text-[14px]" : "mr-4 text-[14px]"}>
                <p className={`whitespace-pre-wrap ${m.pending ? "text-ink-soft" : ""}`}>{m.body}</p>
                {m.provider === "fixture" ? <p className="mt-1 text-[11px] text-amber">Demo answer from the built-in fixture, not Claude.</p> : null}
                {m.actions?.map((a) => (
                  <div key={a.id} className="mt-2 rounded-[10px] border border-rule bg-card px-3 py-2">
                    <p className="font-medium">{a.summary}</p>
                    <p className={`text-[13px] ${a.status === "refused" || a.status === "failed" ? "text-stop" : a.status === "done" ? "text-ledger" : "text-ink-soft"}`}>
                      {STATUS_TEXT[a.status] ?? a.status}{a.statusReason ? `: ${a.statusReason}` : ""}
                    </p>
                    {a.status === "needs_confirmation" ? (
                      <div className="mt-2 flex gap-2">
                        <button type="button" disabled={busy} onClick={() => void decide(a, "confirm")} className="inline-flex min-h-11 items-center rounded-[10px] bg-mint px-3 text-[14px] font-semibold text-navy disabled:opacity-50">Confirm</button>
                        <button type="button" disabled={busy} onClick={() => void decide(a, "cancel")} className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-3 text-[14px] disabled:opacity-50">Cancel</button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ))}
          </div>
          {error ? <p role="alert" className="border-t border-rule px-4 py-2 text-[13px] text-stop">{error}</p> : null}
          <form className="border-t border-rule p-3" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
            <label htmlFor="ask-input" className="sr-only">Message</label>
            <textarea id="ask-input" ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={4000}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(text); } }}
              placeholder="Ask, or say what to do" className="w-full resize-none rounded-[10px] border border-rule bg-paper px-3 py-2 text-[15px] focus:border-steel" />
            <div className="mt-2 flex items-center justify-between">
              <span className="text-[12px] text-ink-soft">Enter to send · Shift+Enter for a new line</span>
              <button type="submit" disabled={busy || !text.trim()} className="inline-flex min-h-11 items-center rounded-[10px] bg-mint px-4 text-[14px] font-semibold text-navy disabled:opacity-50">{busy ? "Working…" : "Send"}</button>
            </div>
          </form>
        </aside>,
        document.body,
      ) : null}
    </>
  );
}
