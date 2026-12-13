import { BTN, Button, inputCls, Tag } from "@/ui/components";
import { ThumbImg } from "@/ui/thumb-img";
import { SubmitButton } from "@/ui/submit-button";
import type { CycleActionView, CyclePlanView } from "@/ui/autopilot-data";
import { approveAction, approveAll, cancelAction, disapproveAction, disapproveAll, editPlanAction, runApprovedNowAction } from "@/app/b/[brandId]/autopilot/actions";
import { verdictWords, type BusinessVerdict } from "@/autopilot/economics";
import { amount, calendarLine, change, chip, clock, effect, endDateLine, headline, isReviewState, notionUrl, ranNotice, settledReason, undispatched, verdictLine, when } from "./labels";

const LEVEL = { campaign: "Campaign", adset: "Ad set", ad: "Ad" } as const;

/** The figures behind a move, from its evidence, in plain words. Everything else stays in Details. */
const METRICS: Array<[string, string, "money" | "count" | "ratio"]> = [
  ["spendMinor", "Spend", "money"], ["purchases", "Purchases", "count"], ["cppMinor", "Cost per purchase", "money"], ["incrementalCppMinor", "Cost per extra purchase", "money"],
  ["maxCppMinor", "Cost per purchase limit", "money"], ["minRoas", "ROAS floor", "ratio"], ["extraSpendMinor", "Extra spend", "money"], ["extraPurchases", "Extra purchases", "count"],
  ["incrementalContributionMinor", "Extra contribution", "money"],
];
/** The one stored verdict on the ad set's last increase (moves.ts copies it from the record; absent while unmeasured). */
const VERDICTS: BusinessVerdict[] = ["increase_allowed", "hold", "reverse", "no_further_increase", "profit_unverified"];

function metrics(e: Record<string, unknown> | null, currency: string | null): Array<[string, string]> {
  if (!e) return [];
  const out: Array<[string, string]> = [];
  if (typeof e.verdict === "string" && (VERDICTS as string[]).includes(e.verdict)) out.push(["Verdict", `${verdictLine(verdictWords(e.verdict as BusinessVerdict))}${typeof e.editsChecked === "string" && /^Edits checked by (the activity log|snapshots only)$/.test(e.editsChecked) ? ` · ${e.editsChecked}` : ""}`]);
  for (const [k, label, kind] of METRICS) {
    const v = e[k];
    if (v === null || v === undefined || v === "") continue;
    if (kind === "money" && (typeof v === "string" || typeof v === "number") && /^-?\d+$/.test(String(v))) out.push([label, amount(String(v), currency)]);
    else if (kind === "count" && typeof v === "number") out.push([label, String(v)]);
    else if (kind === "ratio" && typeof v === "number") out.push([label, v.toFixed(2)]);
  }
  return out;
}

const json = (v: unknown) => JSON.stringify(v ?? {}, null, 2);

/** Ids Meta gave the change, from the receipt and the action itself. */
function metaIds(a: CycleActionView): string[] {
  const r = (a.receipt ?? {}) as Record<string, unknown>;
  const ids = [a.metaId, r.meta_id, r.campaign, r.adset, r.ad].filter((x): x is string => typeof x === "string" && x.length > 0);
  return [...new Set(ids)];
}

