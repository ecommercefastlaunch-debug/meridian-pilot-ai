import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { when } from "@/ui/format";
import { dryRunRuleAction, runRulesNowAction, saveRuleAction } from "@/app/actions-insights";
import type { RuleRow } from "@/domain/rules";

const METRICS: Array<[string, string]> = [["spend", "Spend"], ["impressions", "Impressions"], ["link_clicks", "Link clicks"], ["ctr", "CTR %"], ["cpm", "CPM"], ["results", "Results"], ["cost_per_result", "Cost per result"], ["roas", "ROAS (Meta-attributed)"], ["video_3s_rate", "3-second view rate %"]];
const ACTION_TEXT = (a: RuleRow["action"]) => (a.type === "pause" ? "pause the ad set" : `${a.type === "increase_budget" ? "raise" : "lower"} the daily budget by ${a.pct}%`);

function describe(c: RuleRow["condition"]): string {
  if ("op" in c) return c.items.map(describe).join(c.op === "and" ? " AND " : " OR ");
  return `${METRICS.find((m) => m[0] === c.metric)?.[1] ?? c.metric} ${c.cmp} ${c.value} (last ${c.window_days} d)`;
}

export default async function Rules({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const data = await brandRead(brandId, async (tx) => {
    const rules = await tx<(RuleRow & { updated_at: Date })[]>`select * from rules where brand_id = ${brandId} order by priority, created_at`;
    const evals = await tx<{ rule_id: string; dry_run: boolean; as_of: string; object_meta_id: string; matched: boolean; applied: boolean; skipped_reason: string | null; old_value: string | null; proposed_value: string | null; created_at: Date }[]>`
      select rule_id, dry_run, as_of::text, object_meta_id, matched, applied, skipped_reason, old_value, proposed_value, created_at from rule_evaluations where brand_id = ${brandId} order by id desc limit 200`;
    return { rules, evals };
  });
  const isOwner = ctx.role === "owner";
  const back = `/b/${brandId}/settings/rules`;
  const hidden = <><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={back} /></>;
  return (
    <>
      <PageHead title="Rules" intro="If-this-then-that rules for managed ad sets. A matching rule creates a proposal that goes through your approval settings, spend limits and tracking checks, the same as any other change. Pausing always beats a budget increase." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {ctx.automationStopped ? <Notice tone="stop" title="Automation is stopped">Rules can still be dry-run, but budget increases are skipped.</Notice> : null}
      {data.rules.length === 0 ? <Empty title="No rules yet">Start with a protective rule, for example “pause when cost per result is above PHP 800 over 3 days and spend is above PHP 1,500”.</Empty> : (
        <div className="grid gap-4">
          {data.rules.map((r) => {
            const latestDry = data.evals.filter((e) => e.rule_id === r.id && e.dry_run);
            const live = data.evals.filter((e) => e.rule_id === r.id && !e.dry_run).slice(0, 10);
            const days = [...new Set(latestDry.map((e) => e.as_of))].sort();
            return (
              <Panel key={r.id} title={`${r.name} · v${r.version}`} aside={<Tag tone={r.enabled ? "ok" : "neutral"}>{r.enabled ? "On" : "Off"}</Tag>}>
                <p className="text-sm">When <strong>{describe(r.condition)}</strong>, {ACTION_TEXT(r.action)}. Priority {r.priority}, cooldown {r.cooldown_hours} h{r.scope.ad_account_ids?.length ? `, accounts ${r.scope.ad_account_ids.join(", ")}` : ", all mapped accounts"}; results = {r.scope.event}.</p>
                <form action={dryRunRuleAction} className="mt-2 flex items-end gap-2 text-sm">{hidden}<input type="hidden" name="ruleId" value={r.id} />
                  <Field label="Days of history"><input className={`${inputCls} w-20`} name="days" inputMode="numeric" defaultValue={14} /></Field><Button tone="quiet">Dry run on history</Button>
                </form>
                {days.length ? (
                  <details className="mt-2 text-sm" open>
                    <summary className="cursor-pointer underline">Latest dry run ({days[0]} to {days[days.length - 1]})</summary>
                    <ul className="mt-1 grid gap-1 text-xs">
                      {latestDry.slice(0, 40).map((e, k) => <li key={k}><span className="text-ink-soft">{e.as_of}</span> {e.object_meta_id}: {e.matched ? (e.skipped_reason ? `matched, skipped: ${e.skipped_reason}` : `would change ${e.old_value} → ${e.proposed_value}`) : e.skipped_reason ?? "conditions not met"}</li>)}
                    </ul>
                  </details>
                ) : null}
                {live.length ? (
                  <details className="mt-2 text-sm"><summary className="cursor-pointer underline">Recent runs (matched and skipped)</summary>
                    <ul className="mt-1 grid gap-1 text-xs">{live.map((e, k) => <li key={k}>{when(e.created_at)} {e.object_meta_id}: {e.applied ? `proposed ${e.old_value} → ${e.proposed_value}` : e.skipped_reason ?? "conditions not met"}</li>)}</ul>
                  </details>
                ) : null}
              </Panel>
            );
          })}
          {isOwner ? <form action={runRulesNowAction}>{hidden}<Button tone="quiet">Evaluate enabled rules now</Button></form> : null}
        </div>
      )}
      {isOwner ? (
        <Panel title="New rule" className="mt-6">
          <form action={saveRuleAction} className="grid gap-3 text-sm">
            {hidden}
            <Field label="Name"><input className={inputCls} name="name" required /></Field>
            <fieldset className="grid gap-2"><legend className="font-medium">When</legend>
              <select name="op" className={`${inputCls} w-40`} aria-label="Combine conditions with"><option value="and">all of these (AND)</option><option value="or">any of these (OR)</option></select>
              {[0, 1, 2].map((k) => (
                <div key={k} className="grid grid-cols-[1fr_5rem_7rem_7rem] gap-2">
                  <select name={`metric${k}`} className={inputCls} aria-label={`Condition ${k + 1} metric`}><option value="">{k === 0 ? "Choose a metric" : "(no condition)"}</option>{METRICS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                  <select name={`cmp${k}`} className={inputCls} aria-label={`Condition ${k + 1} comparison`}>{[">", ">=", "<", "<="].map((c) => <option key={c}>{c}</option>)}</select>
                  <input name={`value${k}`} className={inputCls} inputMode="decimal" placeholder="value" aria-label={`Condition ${k + 1} value`} />
                  <input name={`window${k}`} className={inputCls} inputMode="numeric" placeholder="days" defaultValue={3} aria-label={`Condition ${k + 1} window in days`} />
                </div>
              ))}
            </fieldset>
            <div className="grid gap-2 md:grid-cols-3">
              <Field label="Then"><select name="actionType" className={inputCls}><option value="pause">Pause the ad set</option><option value="decrease_budget">Lower daily budget by %</option><option value="increase_budget">Raise daily budget by %</option></select></Field>
              <Field label="Percent"><input name="pct" className={inputCls} inputMode="numeric" defaultValue={20} /></Field>
              <Field label="Results event"><select name="event" className={inputCls}><option value="purchase">Purchase</option><option value="registration">Registration</option><option value="lead">Lead</option></select></Field>
              <Field label="Priority (lower runs first)"><input name="priority" className={inputCls} inputMode="numeric" defaultValue={100} /></Field>
              <Field label="Cooldown (hours)"><input name="cooldown" className={inputCls} inputMode="numeric" defaultValue={24} /></Field>
              <fieldset><legend className="font-medium">Ad accounts</legend>{ctx.accounts.map((a) => <label key={a.metaId} className="flex gap-2"><input type="checkbox" name="account" value={a.metaId} />{a.name ?? a.metaId}</label>)}</fieldset>
            </div>
            <label className="flex gap-2"><input type="checkbox" name="enabled" /> Turn on now (otherwise it only runs as a dry run)</label>
            <Button>Save rule</Button>
          </form>
        </Panel>
      ) : null}
    </>
  );
}
