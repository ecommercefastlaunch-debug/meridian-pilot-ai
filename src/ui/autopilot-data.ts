import type { Db } from "@/lib/db";
import { getSettings, validate, type AutopilotSettings } from "@/autopilot/settings";
import { slotView, type SlotView } from "@/autopilot/discovery";
import { scalingEnvelope, type Envelope } from "@/autopilot/loop";
import { currentEconomics, thresholds, type Economics, type Thresholds } from "@/autopilot/economics";
import { recentDecisions, type DecisionRow } from "@/autopilot/decisions";
import { cycleState, type CycleAuthorization } from "@/cycle/authorization";
import { manilaAt, manilaDate } from "@/cycle/clock";
import { currentPlans, toAction, toPlan, type PlanActionRow, type PlanRow } from "@/cycle/plans";
import { missedSlots, type MissedSlot } from "@/cycle/runs";
import type { MorningSummary } from "@/cycle/summary";
import { researchReport, type ResearchReport } from "@/research/daily";
import { addDaysLocal } from "@/domain/slots";
import { cashCeiling } from "@/domain/budget";

export interface AutopilotTest {
  id: string;
  state: string;
  state_reason: string | null;
  source: "drive" | "post" | "instagram";
  source_ref: string;
  hypothesis: string;
  daily_budget_minor: bigint;
  max_spend_minor: bigint;
  spend_minor: bigint;
  currency: string;
  evidence: { purchases?: number; valueMinor?: string } & Record<string, unknown>;
  started_at: Date | null;
  campaign_meta_id: string | null;
  ad_account_meta_id: string;
  created_at: Date;
  name: string | null;
}

export interface OfferEconomics { id: string; name: string; economics: Economics | null; thresholds: Thresholds | null; error: string | null }

export interface AutopilotView {
  settings: AutopilotSettings;
  problems: string[];
  slots: SlotView;
  envelope: Envelope;
  tests: AutopilotTest[];
  decisions: DecisionRow[];
  offers: OfferEconomics[];
  candidates: { eligible: number; blocked: number };
  pendingNotion: number;
  notionLinked: boolean;
  notion: { pageId: string; status: string; lastError: string | null; lastSyncAt: Date | null; failed: number } | null;
}

