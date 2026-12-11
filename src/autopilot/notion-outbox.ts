import type { Db } from "@/lib/db";
import { jsonSafe } from "@/lib/json";

export type NotionCollection = "offer_economics" | "research" | "decisions" | "daily_summary";

/**
 * Queue a Notion upsert. The stable key makes it idempotent: queuing the same entry again replaces the
 * pending payload (or re-opens a done one with the new content), so Notion gets one page per entry.
 * Aggregates only: callers never pass customer-level data.
 */
export async function queueNotion(db: Db, brandId: string, collection: NotionCollection, stableKey: string, payload: Record<string, unknown>): Promise<void> {
  await db`insert into notion_outbox (brand_id, collection, stable_key, payload, status, next_attempt_at, updated_at)
    values (${brandId}, ${collection}, ${stableKey}, ${db.json(jsonSafe(payload) as never)}, 'pending', now(), now())
    on conflict (brand_id, collection, stable_key) do update set payload = excluded.payload, status = 'pending', attempts = 0, next_attempt_at = now(), updated_at = now()`;
}
