import Link from "next/link";
import type { Tx } from "@/lib/db";
import { acknowledgeAlertAction, decideAction } from "@/app/actions";
import type { BrandContext } from "./data";
import { DECISION_SELECT, whatChanges, type DecisionRow } from "./decision-card";
import { BTN, Tag } from "./components";
import { SidePanel, ReviewTrigger } from "./dialog";
import { SubmitButton } from "./submit-button";
import { ACTION_LABEL, adsManagerUrl, ago, money, when } from "./format";
import { shortRange } from "./period";

export interface AlertRow {
  id: string;
  severity: "critical" | "warning" | "info";
  kind: string;
  title: string;
  body: string;
  suggested_action: string | null;
  link: string | null;
  ad_account_meta_id: string | null;
  evidence: Record<string, unknown>;
  created_at: Date;
}

export type ReviewItem =
  | { kind: "decision"; key: string; rank: number; impact: number; created: number; d: DecisionRow }
  | { kind: "alert"; key: string; rank: number; impact: number; created: number; alerts: AlertRow[] };

const DECISION_URGENCY: Record<string, number> = { emergency_pause: 4, pause: 3, change_budget: 2.4, launch_test: 2.2, schedule_delivery: 2, activate: 2.2, resume: 1.8 };
const ALERT_URGENCY = { critical: 3.5, warning: 2.1, info: 1 } as const;

/**
 * Everything that needs a person, for the accounts in scope: pending decisions (not already queued to
 * run) and open alerts, with alerts of the same kind and title grouped into one row. Ranked by urgency,
 * then by daily spend at stake, then oldest first.
 */
