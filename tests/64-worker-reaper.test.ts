import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { SHOP_A, SHOP_B, enableAttribution, seedPosConnection } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import type { Db } from "@/lib/db";
import { log } from "@/lib/log";
import { enqueue } from "@/jobs/queue";
import { reconcileSlot } from "@/pos/keys";
import { recoverPosWork } from "@/pos/schedule";
import { createReaper, createRecovery, isDbConnectionError, workerStep, REAP_EVERY_MS } from "@/worker/run";

/**
 * U1: the worker itself reclaims jobs whose lease expired (a worker restarted mid-job leaves them `running`).
 * Reads are requeued and run again; writes become `blocked` for reconciliation and are never re-sent.
 * The reaper enqueues nothing new: this is not a scheduler. The only thing the worker ever queues is its recovery step (once
 * at start, once each time it regains the database): the current slot's `pos_reconcile` for enabled shops not read in
 * more than six hours (sales attribution plan, Task 7, R1/R7).
 */
let ids: DemoIds;

beforeAll(async () => {
  ids = await freshDemo();
});

beforeEach(async () => {
  await db()`delete from jobs`;
});

/** A job a dead worker claimed: `running`, lease in the past (or the future). */
async function leftRunning(key: string, opts: { isWrite: boolean; kind: string; payload: Record<string, unknown>; lane: string; leaseEndsIn: string }) {
  await sys((tx) => enqueue(tx, { kind: opts.kind, lane: opts.lane, brandId: ids.brands.masterclass, isWrite: opts.isWrite, payload: opts.payload, idempotencyKey: key }));
  await db()`update jobs set status = 'running', locked_by = 'dead-worker', attempts = 1, started_at = now() - interval '2 days',
    locked_until = now() + ${opts.leaseEndsIn}::interval where idempotency_key = ${key}`;
}
const job = async (key: string) =>
  (await db()<{ status: string; error_class: string | null; attempts: number; locked_by: string | null }[]>`select status, error_class, attempts, locked_by from jobs where idempotency_key = ${key}`)[0];
const jobCount = async () => Number((await db()<{ n: bigint }[]>`select count(*)::bigint as n from jobs`)[0].n);
const metaCalls = async () => Number((await db()<{ n: bigint }[]>`select count(*)::bigint as n from meta_calls`)[0].n);
const read = { kind: "sync_structure", lane: "meta:act_demo_ph", isWrite: false } as const;

describe("U1: the worker reclaims expired leases", () => {
  it("a read job left running with an expired lease is requeued and run by the worker's loop, with no scheduler call", async () => {
    const payload = { brandId: ids.brands.masterclass, adAccountId: "act_demo_ph" };
    await leftRunning("reap-read", { ...read, payload, leaseEndsIn: "-2 days" });
    const reapIfDue = createReaper();
    const r = await workerStep("w-test", 4, reapIfDue, Date.now());
    expect(r.reaped).toBe(1);
    expect(r.results).toEqual([expect.objectContaining({ kind: "sync_structure", outcome: "succeeded" })]);
    expect(await job("reap-read")).toMatchObject({ status: "succeeded", attempts: 2, locked_by: null });
    // nothing new was enqueued: the worker is not a scheduler
    expect(await jobCount()).toBe(1);
  });

  it("a write job in the same state becomes blocked, is not run, and nothing is sent to the simulated Meta", async () => {
    await leftRunning("reap-write", { kind: "execute_proposal", lane: "meta:act_demo_ph", isWrite: true, payload: { proposalId: "00000000-0000-0000-0000-000000000000" }, leaseEndsIn: "-2 days" });
    const before = await metaCalls();
    const r = await workerStep("w-test", 4, createReaper(), Date.now());
    expect(r.reaped).toBe(1);
    expect(r.ran).toBe(0);
    expect(await job("reap-write")).toMatchObject({ status: "blocked", error_class: "ambiguous", attempts: 1, locked_by: null });
    expect(await metaCalls()).toBe(before);
    // a later pass does not pick it up either: blocked is for reconciliation, never re-sent
    const again = await workerStep("w-test", 4, createReaper(), Date.now());
    expect(again.ran).toBe(0);
    expect((await job("reap-write")).status).toBe("blocked");
    expect(await metaCalls()).toBe(before);
    expect(await jobCount()).toBe(1);
  });

  it("a job whose lease has not expired is untouched", async () => {
    const payload = { brandId: ids.brands.masterclass, adAccountId: "act_demo_ph" };
    await leftRunning("live-read", { ...read, payload, leaseEndsIn: "10 minutes" });
    await leftRunning("live-write", { kind: "execute_proposal", lane: "meta:act_demo_ph", isWrite: true, payload: { proposalId: "00000000-0000-0000-0000-000000000000" }, leaseEndsIn: "10 minutes" });
    const r = await workerStep("w-test", 4, createReaper(), Date.now());
    expect(r.reaped).toBe(0);
    expect(r.ran).toBe(0);
    expect(await job("live-read")).toMatchObject({ status: "running", attempts: 1, locked_by: "dead-worker" });
    expect(await job("live-write")).toMatchObject({ status: "running", attempts: 1, locked_by: "dead-worker" });
  });

  it("reaps at start-up, then about once a minute, not on every pass", async () => {
    const reapIfDue = createReaper();
    const t0 = 1_000_000;
    const payload = { brandId: ids.brands.masterclass, adAccountId: "act_demo_ph" };
    expect(await reapIfDue(t0)).toBe(0); // start-up pass reaps (nothing to reap yet)
    await leftRunning("later-read", { ...read, payload, leaseEndsIn: "-1 minute" });
    expect(await reapIfDue(t0 + 2_000)).toBe(0); // the next pass, two seconds later: not yet
    expect((await job("later-read")).status).toBe("running");
    expect(await reapIfDue(t0 + REAP_EVERY_MS)).toBe(1); // a minute later
    expect(await job("later-read")).toMatchObject({ status: "queued", error_class: "lease_expired" });
    expect(REAP_EVERY_MS).toBe(60_000);
  });
});