export function ActionCard({ a, plan, state, role, today, now, hidden, thumbSrc }: {
  a: CycleActionView; plan: CyclePlanView; state: string; role: string; today: string; now: Date; hidden: React.ReactNode; thumbSrc: string | null;
}) {
  const cur = plan.currency;
  const c = chip(a, state);
  const title = headline(a, a.kind === "launch_test" ? a.names.asset ?? a.names.target : a.names.target);
  const path = [a.names.campaign, a.names.adset, a.names.ad].filter(Boolean) as string[];
  const before = change(a, cur);
  const endDate = endDateLine(a.previous, a.proposed);
  const calendar = calendarLine(a, cur);
  const figures = metrics(a.evidence, cur);
  const id = `act-${a.id}`;
  const open = isReviewState(state);
  const live = undispatched(a) && a.reviewStatus !== "invalidated";
  const canReview = open && live && ["owner", "operator", "approver"].includes(role);
  const canEdit = open && live && ["owner", "approver"].includes(role) && ["budget_increase", "budget_decrease", "launch_test"].includes(a.kind);
  const canCancel = state === "locked" && live && a.reviewStatus !== "disapproved" && ["owner", "operator"].includes(role);
  const receipt = a.receipt as Record<string, unknown> | null;
  const reason = settledReason(a.skipReason, state === "expired" || a.execStatus === "expired");
  const ids = metaIds(a);
  const schedule = a.startAt ? `Starts ${when(a.startAt, today)}` : a.requestedAt ? (plan.cycleDate === today ? `Tonight at ${clock(a.requestedAt)}` : when(a.requestedAt, today)) : "At the cutoff";
  const fields = <>{hidden}<input type="hidden" name="actionId" value={a.id} /></>;

  return (
    <article aria-labelledby={id} className="rounded-[10px] border border-rule bg-paper/40 p-3 md:p-4">
      <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-x-3 sm:grid-cols-[72px_minmax(0,1fr)] sm:gap-x-4">
        <span className="relative block aspect-[4/5] w-full overflow-hidden rounded-md bg-raised" aria-hidden="true">
          {thumbSrc ? <ThumbImg src={thumbSrc} /> : <span className="flex h-full items-center justify-center px-1 text-center text-[11px] leading-tight text-ink-soft">No preview</span>}
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <h3 id={id} className="min-w-0 break-words text-[15px] font-semibold leading-snug">{title}</h3>
            <span className="flex shrink-0 flex-wrap gap-1">
              {a.materialEdit ? <Tag tone="neutral">Edited</Tag> : null}
              <Tag tone={c.tone}>{c.label}</Tag>
            </span>
          </div>
          {path.length ? <p className="mt-0.5 break-words text-[13px] text-ink-soft">{path.join(" › ")}</p> : null}
        </div>
        {/* on phones the body uses the full card width, so the buttons sit side by side */}
        <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
          {before ? <p className="mt-2 text-[15px] font-medium tabular-nums">{before}</p> : null}
          {calendar ? <p className="mt-0.5 text-[14px] tabular-nums">{calendar}</p> : null}
          {endDate ? <p className="mt-0.5 text-[14px] tabular-nums">{endDate}</p> : null}
          {a.reason ? <p className="mt-1 text-[14px]">{a.reason}</p> : null}
          {figures.length ? (
            <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px] tabular-nums">
              {figures.map(([k, v]) => <div key={k}><dt className="inline text-ink-soft">{k} </dt><dd className="inline">{v}</dd></div>)}
            </dl>
          ) : null}
          <dl className="mt-2 grid gap-x-4 gap-y-1 text-[13px] sm:grid-cols-2">
            <div><dt className="inline text-ink-soft">When </dt><dd className="inline">{schedule}</dd></div>
            <div><dt className="inline text-ink-soft">Budget effect </dt><dd className="inline tabular-nums">{effect(a.spendImpactMinor, cur)}</dd></div>
            {a.fundedBy.length ? <div className="sm:col-span-2 text-ink-soft">Paid for by another action in this plan; it runs only if that one does.</div> : null}
            {a.reviewStatus === "invalidated" && a.invalidReason ? <div className="sm:col-span-2 text-amber">{a.invalidReason}</div> : null}
          </dl>

          {receipt || reason || (!open && ids.length && !undispatched(a)) ? (
            <div className="mt-3 rounded-md border border-rule px-3 py-2 text-[13px]">
              <p className="font-medium">Receipt</p>
              {reason ? <p className={a.execStatus === "failed" ? "text-stop" : "text-ink-soft"}>{reason}</p> : null}
              {receipt && typeof receipt.detail === "string" ? <p>{receipt.detail}</p> : null}
              {ids.length ? <p className="break-words text-ink-soft">Meta id{ids.length > 1 ? "s" : ""}: {ids.join(", ")}</p> : null}
              {receipt && typeof receipt.at === "string" ? <p className="text-ink-soft">Sent {when(new Date(receipt.at), today)}</p> : null}
              {a.decision?.nextEvaluationAt ? <p className="text-ink-soft">Checked again {when(a.decision.nextEvaluationAt, today)}</p> : null}
              {a.decision?.notionPageId ? <a className="text-steel underline" href={notionUrl(a.decision.notionPageId)} target="_blank" rel="noreferrer">Open in Notion</a> : null}
            </div>
          ) : null}

          {canReview ? (
            <div className="mt-3 flex flex-wrap gap-2">
              <form action={approveAction}>{fields}<Button pendingLabel="Approving">Approve</Button></form>
              <form action={disapproveAction}>{fields}<Button tone="quiet" pendingLabel="Disapproving">Disapprove</Button></form>
            </div>
          ) : null}
          {canCancel ? (
            <form action={cancelAction} className="mt-3">
              {fields}
              <Button tone="quiet" pendingLabel="Cancelling">Cancel</Button>
              <span className="ml-2 text-[13px] text-ink-soft">Not sent yet; cancelling stops it for tonight.</span>
            </form>
          ) : null}

          {canEdit ? (
            <details className="mt-3">
              <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Change this action</summary>
              <form action={editPlanAction} className="mt-2 flex flex-wrap items-end gap-2">
                {fields}
                <label className="block text-sm">
                  <span className="font-medium">Daily budget ({cur ?? "account currency"})</span>
                  <input name="dailyBudget" inputMode="decimal" autoComplete="off" className={`${inputCls} mt-1 w-40`} />
                </label>
                {a.kind === "launch_test" ? (
                  <label className="block text-sm">
                    <span className="font-medium">Start (Manila time)</span>
                    <input name="startAt" type="datetime-local" className={`${inputCls} mt-1 w-56`} />
                  </label>
                ) : null}
                <SubmitButton className={BTN.quiet} pendingLabel="Saving">Save as a new version</SubmitButton>
                <p className="w-full text-[13px] text-ink-soft">Edits can only make the change smaller, within your standing authorization. The edited action then needs approval.</p>
              </form>
            </details>
          ) : null}

          <details className="mt-2">
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Details</summary>
            <div className="space-y-2 text-[12px]">
              {[["Evidence", a.evidence], ["Preconditions", a.preconditions], ["Provenance", a.provenance]].map(([label, v]) => (
                <div key={label as string}>
                  <p className="font-medium text-ink-soft">{label as string}</p>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-raised p-2">{json(v)}</pre>
                </div>
              ))}
              <p className="text-ink-soft">{a.level ? `${LEVEL[a.level as keyof typeof LEVEL] ?? a.level} ` : ""}{a.metaId ?? ""} · key {a.idempotencyKey}</p>
            </div>
          </details>
        </div>
      </div>
    </article>
  );
}