export async function loadReviewQueue(tx: Tx, brandId: string, accountIds: string[]): Promise<ReviewItem[]> {
  const decisions = await tx.unsafe<DecisionRow[]>(
    `select ${DECISION_SELECT} from proposals p left join meta_objects o on o.meta_id = p.target_meta_id
     where p.brand_id = $1 and p.status = 'pending'
       and (coalesce(o.ad_account_meta_id, p.params->>'ad_account_id') is null or coalesce(o.ad_account_meta_id, p.params->>'ad_account_id') = any($2::text[]))
     order by p.created_at`,
    [brandId, accountIds],
  );
  const alerts = await tx<AlertRow[]>`select id, severity, kind, title, body, suggested_action, link, ad_account_meta_id, evidence, created_at from alerts
    where brand_id = ${brandId} and status = 'open' and (ad_account_meta_id is null or ad_account_meta_id = any(${accountIds})) order by created_at`;
  const items: ReviewItem[] = decisions
    .filter((d) => !d.queued)
    .map((d) => ({ kind: "decision" as const, key: `p:${d.id}`, rank: DECISION_URGENCY[d.action] ?? 1.5, impact: Number(d.spend_at_risk_minor ?? 0n), created: new Date(d.created_at).getTime(), d }));
  const groups = new Map<string, AlertRow[]>();
  for (const a of alerts) {
    const k = `${a.kind}|${a.title}`;
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  for (const g of groups.values()) {
    const top = g.reduce((m, a) => (ALERT_URGENCY[a.severity] > ALERT_URGENCY[m.severity] ? a : m), g[0]);
    items.push({ kind: "alert", key: `a:${g[0].id}`, rank: ALERT_URGENCY[top.severity] ?? 1, impact: 0, created: new Date(g[0].created_at).getTime(), alerts: g });
  }
  return items.sort((a, b) => b.rank - a.rank || b.impact - a.impact || a.created - b.created);
}

/** Pending decisions already approved and waiting for the executor, so they are not shown as open work. */
export async function queuedCount(tx: Tx, brandId: string, accountIds: string[]) {
  const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from proposals p left join meta_objects o on o.meta_id = p.target_meta_id
    where p.brand_id = ${brandId} and p.status = 'pending' and exists (select 1 from jobs j where j.idempotency_key = 'exec:' || p.id || ':' || p.version and j.status in ('queued','running'))
      and (coalesce(o.ad_account_meta_id, p.params->>'ad_account_id') is null or coalesce(o.ad_account_meta_id, p.params->>'ad_account_id') = any(${accountIds}))`;
  return n;
}

function windowOf(d: DecisionRow) {
  const w = d.data_window as { since?: string; until?: string; matured_until?: string };
  return w.since && w.until ? w : null;
}

const NUMERIC_EVIDENCE = ["conversions", "results", "purchases", "leads", "spend_minor", "cpa_minor", "impressions"];

/** True when the data behind a proposal is thin: no time window, or fewer than 10 results. Shown, never hidden. */
export function limitedEvidence(d: DecisionRow): boolean {
  if (d.action === "change_budget" && !windowOf(d)) return true;
  const ev = d.evidence ?? {};
  for (const k of ["conversions", "results", "purchases", "leads"]) {
    const v = ev[k];
    if (typeof v === "number" && v < 10) return true;
  }
  return false;
}

function shortEvidence(item: ReviewItem): string {
  if (item.kind === "alert") return item.alerts[0].body;
  const w = windowOf(item.d);
  const first = item.d.rationale.split("\n")[0];
  return w ? `${first} · ${shortRange(w.since!, w.until!)}` : first;
}

function campaignOf(item: ReviewItem): string {
  if (item.kind === "alert") return item.alerts.length > 1 ? `${item.alerts.length} alerts` : (item.alerts[0].evidence?.campaign_name as string | undefined) ?? "Brand-wide";
  const d = item.d;
  if (d.target_name) return d.target_name;
  if (d.action === "launch_test") return "New test launch";
  if (d.action === "schedule_delivery") return "Scheduled test";
  return d.target_meta_id ?? "Brand";
}

function actionOf(item: ReviewItem): string {
  if (item.kind === "alert") return item.alerts[0].suggested_action ?? item.alerts[0].title;
  return whatChanges(item.d);
}

export function ReviewRow({ item, href, compact = false }: { item: ReviewItem; href: string; compact?: boolean }) {
  const isAlert = item.kind === "alert";
  const sev = isAlert ? item.alerts.reduce((m, a) => (ALERT_URGENCY[a.severity] > ALERT_URGENCY[m] ? a.severity : m), item.alerts[0].severity) : null;
  const title = isAlert ? item.alerts[0].title : campaignOf(item);
  const id = `rv-${item.key.replace(/[^a-z0-9]/gi, "")}`;
  return (
    <li className="grid gap-x-6 gap-y-1.5 border-t border-rule py-3.5 first:border-t-0 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.6fr)_minmax(0,1.3fr)_auto] md:items-center">
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-[15px] font-medium">
          <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${sev === "critical" ? "bg-stop" : sev === "warning" ? "bg-amber" : isAlert ? "bg-steel" : "bg-mint"}`} />
          <span className="truncate" title={title}>{title}</span>
        </p>
        <p className="mt-0.5 pl-4 text-[13px] text-ink-soft">
          {isAlert ? <>{sev === "critical" ? "Critical alert" : sev === "warning" ? "Warning" : "Notice"}{item.alerts.length > 1 ? ` · ${item.alerts.length} grouped` : ""}</> : <>{ACTION_LABEL[item.d.action] ?? "Decision"}{item.d.target_level ? ` · ${item.d.target_level.replace("adset", "ad set")}` : ""}</>}
          {!isAlert && limitedEvidence(item.d) ? <span className="ml-2"><Tag tone="warn">Limited evidence</Tag></span> : null}
        </p>
      </div>
      <p className={`min-w-0 pl-4 text-[14px] text-ink-soft md:pl-0 ${compact ? "line-clamp-2" : ""}`}><span className="sr-only">Evidence: </span>{shortEvidence(item)}</p>
      <p className="min-w-0 pl-4 text-[14px] md:pl-0"><span className="sr-only">Action: </span>{actionOf(item)}</p>
      <div className="pl-4 md:pl-0">
        <ReviewTrigger id={id} href={href} label={`Review: ${title}`} className="inline-flex min-h-11 items-center rounded-[10px] border border-steel/60 px-4 text-[14px] font-medium text-ink hover:bg-steel/15">
          Review
        </ReviewTrigger>
      </div>
    </li>
  );
}

