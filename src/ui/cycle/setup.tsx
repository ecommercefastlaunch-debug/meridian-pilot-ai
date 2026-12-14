import { BTN, Button, Field, inputCls, Notice, Tag } from "@/ui/components";
import { money } from "@/ui/format";
import { SubmitButton } from "@/ui/submit-button";
import { minorUnitDigits } from "@/lib/money";
import { manilaDate } from "@/cycle/clock";
import type { AutopilotView, CycleView } from "@/ui/autopilot-data";
import type { BrandContext } from "@/ui/data";
import {
  addStudyLinksAction, linkNotionAction, retryStudyAction, saveAutopilotSettingsAction, saveEconomicsAction, stopManagedDeliveryAction, suppressTestsAction, unlinkNotionAction,
} from "@/app/actions-autopilot";
import { promoteSkillAction, revokeAuthorizationAction, saveAuthorizationAction } from "@/app/b/[brandId]/autopilot/actions";
import { dayLabel, perDay } from "./labels";
import { REVOKE_SPEND_NOTE } from "@/cycle/authorization";
import { USE_ACTIVITY_LOG_HELP, USE_ACTIVITY_LOG_LABEL } from "@/domain/activity";

const ACTION_LABEL: Record<string, string> = {
  pause: "Pause ad sets that lose money", resume: "Resume paused winners", budget_decrease: "Lower budgets", budget_increase: "Raise budgets of winners",
  launch_test: "Launch new tests", schedule_test: "Schedule tests for a later start", test_audience: "Test a second audience you already approved",
};
/** A helper line under an action's tick box. */
const ACTION_HINT: Record<string, string> = { test_audience: "Off: tests use a broad audience only." };

/** A saved minor amount as the owner typed it ("5000", "5000.5"); empty when nothing is saved. Never a suggested value. */
function typed(v: bigint | null | undefined, currency: string | null): string {
  if (v === null || v === undefined) return "";
  const digits = currency ? minorUnitDigits(currency) : 2;
  const s = (Number(v) / 10 ** digits).toFixed(digits);
  return digits ? s.replace(/\.?0+$/, "") : s;
}

export interface StudyRow { id: string; url: string; title: string | null; channel: string | null; status: string; skip_reason: string | null; coverage: number | null; frames_analyzed: number; near_duplicate_of: string | null; reviewed_at: Date | null; summary: string | null; limitations: string[] | null; applicability: string | null }
const STUDY_STATUS: Record<string, string> = { queued: "Waiting for the Mac", reviewing: "Watching", reviewed: "Studied", skipped: "Skipped", failed: "Failed" };
const NOTION_STATUS: Record<string, string> = { setup: "Waiting for the first copy", connected: "Copying", error: "Needs attention" };

