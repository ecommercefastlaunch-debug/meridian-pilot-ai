import { createServer } from "node:http";
import { closeDb, sql } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { tick } from "@/jobs/scheduler";
import { runOnce } from "./run";
import { beat, HEARTBEAT_MS } from "./heartbeat";

/**
 * Long-running worker (Railway). Claims jobs, runs ffmpeg and Meta calls, and reaps dead leases.
 * Set WORKER_RUN_TICK=1 to also run the scheduler every minute (useful when the Vercel cron is not
 * available, e.g. on the Hobby plan). A small HTTP server answers health checks on $PORT, on
 * 127.0.0.1 only unless WORKER_HEALTH_HOST says otherwise (the container image sets 0.0.0.0).
 * Every 30 s it records a heartbeat so the dashboard can show whether this machine is online.
 */
const e = env();
let stopping = false;
let lastTick = 0;
let lastLoopAt = Date.now();
let lastBeat = 0;
const startedAt = new Date();

async function loop() {
  while (!stopping) {
    try {
      if (process.env.WORKER_RUN_TICK === "1" && Date.now() - lastTick > 60_000) {
        lastTick = Date.now();
        const t = await tick();
        if (t.enqueued || t.reaped) log.info("tick", t);
      }
      if (Date.now() - lastBeat > HEARTBEAT_MS) {
        lastBeat = Date.now();
        await beat(sql(), { workerId: e.WORKER_ID, environment: e.APP_ENV, startedAt, version: process.env.APP_VERSION ?? null });
      }
      const r = await runOnce(e.WORKER_ID, e.WORKER_CONCURRENCY);
      lastLoopAt = Date.now();
      if (r.ran === 0) await new Promise((res) => setTimeout(res, 2_000));
    } catch (err) {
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
      res.writeHead(healthy ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok: healthy, lastLoopAt: new Date(lastLoopAt).toISOString() }));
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

void loop();
