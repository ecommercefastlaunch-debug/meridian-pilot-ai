import { EVENT_ACTION_TYPE, presetDef, type Preset } from "@/domain/measurement";
import { requireUser } from "@/server/session";
import { manualChangeAction, optInAction, optOutAction } from "@/app/actions";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead, Tag } from "@/ui/components";
import { adsManagerUrl, money, num } from "@/ui/format";
import { windowFor } from "@/ui/period";

interface Obj {
  meta_id: string;
  parent_meta_id: string | null;
  campaign_meta_id: string | null;
  ad_account_meta_id: string;
  level: "campaign" | "adset" | "ad";
  name: string;
  status: string | null;
  effective_status: string | null;
  daily_budget_minor: bigint | null;
  lifetime_budget_minor: bigint | null;
  is_budget_owner: boolean;
  management: string;
  pause_reason: string | null;
  review_feedback: Record<string, unknown> | null;
  currency: string | null;
  spend: bigint | null;
  results: bigint | null;
}

const PAUSE_REASON: Record<string, string> = { human: "paused by a person", emergency: "emergency pause", rejected: "rejected by Meta", restricted: "account restricted", agent: "paused by a rule" };

export default async function Campaigns({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const w = windowFor(ctx.accounts[0]?.timezone ?? null, 7);
  const def = presetDef((ctx.brand.outcome_preset ?? "ecommerce") as Preset);
  const metaEvent = def.primary.source === "meta" ? def.primary.event : def.secondary[0]?.event ?? "purchase";
  const actionType = EVENT_ACTION_TYPE[metaEvent] ?? metaEvent;
  const objs = await brandRead(brandId, (tx) => tx<Obj[]>`
    select o.meta_id, o.parent_meta_id, o.campaign_meta_id, o.ad_account_meta_id, o.level, o.name, o.status, o.effective_status, o.daily_budget_minor, o.lifetime_budget_minor,
      o.is_budget_owner, o.management, o.pause_reason, o.review_feedback, ma.currency, i.spend, i.results
    from meta_objects o
    left join meta_assets ma on ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id
    left join lateral (select sum(spend_minor)::bigint as spend, sum(coalesce((actions->>${actionType})::bigint, 0))::bigint as results
      from insights_daily d where d.brand_id = o.brand_id and d.level = o.level and d.object_meta_id = o.meta_id and d.date between ${w.since} and ${w.until}) i on true
    where o.brand_id = ${brandId} and coalesce(o.effective_status, '') not in ('DELETED','ARCHIVED')
    order by o.level, o.name`);
  const campaigns = objs.filter((o) => o.level === "campaign");
  const children = (id: string, level: string) => objs.filter((o) => o.parent_meta_id === id && o.level === level);
  const canChange = (ctx.role === "owner" || ctx.role === "operator") && !ctx.disconnected;
  const isOwner = ctx.role === "owner";

  const Controls = ({ o }: { o: Obj }) => {
    if (!canChange) return null;
    const managedHere = o.management === "managed";
    const hidden = (
      <>
        <input type="hidden" name="brandId" value={brandId} />
        <input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns`} />
        <input type="hidden" name="metaId" value={o.meta_id} />
        <input type="hidden" name="level" value={o.level} />
        <input type="hidden" name="adAccountId" value={o.ad_account_meta_id} />
        <input type="hidden" name="currency" value={o.currency ?? ""} />
      </>
    );
    return (
      <div className="flex flex-wrap items-center gap-2">
        {o.status === "ACTIVE" ? (
          <form action={manualChangeAction}>{hidden}<input type="hidden" name="action" value="pause" /><button className="rounded border border-rule px-2 py-0.5 text-xs hover:bg-paper">Pause</button></form>
        ) : managedHere && !o.pause_reason?.match(/rejected|restricted/) ? (
          <form action={manualChangeAction}>{hidden}<input type="hidden" name="action" value="resume" /><button className="rounded border border-rule px-2 py-0.5 text-xs hover:bg-paper">Resume</button></form>
        ) : null}
        {o.is_budget_owner && o.daily_budget_minor !== null && managedHere ? (
          <form action={manualChangeAction} className="flex items-center gap-1">
            {hidden}
            <input type="hidden" name="action" value="change_budget" />
            <label className="text-xs"><span className="sr-only">New daily budget for {o.name}</span>
              <input name="newBudget" inputMode="decimal" placeholder="New daily budget" className="w-32 rounded border border-rule px-1.5 py-0.5 text-xs" />
            </label>
            <button className="rounded border border-rule px-2 py-0.5 text-xs hover:bg-paper">Set</button>
          </form>
        ) : null}
      </div>
    );
  };

  const campaignOff = (o: Obj) => o.level !== "campaign" && campaigns.find((c) => c.meta_id === o.campaign_meta_id)?.status !== "ACTIVE";
  const Row = ({ o, depth }: { o: Obj; depth: number }) => {
    const review = o.review_feedback && Object.keys(o.review_feedback).length ? JSON.stringify(o.review_feedback).slice(0, 160) : null;
    const cpa = o.results && o.results > 0n && o.spend ? o.spend / o.results : null;
    return (
      <li className={`grid gap-2 border-t border-rule py-2 text-sm md:grid-cols-[minmax(0,2.2fr)_1fr_1fr_1fr_auto] md:items-center ${depth ? "md:pl-6" : ""}`} style={depth > 1 ? { paddingLeft: depth * 12 } : undefined}>
        <div className="min-w-0">
          <p className="break-words font-medium" title={o.name}><span className="text-ink-soft">{o.level === "adset" ? "Ad set" : o.level === "ad" ? "Ad" : ""} </span>{o.name}</p>
          <p className="flex flex-wrap gap-1">
            {o.status === "ACTIVE" && campaignOff(o) ? <Tag>not delivering: campaign is off</Tag> : <Tag tone={o.status === "ACTIVE" ? "ok" : "neutral"}>{(o.effective_status ?? o.status ?? "unknown").toLowerCase().replace(/_/g, " ")}</Tag>}
            {o.pause_reason ? <Tag tone={o.pause_reason === "human" ? "neutral" : "warn"}>{PAUSE_REASON[o.pause_reason] ?? o.pause_reason}</Tag> : null}
            {o.effective_status === "DISAPPROVED" ? <Tag tone="stop">rejected</Tag> : null}
          </p>
          {review && o.effective_status === "DISAPPROVED" ? <p className="mt-1 text-xs text-stop">Meta: {review}</p> : null}
        </div>
        <p><span className="text-ink-soft md:hidden">Daily budget </span>{o.is_budget_owner ? money(o.daily_budget_minor ?? o.lifetime_budget_minor, o.currency) : <span className="text-ink-soft">—</span>}</p>
        <p><span className="text-ink-soft md:hidden">Spend 7d </span>{money(o.spend ?? 0n, o.currency)}</p>
        <p><span className="text-ink-soft md:hidden">{def.primary.source === "meta" ? def.primary.label : def.secondary[0]?.label} </span>{num(o.results ?? 0n)}{cpa ? <span className="text-ink-soft"> · {money(cpa, o.currency)} each</span> : null}</p>
        <Controls o={o} />
      </li>
    );
  };

  return (
    <>
      <PageHead title="Campaigns" intro={<>Spend and {def.primary.source === "meta" ? def.primary.label.toLowerCase() : `${def.secondary[0]?.label.toLowerCase()} (Meta)`} for the {w.label.charAt(0).toLowerCase() + w.label.slice(1)}. Imported campaigns are monitor-only until an owner opts them in.</>} />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {campaigns.length === 0 ? (
        <Empty title="No campaigns synced">Campaigns appear after the first structure sync of a mapped ad account, or after a launch.</Empty>
      ) : (
        <div className="space-y-4">
          {campaigns.map((c) => (
            <section key={c.meta_id} className="rounded-md border border-rule bg-card px-4 pb-2 pt-3" aria-label={c.name}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-sm">
                  <Tag tone={c.management === "managed" ? "ok" : "neutral"}>{c.management === "managed" ? "managed" : "monitor-only"}</Tag>
                  <a className="underline underline-offset-2" target="_blank" rel="noreferrer" href={adsManagerUrl(c.ad_account_meta_id, c.meta_id)}>Ads Manager</a>
                </p>
                {isOwner ? (
                  <form action={c.management === "managed" ? optOutAction : optInAction}>
                    <input type="hidden" name="brandId" value={brandId} />
                    <input type="hidden" name="returnTo" value={`/b/${brandId}/campaigns`} />
                    <input type="hidden" name="campaignId" value={c.meta_id} />
                    <button className="text-xs underline underline-offset-2">{c.management === "managed" ? "Make monitor-only" : "Let automation manage this campaign"}</button>
                  </form>
                ) : null}
              </div>
              <div className="hidden grid-cols-[minmax(0,2.2fr)_1fr_1fr_1fr_auto] gap-2 pb-1 text-xs text-ink-soft md:grid">
                <span>Name</span><span>Daily budget</span><span>Spend 7d</span><span>Results</span><span />
              </div>
              <ul>
                <Row o={c} depth={0} />
                {children(c.meta_id, "adset").map((s) => (
                  <li key={s.meta_id} className="list-none">
                    <ul><Row o={s} depth={1} />{children(s.meta_id, "ad").map((a) => <Row key={a.meta_id} o={a} depth={2} />)}</ul>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
