import { withSystem } from "@/lib/db";
import { log } from "@/lib/log";
import type { AdapterFactory } from "@/domain/executor";
import { runJob } from "@/jobs/handlers";
import { claim, complete, fail, type JobRow } from "@/jobs/queue";

/**
 * Claim and run up to `limit` jobs. Each job runs on its own; a throttled lane only delays jobs
 * in that lane (claim skips suspended lanes), so one brand's limits never stall the others.
 */
export async function runOnce(workerId: string, limit: number, factory?: AdapterFactory, kinds?: string[]): Promise<{ ran: number; results: Array<{ id: string; kind: string; outcome: string }> }> {
  const jobs: JobRow[] = await withSystem((tx) => claim(tx, workerId, limit, kinds));
  const results = await Promise.all(
    jobs.map(async (job) => {
      const started = Date.now();
      try {
        const result = await runJob(job, factory);
        await withSystem((tx) => complete(tx, job.id, result));
        log.info("job succeeded", { kind: job.kind, id: job.id, ms: Date.now() - started });
        return { id: job.id, kind: job.kind, outcome: "succeeded" };
      } catch (err) {
        const outcome = await withSystem((tx) => fail(tx, job, err));
        log.warn("job did not succeed", { kind: job.kind, id: job.id, outcome, error: err instanceof Error ? err.message : String(err) });
        return { id: job.id, kind: job.kind, outcome };
      }
    }),
  );
  return { ran: jobs.length, results };
}

/** Run until the queue has nothing due (tests and the demo script). */
export async function drain(factory?: AdapterFactory, maxRounds = 50, kinds?: string[]): Promise<Array<{ id: string; kind: string; outcome: string }>> {
  const all: Array<{ id: string; kind: string; outcome: string }> = [];
  for (let i = 0; i < maxRounds; i++) {
    const r = await runOnce("drain", 8, factory, kinds);
    all.push(...r.results);
    if (r.ran === 0) break;
  }
  return all;
}