function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="border-t border-rule pt-4 first:border-t-0 first:pt-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[15px] font-semibold">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** One ad account's standing authorization: what the 10 PM run may do there, and up to how much. Owner only. */
function Authorization({ c, a, isOwner, hidden }: { c: CycleView; a: CycleView["accounts"][number]; isOwner: boolean; hidden: React.ReactNode }) {
  const au = a.authorization;
  const cur = a.currency;
  const campaigns = c.campaigns.filter((x) => x.account === a.id);
  const fid = (k: string) => `auth-${a.id}-${k}`;
  return (
    <div className="rounded-[10px] border border-rule p-3">
      <p className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">{a.name}</span>
        {!a.manila ? <Tag tone="warn">Daily cycle needs a Manila-time account</Tag> : au ? <Tag tone="ok">Authorized</Tag> : <Tag tone="neutral">No standing authorization</Tag>}
      </p>
      {au ? (
        <p className="mt-1 text-[13px] text-ink-soft">
          Saved: up to {au.daily_budget_minor !== null ? perDay(au.daily_budget_minor, au.currency) : "no amount"};
          {" "}each test {au.test_daily_minor !== null ? perDay(au.test_daily_minor, au.currency) : "not set"}; keep unassigned {au.reserve_minor !== null ? perDay(au.reserve_minor, au.currency) : "not set"};
          {" "}{au.actions.map((x) => ACTION_LABEL[x]?.toLowerCase() ?? x).join(", ")};
          {au.campaign_ids ? ` ${au.campaign_ids.length} chosen campaign(s)` : " only campaigns Autopilot manages"}{au.expires_at ? `; until ${dayLabel(manilaDate(au.expires_at))}` : ""}
          {a.cashCeilingMinor !== null ? `; at most ${money(a.cashCeilingMinor, au.currency ?? cur)} in total` : ""}.
        </p>
      ) : null}
      {au && isOwner ? (
        <details className="mt-2">
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">End this authorization</summary>
          <form action={revokeAuthorizationAction} className="mt-2 space-y-2">
            {hidden}
            <input type="hidden" name="adAccountId" value={a.id} />
            <Field label="Type END to confirm" hint={`Nothing new is scheduled or sent on this account from now on. Tests already on Meta still start on their own; to stop them, use Stop managed delivery. ${REVOKE_SPEND_NOTE} To authorize again, fill in the form below.`}>
              <input name="confirm" autoComplete="off" className={inputCls} />
            </Field>
            <Button tone="quiet">End this authorization</Button>
          </form>
        </details>
      ) : null}
      {a.manila && isOwner ? (
        <details className="mt-2" open={!au}>
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">{au ? "Change this authorization" : "Authorize this account"}</summary>
          {!cur ? <p className="text-[14px] text-amber">Sync this ad account first, so its currency is known.</p> : (
            <form action={saveAuthorizationAction} className="mt-2 space-y-3">
              {hidden}
              <input type="hidden" name="adAccountId" value={a.id} />
              <fieldset>
                <legend className="text-sm font-medium">What the 10 PM run may do</legend>
                {Object.entries(ACTION_LABEL).map(([k, label]) => (
                  <div key={k}>
                    <label className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                      <input type="checkbox" name="actions" value={k} /> {label}
                    </label>
                    {ACTION_HINT[k] ? <p className="-mt-2 pl-6 text-xs text-ink-soft">{ACTION_HINT[k]}</p> : null}
                  </div>
                ))}
              </fieldset>
              {campaigns.length ? (
                <fieldset>
                  <legend className="text-sm font-medium">Existing campaigns it may change</legend>
                  <p className="text-xs text-ink-soft">Leave all unticked to allow only the campaigns Autopilot manages. New tests make their own campaign.</p>
                  {campaigns.map((x) => (
                    <label key={x.metaId} className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                      <input type="checkbox" name="campaignIds" value={x.metaId} />
                      <span className="min-w-0 break-words">{x.name}</span>
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm" htmlFor={fid("budget")}>
                  <span className="font-medium">Daily budget, in {cur}</span>
                  <input id={fid("budget")} name="dailyBudget" inputMode="decimal" required autoComplete="off" className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">The most all of tonight&rsquo;s changes on this account may add up to each day.</span>
                </label>
                <label className="block text-sm" htmlFor={fid("test")}>
                  <span className="font-medium">Each test, a day, in {cur}</span>
                  <input id={fid("test")} name="testDaily" inputMode="decimal" required autoComplete="off" className={`${inputCls} mt-1`} />
                </label>
                <label className="block text-sm" htmlFor={fid("reserve")}>
                  <span className="font-medium">Keep unassigned, a day, in {cur}</span>
                  <input id={fid("reserve")} name="reserve" inputMode="decimal" required autoComplete="off" className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">Part of the daily budget no change may use. Enter 0 to keep nothing back.</span>
                </label>
                <label className="block text-sm" htmlFor={fid("cpp")}>
                  <span className="font-medium">Stop above cost per purchase, in {cur}</span>
                  <input id={fid("cpp")} name="stopCpp" inputMode="decimal" autoComplete="off" className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">Optional</span>
                </label>
                <label className="block text-sm" htmlFor={fid("days")}>
                  <span className="font-medium">For this many days</span>
                  <input id={fid("days")} name="stopCppDays" type="number" min={1} max={30} className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">Optional</span>
                </label>
                <label className="block text-sm" htmlFor={fid("roas")}>
                  <span className="font-medium">Stop below ROAS</span>
                  <input id={fid("roas")} name="stopRoas" inputMode="decimal" autoComplete="off" className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">Optional, like 1.5. On a breach tonight&rsquo;s plan offers only pauses.</span>
                </label>
                <label className="block text-sm" htmlFor={fid("cash")}>
                  <span className="font-medium">Most it may spend in total from today until the last day, in {cur}</span>
                  <input id={fid("cash")} name="cashCeiling" inputMode="decimal" autoComplete="off" className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">Optional. Meta may spend up to 75% over a daily budget on one day, so nothing new is added unless that worst case still fits.</span>
                  <span className="mt-0.5 block text-xs text-ink-soft">Counts only what Ads Pilot manages. Other campaigns in this account are outside it.</span>
                  <span className="mt-0.5 block text-xs text-ink-soft">
                    {a.cashCeilingMinor !== null && a.cashSpentMinor !== null
                      ? `Saving again starts a new total. Spent so far under the ${a.cashEnded ? "authorization you ended" : "current authorization"}: ${money(a.cashSpentMinor, cur)} of ${money(a.cashCeilingMinor, cur)}. Leave empty for no total limit.`
                      : "Leave empty for no total limit."}
                  </span>
                </label>
                <label className="block text-sm" htmlFor={fid("until")}>
                  <span className="font-medium">Last day it lasts</span>
                  <input id={fid("until")} name="expiresOn" type="date" required className={`${inputCls} mt-1`} />
                  <span className="mt-0.5 block text-xs text-ink-soft">The authorization&rsquo;s last day is when the 10 PM run stops.</span>
                  <span className="mt-0.5 block text-xs text-ink-soft">Winners stop on the last day of the authorization they were promoted under. A new authorization does not restart them.</span>
                </label>
              </div>
              <SubmitButton className={BTN.primary} pendingLabel="Saving">Save authorization</SubmitButton>
              <p className="text-[13px] text-ink-soft">Saving writes a new spending policy for this account. Tonight&rsquo;s plan, if one was already made, is then skipped at 10 PM because its limits changed; the next noon plan uses the new limits.</p>
            </form>
          )}
        </details>
      ) : null}
    </div>
  );
}

/**
 * Setup, collapsed once the cycle is live: account authorizations, the limits and offer numbers, protective controls,
 * the Notion Brain, research status and the media-buyer guidance version.
 */
export function Setup({ c, v, ctx, offers, videos, tactics, hidden, canChangeGuidance }: {
  c: CycleView; v: AutopilotView; ctx: BrandContext; offers: Array<{ id: string; name: string }>; videos: StudyRow[];
  tactics: Array<{ key: string; topic: string; claim: string; evidence_strength: string; n: number }>; hidden: React.ReactNode;
  /** The guidance is shared by every brand: only the workspace admin who owns this brand may change it. */
  canChangeGuidance: boolean;
}) {
  const s = v.settings;
  const isOwner = ctx.role === "owner";
  const canAct = ctx.role !== "viewer";
  const cur = s.currency ?? ctx.accounts[0]?.currency ?? null;
  const r = c.research;
  return (
    <details open={!c.live} className="group rounded-[10px] border border-rule bg-card">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 p-4 md:px-5">
        <h2 className="text-[17px] font-semibold">Setup</h2>
        <span className="text-[13px] text-ink-soft"><span className="group-open:hidden">Show</span><span className="hidden group-open:inline">Hide</span> authorizations, limits, Notion, research and guidance</span>
      </summary>
      <div className="space-y-5 px-4 pb-5 md:px-5">
        <Section title="Account authorizations">
          <p className="mb-2 text-[14px] text-ink-soft">The 10 PM run acts only inside what you authorize here, per ad account. Nothing is filled in for you: type each amount yourself.</p>
          <div className="space-y-3">
            {c.accounts.length ? c.accounts.map((a) => <Authorization key={a.id} c={c} a={a} isOwner={isOwner} hidden={hidden} />) : <p className="text-[14px] text-ink-soft">No ad account is connected to this brand.</p>}
          </div>
          {!isOwner ? <p className="mt-2 text-[13px] text-ink-soft">Only the owner can grant spending authority.</p> : null}
        </Section>

        <Section title="Limits">
          <form action={saveAutopilotSettingsAction} className="space-y-3">
            {hidden}
            <fieldset disabled={!isOwner} className="space-y-3">
              <fieldset>
                <legend className="text-sm font-medium">Ad accounts</legend>
                {ctx.accounts.map((a) => (
                  <label key={a.metaId} className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                    <input type="checkbox" name="accountIds" value={a.metaId} defaultChecked={s.accountIds.includes(a.metaId)} />
                    {a.name ?? a.metaId} {a.currency ? <span className="text-ink-soft">({a.currency})</span> : null}
                  </label>
                ))}
              </fieldset>
              <fieldset>
                <legend className="text-sm font-medium">Offers</legend>
                {offers.map((o) => (
                  <label key={o.id} className="mt-1 flex min-h-11 items-center gap-2 text-[14px]">
                    <input type="checkbox" name="offerIds" value={o.id} defaultChecked={s.offerIds.includes(o.id)} />
                    {o.name}
                  </label>
                ))}
              </fieldset>
              <fieldset>
                <legend className="text-sm font-medium">Creatives to test</legend>
                <label className="mt-1 flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="creativeSources" value="drive" defaultChecked={s.creativeSources.includes("drive")} /> Approved files from Drive</label>
                <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="creativeSources" value="posts" defaultChecked={s.creativeSources.includes("posts")} /> Existing Page posts</label>
                {/* off until the owner ticks it: an Instagram post runs as it is, from its own media id, after Meta confirms it can be promoted */}
                <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="creativeSources" value="instagram" defaultChecked={s.creativeSources.includes("instagram")} /> Instagram posts (reused as they are)</label>
              </fieldset>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                <Field label="Currency"><input name="currency" defaultValue={s.currency ?? ""} className={inputCls} /></Field>
                <Field label="Markets" hint="Country codes"><input name="markets" defaultValue={s.markets.join(", ")} placeholder="PH" className={inputCls} /></Field>
                <Field label="Most one test spends"><input name="testMaxSpend" inputMode="decimal" defaultValue={typed(s.testMaxSpendMinor, s.currency)} className={inputCls} /></Field>
                <Field label="Days per test"><input name="testMaxDays" type="number" min={3} max={30} defaultValue={s.testMaxDays} className={inputCls} /></Field>
                <Field label="Purchases to scale"><input name="minPurchases" type="number" min={1} max={50} defaultValue={s.minPurchases} className={inputCls} /></Field>
                <Field label="Wait for late purchases" hint="Hours"><input name="lagHours" type="number" min={0} max={168} defaultValue={s.conversionLagHours} className={inputCls} /></Field>
                <Field label="Increase per step" hint="%"><input name="scaleStep" type="number" min={5} max={50} defaultValue={s.scaleStepPct} className={inputCls} /></Field>
                <Field label="Between increases" hint="Hours"><input name="cooldown" type="number" min={24} max={168} defaultValue={s.scaleCooldownHours} className={inputCls} /></Field>
              </div>
              <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="allowReverse" defaultChecked={s.allowReverse} /> Undo an increase that lost money (otherwise it only stops raising)</label>
              {/* off until the owner ticks it: while off the log is read and stored only, and edits are checked by snapshots */}
              <label className="flex min-h-11 items-center gap-2 text-[14px]"><input type="checkbox" name="useActivityLog" defaultChecked={s.useActivityLog} /> {USE_ACTIVITY_LOG_LABEL}</label>
              <p className="-mt-2 text-[13px] text-ink-soft">{USE_ACTIVITY_LOG_HELP}</p>
            </fieldset>
            {isOwner ? <Button tone="quiet">Save limits</Button> : <p className="text-[13px] text-ink-soft">Only the owner can change spending limits.</p>}
            <p className="text-[13px] text-ink-soft">The noon plan uses these. The daily budget, the test amount and the amount kept unassigned are set for each ad account in its authorization. A plan already published keeps the amounts it was made with.</p>
          </form>
        </Section>

        <Section title="What an order is worth">
          <p className="mb-2 text-[13px] text-ink-soft">Sets the cost per purchase limit. Price minus refunds, product cost, fees and shipping is what one order leaves before ads; minus the profit you want per order is the most a purchase may cost.</p>
          {v.offers.map((o) => {
            const e = o.economics;
            return (
              <details key={o.id} className="border-t border-rule py-2 first:border-t-0">
                <summary className="flex min-h-11 cursor-pointer flex-wrap items-baseline justify-between gap-2 text-[14px]">
                  <span className="font-medium">{o.name}</span>
                  <span className="text-ink-soft">{o.thresholds?.maxCppMinor != null ? `Cost per purchase limit ${money(o.thresholds.maxCppMinor, o.thresholds.currency)}${o.thresholds.basis === "targets" ? " (target, unverified)" : ""}` : "not set"}</span>
                </summary>
                <form action={saveEconomicsAction} className="mt-2 space-y-2">
                  {hidden}
                  <input type="hidden" name="offerId" value={o.id} />
                  <fieldset disabled={!isOwner} className="grid grid-cols-2 gap-3 md:grid-cols-3">
                    <Field label="Currency"><input name="currency" defaultValue={e?.currency ?? cur ?? ""} className={inputCls} /></Field>
                    <Field label="Price paid"><input name="revenue" inputMode="decimal" defaultValue={typed(e?.revenueMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Refunds" hint="%"><input name="refundPct" inputMode="decimal" defaultValue={e ? e.refundBp / 100 : ""} className={inputCls} /></Field>
                    <Field label="Product cost"><input name="cogs" inputMode="decimal" defaultValue={typed(e?.cogsMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Payment fees"><input name="fees" inputMode="decimal" defaultValue={typed(e?.paymentFeeMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Shipping"><input name="fulfillment" inputMode="decimal" defaultValue={typed(e?.fulfillmentMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Profit wanted per order"><input name="desired" inputMode="decimal" defaultValue={typed(e?.desiredContributionMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Or a target cost per purchase" hint="Optional"><input name="targetCpp" inputMode="decimal" defaultValue={typed(e?.targetCppMinor, e?.currency ?? cur)} className={inputCls} /></Field>
                    <Field label="Target ROAS" hint="Optional"><input name="targetRoas" inputMode="decimal" defaultValue={e?.targetRoas ?? ""} className={inputCls} /></Field>
                    <label className="col-span-2 flex min-h-11 items-center gap-2 text-[14px] md:col-span-3"><input type="checkbox" name="costsKnown" defaultChecked={e?.costsKnown ?? false} /> These costs are real (any may be zero)</label>
                  </fieldset>
                  {isOwner ? <Button tone="quiet">Save</Button> : null}
                  {o.thresholds?.note ? <p className="text-[13px] text-ink-soft">{o.thresholds.note}</p> : null}
                </form>
              </details>
            );
          })}
        </Section>

        {canAct ? (
          <Section title="Protective controls">
            <form action={suppressTestsAction} className="space-y-2">
              {hidden}
              <Field label="Stop testing until" hint="Running tests pause at the next check; winners keep scaling. Leave empty and save to resume testing.">
                <input name="until" type="datetime-local" className={inputCls} />
              </Field>
              <Button tone="quiet">Save</Button>
            </form>
            {isOwner || ctx.role === "operator" ? (
              <form action={stopManagedDeliveryAction} className="mt-4 space-y-2 border-t border-rule pt-3">
                {hidden}
                <Field label="Stop managed delivery" hint="Turns Autopilot off and pauses every managed campaign, reading each one back. Type STOP to confirm.">
                  <input name="confirm" autoComplete="off" className={inputCls} />
                </Field>
                <Button tone="stop">Stop delivery</Button>
              </form>
            ) : null}
          </Section>
        ) : null}

        <Section title="Notion Brain" aside={v.notion ? <span className="text-[13px] text-ink-soft">{NOTION_STATUS[v.notion.status] ?? v.notion.status}</span> : null}>
          <p className="text-[14px] text-ink-soft">A copy of plans, decisions, daily summaries, offer numbers and research in your Notion. What is written there never changes budgets or limits.</p>
          {v.notion ? (
            <div className="mt-2 space-y-1 text-[14px]">
              <p>Page <a className="text-steel underline" href={`https://www.notion.so/${v.notion.pageId.replace(/-/g, "")}`} target="_blank" rel="noreferrer">{v.notion.pageId.slice(0, 8)}…</a>{v.notion.lastSyncAt ? <> · last copied {v.notion.lastSyncAt.toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" })}</> : null}</p>
              <p className="text-ink-soft">{v.pendingNotion} waiting{v.notion.failed ? `, ${v.notion.failed} gave up after 8 tries` : ""}</p>
              {v.notion.lastError ? <Notice tone="warn" title="Notion">{v.notion.lastError}</Notice> : null}
            </div>
          ) : null}
          {isOwner ? (
            <>
              <form action={linkNotionAction} className="mt-3 space-y-2">
                {hidden}
                <Field label="Notion page link" hint="Make a page in Notion, open its ••• menu, Connections, and add the Ads Pilot integration. Then paste the page link here.">
                  <input name="page" required className={inputCls} placeholder="https://www.notion.so/Ads-Pilot-Brain-…" />
                </Field>
                <Button tone="quiet">{v.notion ? "Change page" : "Link page"}</Button>
              </form>
              {v.notion ? <form action={unlinkNotionAction} className="mt-2">{hidden}<Button tone="quiet">Stop copying to Notion</Button></form> : null}
            </>
          ) : null}
        </Section>

        <Section title="Research" aside={<span className="text-[13px] text-ink-soft">{r.targetLabel}</span>}>
          <p className="text-[14px]">Today {r.completed} of {r.target || 10} videos studied{r.tactics ? `, ${r.tactics} idea${r.tactics === 1 ? "" : "s"} to test` : ""}.</p>
          {r.note ? <p className="mt-1 text-[13px] text-amber">{r.note}</p> : null}
          {r.skipped.length ? (
            <details className="mt-1">
              <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Skipped today ({r.skipped.length})</summary>
              <ul className="space-y-0.5 text-[13px] text-ink-soft">{r.skipped.map((x) => <li key={x.youtubeId}>{x.youtubeId}: {x.reason}</li>)}</ul>
            </details>
          ) : null}
          {canAct ? (
            <form action={addStudyLinksAction} className="mt-3 space-y-2">
              {hidden}
              <label htmlFor="study-links" className="block text-sm font-medium">Add YouTube videos to study</label>
              <textarea id="study-links" name="links" rows={2} required className={inputCls} placeholder="https://www.youtube.com/watch?v=…" />
              <Button tone="quiet">Add videos</Button>
            </form>
          ) : null}
          {videos.length ? (
            <details className="mt-2">
              <summary className="inline-flex min-h-11 cursor-pointer items-center text-[14px] text-steel">Videos ({videos.length})</summary>
              <ul className="divide-y divide-rule">
                {videos.map((x) => (
                  <li key={x.id} className="py-2 text-[14px]">
                    <div className="flex items-baseline justify-between gap-2">
                      <a href={x.url} target="_blank" rel="noreferrer" className="min-w-0 truncate font-medium underline-offset-2 hover:underline">{x.title ?? x.url}</a>
                      <span className={`shrink-0 text-[13px] ${x.status === "reviewed" ? "text-ledger" : x.status === "skipped" || x.status === "failed" ? "text-amber" : "text-ink-soft"}`}>{STUDY_STATUS[x.status] ?? x.status}</span>
                    </div>
                    {x.skip_reason ? <p className="text-[13px] text-ink-soft">{x.skip_reason}</p> : null}
                    {x.summary ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[13px]">Lesson</summary>
                        <p className="mt-1 whitespace-pre-wrap">{x.summary}</p>
                        {x.limitations?.length ? <p className="mt-1 text-[13px] text-ink-soft">What it does not prove: {x.limitations.join(" ")}</p> : null}
                      </details>
                    ) : null}
                    {canAct && (x.status === "skipped" || x.status === "failed") ? (
                      <form action={retryStudyAction} className="mt-1">{hidden}<input type="hidden" name="videoId" value={x.id} /><Button tone="quiet">Try again</Button></form>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {tactics.length ? (
            <div className="mt-2">
              <h4 className="text-[14px] font-semibold">Ideas to test</h4>
              <ul className="mt-1 space-y-1 text-[14px]">{tactics.map((t) => <li key={t.key}>{t.claim} <span className="text-[13px] text-ink-soft">({t.topic}, {t.evidence_strength}{t.n > 1 ? `, ${t.n} videos` : ""})</span></li>)}</ul>
            </div>
          ) : null}
        </Section>

        <Section title="Media-buyer guidance">
          <p className="text-[14px]">{c.skill.label ? <>Version {c.skill.label}{c.skill.decidedAt ? <span className="text-ink-soft">, in use since {dayLabel(manilaDate(c.skill.decidedAt))}</span> : null}</> : "Not set up yet"}</p>
          <p className="mt-1 text-[13px] text-ink-soft">Guidance changes wording only. What may be spent is decided by your limits and the rules, never by this text.</p>
          {c.skill.proposals.length ? (
            <ul className="mt-2 space-y-2">
              {c.skill.proposals.map((p) => (
                <li key={p.id} className="rounded-[10px] border border-rule p-3 text-[14px]">
                  <p className="font-medium">Proposed {p.label} <span className="font-normal text-ink-soft">· {dayLabel(manilaDate(p.createdAt))}</span></p>
                  {p.reasons.length ? <ul className="mt-1 list-disc pl-5 text-[13px] text-ink-soft">{p.reasons.map((x) => <li key={x}>{x}</li>)}</ul> : null}
                  {canChangeGuidance ? (
                    <form action={promoteSkillAction} className="mt-2">{hidden}<input type="hidden" name="versionId" value={p.id} /><Button tone="quiet" pendingLabel="Promoting">Use this version</Button></form>
                  ) : <p className="mt-1 text-[13px] text-ink-soft">Waiting for a tenant admin who owns this brand.</p>}
                </li>
              ))}
            </ul>
          ) : <p className="mt-1 text-[13px] text-ink-soft">No changes waiting for approval.</p>}
        </Section>
      </div>
    </details>
  );
}
