import { BTN, Panel } from "@/ui/components";
import type { HoldCategory } from "@/cycle/moves";
import { HELD_TODAY, HOLD_GROUP, perDay, REVIEW_PLAN } from "./labels";

/**
 * The strip at the top of Autopilot (D21): tonight in one line per account (the day sheet's figures, built by `autopilotTop`),
 * where the figures come from, and the one primary button, a link to the plan below. Display only: it changes nothing.
 */
export function TonightStrip({ text, href, source }: { text: string | string[]; href: string; source?: string }) {
  const lines = Array.isArray(text) ? text : [text];
  return (
    <section aria-label="Tonight" className="mb-5 rounded-[10px] border border-rule bg-card p-4 md:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          {lines.map((l, i) => <p key={i} className="break-words text-[15px] font-medium tabular-nums">{l}</p>)}
          {source ? <p className="text-[13px] text-ink-soft">{source}</p> : null}
        </div>
        <a href={href} className={`${BTN.primary} w-full shrink-0 sm:w-auto`}>{REVIEW_PLAN}</a>
      </div>
    </section>
  );
}

const ORDER: HoldCategory[] = ["economics", "evidence", "capacity", "authority"];

/**
 * "Held today": the stored hold records of today's plan, in their plain groups, each with its stored reason and the daily
 * amount it holds back. Information only: no button, nothing here can run.
 */
export function HeldToday({ holds, currency, heading }: {
  holds: Array<{ category: HoldCategory; subject: string; reason: string; amountMinor?: bigint | null }>; currency?: string | null; heading?: string;
}) {
  if (holds.length === 0) return null;
  return (
    <Panel title={heading ? `${HELD_TODAY} · ${heading}` : HELD_TODAY}>
      <div className="space-y-4">
        {ORDER.filter((c) => holds.some((h) => h.category === c)).map((c) => (
          <section key={c}>
            <h3 className="text-[14px] font-semibold">{HOLD_GROUP[c]}</h3>
            <ul className="mt-1 divide-y divide-rule">
              {holds.filter((h) => h.category === c).map((h, i) => (
                <li key={i} className="py-2 text-[14px]">
                  <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="min-w-0 break-words font-medium">{h.subject}</span>
                    {h.amountMinor ? <span className="shrink-0 text-[13px] text-ink-soft tabular-nums">{perDay(h.amountMinor, currency ?? null)}</span> : null}
                  </p>
                  <p className="break-words text-ink-soft">{h.reason}</p>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Panel>
  );
}
