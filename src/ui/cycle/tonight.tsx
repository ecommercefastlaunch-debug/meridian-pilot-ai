import { BTN, Panel } from "@/ui/components";
import type { HoldCategory } from "@/cycle/moves";
import { Countdown } from "./countdown";
import { HELD_TODAY, HOLD_GROUP, perDay, REVIEW_PLAN } from "./labels";

/**
 * The strip at the top of Autopilot (D21): tonight in one line per account (live from the stored plan, built by `autopilotTop`),
 * where the figures come from, and the one primary button, a link to the plan below. Display only: it changes nothing. With
 * `closesAt` (review open) the page reloads itself when review closes, so a page left open never says the window is still open.
 */
export function TonightStrip({ text, href, source, closesAt, serverNow }: { text: string | string[]; href: string; source?: string; closesAt?: string | null; serverNow?: string }) {
  const lines = Array.isArray(text) ? text : [text];
  return (
    <section aria-label="Tonight" className="mb-5 rounded-[10px] border border-rule bg-card p-4 md:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          {lines.map((l, i) => <p key={i} className="break-words text-[15px] font-medium tabular-nums">{l}</p>)}
          {source ? <p className="text-[13px] text-ink-soft">{source}</p> : null}
          {closesAt && serverNow ? <p className="text-[13px] text-ink-soft"><Countdown closesAt={closesAt} serverNow={serverNow} /></p> : null}
        </div>
        <a href={href} className={`${BTN.primary} w-full shrink-0 sm:w-auto`}>{REVIEW_PLAN}</a>
      </div>
    </section>
  );
}

const ORDER: Array<HoldCategory | "other"> = ["economics", "evidence", "capacity", "authority", "other"];

/**
 * "Held today": the stored hold records of today's plan, in their plain groups, each with its stored reason and the daily
 * amount it holds back. Information only: no button, nothing here can run.
 */
export function HeldToday({ holds, currency, heading }: {
  holds: Array<{ category: HoldCategory | "other"; subject: string; reason: string; amountMinor?: bigint | null }>; currency?: string | null; heading?: string;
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