/** Everything the Autopilot panel and page show, read in one brand-scoped transaction. */
export async function loadAutopilot(tx: Db, brandId: string, testLimit = 12): Promise<AutopilotView> {
  const settings = await getSettings(tx, brandId);
  const slots = await slotView(tx, settings);
  const envelope = await scalingEnvelope(tx, settings);
  const tests = await tx<AutopilotTest[]>`
    select t.id, t.state, t.state_reason, t.source, t.source_ref, t.hypothesis, t.daily_budget_minor, t.max_spend_minor, t.spend_minor, t.currency, t.evidence, t.started_at,
      t.campaign_meta_id, t.ad_account_meta_id, t.created_at,
      coalesce((select v.original_filename from videos v where v.id::text = t.source_ref), (select left(a.details->>'message', 60) from discovery_candidates c join library_assets a on a.id = c.asset_id where c.id = t.candidate_id)) as name
    from discovery_tests t where t.brand_id = ${brandId}
    order by case when t.state in ('launching', 'scheduled', 'unknown', 'testing', 'awaiting_attribution', 'ready_to_scale', 'scaling', 'queued') then 0 else 1 end, t.created_at desc limit ${testLimit}`;
  const decisions = await recentDecisions(tx, brandId, 8);
  const offerRows = await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} and archived_at is null order by name`;
  const offers: OfferEconomics[] = [];
  for (const o of offerRows) {
    const e = await currentEconomics(tx, o.id);
    let th: Thresholds | null = null;
    let error: string | null = null;
    if (e) {
      try { th = thresholds(e, e.currency); } catch (err) { error = (err as Error).message; }
    }
    offers.push({ id: o.id, name: o.name, economics: e, thresholds: th, error });
  }
  const [c] = await tx<{ eligible: number; blocked: number }[]>`select count(*) filter (where status = 'eligible')::int as eligible, count(*) filter (where status = 'blocked')::int as blocked from discovery_candidates where brand_id = ${brandId}`;
  const [n] = await tx<{ pending: number }[]>`select count(*)::int as pending from notion_outbox where brand_id = ${brandId} and status <> 'done'`;
  const [link] = await tx<{ parent_page_id: string; status: string; last_error: string | null; last_sync_at: Date | null }[]>`select parent_page_id, status, last_error, last_sync_at from notion_links where brand_id = ${brandId}`;
  const [f] = await tx<{ failed: number }[]>`select count(*)::int as failed from notion_outbox where brand_id = ${brandId} and status = 'failed'`;
  return {
    settings, problems: validate(settings), slots, envelope, tests, decisions, offers, candidates: c, pendingNotion: n.pending, notionLinked: link?.status === "connected",
    notion: link ? { pageId: link.parent_page_id, status: link.status, lastError: link.last_error, lastSyncAt: link.last_sync_at, failed: f.failed } : null,
  };
}

export const TEST_STATE_LABEL: Record<string, string> = {
  queued: "Queued",
  launching: "Launching",
  scheduled: "Scheduled on Meta",
  unknown: "Unconfirmed: check Meta",
  testing: "Testing",
  awaiting_attribution: "Awaiting attribution",
  ready_to_scale: "Ready to scale",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  scaling: "Scaling",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const STATUS_LABEL: Record<AutopilotSettings["status"], string> = { off: "Off", running: "Running", paused: "Paused", stopped: "Stopped" };

// ------------------------------------------------------------------------------------------ the daily cycle

export interface CycleActionView extends PlanActionRow {
  names: { campaign: string | null; adset: string | null; ad: string | null; target: string | null; asset: string | null };
  thumb: { key: string | null; url: string | null } | null;
  decision: { nextEvaluationAt: Date | null; notionPageId: string | null } | null;
}
export type CyclePlanView = PlanRow & {
  actions: CycleActionView[];
  /** When this day's cutoff run finished, if it has (the fallback for "Ran at" when no receipt carries a time). */
  cutoffFinishedAt: Date | null;
};

export interface ReviewEventView { planId: string; actionId: string | null; version: number; choice: string; via: string; at: Date; who: string | null }

export interface ActivityPlanView extends CyclePlanView {
  versions: number;
  events: ReviewEventView[];
  cutoff: { status: string; caller: string | null; error: string | null } | null;
  authorization: { approvedBy: string | null; dailyBudgetMinor: bigint | null; currency: string | null } | null;
  notionPageId: string | null;
}

export type CycleStatusLabel = "On" | "Paused" | "Off" | "Not live";

export interface CycleView {
  now: Date;
  today: string;
  enabled: boolean;
  live: boolean;
  status: { label: CycleStatusLabel; reason: string | null };
  /**
   * cashCeilingMinor: the active authorization's total limit until its last day (the account policy version's lifetime_envelope_minor);
   * cashSpentMinor: what cashCeiling counts as already spent under it. Both null when there is no ceiling to show.
   * cashEnded: the figures are those of the account's latest authorization, which the owner ended (revoked) and none
   * replaced: saving a new one starts a new total, and the form says so.
   */
  accounts: Array<{ id: string; name: string; currency: string | null; manila: boolean; authorization: CycleAuthorization | null; cashCeilingMinor: bigint | null; cashSpentMinor: bigint | null; cashEnded: boolean }>;
  offers: string[];
  approvedBudget: Array<{ currency: string; minor: bigint }>;
  lastDuetAt: Date | null;
  missed: MissedSlot[];
  plans: CyclePlanView[];
  morning: { date: string; body: MorningSummary } | null;
  activity: ActivityPlanView[];
  research: ResearchReport;
  skill: { label: string | null; decidedAt: Date | null; proposals: Array<{ id: string; label: string; reasons: string[]; proposedBy: string | null; createdAt: Date }> };
  campaigns: Array<{ account: string; metaId: string; name: string; status: string | null }>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Everything the Autopilot page shows about the daily cycle, read in one brand-scoped transaction at `now` (the app
 * clock). Reads only: opening the page changes nothing, not even a stale plan's status (shown as expired instead).
 */
export async function loadCycle(tx: Db, brandId: string, now: Date): Promise<CycleView> {
  const today = manilaDate(now);
  const state = await cycleState(tx, brandId, now);
  const [cs] = await tx<{ enabled: boolean; paused_reason: string | null; enabled_at: Date | null }[]>`select enabled, paused_reason, enabled_at from cycle_settings where brand_id = ${brandId}`;
  const [ap] = await tx<{ status: string; offer_ids: string[] }[]>`select status, offer_ids from autopilot_settings where brand_id = ${brandId}`;
  const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
  const facts = await tx<{ meta_id: string; name: string | null; currency: string | null }[]>`
    select g.meta_id, ma.name, ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account'`;
  const accounts = [];
  for (const a of state.accounts) {
    const f = facts.find((x) => x.meta_id === a.id);
    // the same figures reserveBudget enforces; for an account with an active authorization that set a total, or whose latest
    // authorization the owner ended (its policy version still holds that total), so a new save's fresh total is no surprise
    const [latest] = a.authorization ? [] : await tx<{ revoked_at: Date | null; created_at: Date }[]>`
      select revoked_at, created_at from cycle_authorizations where brand_id = ${brandId} and ad_account_meta_id = ${a.id} order by created_at desc limit 1`;
    const ended = !!latest?.revoked_at;
    const cc = a.authorization || ended ? await cashCeiling(tx, brandId, a.id, now, ended ? { since: new Date(latest.created_at), endedAt: new Date(latest.revoked_at!) } : undefined) : null;
    const shown = cc !== null && cc.ceilingMinor !== null;
    accounts.push({ id: a.id, name: f?.name ?? a.id, currency: f?.currency ?? null, manila: a.manila, authorization: a.authorization,
      cashCeilingMinor: shown ? cc.ceilingMinor : null, cashSpentMinor: shown ? cc.spentMinor : null, cashEnded: shown && ended });
  }

  let status: CycleView["status"];
  if (state.live) status = { label: "On", reason: null };
  else if (state.enabled) {
    const reason = ctl?.automation_stopped ? "Automation is stopped for this brand"
      : ap?.status === "stopped" ? "Managed delivery was stopped"
      : !accounts.some((a) => a.manila) ? "Daily cycle needs a Manila-time account"
      : "No ad account has a standing authorization yet";
    status = { label: "Not live", reason };
  } else if (cs) status = { label: cs.paused_reason ? "Paused" : "Off", reason: cs.paused_reason };
  else status = { label: "Off", reason: null };

  const offers = ap?.offer_ids?.length ? (await tx<{ name: string }[]>`select name from offers where brand_id = ${brandId} and id = any(${ap.offer_ids}) order by name`).map((o) => o.name) : [];
  const budgets = new Map<string, bigint>();
  for (const a of accounts) {
    const au = a.authorization;
    if (au?.daily_budget_minor != null && au.currency) budgets.set(au.currency, (budgets.get(au.currency) ?? 0n) + BigInt(au.daily_budget_minor));
  }
  const [duet] = await tx<{ started_at: Date }[]>`select started_at from cycle_runs where brand_id = ${brandId} and caller = 'duet' order by started_at desc limit 1`;
  // a later finished refresh supersedes the refreshes missed before it; missed plan, publish and cutoff slots stay
  const [lastRefresh] = await tx<{ slot: Date }[]>`
    select slot from cycle_runs where brand_id = ${brandId} and routine = 'refresh' and status = 'done' and finished_at is not null order by slot desc limit 1`;
  const missed = (await missedSlots(tx, brandId, now)).filter((m) => m.routine !== "refresh" || !lastRefresh || m.slot >= lastRefresh.slot);

  const [todayCut] = await tx<{ finished_at: Date | null }[]>`
    select finished_at from cycle_runs where brand_id = ${brandId} and routine = 'cutoff' and slot >= ${manilaAt(today, "00:00")} and slot < ${manilaAt(today, "24:00")}
    order by started_at desc limit 1`;
  const plans = (await withDetails(tx, brandId, await currentPlans(tx, brandId, today))).map((p) => ({ ...p, cutoffFinishedAt: todayCut?.finished_at ?? null }));

  const [m] = await tx<{ cycle_date: string | Date; body: MorningSummary }[]>`
    select cycle_date, body from cycle_summaries where brand_id = ${brandId} and kind = 'morning' and cycle_date <= ${today}::date order by cycle_date desc limit 1`;
  const morning = m ? { date: typeof m.cycle_date === "string" ? m.cycle_date.slice(0, 10) : m.cycle_date.toISOString().slice(0, 10), body: m.body } : null;

  // the last 14 days before today
  const from = addDaysLocal(today, -14);
  const past = (await tx`select * from daily_plans where brand_id = ${brandId} and cycle_date >= ${from}::date and cycle_date < ${today}::date and status <> 'superseded'
    order by cycle_date desc, ad_account_meta_id`).map(toPlan);
  const pastActions = past.length ? (await tx`select * from plan_actions where plan_id = any(${past.map((p) => p.id)}) order by priority, created_at, id`).map(toAction) : [];
  const detailed = await withDetails(tx, brandId, past.map((p) => ({ ...p, actions: pastActions.filter((a) => a.planId === p.id) })));
  const versions = await tx<{ cycle_date: string | Date; ad_account_meta_id: string; n: number }[]>`
    select cycle_date, ad_account_meta_id, max(version)::int as n from daily_plans where brand_id = ${brandId} and cycle_date >= ${from}::date and cycle_date < ${today}::date group by 1, 2`;
  const events = await tx<{ cycle_date: string | Date; ad_account_meta_id: string; plan_id: string; action_id: string | null; plan_version: number; choice: string; via: string; at: Date; who: string | null }[]>`
    select p.cycle_date, p.ad_account_meta_id, e.plan_id, e.action_id, e.plan_version, e.choice, e.via, e.at, u.name as who
    from plan_review_events e join daily_plans p on p.id = e.plan_id left join users u on u.id = e.user_id
    where e.brand_id = ${brandId} and p.cycle_date >= ${from}::date and p.cycle_date < ${today}::date order by e.at`;
  const cutoffs = await tx<{ slot: Date; status: string; caller: string | null; error: string | null; finished_at: Date | null }[]>`
    select slot, status, caller, error, finished_at from cycle_runs where brand_id = ${brandId} and routine = 'cutoff' and slot >= ${new Date(now.getTime() - 15 * 86_400_000)}`;
  const authIds = [...new Set(detailed.map((p) => p.authorizationId).filter((x): x is string => !!x))];
  const auths = authIds.length ? await tx<{ id: string; daily_budget_minor: bigint | null; currency: string | null; who: string | null }[]>`
    select a.id, a.daily_budget_minor, a.currency, u.name as who from cycle_authorizations a left join users u on u.id = a.approved_by where a.id = any(${authIds})` : [];
  const notion = await tx<{ stable_key: string; notion_page_id: string }[]>`
    select stable_key, notion_page_id from notion_outbox where brand_id = ${brandId} and collection = 'daily_summary' and notion_page_id is not null and stable_key = any(${detailed.map((p) => `day:${p.cycleDate}`)})`;
  const dateKey = (d: string | Date) => (typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));
  const activity: ActivityPlanView[] = detailed.map((p) => {
    const cut = cutoffs.find((c) => manilaDate(c.slot) === p.cycleDate);
    const au = auths.find((a) => a.id === p.authorizationId);
    return {
      ...p,
      cutoffFinishedAt: cut?.finished_at ?? null,
      versions: versions.find((v) => dateKey(v.cycle_date) === p.cycleDate && v.ad_account_meta_id === p.adAccountMetaId)?.n ?? p.version,
      events: events.filter((e) => dateKey(e.cycle_date) === p.cycleDate && e.ad_account_meta_id === p.adAccountMetaId)
        .map((e) => ({ planId: e.plan_id, actionId: e.action_id, version: e.plan_version, choice: e.choice, via: e.via, at: e.at, who: e.who })),
      cutoff: cut ? { status: cut.status, caller: cut.caller, error: cut.error } : null,
      authorization: au ? { approvedBy: au.who, dailyBudgetMinor: au.daily_budget_minor, currency: au.currency } : null,
      notionPageId: notion.find((n) => n.stable_key === `day:${p.cycleDate}`)?.notion_page_id ?? null,
    };
  });

  const research = await researchReport(tx, brandId, today);
  const [promoted] = await tx<{ version_label: string; decided_at: Date | null }[]>`select version_label, decided_at from skill_versions where name = 'media-buyer' and status = 'promoted'`;
  const proposals = await tx<{ id: string; version_label: string; gate: { reasons?: string[] } | null; proposed_by: string | null; created_at: Date }[]>`
    select id, version_label, gate, proposed_by, created_at from skill_versions where name = 'media-buyer' and status = 'proposed' order by created_at desc limit 10`;
  const campaigns = await tx<{ ad_account_meta_id: string; meta_id: string; name: string; status: string | null }[]>`
    select ad_account_meta_id, meta_id, name, status from meta_objects where brand_id = ${brandId} and level = 'campaign' and coalesce(status, '') not in ('ARCHIVED', 'DELETED') order by name`;

  return {
    now, today, enabled: state.enabled, live: state.live, status, accounts, offers,
    approvedBudget: [...budgets.entries()].map(([currency, minor]) => ({ currency, minor })),
    lastDuetAt: duet?.started_at ?? null, missed, plans, morning, activity, research,
    skill: {
      label: promoted?.version_label ?? null, decidedAt: promoted?.decided_at ?? null,
      proposals: proposals.map((p) => ({ id: p.id, label: p.version_label, reasons: p.gate?.reasons ?? [], proposedBy: p.proposed_by, createdAt: p.created_at })),
    },
    campaigns: campaigns.map((c) => ({ account: c.ad_account_meta_id, metaId: c.meta_id, name: c.name, status: c.status })),
  };
}