const NOT_LIVE = "The daily cycle is not live, so nothing runs at 10:00 PM.";

/** Tonight's plan for one ad account: the sentence, version, projected spend, the 10 PM notice, the buttons and the cards. */
export function PlanBlock({ p, state, role, today, now, hidden, thumbs, accountName, many }: {
  p: CyclePlanView; state: string; role: string; today: string; now: Date; hidden: React.ReactNode; thumbs: Map<string, string | null>; accountName: string; many: boolean;
}) {
  const closes = p.reviewClosesAt ? clock(p.reviewClosesAt) : "10:00 PM";
  const reviewable = p.actions.some((a) => undispatched(a) && a.reviewStatus !== "invalidated");
  const canReview = isReviewState(state) && reviewable && ["owner", "operator", "approver"].includes(role);
  const canRun = state === "locked" && role === "owner" && p.actions.some((a) => undispatched(a) && !["disapproved", "invalidated"].includes(a.reviewStatus));
  const notice: Record<string, { text: string; tone: string }> = {
    review: { text: `Pending actions run automatically at ${closes} unless you disapprove them.`, tone: "border-amber" },
    locked: { text: "Locked. Running now", tone: "border-steel" },
    done: { text: ranNotice(p), tone: "border-ledger" },
    not_live_review: { text: NOT_LIVE, tone: "border-amber" },
    not_live: { text: NOT_LIVE, tone: "border-amber" },
    expired: { text: "Expired at 11:59 PM. Nothing that was still waiting was sent.", tone: "border-rule" },
    no_authority: { text: "This account has no standing authorization, so nothing in this plan runs.", tone: "border-amber" },
    draft: { text: "Duet made this plan at noon. It is published for your review at 8:00 PM.", tone: "border-rule" },
  };
  const n = notice[state];
  const planFields = <>{hidden}<input type="hidden" name="planId" value={p.id} /></>;
  return (
    <div className="space-y-3">
      {many ? <h3 className="text-[15px] font-semibold">{accountName}</h3> : null}
      {p.summary ? <p className="text-[15px]">{p.summary}</p> : null}
      <p className="text-[13px] text-ink-soft tabular-nums">
        Version {p.version} · {p.actions.length} action{p.actions.length === 1 ? "" : "s"} · projected change in daily spend {p.projectedSpendMinor !== null ? effect(p.projectedSpendMinor, p.currency) : "not known"}
      </p>
      {n ? <p role="status" className={`rounded-r-[10px] border-l-4 ${n.tone} bg-raised/50 px-3 py-2 text-[14px] font-medium`}>{n.text}</p> : null}
      {canReview ? (
        <div className="flex flex-wrap gap-2">
          <form action={approveAll}>{planFields}<Button pendingLabel="Approving">Approve all</Button></form>
          <form action={disapproveAll}>{planFields}<Button tone="quiet" pendingLabel="Disapproving">Disapprove all</Button></form>
        </div>
      ) : null}
      {canRun ? (
        <form action={runApprovedNowAction} className="flex flex-wrap items-center gap-2">
          {hidden}
          <Button tone="quiet" pendingLabel="Running">Run approved actions now</Button>
          <span className="text-[13px] text-ink-soft">Same rules as the 10 PM cutoff: approved actions and pending ones you did not disapprove, until 11:59 PM.</span>
        </form>
      ) : null}
      <ul className="space-y-3">
        {p.actions.map((a) => (
          <li key={a.id}><ActionCard a={a} plan={p} state={state} role={role} today={today} now={now} hidden={hidden} thumbSrc={thumbs.get(a.id) ?? null} /></li>
        ))}
      </ul>
    </div>
  );
}
