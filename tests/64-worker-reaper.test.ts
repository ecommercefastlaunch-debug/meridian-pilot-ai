import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { enqueue } from "@/jobs/queue";
import { createReaper, workerStep, REAP_EVERY_MS } from "@/worker/run";

/**
 * U1: the worker itself reclaims jobs whose lease expired (a worker restarted mid-job leaves them `running`).
 * Reads are requeued and run again; writes become `blocked` for reconciliation and are never re-sent.
 * The worker enqueues nothing new: this is not a scheduler.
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