/** Names of the campaign, ad set and ad behind each action, its thumbnail, and the decision recorded after it ran. */
async function withDetails(tx: Db, brandId: string, plans: Array<PlanRow & { actions: PlanActionRow[] }>): Promise<CyclePlanView[]> {
  const actions = plans.flatMap((p) => p.actions);
  if (actions.length === 0) return plans.map((p) => ({ ...p, actions: [], cutoffFinishedAt: null }));
  const ids = [...new Set(actions.flatMap((a) => [a.metaId, a.campaignMetaId, a.adsetMetaId]).filter((x): x is string => !!x))];
  const names = new Map((await tx<{ meta_id: string; name: string }[]>`select meta_id, name from meta_objects where brand_id = ${brandId} and meta_id = any(${ids})`).map((o) => [o.meta_id, o.name]));
  const thumbs = await tx<{ id: string; asset_name: string | null; thumbnail_key: string | null; thumbnail_url: string | null; ad_name: string | null }[]>`
    select a.id, la.name as asset_name, la.thumbnail_key, la.thumbnail_url, ad.name as ad_name
    from plan_actions a
    left join lateral (
      select o.name, l.asset_id from meta_objects o left join library_ads l on l.ad_meta_id = o.meta_id and l.brand_id = o.brand_id
      where o.brand_id = a.brand_id and o.level = 'ad' and a.meta_id is not null and (o.meta_id = a.meta_id or o.parent_meta_id = a.meta_id or o.campaign_meta_id = a.meta_id)
      order by (o.status = 'ACTIVE') desc, (l.asset_id is not null) desc, o.meta_id limit 1
    ) ad on true
    left join library_assets la on la.id = coalesce(a.asset_id, ad.asset_id)
    where a.id = any(${actions.map((a) => a.id)})`;
  const decisions = await tx<{ key: string; next_evaluation_at: Date | null; notion_page_id: string | null }[]>`
    select d.key, d.next_evaluation_at, n.notion_page_id from autopilot_decisions d
    left join notion_outbox n on n.brand_id = d.brand_id and n.collection = 'decisions' and n.stable_key = 'decision:' || d.id::text
    where d.brand_id = ${brandId} and d.key = any(${actions.map((a) => `cycle:${a.id}`)})`;
  return plans.map((p) => ({
    cutoffFinishedAt: null,
    ...p,
    actions: p.actions.map((a) => {
      const t = thumbs.find((x) => x.id === a.id);
      const asset = t?.asset_name ?? (typeof (a.proposed as any)?.name === "string" ? (a.proposed as any).name : null);
      const target = a.metaId ? names.get(a.metaId) ?? a.metaId : asset;
      const d = decisions.find((x) => x.key === `cycle:${a.id}`);
      return {
        ...a,
        names: {
          campaign: a.campaignMetaId ? names.get(a.campaignMetaId) ?? a.campaignMetaId : null,
          adset: a.adsetMetaId ? names.get(a.adsetMetaId) ?? a.adsetMetaId : null,
          ad: a.level === "ad" ? target : t?.ad_name ?? null,
          target, asset,
        },
        thumb: t && (t.thumbnail_key || t.thumbnail_url) ? { key: t.thumbnail_key, url: t.thumbnail_url } : null,
        decision: d ? { nextEvaluationAt: d.next_evaluation_at, notionPageId: d.notion_page_id } : null,
      };
    }),
  }));
}
/* eslint-enable @typescript-eslint/no-explicit-any */
