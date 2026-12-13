import { db } from "./helpers";

/** Journal entries of the demo twin for one account, oldest first. */
export async function journal(acct: string): Promise<Array<{ event_type: string; object_id: string; application_id: string; event_time: string; extra_data: string | null }>> {
  const rows = await db()<{ data: { event_type: string; object_id: string; application_id: string; event_time: string; extra_data: string | null } }[]>`
    select data from demo_meta_state where account_meta_id = ${acct} and kind = 'activity' order by data->>'event_time', meta_id`;
  return rows.map((r) => ({ event_type: r.data.event_type, object_id: r.data.object_id, application_id: r.data.application_id, event_time: r.data.event_time, extra_data: r.data.extra_data ?? null }));
}

let seq = 0;
/** Writes a journal row as if Meta logged it at `at` (simulated clock), for cases the twin cannot produce by itself. */
export async function logEntry(acct: string, e: { eventType: string; objectId: string; at: Date; extra?: Record<string, unknown>; appId?: string }): Promise<void> {
  seq += 1;
  const data = {
    event_time: e.at.toISOString(), event_type: e.eventType, object_id: e.objectId, object_type: null,
    application_id: e.appId ?? "other_app", extra_data: e.extra ? JSON.stringify(e.extra) : null,
  };
  await db()`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${acct}, 'activity', ${`${data.event_time}|test|${String(seq).padStart(6, "0")}`}, ${db().json(data as never)})`;
}

let n = 0;
/** A launch whose steps created these objects on Meta (launch_steps, done): `steps` is [step_key, meta_id]. */
export async function launchSteps(brand: string, steps: Array<[string, string]>): Promise<string> {
  n += 1;
  const [l] = await db()<{ id: string }[]>`
    insert into launches (brand_id, offer_id, idempotency_key, created_by) select ${brand}, id, ${`t57-launch-${n}`}, 'test' from offers where brand_id = ${brand} limit 1 returning id`;
  for (const [key, id] of steps) await db()`insert into launch_steps (launch_id, brand_id, step_key, status, meta_id, client_ref) values (${l.id}, ${brand}, ${key}, 'done', ${id}, ${`t57-${n}-${key}`})`;
  return l.id;
}

/** A scheduled test item on these Meta objects, as the scheduler and the batch publisher store it. */
export async function scheduleItem(brand: string, o: { campaign?: string; adset?: string; ad?: string; launchId?: string; proposalId?: string }): Promise<string> {
  n += 1;
  const [b] = await db()<{ id: string }[]>`insert into schedule_batches (brand_id, source, requested_by, idempotency_key, kind) values (${brand}, 'dashboard', 'test', ${`t57-batch-${n}`}, 'folder') returning id`;
  const [i] = await db()<{ id: string }[]>`
    insert into schedule_items (batch_id, brand_id, source_post_id, timezone, daily_budget_minor, currency, max_commitment_minor, campaign_meta_id, adset_meta_id, ad_meta_id, launch_id, proposal_id, status)
    values (${b.id}, ${brand}, ${`t57-post-${n}`}, 'Asia/Manila', 30000, 'PHP', 90000, ${o.campaign ?? null}, ${o.adset ?? null}, ${o.ad ?? null}, ${o.launchId ?? null}, ${o.proposalId ?? null}, 'paused_draft_verified')
    returning id`;
  return i.id;
}

/** The schedule event a write path records after its Meta writes (`at` stands for the row's own time). */
export async function scheduleEvent(brand: string, itemId: string, to: "meta_scheduled" | "failed" | "cancelled", at: Date): Promise<void> {
  await db()`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, actor, created_at)
    values (${itemId}, ${brand}, 'paused_draft_verified', ${to}, 1, 'test', 'system:launch', ${at})`;
}
