/**
 * Test slots: account-local times stored as UTC instants plus the IANA zone.
 *
 * Daylight saving is handled explicitly. A wall-clock time that happens twice (clocks go back) is
 * "ambiguous" and is never picked automatically; a person must choose which one. A time that does
 * not exist (clocks go forward) is skipped with a reason.
 */

export interface SlotRule {
  weekday: number; // 0 = Sunday, account-local
  time: string; // "HH:MM", account-local
}

export type LocalResolution =
  | { kind: "exact"; utc: Date }
  | { kind: "ambiguous"; earlier: Date; later: Date }
  | { kind: "nonexistent" };

function parts(tz: string, d: Date) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(d)) o[p.type] = p.value;
  return o;
}

/** Offset of `tz` from UTC at instant `d`, in ms. */
export function tzOffsetMs(tz: string, d: Date): number {
  const p = parts(tz, d);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

export function localDate(tz: string, d: Date): string {
  const p = parts(tz, d);
  return `${p.year}-${p.month}-${p.day}`;
}

export function localTime(tz: string, d: Date): string {
  const p = parts(tz, d);
  return `${p.hour}:${p.minute}`;
}

export function localWeekday(tz: string, d: Date): number {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts(tz, d).weekday);
}

/** Resolve an account-local wall-clock time to UTC. */
export function resolveLocal(date: string, time: string, tz: string): LocalResolution {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const candidates = new Set<number>();
  for (const probe of [wall - 36 * 3_600_000, wall, wall + 36 * 3_600_000]) candidates.add(wall - tzOffsetMs(tz, new Date(probe)));
  const valid = [...candidates].filter((t) => localDate(tz, new Date(t)) === date && localTime(tz, new Date(t)) === time).sort((a, b) => a - b);
  if (valid.length === 0) return { kind: "nonexistent" };
  if (valid.length === 1) return { kind: "exact", utc: new Date(valid[0]) };
  return { kind: "ambiguous", earlier: new Date(valid[0]), later: new Date(valid[valid.length - 1]) };
}

export function addDaysLocal(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface TemplateTiming {
  timezone: string;
  slot_rules: SlotRule[];
  duration_hours: number;
  review_lead_hours: number;
  max_simultaneous_tests: number;
  expires_at: Date | null;
}

export interface Occupied {
  start: Date;
  end: Date;
}

export interface Slot {
  start: Date;
  end: Date;
  localLabel: string;
  status: "open" | "full" | "too_soon" | "ambiguous" | "nonexistent" | "expired";
  reason: string | null;
  freeCapacity: number;
  alternatives?: { earlier: Date; later: Date };
}

/** All candidate slots from `from` for `days` days, with capacity and the reason any is unusable. */
export function listSlots(t: TemplateTiming, occupied: Occupied[], now: Date, from: Date, days = 14): Slot[] {
  const out: Slot[] = [];
  const startDate = localDate(t.timezone, from);
  const lead = t.review_lead_hours * 3_600_000;
  const dur = t.duration_hours * 3_600_000;
  for (let i = 0; i < days; i++) {
    const date = addDaysLocal(startDate, i);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    for (const rule of t.slot_rules.filter((r) => r.weekday === weekday)) {
      const res = resolveLocal(date, rule.time, t.timezone);
      const label = `${date} ${rule.time} (${t.timezone})`;
      if (res.kind === "nonexistent") {
        out.push({ start: new Date(`${date}T00:00:00Z`), end: new Date(`${date}T00:00:00Z`), localLabel: label, status: "nonexistent", reason: `${rule.time} does not exist on ${date} in ${t.timezone} (clocks move forward)`, freeCapacity: 0 });
        continue;
      }
      const start = res.kind === "exact" ? res.utc : res.earlier;
      const end = new Date(start.getTime() + dur);
      if (start < from) continue;
      const overlapping = occupied.filter((o) => o.start < end && o.end > start).length;
      const free = Math.max(0, t.max_simultaneous_tests - overlapping);
      let status: Slot["status"] = "open";
      let reason: string | null = null;
      if (res.kind === "ambiguous") {
        status = "ambiguous";
        reason = `${rule.time} happens twice on ${date} in ${t.timezone} (clocks go back). Choose the earlier or later occurrence explicitly.`;
      } else if (t.expires_at && end > t.expires_at) {
        status = "expired";
        reason = "The launch template expires before this test would end";
      } else if (start.getTime() - now.getTime() < lead) {
        status = "too_soon";
        reason = `Starts in less than the ${t.review_lead_hours}h review lead time`;
      } else if (free === 0) {
        status = "full";
        reason = `${t.max_simultaneous_tests} tests already overlap this window`;
      }
      out.push({ start, end, localLabel: label, status, reason, freeCapacity: free, ...(res.kind === "ambiguous" ? { alternatives: { earlier: res.earlier, later: res.later } } : {}) });
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Account-local calendar dates a window touches (Meta's daily budget resets per account day). */
export function accountDaysTouched(start: Date, end: Date, tz: string): string[] {
  const days: string[] = [];
  let d = localDate(tz, start);
  const last = localDate(tz, new Date(end.getTime() - 1));
  while (d <= last) {
    days.push(d);
    d = addDaysLocal(d, 1);
  }
  return days;
}

/**
 * Estimated maximum commitment for a daily budget over a window. Meta can spend up to 75% above a
 * daily budget on a single day (it averages out over a calendar week), so the conservative maximum
 * is 1.75 x the daily budget for every account day the window touches.
 */
export function maxCommitmentMinor(dailyMinor: bigint, start: Date, end: Date, tz: string): { maxMinor: bigint; expectedMinor: bigint; days: number } {
  const days = accountDaysTouched(start, end, tz).length;
  const hours = (end.getTime() - start.getTime()) / 3_600_000;
  return {
    maxMinor: (dailyMinor * 175n * BigInt(days) + 99n) / 100n,
    expectedMinor: (dailyMinor * BigInt(Math.round(hours * 100))) / 2400n,
    days,
  };
}

export function formatLocal(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(d);
}
