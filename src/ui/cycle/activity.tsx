import { Panel, Tag } from "@/ui/components";
import { TestLine } from "@/ui/autopilot";
import type { ActivityPlanView, AutopilotTest, CycleView } from "@/ui/autopilot-data";
import { CALLER_LABEL, chip, clock, dayLabel, headline, notionUrl, perDay, planState, settledReason, PLAN_STATE_LABEL, PLAN_STATE_TONE, when } from "./labels";

const CHOICE: Record<string, string> = { approve: "approved", disapprove: "disapproved", edit: "edited", cancel: "cancelled" };
const RUN: Record<string, string> = { done: "finished", partial: "partly finished", failed: "failed", refused: "refused", running: "running" };

function titleFor(p: ActivityPlanView, actionId: string | null): string | null {
  if (!actionId) return null;
  const a = p.actions.find((x) => x.id === actionId || x.carriedFrom === actionId);
  return a ? headline(a, a.kind === "launch_test" ? a.names.asset ?? a.names.target : a.names.target) : null;
}

function PlanLine({ p, c, many }: { p: ActivityPlanView; c: CycleView; many: boolean }) {
  const state = planState(p, c.now, c.today, c.live);
  const silent = p.actions.filter((a) => a.execStatus === "executed" && a.reviewStatus === "pending").length;
  const account = c.accounts.find((a) => a.id === p.adAccountMetaId)?.name ?? p.adAccountMetaId;
  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">{dayLabel(p.cycleDate)}{many ? <span className="font-normal text-ink-soft"> · {account}</span> : null}</p>
        <span className="flex flex-wrap items-center gap-2 text-[13px] text-ink-soft">
          Version {p.versions}
          <Tag tone={PLAN_STATE_TONE[state] ?? "neutral"}>{PLAN_STATE_LABEL[state] ?? state}</Tag>
        </span>
      </div>
      {p.summary ? <p className="mt-1 text-[14px]">{p.summary}</p> : null}
      <dl className="mt-2 space-y-1 text-[13px]">
        <div>
          <dt className="inline text-ink-soft">Choices </dt>
          <dd className="inline">
            {p.events.length ? p.events.map((e, i) => {
              const t = titleFor(p, e.actionId);
              return <span key={i}>{i ? "; " : ""}{e.who ?? "Someone"} {CHOICE[e.choice] ?? e.choice} {e.actionId ? (t ?? "an action") : "everything"} {e.via === "chat" ? "in chat" : "in the app"} at {clock(e.at)}</span>;
            }) : "None; nothing was disapproved"}
          </dd>
        </div>
        <div>
          <dt className="inline text-ink-soft">Automatic authorization </dt>
          <dd className="inline">
            {p.authorization ? `Standing authorization by ${p.authorization.approvedBy ?? "the owner"}${p.authorization.dailyBudgetMinor !== null ? `, up to ${perDay(p.authorization.dailyBudgetMinor, p.authorization.currency)}` : ""}` : "None"}
            {silent ? `. ${silent} action${silent === 1 ? "" : "s"} ran without an objection by the close of review` : ""}
          </dd>
        </div>
        <div>
          <dt className="inline text-ink-soft">Run </dt>
          <dd className="inline">{p.cutoff ? `Cutoff ${RUN[p.cutoff.status] ?? p.cutoff.status}, called by ${CALLER_LABEL[p.cutoff.caller ?? ""] ?? p.cutoff.caller ?? "unknown"}${p.cutoff.error ? `: ${p.cutoff.error}` : ""}` : "No cutoff run recorded"}</dd>
        </div>
      </dl>
      {p.actions.length ? (
        <ul className="mt-2 space-y-1.5 text-[13px]">
          {p.actions.map((a) => {
            const ch = chip(a, state);
            const r = (a.receipt ?? {}) as Record<string, unknown>;
            const ids = [...new Set([a.metaId, r.meta_id, r.campaign, r.adset, r.ad].filter((x): x is string => typeof x === "string" && !!x))];
            const reason = settledReason(a.skipReason, true); // every day here is over
            return (
              <li key={a.id} className="rounded-md bg-raised/40 px-2 py-1.5">
                <p className="flex flex-wrap items-baseline gap-x-2"><Tag tone={ch.tone}>{ch.label}</Tag><span className="min-w-0 break-words">{headline(a, a.kind === "launch_test" ? a.names.asset ?? a.names.target : a.names.target)}</span></p>
                <p className="mt-0.5 break-words text-ink-soft">
                  {ids.length ? `Meta ${ids.join(", ")}` : null}
                  {typeof r.detail === "string" ? `${ids.length ? " · " : ""}${r.detail}` : null}
                  {reason ? `${ids.length || r.detail ? " · " : ""}${reason}` : null}
                  {a.decision?.nextEvaluationAt ? ` · checked again ${when(a.decision.nextEvaluationAt, c.today)}` : null}
                  {a.decision?.notionPageId ? <> · <a className="text-steel underline" href={notionUrl(a.decision.notionPageId)} target="_blank" rel="noreferrer">Notion</a></> : null}
                </p>
              </li>
            );
          })}
        </ul>
      ) : null}
      {p.notionPageId ? <p className="mt-2 text-[13px]"><a className="text-steel underline" href={notionUrl(p.notionPageId)} target="_blank" rel="noreferrer">Day summary in Notion</a></p> : null}
    </li>
  );
}

/** The last 14 days of plans: who chose what, what ran on the standing authorization, the receipts, and the tests. */
export function Activity({ c, tests, maxCppMinor, brandId }: { c: CycleView; tests: AutopilotTest[]; maxCppMinor: bigint | null; brandId: string }) {
  const many = new Set(c.activity.map((p) => p.adAccountMetaId)).size > 1;
  const active = tests.filter((t) => ["testing", "awaiting_attribution", "ready_to_scale", "scaling", "launching", "queued"].includes(t.state));
  const finished = tests.filter((t) => !active.includes(t));
  return (
    <Panel title="Activity" aside={<span className="text-[13px] text-ink-soft">Last 14 days</span>}>
      {c.activity.length ? <ul>{c.activity.map((p) => <PlanLine key={p.id} p={p} c={c} many={many} />)}</ul> : <p className="text-[14px] text-ink-soft">No earlier plans yet. Each night&rsquo;s plan is listed here with your choices, what ran and Meta&rsquo;s receipts.</p>}
      <div className="mt-4 border-t border-rule pt-3">
        <h3 className="text-[15px] font-semibold">Tests</h3>
        {tests.length === 0 ? <p className="mt-1 text-[14px] text-ink-soft">No tests yet. Each test is one campaign with one ad set and one ad, with its own daily budget.</p> : (
          <>
            <ul>{active.map((t) => <TestLine key={t.id} t={t} maxCppMinor={maxCppMinor} />)}</ul>
            {finished.length ? (
              <details className="mt-1">
                <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Finished tests ({finished.length})</summary>
                <ul>{finished.map((t) => <TestLine key={t.id} t={t} maxCppMinor={maxCppMinor} />)}</ul>
              </details>
            ) : null}
          </>
        )}
      </div>
      <p className="mt-3 text-[13px] text-ink-soft">Older changes are in <a className="text-steel underline" href={`/b/${brandId}/settings/activity`}>Activity history</a>.</p>
    </Panel>
  );
}
