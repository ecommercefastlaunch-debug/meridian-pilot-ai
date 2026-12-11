import Link from "next/link";
import { Tag } from "./components";
import { ago, money } from "./format";
import { STATUS_LABEL, TEST_STATE_LABEL, type AutopilotTest, type AutopilotView } from "./autopilot-data";
import type { DecisionRow } from "@/autopilot/decisions";

const STATUS_TONE = { off: "neutral", running: "ok", paused: "warn", stopped: "stop" } as const;
const TEST_TONE: Record<string, "ok" | "warn" | "stop" | "neutral"> = {
  testing: "neutral", launching: "neutral", queued: "neutral", awaiting_attribution: "warn", ready_to_scale: "ok", scaling: "ok", inconclusive: "warn", stopped: "stop", failed: "stop", cancelled: "neutral",
};

export function AutopilotStatus({ v }: { v: AutopilotView }) {
  const s = v.settings;
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-[14px] text-ink-soft">
      <Tag tone={STATUS_TONE[s.status]}>{STATUS_LABEL[s.status]}</Tag>
      {s.status === "running" ? <>{s.lastPlanAt ? `last check ${ago(s.lastPlanAt)}` : "first check in the next half hour"}</> : null}
      {s.suppressTestsUntil && s.suppressTestsUntil > new Date() ? <Tag tone="warn">testing stopped until {s.suppressTestsUntil.toLocaleString("en-PH", { weekday: "short", hour: "numeric", minute: "2-digit" })}</Tag> : null}
    </span>
  );
}

/**
 * The owner's daily budget split three ways: the reserve nobody spends, the testing allocation (filled
 * by funded tests) and the scaling budget (filled by promoted winners). Committed = daily budgets set on Meta.
 */
export function BudgetSplit({ v }: { v: AutopilotView }) {
  const s = v.settings;
  const c = s.currency;
  const total = s.dailyBudgetMinor;
  if (!total || !c) return <p className="text-[14px] text-ink-soft">No daily budget agreed yet.</p>;
  const pct = (x: bigint) => Math.max(0, Math.min(100, Number((x * 1000n) / total) / 10));
  const testAlloc = s.testAllocationMinor ?? 0n;
  const parts = [
    { label: "Testing, committed", value: v.slots.committedMinor, cls: "bg-steel" },
    { label: "Testing, free", value: testAlloc - v.slots.committedMinor > 0n ? testAlloc - v.slots.committedMinor : 0n, cls: "bg-steel/30" },
    { label: "Scaling, committed", value: v.envelope.scalingCommittedMinor, cls: "bg-ledger" },
    { label: "Scaling, free", value: v.envelope.scalingFreeMinor, cls: "bg-ledger/30" },
    { label: "Reserve", value: s.reserveMinor, cls: "bg-reserve" },
  ];
  return (
    <figure className="text-[14px]">
      <figcaption className="mb-1.5 flex flex-wrap justify-between gap-2">
        <span><span className="font-medium">{money(total, c)} a day</span> <span className="text-ink-soft">agreed with you</span></span>
        <span className="text-ink-soft">{money(v.slots.committedMinor + v.envelope.scalingCommittedMinor, c)} committed</span>
      </figcaption>
      <div className="flex h-4 overflow-hidden rounded-md border border-rule bg-paper" role="img" aria-label={parts.map((p) => `${p.label} ${money(p.value, c)}`).join(", ")}>
        {parts.map((p) => <div key={p.label} className={p.cls} style={{ width: `${pct(p.value)}%` }} />)}
      </div>
      <dl className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ink-soft">
        <div><dt className="inline">Testing </dt><dd className="inline font-medium text-ink">{money(v.slots.committedMinor, c)} of {money(testAlloc, c)}</dd></div>
        <div><dt className="inline">Scaling </dt><dd className="inline font-medium text-ink">{money(v.envelope.scalingCommittedMinor, c)} of {money(v.envelope.scalingMinor, c)}</dd></div>
        <div><dt className="inline">Reserve </dt><dd className="inline font-medium text-ink">{money(s.reserveMinor, c)}</dd></div>
      </dl>
    </figure>
  );
}

/** Purchases, CPP against the limit and ROAS for one test, from its stored evidence. */
export function testFigures(t: AutopilotTest, maxCppMinor: bigint | null) {
  const purchases = Number(t.evidence?.purchases ?? 0);
  const spend = BigInt(t.spend_minor ?? 0);
  const value = BigInt(String(t.evidence?.valueMinor ?? "0"));
  const cpp = purchases > 0 ? spend / BigInt(purchases) : null;
  const roas = spend > 0n ? Number(value) / Number(spend) : null;
  return { purchases, spend, cpp, roas, overLimit: cpp !== null && maxCppMinor !== null && cpp > maxCppMinor };
}

export function TestLine({ t, maxCppMinor, compact = false }: { t: AutopilotTest; maxCppMinor: bigint | null; compact?: boolean }) {
  const f = testFigures(t, maxCppMinor);
  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <p className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{t.name ?? (t.source === "post" ? `Post ${t.source_ref}` : "Drive creative")}</span>
        <Tag tone={TEST_TONE[t.state] ?? "neutral"}>{TEST_STATE_LABEL[t.state] ?? t.state}</Tag>
      </p>
      <p className="mt-0.5 text-[13px] text-ink-soft tabular-nums">
        {money(f.spend, t.currency)} of {money(t.max_spend_minor, t.currency)} · {money(t.daily_budget_minor, t.currency)} a day · {f.purchases} purchase{f.purchases === 1 ? "" : "s"}
        {f.cpp !== null ? <> · CPP <span className={f.overLimit ? "text-stop" : "text-ink"}>{money(f.cpp, t.currency)}</span></> : null}
        {f.roas !== null && f.purchases > 0 ? <> · ROAS {f.roas.toFixed(2)}</> : null}
      </p>
      {!compact && t.state_reason ? <p className="mt-0.5 text-[13px] text-ink-soft">{t.state_reason}</p> : null}
    </li>
  );
}

const KIND_LABEL: Record<string, string> = {
  continue: "Kept running", pause: "Paused", resume: "Resumed", reduce: "Lowered budget", increase: "Raised budget", reverse: "Reversed an increase", launch_test: "Launched a test", stop_test: "Stopped a test",
  promote: "Promoted a winner", hold: "Held", no_action: "No change", suppress_tests: "Stopped testing", resume_tests: "Resumed testing",
};

export function DecisionLine({ d }: { d: DecisionRow }) {
  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <p className="flex flex-wrap items-baseline gap-x-2 text-[14px]">
        <span className="font-medium">{KIND_LABEL[d.kind] ?? d.kind}</span>
        <span className="text-ink-soft">{ago(d.created_at)}{d.source === "chat" ? ", asked in chat" : d.source === "manual" ? ", by a person" : ""}</span>
        {d.status === "rejected" ? <Tag tone="stop">blocked</Tag> : d.status === "queued" ? <Tag tone="neutral">sending</Tag> : null}
        {d.outcome_label && d.outcome_label !== "pending" ? <Tag tone={d.outcome_label === "supported" ? "ok" : d.outcome_label === "contradicted" ? "stop" : "warn"}>{d.outcome_label === "supported" ? "paid off" : d.outcome_label === "contradicted" ? "did not pay off" : d.outcome_label}</Tag> : null}
      </p>
      <p className="mt-0.5 text-[13px] text-ink-soft">{d.rationale}</p>
      {d.status_reason && d.status === "rejected" ? <p className="mt-0.5 text-[13px] text-stop">{d.status_reason}</p> : null}
    </li>
  );
}
