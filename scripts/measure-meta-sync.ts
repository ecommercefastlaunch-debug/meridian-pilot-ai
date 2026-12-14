/**
 * Counts what one ad account's Insights sync costs, on a simulated Meta and an isolated Postgres database. Nothing here
 * reaches Meta: the Graph adapter gets a fake fetch, and the waits between report polls are recorded, not waited.
 *
 *   DATABASE_URL=postgres://localhost:5432/<an isolated database ending in _test> npx tsx scripts/measure-meta-sync.ts
 *
 * The database is reset. Every figure printed is SIMULATED: each report finishes at its first poll and returns one empty
 * page, as in the engineering review's fixture. Real accounts need more polls and pages; production latency needs live
 * measurements. The script uses only functions that exist before and after the Meta sync change, so the same file can be
 * run on an older checkout to compare.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const url = process.env.DATABASE_URL ?? "";
if (!/_test(\?|$)/.test(url)) throw new Error("DATABASE_URL must point at an isolated database whose name ends in _test");
Object.assign(process.env, {
  APP_ENV: "demo", LOG_SILENT: "1", AGENT_PROVIDER: "deterministic", TRANSCRIBE_PROVIDER: "deterministic", STORAGE_DRIVER: "local",
  STORAGE_LOCAL_DIR: mkdtempSync(path.join(tmpdir(), "mab-measure-")), SESSION_SECRET: "measure-session-secret-0123456789abcdef",
  CUSTOMER_HASH_SALT: "measure", TOKEN_ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 7).toString("base64")}`, META_LIVE_ADAPTER: "forbidden",
});

// The waits between report polls (4 s and up) are recorded and skipped; every other timer runs as usual.
let waitedMs = 0;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
  if (typeof ms === "number" && ms >= 4_000 && ms <= 12_000) {
    waitedMs += ms;
    return realSetTimeout(fn, 0, ...args);
  }
  return realSetTimeout(fn, ms, ...args);
}) as typeof setTimeout;

interface Counts { requests: number; submitted: number; polls: number; reportPages: number; plainDaily: number; reach: number; byLevelDays: Record<string, string[]> }
const fresh = (): Counts => ({ requests: 0, submitted: 0, polls: 0, reportPages: 0, plainDaily: 0, reach: 0, byLevelDays: {} });
let counts = fresh();
const runs = new Map<string, URLSearchParams>();

function days(since: string, until: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${since}T00:00:00Z`); d.toISOString().slice(0, 10) <= until; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}
function noteDaily(p: URLSearchParams) {
  const range = JSON.parse(p.get("time_range") ?? "{}") as { since?: string; until?: string };
  if (!range.since || !range.until) return;
  (counts.byLevelDays[p.get("level") ?? "?"] ??= []).push(...days(range.since, range.until));
}

/** A Graph server where every report is ready at the first poll and every result is one empty page. */
const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const pathOnly = u.pathname.replace(/^\/v[\d.]+\//, "");
  counts.requests += 1;
  if (init?.method === "POST") {
    const body = new URLSearchParams(String(init.body));
    counts.submitted += 1;
    noteDaily(body);
    const id = String(900_000 + counts.requests + runs.size);
    runs.set(id, body);
    return new Response(JSON.stringify({ report_run_id: id }));
  }
  if (/^\d+$/.test(pathOnly)) { counts.polls += 1; return new Response(JSON.stringify({ async_status: "Job Completed", async_percent_completion: 100 })); }
  if (/^\d+\/insights$/.test(pathOnly)) { counts.reportPages += 1; return new Response(JSON.stringify({ data: [] })); }
  if (u.searchParams.get("time_increment")) { counts.plainDaily += 1; noteDaily(u.searchParams); } else counts.reach += 1;
  return new Response(JSON.stringify({ data: [] }));
}) as typeof fetch;

