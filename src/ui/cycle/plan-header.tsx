import { Button, Panel, Tag } from "@/ui/components";
import { manilaAt } from "@/cycle/clock";
import type { CycleView } from "@/ui/autopilot-data";
import { enableCycleAction, pauseCycleAction, publishNowAction, refreshNowAction } from "@/app/b/[brandId]/autopilot/actions";
import { Countdown } from "./countdown";
import { clock, perDay, reviewOpen, ROUTINE_LABEL, when } from "./labels";

const TONE = { On: "ok", Paused: "warn", Off: "neutral", "Not live": "warn" } as const;

export function CyclePill({ c }: { c: CycleView }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-[14px] text-ink-soft">
      <Tag tone={TONE[c.status.label]}>{c.status.label}</Tag>
      {c.status.reason ? <span>{c.status.reason}</span> : null}
    </span>
  );
}

/** The header card: on or off, what it manages, the approved budget, the next review and run, and Duet's last call. */
export function PlanHeader({ c, role, hidden }: { c: CycleView; role: string; hidden: React.ReactNode }) {
  const open = c.plans.find((p) => reviewOpen(p, c.now));
  const today = c.today;
  const at = (hhmm: string) => manilaAt(today, hhmm);
  const nextReview = c.now < at("20:00") ? clock(at("20:00")) : `tomorrow ${clock(at("20:00"))}`;
  const nextRun = c.now < at("22:00") ? clock(at("22:00")) : `tomorrow ${clock(at("22:00"))}`;
  const isOwner = role === "owner";
  const canPause = ["owner", "operator", "approver"].includes(role);

  return (
    <Panel title="Daily cycle" aside={<span className="text-[13px] text-ink-soft">Manila time</span>}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CyclePill c={c} />
        {c.enabled && canPause ? (
          <form action={pauseCycleAction}>{hidden}<Button tone="quiet" pendingLabel="Pausing">Pause the daily cycle</Button></form>
        ) : !c.enabled && isOwner ? (
          <form action={enableCycleAction}>{hidden}<Button pendingLabel="Turning on">Turn on the daily cycle</Button></form>
        ) : null}
      </div>

      <dl className="mt-4 grid gap-x-6 gap-y-3 text-[14px] sm:grid-cols-2">
        <div>
          <dt className="text-ink-soft">Ad accounts</dt>
          <dd>
            {c.accounts.length ? c.accounts.map((a) => (
              <span key={a.id} className="block">
                {a.name}
                {!a.manila ? <span className="text-amber"> · Daily cycle needs a Manila-time account</span> : !a.authorization ? <span className="text-ink-soft"> · no standing authorization</span> : null}
              </span>
            )) : "None connected"}
          </dd>
        </div>
        <div>
          <dt className="text-ink-soft">Offer</dt>
          <dd>{c.offers.length ? c.offers.join(", ") : "None chosen"}</dd>
        </div>
        <div>
          <dt className="text-ink-soft">Approved daily budget</dt>
          <dd className="tabular-nums">{c.approvedBudget.length ? c.approvedBudget.map((b) => perDay(b.minor, b.currency)).join(" + ") : "None yet"}</dd>
        </div>
        <div>
          <dt className="text-ink-soft">{open ? "Tonight" : "Next"}</dt>
          <dd>
            {open && open.reviewClosesAt ? (
              <span className="font-medium"><Countdown closesAt={open.reviewClosesAt.toISOString()} serverNow={c.now.toISOString()} /></span>
            ) : (
              <>Next review {nextReview}<span className="text-ink-soft"> · </span>Next run {nextRun}</>
            )}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="sr-only">Duet</dt>
          <dd className="text-ink-soft">{c.lastDuetAt ? `Duet last called ${when(c.lastDuetAt, today)}` : "Duet has not called yet"}</dd>
        </div>
      </dl>

      {c.missed.length ? (
        <div role="status" className="mt-4 rounded-r-[10px] border-l-4 border-amber bg-amber-soft/40 px-3 py-2 text-[14px]">
          <p className="font-medium text-amber">Missed: {c.missed.map((m) => m.note ?? `the ${ROUTINE_LABEL[m.routine] ?? m.routine} at ${when(m.slot, today)}`).join("; ")}</p>
          {isOwner ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <form action={refreshNowAction}>{hidden}<Button tone="quiet" pendingLabel="Refreshing">Refresh now</Button></form>
              <form action={publishNowAction}>{hidden}<Button tone="quiet" pendingLabel="Publishing">Publish now</Button></form>
            </div>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
