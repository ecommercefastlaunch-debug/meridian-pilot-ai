import type { Db } from "@/lib/db";
import { deleteObject } from "@/media/storage";
import { audit } from "./audit";

/** Apply each brand's retention settings. Audit entries are kept (append-only). */
export async function applyRetention(db: Db): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const brands = await db<{ id: string; insights_retention_days: number; video_retention_days: number; crm_retention_days: number }[]>`
    select id, insights_retention_days, video_retention_days, crm_retention_days from brands`;
  for (const b of brands) {
    const ins = await db`delete from insights_daily where brand_id = ${b.id} and date < (now() - make_interval(days => ${b.insights_retention_days}))::date returning 1`;
    // the same limit for what is derived from those days: exact-window reach, and the record that the days were complete.
    // Coverage of an expired day is removed with it, and no import asks Meta for a day older than the brand's retention
    // (src/domain/sync.ts historyGoal, src/library/sync.ts floor), so expired data is not downloaded again.
    await db`delete from insights_window where brand_id = ${b.id} and until < (now() - make_interval(days => ${b.insights_retention_days}))::date`;
    await db`delete from insights_coverage where brand_id = ${b.id} and date < (now() - make_interval(days => ${b.insights_retention_days}))::date`;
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
    if (ins.length || crm.length || vids.length) await audit(db, { brandId: b.id, actor: "system:retention", action: "retention.applied", detail: { insights: ins.length, crm: crm.length, videos: vids.length } });
    out[b.id] = ins.length + crm.length + vids.length;
  }
  await db`delete from jobs where status in ('succeeded','cancelled') and finished_at < now() - interval '30 days'`;
  await db`delete from oauth_states where expires_at < now() - interval '1 day'`;
  await db`delete from worker_heartbeats where last_seen_at < now() - interval '7 days'`;
  await db`delete from sessions where expires_at < now() - interval '7 days'`;
  await db`delete from webhook_deliveries where received_at < now() - interval '30 days'`;
  // report ids are of no use once the report was read or abandoned
  await db`delete from insights_report_runs where requested_at < now() - interval '1 day'`;
  // the Meta call log only feeds hourly budgets and the Connections usage line
  await db`delete from meta_calls where at < now() - interval '7 days'`;
  return out;
}

/**
 * Disconnect a Meta connection and delete what was obtained through it: the token, discovered assets and their brand
 * mappings, and for its ad accounts and Pages the object mirror, reporting rows, reach windows, the coverage record,
 * Meta's activity log, the Creative Library's copies of Meta's ads, creatives, media and Page posts (with their cached
 * previews and downloaded files in storage) and the organic inventory. Used for "Disconnect" and data deletion requests.
 *
 * What stays: an ad account or Page that another active connection still provides (independently authorised); files the
 * owner supplied themselves (uploads and Drive imports keep their library row, only its link to Meta's ids goes); files
 * already archived to the owner's own Drive; the audit log and the journal of this app's own writes.
 *
 * Work still queued for those accounts is cancelled, and a result that arrives late is discarded where it would be
 * stored (assertGrantActive), so deleted records do not come back on a retry.
 */
export async function purgeConnection(db: Db, connectionId: string, actor: string, reason: string): Promise<{ accounts: string[]; pages: string[] }> {
  const owned = async (kind: "ad_account" | "page") => {
    const mine = (await db<{ meta_id: string }[]>`select meta_id from meta_assets where connection_id = ${connectionId} and kind = ${kind}`).map((a) => a.meta_id);
    // never purge an asset that another active connection still provides
    const still = await db<{ meta_id: string }[]>`select distinct ma.meta_id from meta_assets ma join meta_connections mc on mc.id = ma.connection_id
      where ma.kind = ${kind} and ma.meta_id = any(${mine}) and mc.id <> ${connectionId} and mc.status = 'active'`;
    return mine.filter((id) => !still.some((x) => x.meta_id === id));
  };
  const purge = await owned("ad_account");
  const pages = await owned("page");
  await db`update meta_connections set token_ciphertext = null, token_key_version = null, status = 'disconnected', disconnected_at = now(), status_detail = ${reason} where id = ${connectionId}`;
  const storageKeys: string[] = [];
  if (purge.length || pages.length) {
    // Meta's media as the library holds it: rows without a file of the owner's own
    const assets = await db<{ id: string; thumbnail_key: string | null; thumbnail_kind: string }[]>`
      select id, thumbnail_key, thumbnail_kind from library_assets
      where video_id is null and (ad_account_meta_id = any(${purge}) or page_meta_id = any(${pages}))`;
    const assetIds = assets.map((a) => a.id);
    for (const a of assets) if (a.thumbnail_key && a.thumbnail_kind === "cached") storageKeys.push(a.thumbnail_key);
    const files = await db<{ storage_key: string | null }[]>`select storage_key from media_downloads where asset_id = any(${assetIds}) and storage_key is not null`;
    for (const f of files) storageKeys.push(f.storage_key!);
    await db`delete from library_ads where ad_account_meta_id = any(${purge})`;
    await db`delete from library_creatives where ad_account_meta_id = any(${purge})`;
    await db`delete from library_asset_keys where ad_account_meta_id = any(${[...purge, ...pages]})`;
    await db`delete from library_assets where id = any(${assetIds})`; // its keys, downloads and ad links go with it
    await db`delete from organic_sources where connection_id = ${connectionId} and (page_meta_id is null or page_meta_id = any(${pages}))`; // posts and their numbers go with it
    await db`delete from sync_state where ad_account_meta_id = any(${[...purge, ...pages]})`;
  }
  if (purge.length) {
    await db`delete from insights_daily where ad_account_meta_id = any(${purge})`;
    await db`delete from insights_window where ad_account_meta_id = any(${purge})`;
    await db`delete from insights_coverage where ad_account_meta_id = any(${purge})`;
    await db`delete from insights_report_runs where ad_account_meta_id = any(${purge})`;
    await db`delete from insights_report_stats where ad_account_meta_id = any(${purge})`;
    await db`delete from meta_activity where ad_account_meta_id = any(${purge})`;
    await db`delete from meta_activity_state where ad_account_meta_id = any(${purge})`;
    await db`delete from meta_objects where ad_account_meta_id = any(${purge})`;
  }
  // nothing still waiting may read or write these accounts again
  const lanes = [...purge.map((id) => `meta:${id.startsWith("act_") ? id : `act_${id}`}`), `meta:app:${connectionId}`];
  const cancelled = await db`update jobs set status = 'cancelled', finished_at = now(), last_error = ${reason} where status = 'queued' and lane = any(${lanes}) returning 1`;
  await db`delete from meta_assets where connection_id = ${connectionId}`;
  let files = 0;
  for (const key of storageKeys) {
    await deleteObject(key).then(() => { files += 1; }).catch(() => undefined);
  }
  await audit(db, { brandId: null, actor, action: "connection.purged", target: connectionId, detail: { reason, purged_accounts: purge, purged_pages: pages, cancelled_jobs: cancelled.length, files_removed: files, files_found: storageKeys.length } });
  return { accounts: purge, pages };
}
