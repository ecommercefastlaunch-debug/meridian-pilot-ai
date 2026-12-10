import { z } from "zod";
import type { Db } from "@/lib/db";
import { customerKeyHash } from "@/lib/crypto";
import { parseDecimalToMinor } from "@/lib/money";
import { audit } from "./audit";

/**
 * CRM / payment import. The request is HMAC-signed (verified in the route) and each event is
 * deduplicated by (brand, source, external_id, event_type). Raw customer identifiers are hashed
 * with a salt and dropped; nothing customer-level is ever passed to a model.
 * Events without an ad match are kept and counted as unmatched: an untracked payment is never
 * treated as a zero-value sale, and match coverage is reported next to every CRM metric.
 */

export const CrmEventSchema = z.object({
  external_id: z.string().min(1).max(200),
  event_type: z.enum(["registration", "paid_enrollment", "purchase", "qualified_lead", "refund"]),
  occurred_at: z.string().datetime({ offset: true }),
  value: z.union([z.string(), z.number()]).optional().nullable(),
  currency: z.string().length(3).optional().nullable(),
  ad_id: z.string().max(64).optional().nullable(),
  adset_id: z.string().max(64).optional().nullable(),
  campaign_id: z.string().max(64).optional().nullable(),
  utm_content: z.string().max(300).optional().nullable(),
  utm_campaign: z.string().max(300).optional().nullable(),
  customer_email: z.string().max(320).optional().nullable(),
  customer_phone: z.string().max(40).optional().nullable(),
});
export const CrmBatchSchema = z.object({ source: z.string().min(1).max(60), events: z.array(CrmEventSchema).min(1).max(5000) });
export type CrmBatch = z.infer<typeof CrmBatchSchema>;

export async function importCrmEvents(db: Db, brandId: string, batch: CrmBatch): Promise<{ inserted: number; duplicates: number; matched: number; unmatched: number }> {
  let inserted = 0;
  let duplicates = 0;
  let matched = 0;
  const latest: Record<string, Date> = {};
  for (const e of batch.events) {
    const utmAd = e.utm_content?.match(/\b(\d{6,}|demo_ad_\d+)\b/)?.[1] ?? null;
    const adId = e.ad_id ?? utmAd;
    const method = e.ad_id ? "ad_id" : utmAd ? "utm" : "none";
    const currency = e.currency?.toUpperCase() ?? null;
    const value = e.value != null && currency ? parseDecimalToMinor(e.value, currency) : null;
    const rawKey = e.customer_email?.trim().toLowerCase() || e.customer_phone?.replace(/\D/g, "") || null;
    const rows = await db`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency, campaign_meta_id, adset_meta_id, ad_meta_id, match_method, customer_key_hash)
      values (${brandId}, ${batch.source}, ${e.external_id}, ${e.event_type}, ${new Date(e.occurred_at)}, ${value}, ${currency}, ${e.campaign_id ?? null}, ${e.adset_id ?? null},
        ${adId}, ${method}, ${rawKey ? customerKeyHash(rawKey) : null})
      on conflict (brand_id, source, external_id, event_type) do nothing returning id`;
    if (rows.length) {
      inserted += 1;
      if (method !== "none") matched += 1;
      const t = new Date(e.occurred_at);
      if (!latest[e.event_type] || latest[e.event_type] < t) latest[e.event_type] = t;
    } else duplicates += 1;
  }
  for (const [type, at] of Object.entries(latest)) {
    await db`insert into tracking_health (brand_id, signal, status, detail, last_event_at, checked_at) values (${brandId}, ${`crm:${type}`}, 'healthy', ${`Last ${type} event received via ${batch.source}`}, ${at}, now())
      on conflict (brand_id, signal) do update set status = case when tracking_health.detail like 'Manually marked%' then tracking_health.status else 'healthy' end,
        detail = case when tracking_health.detail like 'Manually marked%' then tracking_health.detail else excluded.detail end,
        last_event_at = greatest(tracking_health.last_event_at, excluded.last_event_at), checked_at = now()`;
  }
  await audit(db, { brandId, actor: `system:crm:${batch.source}`, action: "crm.imported", detail: { inserted, duplicates, matched, unmatched: inserted - matched } });
  return { inserted, duplicates, matched, unmatched: inserted - matched };
}

/** Owner-set tracking status (e.g. "payment webhook is broken"). Wins over automatic checks until cleared. */
export async function setTrackingStatus(db: Db, brandId: string, signal: string, status: "down" | "healthy", userId: string, note: string) {
  const detail = status === "down" ? `Manually marked down: ${note}` : `Cleared by owner: ${note}`;
  await db`insert into tracking_health (brand_id, signal, status, detail, checked_at) values (${brandId}, ${signal}, ${status}, ${detail}, now())
    on conflict (brand_id, signal) do update set status = excluded.status, detail = excluded.detail, checked_at = now()`;
  await audit(db, { brandId, actor: `user:${userId}`, action: "tracking.manual_status", target: signal, detail: { status, note } });
}
