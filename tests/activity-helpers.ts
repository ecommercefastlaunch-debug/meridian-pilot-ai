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
