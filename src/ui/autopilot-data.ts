import type { Db } from "@/lib/db";
import { getSettings, validate, type AutopilotSettings } from "@/autopilot/settings";
import { slotView, type SlotView } from "@/autopilot/discovery";
import { scalingEnvelope, type Envelope } from "@/autopilot/loop";
import { currentEconomics, thresholds, type Economics, type Thresholds } from "@/autopilot/economics";
import { recentDecisions, type DecisionRow } from "@/autopilot/decisions";

export interface AutopilotTest {
  id: string;
  state: string;
  state_reason: string | null;
  source: "drive" | "post";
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
    order by case when t.state in ('launching', 'testing', 'awaiting_attribution', 'ready_to_scale', 'scaling', 'queued') then 0 else 1 end, t.created_at desc limit ${testLimit}`;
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
  testing: "Testing",
  awaiting_attribution: "Counting late purchases",
  ready_to_scale: "Ready to scale",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  scaling: "Scaling",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const STATUS_LABEL: Record<AutopilotSettings["status"], string> = { off: "Off", running: "Running", paused: "Paused", stopped: "Stopped" };
