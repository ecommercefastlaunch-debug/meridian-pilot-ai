import type { Db } from "@/lib/db";
import { deleteObject } from "@/media/storage";
import { audit } from "./audit";
import { attributionInstalled } from "@/attribution/settings";

/** Apply each brand's retention settings. Audit entries are kept (append-only). */
export async function applyRetention(db: Db): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  // sales attribution (migration 0019): its tables are pruned only where they exist, so without 0019 this is exactly as before
  const pos = await attributionInstalled(db);
  const brands = await db<{ id: string; insights_retention_days: number; video_retention_days: number; crm_retention_days: number }[]>`
    select id, insights_retention_days, video_retention_days, crm_retention_days from brands`;
  for (const b of brands) {
    const ins = await db`delete from insights_daily where brand_id = ${b.id} and date < (now() - make_interval(days => ${b.insights_retention_days}))::date returning 1`;
    const crm = await db`delete from crm_events where brand_id = ${b.id} and occurred_at < now() - make_interval(days => ${b.crm_retention_days}) returning 1`;
    // videos not used by any variant in a launch that is still delivering
    const vids = await db<{ id: string; storage_key: string; thumbnail_key: string | null }[]>`
      select v.id, v.storage_key, v.thumbnail_key from videos v where v.brand_id = ${b.id} and v.created_at < now() - make_interval(days => ${b.video_retention_days})
        and not exists (select 1 from variants va join launches l on va.id = any(l.variant_ids) where va.video_id = v.id and l.status in ('active','activating','created_paused'))`;
    for (const v of vids) {
      await deleteObject(v.storage_key).catch(() => undefined);
      if (v.thumbnail_key) await deleteObject(v.thumbnail_key).catch(() => undefined);
      await db`delete from videos where id = ${v.id}`;
    }
    // imported POS orders follow the brand's own reporting setting, by the day they were placed (their events, adjustments and
    // matches go with them). An old order that a kept order still links to (a return, exchange or replacement placed inside the
    // window) stays: deleting it would cascade and unlink the newer order. Order-less history rows (the creative and audience
    // timelines) are never pruned here: a re-match resolves the creative from them again
    const orders = pos ? await db`
      with cutoff as (select now() - make_interval(days => ${b.insights_retention_days}) as at)
      delete from pos_orders o using cutoff
      where o.brand_id = ${b.id} and o.placed_at < cutoff.at
        and not exists (
          select 1 from pos_order_links l join pos_orders k on k.id = l.order_id
          where l.brand_id = ${b.id} and (k.placed_at is null or k.placed_at >= cutoff.at)
            and (l.related_order_id = o.id or (l.related_order_id is null and k.connection_id = o.connection_id and l.related_external_id = o.order_external_id)))
      returning 1` : [];
    if (ins.length || crm.length || vids.length || orders.length) {
      await audit(db, { brandId: b.id, actor: "system:retention", action: "retention.applied", detail: { insights: ins.length, crm: crm.length, videos: vids.length, ...(orders.length ? { pos_orders: orders.length } : {}) } });
    }
    out[b.id] = ins.length + crm.length + vids.length + orders.length;
  }
  await db`delete from jobs where status in ('succeeded','cancelled') and finished_at < now() - interval '30 days'`;
  await db`delete from oauth_states where expires_at < now() - interval '1 day'`;
  await db`delete from worker_heartbeats where last_seen_at < now() - interval '7 days'`;
  await db`delete from sessions where expires_at < now() - interval '7 days'`;
  await db`delete from webhook_deliveries where received_at < now() - interval '30 days'`;
  // the Meta call log only feeds hourly budgets and the Connections usage line
  await db`delete from meta_calls where at < now() - interval '7 days'`;
  if (pos) {
    await db`delete from pos_diagnostic_runs where created_at < now() - interval '90 days'`;
    await db`delete from pos_sync_intervals where state = 'done' and coalesce(finished_at, range_end) < now() - interval '90 days'`;
    // the POS call log only feeds the Connections usage line, like meta_calls
    await db`delete from pos_calls where at < now() - interval '7 days'`;
  }
  return out;
}

/**
 * Disconnect a Meta connection and delete what was obtained through it: the token, discovered
 * assets and their brand mappings, the object mirror and reporting rows for its ad accounts.
 * Used for "Disconnect", Meta's deauthorize callback and data deletion requests.
 */
export async function purgeConnection(db: Db, connectionId: string, actor: string, reason: string): Promise<{ accounts: string[] }> {
  const accts = await db<{ meta_id: string }[]>`select meta_id from meta_assets where connection_id = ${connectionId} and kind = 'ad_account'`;
  const ids = accts.map((a) => a.meta_id);
  // never purge an account that another active connection still provides
  const stillProvided = await db<{ meta_id: string }[]>`select distinct ma.meta_id from meta_assets ma join meta_connections mc on mc.id = ma.connection_id
    where ma.kind = 'ad_account' and ma.meta_id = any(${ids}) and mc.id <> ${connectionId} and mc.status = 'active'`;
  const purge = ids.filter((id) => !stillProvided.some((s) => s.meta_id === id));
  await db`update meta_connections set token_ciphertext = null, token_key_version = null, status = 'disconnected', disconnected_at = now(), status_detail = ${reason} where id = ${connectionId}`;
  if (purge.length) {
    await db`delete from insights_daily where ad_account_meta_id = any(${purge})`;
    await db`delete from insights_window where ad_account_meta_id = any(${purge})`;
    await db`delete from meta_objects where ad_account_meta_id = any(${purge})`;
    await db`delete from sync_state where ad_account_meta_id = any(${purge})`;
  }
  await db`delete from meta_assets where connection_id = ${connectionId}`;
  await audit(db, { brandId: null, actor, action: "connection.purged", target: connectionId, detail: { reason, purged_accounts: purge } });
  return { accounts: purge };
}
