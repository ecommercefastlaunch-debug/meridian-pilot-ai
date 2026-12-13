import { Panel, Tag } from "@/ui/components";
import type { CycleView } from "@/ui/autopilot-data";
import { outcomeTone } from "@/cycle/outcome";
import { dayLabel } from "./labels";

/** The 8 AM summary as stored: yesterday's numbers, what last night's plan did, and what needs attention. */
export function MorningSummaryCard({ c }: { c: CycleView }) {
  const m = c.morning;
  if (!m) {
    return (
      <Panel title="Morning summary">
        <p className="text-[14px] text-ink-soft">Duet writes it at 8:00 AM: yesterday&rsquo;s spend and results, what last night&rsquo;s plan did, and anything that needs you.</p>
      </Panel>
    );
  }
  const s = m.body;
  const stale = m.date !== c.today;
  return (
    <Panel title="Morning summary" aside={<span className="text-[13px] text-ink-soft">{stale ? `From ${dayLabel(m.date)}` : dayLabel(m.date)}</span>}>
      {s.yesterday?.length ? (
        <ul className="space-y-2">
          {s.yesterday.map((y) => (
            <li key={y.accountId} className="text-[14px]">
              <p className="font-medium">{y.name} <span className="font-normal text-ink-soft">on {dayLabel(y.date)}</span></p>
              <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 tabular-nums sm:grid-cols-4">
                <div><dt className="text-[13px] text-ink-soft">Spend</dt><dd>{y.spend}</dd></div>
                <div><dt className="text-[13px] text-ink-soft">Purchases</dt><dd>{y.purchases}</dd></div>
                <div><dt className="text-[13px] text-ink-soft">Cost per purchase</dt><dd>{y.cpp ?? "None yet"}</dd></div>
                <div><dt className="text-[13px] text-ink-soft">ROAS</dt><dd>{y.roas ?? "None yet"}</dd></div>
              </dl>
              <p className="mt-1 text-[13px] text-ink-soft">Contribution {y.contribution ?? "not verified"}. {y.note}</p>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="mt-3 border-t border-rule pt-3 text-[14px]">
        <h3 className="font-semibold">Last night</h3>
        {s.receipts?.length ? (
          <ul className="mt-1 space-y-1">
            {s.receipts.map((r) => (
              <li key={r.planId}>
                <Tag tone={outcomeTone(r.result)}>{r.result}</Tag>{" "}
                <span className="text-ink-soft">{r.actions.length ? r.actions.map((a) => `${a.kind} ${a.status.toLowerCase()}`).join(", ") : "No actions"}</span>
              </li>
            ))}
          </ul>
        ) : <p className="mt-1 text-ink-soft">No plan ran.</p>}
      </div>

      {s.increases?.length ? (
        <div className="mt-3 border-t border-rule pt-3 text-[14px]">
          <h3 className="font-semibold">Increases being measured</h3>
          <ul className="mt-1 space-y-1">
            {s.increases.map((x) => (
              <li key={`${x.adsetMetaId}:${x.reviewDueAt}`}>
                <span className="font-medium">{x.name}</span>{" "}
                <span className="tabular-nums">{x.text.startsWith(`${x.name}: `) ? x.text.slice(x.name.length + 2) : x.text}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {s.exceptions?.length ? (
        <div className="mt-3 border-t border-rule pt-3 text-[14px]">
          <h3 className="font-semibold">Needs attention</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-amber">{s.exceptions.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      ) : (
        <p className="mt-3 border-t border-rule pt-3 text-[14px] text-ink-soft">Nothing needs attention.</p>
      )}
      <p className="mt-2 text-[13px] text-ink-soft">{s.researchCount} research video{s.researchCount === 1 ? "" : "s"} studied in the last day.</p>
    </Panel>
  );
}