const STATE: Record<string, { label: string; tone: "ok" | "warn" | "stop" | "neutral"; text: string }> = {
  pending: { label: "Waiting for approval", tone: "warn", text: "Nothing has been sent to Meta." },
  queued: { label: "Approved, waiting to run", tone: "neutral", text: "The executor re-checks limits and live values, sends the change and reads it back." },
  executing: { label: "Sending to Meta", tone: "neutral", text: "Waiting for Meta to confirm." },
  executed: { label: "Done", tone: "ok", text: "Meta confirmed the change." },
  approved: { label: "Approved", tone: "ok", text: "Waiting for the executor." },
  failed: { label: "Failed", tone: "stop", text: "Meta refused or the change could not be made. Nothing is retried automatically." },
  blocked: { label: "Blocked by a limit or safety check", tone: "stop", text: "Nothing was sent to Meta." },
  ambiguous: { label: "Sent, not confirmed", tone: "stop", text: "Meta did not confirm. It is never retried automatically: check Ads Manager." },
  rejected: { label: "Dismissed", tone: "neutral", text: "Nothing will change in Meta." },
  expired: { label: "Expired", tone: "neutral", text: "The numbers, limits or the object changed, so this version can no longer run." },
};

function BeforeAfter({ d }: { d: DecisionRow }) {
  const cur = d.currency;
  if (d.action === "change_budget") {
    const next = d.params.new_daily_budget_minor ? BigInt(String(d.params.new_daily_budget_minor)) : null;
    const delta = next !== null && d.current_budget_minor !== null ? next - d.current_budget_minor : null;
    return (
      <Facts
        rows={[
          ["Before", `${money(d.current_budget_minor, cur)} a day`],
          ["After", `${money(next, cur)} a day`],
          ["Spend impact", delta === null ? "Unknown until the current budget is read from Meta" : `${delta >= 0n ? "+" : "−"}${money(delta >= 0n ? delta : -delta, cur)} a day`],
        ]}
      />
    );
  }
  if (d.action === "pause" || d.action === "emergency_pause")
    return <Facts rows={[["Before", "Delivering"], ["After", "Paused"], ["Spend impact", d.current_budget_minor ? `Stops up to ${money(d.current_budget_minor, cur)} a day` : "Reduces spend"]]} />;
  if (d.action === "resume") return <Facts rows={[["Before", "Paused"], ["After", "Delivering"], ["Spend impact", d.current_budget_minor ? `Up to ${money(d.current_budget_minor, cur)} a day` : "Restarts spend at the current budget"]]} />;
  if (d.action === "schedule_delivery")
    return <Facts rows={[["Before", "Created paused, not spending"], ["After", "Delivers in the scheduled slot only"], ["Spend impact", d.spend_at_risk_minor ? `Up to ${money(d.spend_at_risk_minor, cur)} in total (maximum commitment)` : "Unknown"]]} />;
  if (d.action === "launch_test" || d.action === "activate")
    return <Facts rows={[["Before", "Created paused, not spending"], ["After", "Active"], ["Spend impact", d.spend_at_risk_minor ? `+${money(d.spend_at_risk_minor, cur)} a day` : "Unknown"]]} />;
  return <Facts rows={[["Change", whatChanges(d)], ["Spend impact", d.spend_at_risk_minor ? `+${money(d.spend_at_risk_minor, cur)} a day` : "None (reduces or keeps spend)"]]} />;
}

function Facts({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[14px]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink-soft">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function evidenceFacts(ev: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(ev ?? {})) {
    if (out.length >= 6) break;
    if (v === null || typeof v === "object") continue;
    if (/_id$|^id$|hash/.test(k)) continue;
    const label = k.replace(/_minor$/, "").replace(/_/g, " ");
    out.push([label.charAt(0).toUpperCase() + label.slice(1), String(v)]);
  }
  return out;
}

const section = "border-t border-rule px-5 py-4 md:px-6";
const h3 = "mb-2.5 text-[13px] font-semibold text-ink-soft";

