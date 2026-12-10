"use client";

import { useEffect, useRef, useState } from "react";

interface FeedEvent {
  id: string;
  run_id: string;
  kind: string;
  tool_name: string | null;
  request_id: string | null;
  summary: string;
  created_at: string;
  role: string;
  status: string;
  provider: string;
}

const ROLE: Record<string, string> = { creative_analyst: "Creative Analyst", campaign_strategist: "Campaign Strategist", policy_reviewer: "Policy Reviewer", media_buyer: "Media Buyer & Analyst" };

/** Live agent activity from the persisted event log. Reconnects and resumes from the last event id. */
export function AgentFeed({ brandId, after, runId }: { brandId: string; after: string; runId?: string }) {
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const [state, setState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const qs = new URLSearchParams({ after });
    if (runId) qs.set("run", runId);
    const es = new EventSource(`/api/b/${brandId}/agents/stream?${qs}`);
    es.onopen = () => setState("live");
    es.onerror = () => setState("reconnecting");
    es.addEventListener("agent", (m) => {
      const e = JSON.parse((m as MessageEvent).data) as FeedEvent;
      setEvents((cur) => (cur.some((x) => x.id === e.id) ? cur : [...cur.slice(-199), e]));
    });
    return () => es.close();
  }, [brandId, after, runId]);
  return (
    <section aria-labelledby="feed-h" className="rounded-md border border-rule bg-card">
      <div className="flex items-center justify-between border-b border-rule px-4 py-2">
        <h2 id="feed-h" className="font-semibold">Live activity</h2>
        <span className="text-xs text-ink-soft" role="status">{state === "live" ? "Connected: new events appear here" : state === "reconnecting" ? "Reconnecting; nothing is lost" : "Connecting…"}</span>
      </div>
      {events.length === 0 ? <p className="px-4 py-3 text-sm text-ink-soft">No new agent events since this page loaded.</p> : (
        <ol ref={listRef} className="max-h-96 divide-y divide-rule overflow-y-auto text-sm" aria-live="polite">
          {[...events].reverse().map((e) => (
            <li key={e.id} className="grid gap-1 px-4 py-2 sm:grid-cols-[7rem_11rem_1fr]">
              <time className="text-ink-soft" dateTime={e.created_at}>{new Date(e.created_at).toLocaleTimeString("en-PH", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
              <a className="underline-offset-2 hover:underline" href={`/b/${brandId}/settings/agents/${e.run_id}`}>{ROLE[e.role] ?? e.role}{e.provider === "fixture" ? " (simulated)" : ""}</a>
              <span className="break-words">{e.tool_name ? <code className="mr-1 text-xs">{e.tool_name}</code> : null}{e.summary}{e.request_id ? <span className="block text-xs text-ink-soft">request {e.request_id}</span> : null}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
