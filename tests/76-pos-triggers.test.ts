import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, freshDemo, sys, tick } from "./helpers";
import { SHOP_A, SHOP_B, enableAttribution, seedPosConnection, without0019 } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import type { Tx } from "@/lib/db";
import { log } from "@/lib/log";
import { enqueuePosWork, recoverPosWork } from "@/pos/schedule";

/**
 * Task 7 of the sales attribution plan: the six-hourly refresh (`tick`, inside the cycle refresh at 00:00, 06:00, 12:00 and
 * 18:00 Manila) queues the current slot's reconcile per enabled shop, and the brand's snapshot and tag audit. Nothing it
 * queues runs later than now, and a failure in the POS block never fails the tick. Every shop is simulated; ids are fake.
 */
const fault = vi.hoisted(() => ({ on: false, calls: 0 }));
vi.mock("@/pos/schedule", async (orig) => {
  const real = await orig<typeof import("@/pos/schedule")>();
  return {
    ...real,
    enqueuePosWork: async (...args: Parameters<typeof real.enqueuePosWork>) => {
      fault.calls += 1;
      if (fault.on) {
        // a failed statement on the handle it is given, then a throw: the tick's own transaction must survive both
        await args[0]`select * from no_such_table_for_task_7`;
        throw new Error("boom");
      }
      return real.enqueuePosWork(...args);
    },
  };
});

/**
 * `tick` opens its own transaction through `withSystem`; inside `without0019` that would wait forever for the locks the
 * rollback holds. With `onTx.tx` set, `withSystem` runs on that transaction instead, so a whole tick runs inside it.
 */
const onTx = vi.hoisted(() => ({ tx: null as unknown }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, withSystem: <T,>(fn: (tx: Tx) => Promise<T>) => (onTx.tx ? fn(onTx.tx as Tx) : real.withSystem(fn)) };
});

const H = 3_600_000;
/** 13:00 Manila on 2026-12-10, in the 12:00 slot (04:00Z). */
const NOW = new Date("2026-12-10T05:00:00Z");
const SLOT = "2026-12-10T04:00:00.000Z";
const NEXT = new Date("2026-12-10T10:30:00Z"); // 18:30 Manila, the 18:00 slot
const NEXT_SLOT = "2026-12-10T10:00:00.000Z";
const SHOP_C = "900103";
const POS_KINDS = ["pos_check", "pos_diagnose", "pos_backfill", "pos_reconcile", "pos_drain", "attr_rematch", "attr_snapshot", "attr_tag_audit"];

let ids: DemoIds;
let brand: string;

beforeEach(async () => {
  fault.on = false;
  ids = await freshDemo(); // the demo seed runs a tick of its own
  fault.calls = 0;
  brand = ids.brands.masterclass;
});

type JobRow = { kind: string; idempotency_key: string; lane: string; priority: number; brand_id: string | null; payload: Record<string, unknown>; future: boolean };
const posJobs = () => db()<JobRow[]>`
  select kind, idempotency_key, lane, priority, brand_id, payload, run_after > now() as future from jobs
  where kind = any(${POS_KINDS}) order by kind, idempotency_key`;
const kinds = (rows: JobRow[]) => rows.map((r) => r.kind);