/** The review panel: evidence, time range, the exact change, before/after, spend impact and the existing approval controls. */
export function ReviewPanel({ item, ctx, brandId, userId, closeHref }: { item: ReviewItem; ctx: BrandContext; brandId: string; userId: string; closeHref: string }) {
  const titleId = "review-title";
  const canAct = ctx.role !== "viewer";
  if (item.kind === "alert") {
    const a = item.alerts[0];
    const acct = ctx.accounts.find((x) => x.metaId === a.ad_account_meta_id);
    return (
      <SidePanel titleId={titleId} closeHref={closeHref}>
        <PanelHead titleId={titleId} title={a.title} closeHref={closeHref} sub={<>{a.severity === "critical" ? "Critical alert" : a.severity === "warning" ? "Warning" : "Notice"} · opened {ago(a.created_at)}</>} />
        <div className="flex-1 overflow-y-auto">
          <ScopeLine acct={acct} />
          <div className={section}>
            <h3 className={h3}>What happened</h3>
            <ul className="space-y-3 text-[15px]">
              {item.alerts.map((x) => (
                <li key={x.id}>
                  {x.body}
                  <span className="block text-[13px] text-ink-soft">{when(x.created_at)}</span>
                </li>
              ))}
            </ul>
          </div>
          {evidenceFacts(a.evidence).length ? (
            <div className={section}>
              <h3 className={h3}>Evidence</h3>
              <Facts rows={evidenceFacts(a.evidence)} />
            </div>
          ) : null}
          {a.suggested_action ? (
            <div className={section}>
              <h3 className={h3}>Suggested next step</h3>
              <p className="text-[15px]">{a.suggested_action}</p>
              {a.link?.startsWith("/b/") ? <p className="mt-2"><Link className="text-steel underline underline-offset-2" href={a.link}>Open the related screen</Link></p> : null}
            </div>
          ) : null}
        </div>
        <div className="border-t border-rule bg-card px-5 py-4 md:px-6">
          {canAct ? (
            <form action={acknowledgeAlertAction} className="flex flex-wrap gap-2">
              <input type="hidden" name="brandId" value={brandId} />
              <input type="hidden" name="returnTo" value={closeHref} />
              <input type="hidden" name="alertId" value={a.id} />
              <SubmitButton className={BTN.primary} pendingLabel="Saving…">{item.alerts.length > 1 ? "Acknowledge first" : "Acknowledge"}</SubmitButton>
              <Link href={closeHref} scroll={false} className={BTN.quiet}>Later</Link>
            </form>
          ) : (
            <p className="text-[14px] text-ink-soft">Viewers can read alerts but not acknowledge them.</p>
          )}
          <p className="mt-2 text-[12px] text-ink-soft">Acknowledging hides the alert. It reopens if the problem is detected again.</p>
        </div>
      </SidePanel>
    );
  }

  const d = item.d;
  const acct = ctx.accounts.find((x) => x.metaId === d.ad_account_meta_id);
  const w = windowOf(d);
  const state = STATE[d.queued ? "queued" : d.status] ?? { label: d.status, tone: "neutral" as const, text: "" };
  const own = d.proposed_by === `user:${userId}`;
  const canDecide = ctx.role === "owner" || ctx.role === "approver";
  const approveLabel = d.action === "launch_test" || d.action === "activate" ? "Activate" : `Approve ${ACTION_LABEL[d.action]?.toLowerCase() ?? "change"}`;
  const ev = evidenceFacts(d.evidence);
  return (
    <SidePanel titleId={titleId} closeHref={closeHref}>
      <PanelHead titleId={titleId} title={whatChanges(d)} closeHref={closeHref} sub={<><Tag tone={state.tone}>{state.label}</Tag> <span className="ml-1">version {d.version} · proposed {ago(d.created_at)} by {own ? "you" : (d.proposer_name ?? d.proposed_by.replace(/^(agent|user):/, "$1 ").replace(/_/g, " "))}</span></>} />
      <div className="flex-1 overflow-y-auto">
        <ScopeLine acct={acct} currency={d.currency} />
        <div className={section}>
          <h3 className={h3}>Why</h3>
          <p className="whitespace-pre-line text-[15px]">{d.rationale}</p>
          {limitedEvidence(d) ? <p className="mt-2 text-[14px] text-amber">Limited evidence: fewer than 10 results or no fixed time range. Treat this as a judgement call, not a finding.</p> : null}
        </div>
        <div className={section}>
          <h3 className={h3}>Evidence and time range</h3>
          <Facts rows={[["Time range", w ? `${shortRange(w.since!, w.until!)}${w.matured_until ? ` · attribution matured to ${w.matured_until}` : ""}` : "Not time-based"], ...ev, ["Rule", d.rule_ref]]} />
        </div>
        <div className={section}>
          <h3 className={h3}>The change</h3>
          <BeforeAfter d={d} />
          {d.target_meta_id && d.ad_account_meta_id ? <p className="mt-3 text-[14px]"><a className="text-steel underline underline-offset-2" target="_blank" rel="noreferrer" href={adsManagerUrl(d.ad_account_meta_id, d.target_meta_id)}>Open in Ads Manager</a></p> : null}
        </div>
        {d.status_reason ? (
          <div className={section}>
            <h3 className={h3}>Status detail</h3>
            <p className="text-[15px]">{d.status_reason}</p>
          </div>
        ) : null}
      </div>
      <div className="border-t border-rule bg-card px-5 py-4 md:px-6">
        {d.status === "pending" && !d.queued && canDecide ? (
          <form action={decideAction} className="space-y-3">
            <input type="hidden" name="brandId" value={brandId} />
            <input type="hidden" name="returnTo" value={closeHref} />
            <input type="hidden" name="proposalId" value={d.id} />
            <input type="hidden" name="inputHash" value={d.input_hash} />
            <label className="block text-[14px]">
              <span className="sr-only">Note</span>
              <input name="note" placeholder="Note (optional)" className="min-h-11 w-full rounded-[10px] border border-rule bg-paper px-3 text-[15px]" />
            </label>
            <div className="flex flex-wrap gap-2">
              <SubmitButton name="decision" value="approve" disabled={own} pendingLabel="Sending…" className={BTN.primary}>{approveLabel}</SubmitButton>
              <SubmitButton name="decision" value="reject" pendingLabel="Saving…" className={BTN.quiet}>Dismiss</SubmitButton>
              <Link href={closeHref} scroll={false} className={BTN.quiet}>Decide later</Link>
            </div>
            <p className="text-[12px] text-ink-soft">
              {own ? "You proposed this, so another approver must decide. " : ""}Approval covers version {d.version} only. Before anything is sent, Ads Pilot re-checks your role, the account, the limits and the live values in Meta; if any changed, the approval expires and nothing runs.
            </p>
          </form>
        ) : (
          <div className="space-y-2">
            <p className="text-[14px] text-ink-soft">{state.text}{d.status === "pending" && !d.queued && !canDecide ? " Only owners and approvers can decide." : ""}</p>
            <Link href={closeHref} scroll={false} className={BTN.quiet}>Close</Link>
          </div>
        )}
      </div>
    </SidePanel>
  );
}

