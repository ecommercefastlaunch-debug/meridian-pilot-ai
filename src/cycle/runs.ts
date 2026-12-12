import type { Db } from "@/lib/db";
import { addDaysLocal } from "@/domain/slots";
import { manilaAt, manilaDate, windowClose, type Routine } from "./clock";

export type Caller = "duet" | "owner_manual" | "test";
export type RunStatus = "running" | "partial" | "done" | "refused" | "failed";

export interface CycleRun {
  id: string;
  brand_id: string;
  routine: Routine;
  slot: Date;
  caller: Caller | null;
  status: RunStatus;
  started_at: Date;
  finished_at: Date | null;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: Date;
}

/**
 * Start (or resume) the run for one brand, routine and slot. A repeated call resumes the same row.
 * A run that is done or refused is returned unchanged with finished = true.
 */
export async function beginRun(tx: Db, brandId: string, routine: Routine, slot: Date, caller: Caller): Promise<{ run: CycleRun; resumed: boolean; finished: boolean }> {
  const rows = await tx<(CycleRun & { resumed: boolean })[]>`
    insert into cycle_runs (brand_id, routine, slot, caller)
    values (${brandId}, ${routine}, ${slot}, ${caller})
    on conflict (brand_id, routine, slot) do update set
      status = case when cycle_runs.status in ('done', 'refused') then cycle_runs.status else 'running' end,
      finished_at = case when cycle_runs.status in ('done', 'refused') then cycle_runs.finished_at else null end
    returning *, (xmax <> 0) as resumed`;
  const { resumed, ...run } = rows[0];
  return { run: run as CycleRun, resumed, finished: resumed && (run.status === "done" || run.status === "refused") };
}

export async function finishRun(tx: Db, runId: string, status: "done" | "partial" | "failed" | "refused", result: Record<string, unknown>, error?: string): Promise<void> {
  await tx`update cycle_runs set status = ${status}, result = ${tx.json(result as never)}, error = ${error ?? null}, finished_at = now() where id = ${runId}`;
}

/** Every routine slot of one day, in Manila wall-clock time. */
export const DAILY: Array<{ routine: Routine; time: string }> = [
  { routine: "refresh", time: "00:00" }, { routine: "refresh", time: "06:00" }, { routine: "refresh", time: "12:00" }, { routine: "refresh", time: "18:00" },
  { routine: "morning_summary", time: "08:00" }, { routine: "plan", time: "12:00" }, { routine: "publish", time: "20:00" },
  { routine: "cutoff", time: "22:00" }, { routine: "learning", time: "23:00" },
];

export interface MissedSlot {
  routine: Routine;
  slot: Date;
  /** Set when one ad account of a multi-account brand got no noon plan. */
  account?: string;
  note?: string;
}

/**
 * Slots of the last 24 hours whose window has closed, that began after the cycle was enabled, and that have no
 * run. A noon plan run also counts as missed when it never finished (status other than done), and each account
 * that got decision evidence at noon (result.evidence, written by the connector) but has no plan that day is
 * listed on its own (Ruling R22a).
 */
export async function missedSlots(tx: Db, brandId: string, now: Date): Promise<MissedSlot[]> {
  const [settings] = await tx<{ enabled_at: Date | null }[]>`select enabled_at from cycle_settings where brand_id = ${brandId}`;
  if (!settings?.enabled_at) return [];
  const enabledAt = settings.enabled_at;
  const from = new Date(now.getTime() - 24 * 3_600_000);

  const today = manilaDate(now);
  const expected: Array<{ routine: Routine; slot: Date }> = [];
  for (const date of [addDaysLocal(today, -2), addDaysLocal(today, -1), today]) {
    for (const d of DAILY) expected.push({ routine: d.routine, slot: manilaAt(date, d.time) });
  }
  const candidates = expected.filter((e) => e.slot >= from && e.slot >= enabledAt && windowClose(e.routine, e.slot) <= now);
  if (candidates.length === 0) return [];

  const have = await tx<{ routine: string; slot: Date; status: RunStatus; result: { evidence?: unknown } | null }[]>`
    select routine, slot, status, result from cycle_runs where brand_id = ${brandId} and slot >= ${from}`;
  const runs = new Map(have.map((h) => [`${h.routine}|${h.slot.getTime()}`, h]));
  const missed: MissedSlot[] = [];
  for (const c of candidates) {
    const run = runs.get(`${c.routine}|${c.slot.getTime()}`);
    if (!run) { missed.push(c); continue; }
    if (c.routine !== "plan") continue;
    const evidence = Array.isArray(run.result?.evidence) ? run.result.evidence.map(String) : [];
    const planned = new Set((await tx<{ account: string }[]>`
      select distinct ad_account_meta_id as account from daily_plans where brand_id = ${brandId} and cycle_date = ${manilaDate(c.slot)}::date`).map((r) => r.account));
    const without = [...new Set(evidence)].filter((a) => !planned.has(a)).sort();
    if (without.length) for (const account of without) missed.push({ ...c, account, note: `Noon plan: no plan for ${account}` });
    else if (run.status !== "done") missed.push(c);
  }
  return missed.sort((a, b) => a.slot.getTime() - b.slot.getTime());
}
