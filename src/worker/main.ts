import { createServer } from "node:http";
import { closeDb, sql } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { createReaper, createRecovery, workerStep } from "./run";
import { beat, HEARTBEAT_MS } from "./heartbeat";

/**
 * Long-running worker (runs on the owner's Mac). Claims jobs, runs ffmpeg and Meta calls, and reaps
 * dead leases: at start-up and then about once a minute, jobs left `running` past their lease (a worker
 * stopped mid-job) are reclaimed; reads are requeued, writes become `blocked` for reconciliation and are
 * never re-sent. It runs no scheduler. The one thing it enqueues is its recovery step (sales attribution): once at start-up
 * and once each time it regains the database after losing it, the current six-hour slot's POS reconcile for enabled shops
 * not read in more than six hours (or never); a one-off on an event, never a timer, and it never stops the loop. A small
 * HTTP server answers health checks on $PORT, on 127.0.0.1 only unless WORKER_HEALTH_HOST says otherwise.
 * Every 30 s it records a heartbeat so the dashboard can show whether this machine is online.
 */
const e = env();
let stopping = false;
let lastLoopAt = Date.now();
let lastBeat = 0;
const startedAt = new Date();
const reapIfDue = createReaper();
const recovery = createRecovery();

async function loop() {
  while (!stopping) {
    try {
      if (Date.now() - lastBeat > HEARTBEAT_MS) {
        lastBeat = Date.now();
        await beat(sql(), { workerId: e.WORKER_ID, environment: e.APP_ENV, startedAt, version: process.env.APP_VERSION ?? null });
      }
      const r = await workerStep(e.WORKER_ID, e.WORKER_CONCURRENCY, reapIfDue, Date.now());
      lastLoopAt = Date.now();
      void recovery.onLoopOk(new Date()).catch(() => 0); // does nothing unless the database was lost; the catch is a last guard
      if (r.ran === 0) await new Promise((res) => setTimeout(res, 2_000));
    } catch (err) {
      recovery.onLoopError(err);
      log.error("worker loop error", { error: err instanceof Error ? err.message : String(err) });
      await new Promise((res) => setTimeout(res, 5_000));
    }
  }
}

const port = Number(process.env.PORT ?? 8080);
const host = process.env.WORKER_HEALTH_HOST ?? "127.0.0.1";
createServer(async (req, res) => {
  if (req.url === "/healthz") {
    try {
      await sql()`select 1`;
      const healthy = Date.now() - lastLoopAt < 5 * 60_000;
      res.writeHead(healthy ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok: healthy, lastLoopAt: new Date(lastLoopAt).toISOString(), version: process.env.APP_VERSION ?? null }));
    } catch {
      res.writeHead(503).end('{"ok":false}');
    }
    return;
  }
  res.writeHead(404).end();
}).listen(port, host, () => log.info("worker started", { host, port, worker: e.WORKER_ID, concurrency: e.WORKER_CONCURRENCY, app_env: e.APP_ENV }));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    stopping = true;
    log.info("worker stopping", { sig });
    // running jobs finish their current step; leases expire and the reaper handles anything cut off
    setTimeout(async () => {
      await closeDb();
      process.exit(0);
    }, 10_000).unref();
  });
}

void recovery.onStart(new Date()).catch(() => 0); // the loop does not wait for it; the catch is a last guard
void loop();
