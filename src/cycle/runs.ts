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

/** Slots of the last 24 hours whose window has closed, that began after the cycle was enabled, and that have no run. */
export async function missedSlots(tx: Db, brandId: string, now: Date): Promise<Array<{ routine: Routine; slot: Date }>> {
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

  const have = await tx<{ routine: string; slot: Date }[]>`
    select routine, slot from cycle_runs where brand_id = ${brandId} and slot >= ${from}`;
  const seen = new Set(have.map((h) => `${h.routine}|${h.slot.getTime()}`));
  return candidates
    .filter((c) => !seen.has(`${c.routine}|${c.slot.getTime()}`))
    .sort((a, b) => a.slot.getTime() - b.slot.getTime());
}