describe("Task 7: worker recovery queues only the current slot's pos_reconcile", () => {
  const H = 3_600_000;
  let enabled7h: string;
  let enabledNever: string;

  beforeAll(async () => {
    // after the reaper tests: these shops stay for the rest of the file; each test starts with no jobs
    const brand = ids.brands.masterclass;
    await enableAttribution(brand, ids.users.owner);
    const now = Date.now();
    enabled7h = (await seedPosConnection(brand, { shopId: SHOP_A, watermarkAt: new Date(now - 7 * H) })).id;
    await seedPosConnection(brand, { shopId: SHOP_B, watermarkAt: new Date(now - 2 * H) });
    await seedPosConnection(ids.brands.shop, { shopId: "900103", accounts: [], watermarkAt: new Date(now - 7 * H) }); // switch off
    await seedPosConnection(brand, { shopId: "900104", status: "needs_attention", watermarkAt: new Date(now - 7 * H) });
    // enabled and active, never reconciled (no watermark): pos_reconcile resumes its backfill
    enabledNever = (await seedPosConnection(brand, { shopId: "900105" })).id;
  });

  const counting = () => {
    const calls = { n: 0 };
    const recover = async (tx: Db, now: Date) => {
      calls.n += 1;
      return recoverPosWork(tx, now);
    };
    return { calls, recover };
  };
  const jobs = () => db()<{ kind: string; idempotency_key: string; future: boolean }[]>`select kind, idempotency_key, run_after > now() as future from jobs order by idempotency_key`;

  it("recovery enqueues only pos_reconcile, for enabled connections whose watermark is more than six hours old or was never set", async () => {
    const now = new Date();
    const slot = reconcileSlot(now).toISOString();
    expect(await sys((tx) => recoverPosWork(tx, now))).toBe(2);
    expect(await jobs()).toEqual(
      [enabled7h, enabledNever].map((id) => ({ kind: "pos_reconcile", idempotency_key: `pos_reconcile:${id}:${slot}`, future: false }))
        .sort((a, b) => a.idempotency_key.localeCompare(b.idempotency_key)),
    );
    // a second pass in the same slot adds nothing
    expect(await sys((tx) => recoverPosWork(tx, now))).toBe(0);
    expect(await jobCount()).toBe(2);
  });

  it("once at start, once per database reconnect", async () => {
    const now = new Date();
    const { calls, recover } = counting();
    const r = createRecovery(recover);
    expect(await r.onStart(now)).toBe(2);
    expect(calls.n).toBe(1);
    expect(await jobCount()).toBe(2);
    expect(await r.onLoopOk(now)).toBe(0); // nothing was lost
    r.onLoopError(new Error("boom")); // not a lost database
    expect(await r.onLoopOk(now)).toBe(0);
    expect(calls.n).toBe(1);
    r.onLoopError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }));
    expect(await r.onLoopOk(now)).toBe(0); // recovers; the slot key already exists
    expect(calls.n).toBe(2);
    expect(await jobCount()).toBe(2);
    expect(await r.onLoopOk(now)).toBe(0); // not again
    expect(calls.n).toBe(2);
    expect((await jobs()).map((j) => j.kind)).toEqual(["pos_reconcile", "pos_reconcile"]);

    // the default recovery is recoverPosWork itself
    await db()`delete from jobs`;
    expect(await createRecovery().onStart(now)).toBe(2);
    expect((await jobs()).map((j) => j.kind)).toEqual(["pos_reconcile", "pos_reconcile"]);
  });

  it("a failing recovery never stops the worker", async () => {
    const warn = vi.spyOn(log, "warn");
    try {
      const calls = { n: 0 };
      const r = createRecovery(async () => {
        calls.n += 1;
        throw new Error('relation "pos_connections" does not exist');
      });
      const now = new Date();
      await expect(r.onStart(now)).resolves.toBe(0);
      // the worker's loop still runs a queued job
      await sys((tx) => enqueue(tx, { ...read, brandId: ids.brands.masterclass, payload: { brandId: ids.brands.masterclass, adAccountId: "act_demo_ph" }, idempotencyKey: "after-failed-recovery" }));
      const step = await workerStep("w-test", 4, createReaper(), Date.now());
      expect(step.results).toEqual([expect.objectContaining({ kind: "sync_structure", outcome: "succeeded" })]);
      const lines = warn.mock.calls.filter(([m]) => m.includes("recovery skipped"));
      expect(lines).toHaveLength(1);
      expect(JSON.stringify(lines)).not.toContain("does not exist");
      expect(lines[0][1]).toEqual({ error: "Error" });
      // a failed start counts as a loss: the next good pass tries once more, and still resolves 0
      await expect(r.onLoopOk(new Date())).resolves.toBe(0);
      expect(calls.n).toBe(2);
      await expect(r.onLoopOk(new Date())).resolves.toBe(0);
      expect(calls.n).toBe(2);
      expect(await jobCount()).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a recovery that fails because the database is gone tries again at the next good pass", async () => {
    const calls = { n: 0 };
    const r = createRecovery(async () => {
      calls.n += 1;
      if (calls.n === 1) throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
      return 0;
    });
    r.onLoopError(Object.assign(new Error("x"), { code: "CONNECTION_CLOSED" }));
    await expect(r.onLoopOk(new Date())).resolves.toBe(0);
    await expect(r.onLoopOk(new Date())).resolves.toBe(0);
    expect(calls.n).toBe(2);
    await expect(r.onLoopOk(new Date())).resolves.toBe(0);
    expect(calls.n).toBe(2);
  });

  it("recovery is single-flight: two overlapping calls run it once", async () => {
    const calls = { n: 0 };
    let release!: (n: number) => void;
    const r = createRecovery(() => {
      calls.n += 1;
      return new Promise<number>((res) => { release = res; });
    });
    const now = new Date();
    const a = r.onStart(now); // still running
    r.onLoopError(Object.assign(new Error("x"), { code: "ECONNRESET" }));
    const b = r.onLoopOk(now); // overlaps the start: joins it, does not run a second recovery
    await new Promise((res) => setTimeout(res, 20));
    expect(calls.n).toBe(1);
    release(3);
    expect(await a).toBe(3);
    expect(await b).toBe(3);
    // the loss was handled by the joined run: nothing more later
    expect(await r.onLoopOk(now)).toBe(0);
    expect(calls.n).toBe(1);
    // once it has finished, a new loss runs it again
    r.onLoopError(Object.assign(new Error("x"), { code: "ECONNRESET" }));
    const c = r.onLoopOk(now);
    await new Promise((res) => setTimeout(res, 20));
    expect(calls.n).toBe(2);
    release(0);
    expect(await c).toBe(0);
  });

  it("the worker's two unawaited recovery calls each end in a catch, so nothing can become an unhandled rejection", async () => {
    const main = await readFile(path.resolve(import.meta.dirname, "..", "src", "worker", "main.ts"), "utf8");
    const calls = main.split("\n").filter((l) => /recovery\.on(Start|LoopOk)\(/.test(l));
    expect(calls).toHaveLength(2);
    for (const l of calls) expect(l).toMatch(/^\s*void recovery\.on(Start|LoopOk)\(new Date\(\)\)\.catch\(\(\) => 0\);/);
  });

  it("isDbConnectionError knows the connection codes and SQLSTATE class 08, and nothing else", () => {
    const e = (code: unknown) => Object.assign(new Error("m"), { code });
    // the Mac losing Wi-Fi or waking from sleep, a dropped socket, a Postgres shutdown or restart, a connection exception
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CONNECTION_ENDED", "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
      "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "ECONNABORTED", "57P01", "57P02", "57P03", "08000", "08006", "08001", "08003", "08004"]) {
      expect(isDbConnectionError(e(code))).toBe(true);
    }
    for (const v of [e("42P01"), e("23505"), e(8006), new Error("ECONNREFUSED"), null, undefined, "ECONNREFUSED", { code: "0800" }]) {
      expect(isDbConnectionError(v)).toBe(false);
    }
  });
});