function PanelHead({ titleId, title, sub, closeHref }: { titleId: string; title: string; sub: React.ReactNode; closeHref: string }) {
  return (
    <div className="flex items-start gap-3 px-5 pb-4 pt-5 md:px-6">
      <div className="min-w-0 flex-1">
        <h2 id={titleId} tabIndex={-1} className="break-words text-[20px] font-semibold leading-snug outline-none">{title}</h2>
        <p className="mt-1.5 text-[13px] text-ink-soft">{sub}</p>
      </div>
      <Link href={closeHref} scroll={false} aria-label="Close review" className="-mr-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-soft hover:bg-raised hover:text-ink">
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </Link>
    </div>
  );
}

function ScopeLine({ acct, currency }: { acct?: BrandContext["accounts"][number]; currency?: string | null }) {
  return (
    <p className="mx-5 mb-4 rounded-[10px] border border-rule px-3 py-2 text-[13px] md:mx-6">
      <span className="text-ink-soft">Account </span>
      {acct ? (
        <>
          <strong className="font-medium">{acct.name ?? acct.metaId}</strong> · {currency ?? acct.currency ?? "currency unknown"} · {acct.timezone ?? "time zone unknown"} · synced {ago(acct.lastSync)}
          {acct.stale ? <span className="text-amber"> · data is out of date</span> : null}
        </>
      ) : (
        <>not tied to one ad account{currency ? ` · ${currency}` : ""}</>
      )}
    </p>
  );
}