async function main() {
  execFileSync("npx", ["tsx", path.resolve(import.meta.dirname, "migrate.ts"), "--reset"], { env: { ...process.env, DATABASE_URL: url }, stdio: "ignore" });
  const { seedDemo } = await import("@/demo/seed");
  const { sql, withSystem, closeDb } = await import("@/lib/db");
  const { appNow } = await import("@/lib/clock");
  const { GraphAdapter } = await import("@/meta/graph-adapter");
  const { accountLocalDate } = await import("@/domain/executor");
  const sync = await import("@/domain/sync");
  const { libraryHistoryChunk } = await import("@/library/sync");
  const { drain } = await import("@/worker/run");

  const ids = await seedDemo();
  const brand = ids.brands.masterclass;
  const ACCT = "act_demo_ph";
  const db = sql();
  const factory = (async () => new GraphAdapter("TOKEN", undefined, fakeFetch)) as never;
  const today = accountLocalDate("Asia/Manila", await withSystem((tx) => appNow(tx)));
  const back = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const [cov] = await db<{ t: string | null }[]>`select to_regclass('insights_coverage')::text as t`;
  const hasCoverage = cov.t !== null;

  /** The account as if never imported. */
  const forget = async () => {
    for (const t of ["insights_daily", "insights_window", ...(hasCoverage ? ["insights_coverage", "insights_report_runs", "insights_report_stats"] : [])]) await db.unsafe(`delete from ${t} where ad_account_meta_id = '${ACCT}'`);
    await db`delete from sync_state where ad_account_meta_id = ${ACCT} and kind not in ('structure')`;
    await db`delete from jobs where kind in ('insights_history', 'library_history', 'sync_insights')`;
    await db`delete from meta_calls`;
    await db`delete from lane_state`;
  };
  /** History complete back to `sinceDaysAgo`, last refreshed now (what an account looks like on an ordinary day). */
  const settled = async (sinceDaysAgo: number) => {
    await forget();
    const since = back(sinceDaysAgo);
    await db`insert into sync_state (brand_id, ad_account_meta_id, kind, last_attempt_at, last_success_at, cursor)
      values (${brand}, ${ACCT}, 'insights', now(), now(), ${db.json({ historySince: since })})`;
    if (hasCoverage) {
      await db`insert into insights_coverage (brand_id, ad_account_meta_id, level, report, date, status, requested_at, row_count)
        select ${brand}, ${ACCT}, l, 'daily|full|-|impression|unified|PHP', g::date, 'complete', now() - interval '1 hour', 0
        from generate_series(${since}::date, ${today}::date, interval '1 day') g, unnest(array['account','campaign','adset','ad']) l`;
    }
  };
  const measure = async (name: string, fn: () => Promise<unknown>) => {
    counts = fresh();
    waitedMs = 0;
    await fn();
    const dup = Object.fromEntries(Object.entries(counts.byLevelDays).map(([l, d]) => [l, d.length - new Set(d).size]));
    const { byLevelDays, ...rest } = counts;
    return { scenario: name, ...rest, pollingDelaySeconds: waitedMs / 1000, daysAskedTwice: dup, adLevelDaysAsked: (byLevelDays.ad ?? []).length };
  };
  const out: unknown[] = [];

  await settled(179);
  if (hasCoverage) await sync.syncInsights(brand, ACCT, {}, factory); // one refresh so the size of each report has been observed
  out.push(await measure("Regular refresh after history is complete", () => sync.syncInsights(brand, ACCT, {}, factory)));

  await settled(179);
  out.push(await measure("Regular refresh, first one after deploy (report sizes not yet observed)", () => sync.syncInsights(brand, ACCT, {}, factory)));

  await settled(37);
  if (hasCoverage) await sync.syncInsights(brand, ACCT, {}, factory); // report sizes observed; this also queues the history job
  out.push(await measure("Regular refresh while one older batch is still missing (the refresh itself)", () => sync.syncInsights(brand, ACCT, {}, factory)));
  if (hasCoverage) out.push(await measure("...and that older batch, read by the low-priority history job", () => drain(factory, 1, ["insights_history"])));

  await forget();
  out.push(await measure("One separate Creative Library history batch (nothing stored yet)", () => libraryHistoryChunk(brand, ACCT, "measure", factory)));

  await forget();
  out.push(await measure("First import: dashboard, then the library's first window", async () => {
    await sync.syncInsights(brand, ACCT, {}, factory);
    await libraryHistoryChunk(brand, ACCT, "measure-2", factory);
  }));

  console.log(JSON.stringify({ simulated: true, today, coverageRecord: hasCoverage, results: out }, null, 2));
  await closeDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
