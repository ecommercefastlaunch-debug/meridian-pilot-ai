import { Tag } from "./components";
import { money } from "./format";
import { TEST_STATE_LABEL, type AutopilotTest } from "./autopilot-data";

const TEST_TONE: Record<string, "ok" | "warn" | "stop" | "neutral"> = {
  testing: "neutral", launching: "neutral", scheduled: "neutral", unknown: "warn", queued: "neutral", awaiting_attribution: "warn", ready_to_scale: "ok", scaling: "ok", inconclusive: "warn", stopped: "stop", failed: "stop", cancelled: "neutral",
};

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
        <span className="min-w-0 flex-1 truncate font-medium">{t.name ?? (t.source === "post" ? `Post ${t.source_ref}` : t.source === "instagram" ? "Instagram post" : "Drive creative")}</span>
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
