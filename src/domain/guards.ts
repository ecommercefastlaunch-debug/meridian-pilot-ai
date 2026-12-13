import type { Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import type { Action, Actor, EffectivePolicy } from "./policy";
import { POSITIVE_SPEND_ACTIONS } from "./policy";
import type { StoredObject } from "./objects";

export interface AccountContext {
  brandId: string;
  tenantId: string;
  adAccountId: string;
  connectionId: string;
  connectionStatus: string;
  tokenExpiresAt: Date | null;
  grantStatus: string;
  currency: string | null;
  timezone: string | null;
}

/** The ad account's brand mapping, connection and currency. Null when the brand has no grant for it. */
export async function accountContext(db: Db, brandId: string, adAccountId: string): Promise<AccountContext | null> {
  const [row] = await db<{
    tenant_id: string;
    connection_id: string;
    status: string;
    expires_at: Date | null;
    verification_status: string;
    currency: string | null;
    timezone_name: string | null;
  }[]>`
    select b.tenant_id, ma.connection_id, mc.status, mc.expires_at, ag.verification_status, ma.currency, ma.timezone_name
    from asset_grants ag
    join meta_assets ma on ma.id = ag.asset_id
    join meta_connections mc on mc.id = ma.connection_id
    join brands b on b.id = ag.brand_id
    where ag.brand_id = ${brandId} and ag.kind = 'ad_account' and ag.meta_id = ${adAccountId}`;
  if (!row) return null;
  return {
    brandId,
    tenantId: row.tenant_id,
    adAccountId,
    connectionId: row.connection_id,
    connectionStatus: row.status,
    tokenExpiresAt: row.expires_at,
    grantStatus: row.verification_status,
    currency: row.currency,
    timezone: row.timezone_name,
  };
}

export interface PreflightInput {
  ctx: AccountContext | null;
  action: Action;
  actor: Actor;
  policy: EffectivePolicy;
  target: StoredObject | null;
  now?: Date;
  /**
   * False when this action adds no spend (a budget decrease): it is then never held back for stale data, tracking or an
   * unknown earlier outcome, the checks that guard added exposure. Defaults to true for every positive-spend action.
   */
  addsSpend?: boolean;
}

/**
 * Live-state guards, evaluated immediately before execution. Returns block reasons (empty = clear).
 * These apply to humans and agents alike unless noted.
 */
export async function preflight(db: Db, i: PreflightInput): Promise<string[]> {
  const now = await clockOf(db, i.now);
  const reasons: string[] = [];
  const isAgent = i.actor.kind !== "user";
  const positive = POSITIVE_SPEND_ACTIONS.has(i.action);
  const ctx = i.ctx;

  if (!ctx) return ["This ad account is not mapped to the brand"];

  if (i.action !== "emergency_pause") {
    const [ctl] = await db<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${ctx.brandId}`;
    if (ctl?.automation_stopped && isAgent) reasons.push("Automation is stopped for this brand");
  }

  if (ctx.connectionStatus !== "active") reasons.push(`Meta connection is ${ctx.connectionStatus}: reconnect required`);
  if (ctx.tokenExpiresAt && ctx.tokenExpiresAt <= now) reasons.push("Meta access has expired: reconnect required");
  if (ctx.grantStatus !== "verified") reasons.push("Ad account mapping is not verified");
  if (!ctx.currency) reasons.push("Account currency is unknown");

  if (positive && i.addsSpend !== false) {
    const maxAgeMin = i.policy.brand?.max_data_age_minutes ?? 180;
    const sync = await db<{ kind: string; last_success_at: Date | null }[]>`
      select kind, last_success_at from sync_state where brand_id = ${ctx.brandId} and ad_account_meta_id = ${ctx.adAccountId} and kind in ('structure','insights')`;
    for (const kind of ["structure", "insights"]) {
      const s = sync.find((x) => x.kind === kind);
      if (!s?.last_success_at) reasons.push(`No successful ${kind} sync yet`);
      else if (now.getTime() - s.last_success_at.getTime() > maxAgeMin * 60_000) reasons.push(`Stale ${kind} data (last good sync ${Math.round((now.getTime() - s.last_success_at.getTime()) / 60_000)} min ago, limit ${maxAgeMin} min)`);
    }
    const tracking = await db<{ signal: string; status: string; detail: string }[]>`
      select signal, status, detail from tracking_health where brand_id = ${ctx.brandId} and status in ('down','degraded')`;
    for (const t of tracking) reasons.push(`Tracking ${t.status}: ${t.signal}${t.detail ? ` (${t.detail})` : ""}`);
    const conflicting = await db`select 1 from jobs where brand_id = ${ctx.brandId} and status = 'blocked' and error_class = 'ambiguous'`;
    if (conflicting.length) reasons.push("An earlier write has an unknown outcome; resolve the operator task first");
  }

  const t = i.target;
  if (t) {
    if (isAgent && t.management !== "managed") reasons.push("Object is monitor-only; opt it into management first");
    if (isAgent && t.level !== "campaign") {
      // an agent never writes below a campaign the owner has not handed to Ads Pilot, whatever the object's own flag says
      const [c] = t.campaign_meta_id ? await db<{ management: string }[]>`
        select management from meta_objects where brand_id = ${ctx.brandId} and level = 'campaign' and meta_id = ${t.campaign_meta_id}` : [];
      if (c?.management !== "managed") reasons.push("Its campaign is monitor-only; opt the campaign into management first");
    }
    if (isAgent && t.manual_override_until && t.manual_override_until > now) reasons.push("Manual override is active on this object");
    if ((i.action === "resume" || i.action === "activate") && t.pause_reason) {
      if (t.pause_reason === "rejected") reasons.push("Meta rejected this ad: correct it and request review instead of resuming");
      else if (t.pause_reason === "restricted") reasons.push("Object is restricted by Meta: resolve the issue first");
      else if (isAgent && (t.pause_reason === "human" || t.pause_reason === "emergency")) reasons.push(`Paused by ${t.pause_reason === "human" ? "a person" : "emergency pause"}: never resumed automatically`);
    }
    if (isAgent && positive && i.policy.brand) {
      const [last] = await db<{ executed_at: Date }[]>`
        select executed_at from proposals where target_meta_id = ${t.meta_id} and status = 'executed' and action in ('change_budget','activate','resume')
        order by executed_at desc limit 1`;
      const cooldownMs = i.policy.brand.cooldown_hours * 3_600_000;
      if (last && now.getTime() - last.executed_at.getTime() < cooldownMs) reasons.push(`Cooldown: last change ${Math.round((now.getTime() - last.executed_at.getTime()) / 3_600_000)}h ago, policy requires ${i.policy.brand.cooldown_hours}h`);
    }
    if (i.action === "change_budget") {
      if (!t.is_budget_owner) reasons.push("This object does not own a budget (campaign vs ad set budget mismatch)");
      const [owner] = await db<{ brand_id: string }[]>`select bo.brand_id from budget_owners bo where bo.meta_object_id = ${t.id}`;
      if (isAgent && !owner) reasons.push("No brand policy owns this budget");
      if (owner && owner.brand_id !== ctx.brandId) reasons.push("Another brand policy owns this budget");
    }
  }
  return reasons;
}