describe("Task 7: tick queues the current slot's POS work", () => {
  it("tick enqueues one reconcile per connection per slot", async () => {
    await enableAttribution(brand, ids.users.owner);
    const c = await seedPosConnection(brand, { shopId: SHOP_A, watermarkAt: new Date(NOW.getTime() - H) });
    await tick(NOW);
    await tick(new Date(NOW.getTime() + 30 * 60_000)); // same slot
    let rows = await posJobs();
    expect(kinds(rows)).toEqual(["attr_snapshot", "attr_tag_audit", "pos_reconcile"]);
    expect(rows.map((r) => r.idempotency_key)).toEqual([`attr_snapshot:${brand}:${SLOT}`, `attr_tag_audit:${brand}:${SLOT}`, `pos_reconcile:${c.id}:${SLOT}`]);
    const [snap, audit, rec] = rows;
    expect(snap).toMatchObject({ lane: "internal", priority: 90, brand_id: brand, payload: { brandId: brand } });
    expect(audit).toMatchObject({ lane: "internal", priority: 90, brand_id: brand, payload: { brandId: brand } });
    expect(rec).toMatchObject({ lane: `pos:${c.id}`, brand_id: brand, payload: { connectionId: c.id } });

    await tick(NEXT);
    rows = await posJobs();
    expect(kinds(rows)).toEqual(["attr_snapshot", "attr_snapshot", "attr_tag_audit", "attr_tag_audit", "pos_reconcile", "pos_reconcile"]);
    expect(rows.filter((r) => r.idempotency_key.endsWith(NEXT_SLOT))).toHaveLength(3);
    // nothing is armed for later: every job is due now (R1/R7)
    expect(rows.filter((r) => r.future)).toEqual([]);
  });

  it("tick skips a brand whose switch is off, a paused connection and one that needs attention", async () => {
    const off = ids.brands.shop;
    await seedPosConnection(off, { shopId: SHOP_A, accounts: [] });
    await enableAttribution(brand, ids.users.owner);
    await seedPosConnection(brand, { shopId: SHOP_B, status: "paused" });
    await seedPosConnection(brand, { shopId: SHOP_C, status: "needs_attention" });
    await tick(NOW);
    const rows = await posJobs();
    // no reconcile for any of the three; the brand whose switch is off gets nothing at all
    expect(rows.filter((r) => r.kind.startsWith("pos_"))).toEqual([]);
    expect(rows.filter((r) => r.brand_id === off)).toEqual([]);
    // the enabled brand still gets its own snapshot and tag audit
    expect(kinds(rows)).toEqual(["attr_snapshot", "attr_tag_audit"]);
  });

  it("a failing POS block never fails the tick", async () => {
    await enableAttribution(brand, ids.users.owner);
    await seedPosConnection(brand, { shopId: SHOP_A });
    fault.on = true;
    const warn = vi.spyOn(log, "warn");
    let r: Awaited<ReturnType<typeof tick>>;
    try {
      r = await tick(NOW);
      // one warning, by the error's class only: no message text, no table name
      const lines = warn.mock.calls.filter(([m]) => m.includes("sales attribution"));
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toEqual({ error: "42P01" });
      expect(JSON.stringify(lines)).not.toContain("no_such_table");
      expect(JSON.stringify(lines)).not.toContain("does not exist");
    } finally {
      warn.mockRestore();
    }
    expect(fault.calls).toBe(1); // the POS block ran, and failed
    expect(r.enqueued).toBeGreaterThan(0);
    expect(await posJobs()).toEqual([]);
    // the tick's own work after the block still landed, in the same transaction
    const key = `retention:${Math.floor(NOW.getTime() / (24 * H))}`;
    const [ret] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where idempotency_key = ${key}`;
    expect(ret.n).toBe(1);
  });

  it("enqueuePosWork returns the number of jobs it created", async () => {
    await enableAttribution(brand, ids.users.owner);
    await seedPosConnection(brand, { shopId: SHOP_A });
    await seedPosConnection(brand, { shopId: SHOP_B });
    expect(await sys((tx) => enqueuePosWork(tx, NOW))).toBe(4);
    expect(await sys((tx) => enqueuePosWork(tx, NOW))).toBe(0);
  });

  it("Review Focus 1: without 0019 tick enqueues what it does today", async () => {
    await enableAttribution(brand, ids.users.owner);
    await seedPosConnection(brand, { shopId: SHOP_A });
    // kind and key only: inside one transaction now() is the transaction's start, so run_after is compared elsewhere
    const allJobs = (q: Tx | ReturnType<typeof db>) => q<{ kind: string; idempotency_key: string }[]>`
      select kind, idempotency_key from jobs order by idempotency_key`;
    // today's tick with 0019 installed: the cycle's own jobs, plus this brand's POS work
    await db()`delete from jobs`;
    await tick(NOW);
    const installed = await allJobs(db());
    expect(installed.filter((j) => POS_KINDS.includes(j.kind)).length).toBe(3);
    const today = installed.filter((j) => !POS_KINDS.includes(j.kind));
    expect(today.map((j) => j.kind)).toContain("retention");

    let without: Array<{ kind: string; idempotency_key: string }> = [];
    await without0019(async (tx) => {
      expect(await enqueuePosWork(tx, NOW)).toBe(0);
      await tx`delete from jobs`;
      onTx.tx = tx;
      try {
        await tick(NOW); // the whole tick, inside the rolled-back schema
      } finally {
        onTx.tx = null;
      }
      without = [...(await allJobs(tx))];
    });
    // exactly the cycle's own jobs, and no POS job
    expect(without).toEqual([...today]);
    expect(without.filter((j) => POS_KINDS.includes(j.kind))).toEqual([]);
  });

  it("Review Focus 1: without 0019 recovery enqueues nothing", async () => {
    await without0019(async (tx) => {
      expect(await recoverPosWork(tx, NOW)).toBe(0);
    });
  });
});
