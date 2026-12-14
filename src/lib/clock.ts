import { env } from "./env";
import type { Db } from "./db";

/**
 * The application clock. Live deployments always use real time. In demo mode a stored offset lets
 * the demo and tests simulate future delivery; every screen that shows simulated time says so.
 */
export async function appNow(db: Db): Promise<Date> {
  if (env().APP_ENV !== "demo") return new Date();
  const [row] = await db<{ offset_ms: bigint }[]>`select offset_ms from sim_clock where id = 1`.catch(() => []);
  return new Date(Date.now() + Number(row?.offset_ms ?? 0));
}

/** The time an action runs at: the explicit `now` when the caller has one, else the application clock. */
export async function clockOf(db: Db, now?: Date): Promise<Date> {
  return now ?? appNow(db);
}

export async function simulatedOffsetMs(db: Db): Promise<number> {
  if (env().APP_ENV !== "demo") return 0;
  const [row] = await db<{ offset_ms: bigint }[]>`select offset_ms from sim_clock where id = 1`.catch(() => []);
  return Number(row?.offset_ms ?? 0);
}

/** Demo only: move the simulated clock forward. Refuses outside demo mode. */
export async function advanceSimClock(db: Db, ms: number): Promise<void> {
  if (env().APP_ENV !== "demo") throw new Error("The simulated clock exists only in demo mode");
  await db`insert into sim_clock (id, offset_ms) values (1, ${ms}) on conflict (id) do update set offset_ms = sim_clock.offset_ms + ${ms}`;
}

export async function resetSimClock(db: Db): Promise<void> {
  if (env().APP_ENV !== "demo") return;
  await db`delete from sim_clock`;
}
