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

/** When the journal of our own writes began for the account (entries older than this are before_journal). */
export async function journalStart(brand: string, acct: string, at: Date): Promise<void> {
  await db()`insert into meta_journal_start (brand_id, ad_account_meta_id, started_at) values (${brand}, ${acct}, ${at})
    on conflict (brand_id, ad_account_meta_id) do update set started_at = excluded.started_at`;
}

/** A journal row as the adapter boundary writes it, for the matching rules alone (the real paths are tested end to end). */
export async function journalRow(brand: string, acct: string, o: { objectId: string; kind: "budget" | "status" | "schedule"; value: string | null; sentAt: Date; outcome?: "accepted" | "refused" | "unknown" }): Promise<string> {
  const method = o.kind === "budget" ? "setDailyBudget" : o.kind === "status" ? "setStatus" : "setAdSetSchedule";
  const [r] = await db()<{ id: string }[]>`
    insert into meta_write_journal (brand_id, ad_account_meta_id, method, object_meta_id, object_level, kind, new_value, sent_at, outcome)
    values (${brand}, ${acct}, ${method}, ${o.objectId}, 'adset', ${o.kind}, ${o.value}, ${o.sentAt}, ${o.outcome ?? "accepted"}) returning id`;
  return r.id;
}

/** The owner's switch "Use Meta's activity log" on for the brand since `since` (off by default; the real path is saveSettings). */
export async function useActivityLog(brand: string, since: Date | null): Promise<void> {
  await db()`insert into autopilot_settings (brand_id, use_activity_log, use_activity_log_since) values (${brand}, ${since !== null}, ${since})
    on conflict (brand_id) do update set use_activity_log = excluded.use_activity_log, use_activity_log_since = excluded.use_activity_log_since`;
}
