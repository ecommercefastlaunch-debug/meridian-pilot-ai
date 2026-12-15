import { withSystem, type Db, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { enqueue, NonRetryableError, type JobRow } from "@/jobs/queue";
import { historyFrom } from "@/domain/sync";
import { attributionOn } from "@/attribution/settings";
import { applyOrderSnapshot, dirtyBatch, loadConnectionCtx, markApplied, markDirty, markRemoved, type ConnectionCtx } from "./ledger";
import { keyStamp, loadConnection, posAdapterFor, posSettled, type PosConnection, type PosStatusCode } from "./connect";
import { enqueueDrain, enqueuePosJob, enqueueRematchSet, posLane, reconcileSlot, type ConnRef } from "./keys";
import { normalizeOrder, parsePosTime, PANCAKE_FIELDS_V1 as F } from "./pancake/normalize";
import { PosApiError, type PosAdapter, type RawOrder } from "./types";

/**
 * Ingestion over time (sales attribution plan, Task 6; design 7.5 and 7.6 under rulings R1, R6 and R7): the one-time history
 * backfill, the incremental reconciliation from the shop's watermark, and the drain that re-reads orders marked dirty. All
 * three read Pancake only through the provider contract (`posAdapterFor`, inside a job) and write orders only through the
 * ledger (`applyOrderSnapshot`). Every page's orders and its cursor commit in one transaction, so a crash resumes at that page.
 *
 * What may enqueue what (R1/R7). A run reports `more: true` only when it stopped for its own time or page budget with work it
 * had not attempted; the job handler then queues its immediate continuation (`<key>:+`, due now). A window left pending for
 * any other reason (page drift, a failure, a deferral, a contract stop) waits for the next trigger. Nothing here passes
 * `runAfter`.
 *
 * Contract (ruling T5-R1). An order is never applied on an unproven contract: when the connect check saw an empty shop
 * (`listDetailAgree`/`idField` unset), the first page that carries orders runs the same proof as the check (ids unique on
 * the page, the detail path returns the same order for the first id) before anything on it is applied; a failed proof stops
 * the feed at needs_attention / contract_violation. The drain, which has no list page to prove with, waits until a backfill
 * or reconcile has proven it.
 */
export const PAGE_SIZE = 100, OVERLAP_MS = 15 * 60_000, WINDOW_MS = 24 * 3_600_000, JOB_BUDGET_MS = 10 * 60_000, MAX_DRIFT_RESTARTS = 3;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MANILA_OFFSET = 8 * HOUR;
const BACKFILL_SPAN_MS = 30 * DAY;
const MAX_HISTORY_MS = 180 * DAY;
const NO_HISTORY_MS = 30 * DAY;
const DRAIN_LIMIT = 100;
const UNRESOLVED_LIMIT = 200;
/** Sale orders with no current decision queued again per run (final review I6). */
const UNDECIDED_LIMIT = 500;
/** How long after placing an order whose ad is not in the mirror is re-matched (final review M2). */
const NOT_IN_MIRROR_RETRY_MS = 30 * 86_400_000;
const UNRESOLVED_AGE_MS = 14 * DAY;
const REREAD_AFTER_MS = DAY;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Job priorities as `src/pos/keys.ts` gives them, for a continuation of the same job. */
const PRIORITY: Record<string, number> = { pos_backfill: 60, pos_reconcile: 60, pos_drain: 40 };

let testLimits: { budgetMs?: number; pageSize?: number } | null = null;
/** Tests set the budget and page size a job handler runs with (a run called directly takes them as options). Never in production. */
export function setSyncLimitsForTests(l: { budgetMs?: number; pageSize?: number } | null): void {
  if (l && env().APP_ENV === "production") throw new Error("Sync limits cannot be changed in production");
  testLimits = l;
}

const idText = (v: unknown) => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);
const proven = (c: PosConnection["contract"]) => c.listDetailAgree === true && c.idField === "id";
const refOf = (c: { id: string; brandId: string; tenantId: string }): ConnRef => ({ id: c.id, brandId: c.brandId, tenantId: c.tenantId });
/** 00:00 in Manila of the day that contains `t` (Manila has no daylight saving). */
const manilaMidnight = (t: number) => Math.floor((t + MANILA_OFFSET) / DAY) * DAY - MANILA_OFFSET;

/**
 * How far back the history import reads (R6): the later of 180 days before the cutoff and the first day Ads Pilot holds Meta
 * spend for every ad account mapped to the shop (`historyFrom`, a Manila date read as that day's Manila midnight). Without
 * spend history, 30 days. Never after the cutoff.
 */
export async function backfillBound(tx: Db, brandId: string, connectionId: string, cutoff: Date): Promise<Date> {
  const accounts = (await tx<{ a: string }[]>`select ad_account_meta_id as a from pos_shop_accounts where connection_id = ${connectionId} and brand_id = ${brandId}`).map((r) => r.a);
  const from = await historyFrom(tx, brandId, accounts);
  const start = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? Date.parse(`${from}T00:00:00+08:00`) : NaN;
  if (Number.isNaN(start)) return new Date(cutoff.getTime() - NO_HISTORY_MS);
  return new Date(Math.min(cutoff.getTime(), Math.max(cutoff.getTime() - MAX_HISTORY_MS, start)));
}

type Interval = { id: string; range_start: Date; range_end: Date; state: string; next_page: number; total_entries: number | null };
type Basis = "inserted_at" | "updated_at";
type WindowEnd = "done" | "budget" | "drift" | "contract" | "busy";

/** One run's reading state: the adapter, the ledger's view of the connection, the budget and how many pages it read. */
interface Reader {
  adapter: PosAdapter;
  conn: PosConnection;
  ctx: ConnectionCtx;
  now: Date;
  started: number;
  budgetMs: number;
  pageSize: number;
  pages: number;
  proven: boolean;
  /** `keyStamp` of the key this run reads with (exact UTC text, compared as `::text::timestamptz`). */
  keyText: string | null;
}

const overBudget = (r: Reader) => r.pages > 0 && Date.now() - r.started >= r.budgetMs;

async function openReader(connectionId: string, now: Date, o: { budgetMs?: number; pageSize?: number }): Promise<Reader> {
  const started = Date.now();
  const { adapter, conn, keyStamp: keyText } = await posAdapterFor(connectionId);
  const ctx = await withSystem((tx) => loadConnectionCtx(tx, connectionId));
  if (!ctx) throw new NonRetryableError("That Pancake connection does not exist.");
  return {
    adapter, conn, ctx, now, started, pages: 0, proven: proven(conn.contract), keyText,
    budgetMs: Math.max(0, o.budgetMs ?? testLimits?.budgetMs ?? JOB_BUDGET_MS),
    pageSize: Math.max(1, Math.min(PAGE_SIZE, o.pageSize ?? testLimits?.pageSize ?? PAGE_SIZE)),
  };
}

/**
 * Stops the feed: the connection becomes needs_attention with our own code. Only a connection that is not disconnected or
 * paused, and whose key is still the one this run read with, is changed: a late answer never speaks for a newer key.
 */
async function stopFeed(connectionId: string, keyText: string | null, code: PosStatusCode): Promise<void> {
  await withSystem((tx) => tx`update pos_connections set status = 'needs_attention', status_code = ${code}
    where id = ${connectionId} and status not in ('disconnected', 'paused') and key_saved_at is not distinct from ${keyText}::text::timestamptz`);
}

const setIntervalState = (id: string, state: string, errorCode: string | null, extra: { nextPage?: number; resetTotal?: boolean } = {}) =>
  withSystem((tx) => tx`update pos_sync_intervals set state = ${state}, error_code = ${errorCode},
      next_page = coalesce(${extra.nextPage ?? null}::int, next_page),
      total_entries = case when ${extra.resetTotal === true} then null else total_entries end
    where id = ${id}`);

/**
 * The connect check's proof, on the first page that carries orders: every id present and unique on the page, the detail
 * path returns the same order for the first one, and it is this shop's. Proven: the contract records it (only while the
 * key is the one read with). Not proven: the feed stops and nothing on the page is applied.
 */
async function prove(r: Reader, orders: RawOrder[]): Promise<boolean> {
  const ids = orders.map((o) => idText(o[F.id]));
  let ok = ids.every((x) => x !== null) && new Set(ids).size === ids.length;
  if (ok) {
    const detail = await r.adapter.getOrder(ids[0]!);
    ok = detail !== null && idText(detail[F.id]) === ids[0] && !("refused" in normalizeOrder(detail, r.ctx));
  }
  if (!ok) {
    await stopFeed(r.conn.id, r.keyText, "contract_violation");
    return false;
  }
  await withSystem((tx) => tx`update pos_connections set contract = contract || ${tx.json({ listDetailAgree: true, idField: "id" } as never)}
    where id = ${r.conn.id} and status not in ('disconnected', 'paused') and key_saved_at is not distinct from ${r.keyText}::text::timestamptz`);
  r.proven = true;
  return true;
}

/** Whether every order on a page lies inside the window it was asked for, give or take the overlap. A missing time cannot be checked: fail closed. */
function insideWindow(orders: RawOrder[], basis: Basis, iv: Interval): boolean {
  const from = iv.range_start.getTime() - OVERLAP_MS, to = iv.range_end.getTime() + OVERLAP_MS;
  return orders.every((o) => {
    const t = parsePosTime(o[basis === "updated_at" ? F.updated : F.placed])?.getTime();
    return t !== undefined && t >= from && t <= to;
  });
}

/**
 * Reads one interval from its persisted page to its last page. Each page is checked against the window and (once) the
 * contract, then its orders (in id order, so two page transactions take their order locks in the same order) and the
 * interval's cursor commit in one transaction; on the last page `onDone` runs in that same transaction. A changed total
 * between pages restarts the interval from page 1, at most MAX_DRIFT_RESTARTS times, then leaves it pending. A failure
 * leaves it pending at the page that failed, and is rethrown.
 *
 * The interval is claimed first (state 'running', `started_at` the database's time): an interval another job is reading is
 * `busy` and not read twice; a claim older than the job lease (15 minutes) belongs to a run that died and is taken over.
 */
async function readInterval(r: Reader, iv: Interval, basis: Basis, onDone?: (tx: Tx) => Promise<void>): Promise<{ end: WindowEnd; orders: number }> {
  const [claimed] = await withSystem((tx) => tx<{ next_page: number; total_entries: number | null }[]>`
    update pos_sync_intervals set state = 'running', attempts = attempts + 1, error_code = null, started_at = now()
    where id = ${iv.id} and state <> 'done' and (state <> 'running' or started_at is null or started_at < now() - interval '15 minutes')
    returning next_page, total_entries`);
  if (!claimed) return { end: "busy", orders: 0 };
  let page = Math.max(1, claimed.next_page);
  let total = page > 1 ? claimed.total_entries : null;
  let restarts = 0;
  let applied = 0;
  try {
    for (;;) {
      if (overBudget(r)) {
        await setIntervalState(iv.id, "pending", null);
        return { end: "budget", orders: applied };
      }
      const res = await r.adapter.listOrders({ basis, from: iv.range_start, to: iv.range_end, page, pageSize: r.pageSize, newestFirst: basis === "inserted_at" });
      r.pages++;
      // an empty page before the last one says the pages moved under us as surely as a changed count does
      const hollow = res.orders.length === 0 && page < res.totalPages;
      if ((total !== null && res.totalEntries !== total) || hollow) {
        if (restarts >= MAX_DRIFT_RESTARTS) {
          await setIntervalState(iv.id, "pending", "page_drift", { nextPage: 1, resetTotal: true });
          return { end: "drift", orders: applied };
        }
        // an order moved in or out while paging: another may have been skipped, so the window is read again from page 1
        restarts++;
        total = res.totalEntries;
        page = 1;
        await setIntervalState(iv.id, "running", null, { nextPage: 1, resetTotal: true });
        continue;
      }
      total = res.totalEntries;
      if (res.orders.length > 0 && !insideWindow(res.orders, basis, iv)) {
        await setIntervalState(iv.id, "contract_violation", "outside_window");
        await stopFeed(r.conn.id, r.keyText, "contract_violation");
        return { end: "contract", orders: applied };
      }
      if (res.orders.length > 0 && !r.proven && !(await prove(r, res.orders))) {
        await setIntervalState(iv.id, "pending", "ids_not_proven");
        return { end: "contract", orders: applied };
      }
      const last = res.orders.length === 0 || page >= res.totalPages;
      const key = (o: RawOrder) => idText(o[F.id]) ?? "";
      const sorted = [...res.orders].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      applied += await withSystem(async (tx) => {
        let n = 0;
        for (const raw of sorted) if ((await applyOrderSnapshot(tx, r.ctx, raw, "list", r.now)).outcome !== "refused") n++;
        await tx`update pos_sync_intervals set next_page = ${page + 1}, total_pages = ${res.totalPages}, total_entries = ${res.totalEntries},
            orders_applied = orders_applied + ${n}, state = ${last ? "done" : "running"}, finished_at = ${last ? r.now : null}
          where id = ${iv.id}`;
        if (last && onDone) await onDone(tx);
        return n;
      });
      if (last) return { end: "done", orders: applied };
      page++;
    }
  } catch (err) {
    await setIntervalState(iv.id, "pending", err instanceof PosApiError ? `pancake_${err.kind}` : "error").catch(() => {});
    throw err;
  }
}

/** Whether the run may read: the switch is on and the connection is active. Null when it may; else the skip reason. */
async function gate(tx: Db, connectionId: string): Promise<{ conn: PosConnection | null; skipped: "off" | "not active" | null }> {
  const conn = await loadConnection(tx, connectionId);
  if (!conn || !(await attributionOn(tx, conn.brandId))) return { conn, skipped: "off" };
  if (conn.status !== "active") return { conn, skipped: "not active" };
  return { conn, skipped: null };
}

/**
 * The history import (design 7.5 step 3): 30-day intervals by `inserted_at`, newest first, from the cutoff back to
 * `backfillBound`, removed orders included. One interval row each; a finished interval is never fetched again. Stops after
 * the budget with `more` when intervals or pages are left.
 */
export async function runBackfill(connectionId: string, now: Date, o: { budgetMs?: number; pageSize?: number } = {}): Promise<{ intervals: number; orders: number; more: boolean; skipped?: string }> {
  const plan = await withSystem(async (tx) => {
    const g = await gate(tx, connectionId);
    if (g.skipped) return { skipped: g.skipped, todo: [] as Interval[] };
    const conn = g.conn!;
    // the cutoff is set once (at connect) and never moves; a connection without one takes this run's time
    const [c] = await tx<{ cutoff: Date }[]>`update pos_connections set backfill_cutoff_at = coalesce(backfill_cutoff_at, ${now}),
        watermark_at = coalesce(watermark_at, ${now})
      where id = ${conn.id} returning backfill_cutoff_at as cutoff`;
    const bound = (await backfillBound(tx, conn.brandId, conn.id, c.cutoff)).getTime();
    const starts: Date[] = [], ends: Date[] = [];
    for (let end = c.cutoff.getTime(); end > bound; end -= BACKFILL_SPAN_MS) {
      starts.push(new Date(Math.max(bound, end - BACKFILL_SPAN_MS)));
      ends.push(new Date(end));
    }
    for (const [i, s] of starts.entries())
      await tx`insert into pos_sync_intervals (brand_id, connection_id, kind, basis, range_start, range_end)
        values (${conn.brandId}, ${conn.id}, 'backfill', 'inserted_at', ${s}, ${ends[i]}) on conflict do nothing`;
    // an unfinished interval of an earlier bound (more spend history arrived since) is replaced by this plan's
    await tx`delete from pos_sync_intervals p where p.connection_id = ${conn.id} and p.kind = 'backfill' and p.state <> 'done'
      and (p.state <> 'running' or p.started_at is null or p.started_at < now() - interval '15 minutes')
      and not exists (select 1 from unnest(${starts.map((d) => d.toISOString())}::timestamptz[], ${ends.map((d) => d.toISOString())}::timestamptz[]) as s(a, b) where s.a = p.range_start and s.b = p.range_end)`;
    const todo = await tx<Interval[]>`select id, range_start, range_end, state, next_page, total_entries from pos_sync_intervals
      where connection_id = ${conn.id} and kind = 'backfill' and state <> 'done' order by range_end desc`;
    return { skipped: null, todo };
  });
  if (plan.skipped) return { intervals: 0, orders: 0, more: false, skipped: plan.skipped };
  if (plan.todo.length === 0) return { intervals: 0, orders: 0, more: false };

  const r = await openReader(connectionId, now, o);
  let done = 0, orders = 0, more = false;
  for (const iv of plan.todo) {
    if (overBudget(r)) {
      more = true;
      break;
    }
    const res = await readInterval(r, iv, "inserted_at");
    orders += res.orders;
    if (res.end === "done") done++;
    else if (res.end === "budget") {
      more = true;
      break;
    } else if (res.end === "contract") break;
    // a drifting interval stays pending for the next trigger, a busy one is another job's: the older intervals are still read
  }
  return { intervals: done, orders, more };
}

/**
 * The windows from the watermark (less the overlap) to `now`, oldest first, each at most WINDOW_MS. An unfinished window of
 * an earlier run is read again first, from its saved page: the first window of that run started at the watermark less the
 * overlap, a later one at the watermark (the end of the window before it), so a row starting anywhere in that range is
 * the one. Other unfinished incremental rows are superseded by this plan and removed. Contract violations stay on record: a
 * planned window that would land on one exactly (same range: the watermark has not moved since) ends a second earlier, so
 * it is read under a row of its own.
 */
async function planWindows(tx: Tx, conn: PosConnection, now: Date): Promise<Interval[]> {
  const [c] = await tx<{ wm: Date }[]>`update pos_connections set backfill_cutoff_at = coalesce(backfill_cutoff_at, ${now}),
      watermark_at = coalesce(watermark_at, backfill_cutoff_at, ${now})
    where id = ${conn.id} returning watermark_at as wm`;
  const ws = new Date(c.wm.getTime() - OVERLAP_MS);
  const [open] = await tx<Interval[]>`select id, range_start, range_end, state, next_page, total_entries from pos_sync_intervals
    where connection_id = ${conn.id} and kind = 'incremental' and state in ('pending', 'running', 'failed')
      and range_start >= ${ws} and range_start <= ${c.wm} and range_end <= ${now}
    order by range_start desc, range_end desc limit 1`;
  await tx`delete from pos_sync_intervals where connection_id = ${conn.id} and kind = 'incremental' and state in ('pending', 'running', 'failed')
    and id is distinct from ${open?.id ?? null}::uuid`;
  const violations = new Set((await tx<{ a: Date; b: Date }[]>`select range_start as a, range_end as b from pos_sync_intervals
    where connection_id = ${conn.id} and kind = 'incremental' and state = 'contract_violation'`).map((v) => `${v.a.getTime()}:${v.b.getTime()}`));
  const spans: Array<[Date, Date]> = [];
  let s = ws.getTime();
  if (open) {
    spans.push([open.range_start, open.range_end]);
    s = open.range_end.getTime();
  }
  while (s < now.getTime()) {
    let e = Math.min(s + WINDOW_MS, now.getTime());
    if (violations.has(`${s}:${e}`) && e - 1000 > s) e -= 1000;
    spans.push([new Date(s), new Date(e)]);
    s = e;
  }
  return spans.map(([a, b]) => ({ id: "", range_start: a, range_end: b, state: "pending", next_page: 1, total_entries: null }));
}

/** The interval row of one window: created, or (same range) found again; a finished row stays finished and a contract violation stays on record. */
async function windowRow(conn: PosConnection, w: Interval): Promise<Interval> {
  return withSystem(async (tx) => {
    const [row] = await tx<Interval[]>`insert into pos_sync_intervals (brand_id, connection_id, kind, basis, range_start, range_end)
      values (${conn.brandId}, ${conn.id}, 'incremental', 'updated_at', ${w.range_start}, ${w.range_end})
      on conflict (connection_id, kind, range_start, range_end) do update
        set state = case when pos_sync_intervals.state in ('done', 'contract_violation') then pos_sync_intervals.state else 'pending' end
      returning id, range_start, range_end, state, next_page, total_entries`;
    return row;
  });
}

/**
 * The incremental reconciliation (design 7.6 steps 1 to 6; step 7 is dropped by R7). One reconcile per shop at a time
 * (`reconcile_started_at`, released in a `finally`). Window from the watermark less the overlap to `now`, in 24-hour
 * pieces, basis `updated_at`; the watermark moves to a window's end only after all its pages committed with a stable count.
 * Then, database only, the follow-ups (`afterWindows`) and at most one count check.
 */
export async function runReconcile(
  connectionId: string,
  now: Date,
  o: { budgetMs?: number; pageSize?: number } = {},
): Promise<{ windows: number; orders: number; pending: number; more: boolean; watermark: string | null; skipped?: string }> {
  const skip = (skipped: string) => ({ windows: 0, orders: 0, pending: 0, more: false, watermark: null, skipped });
  const g = await withSystem((tx) => gate(tx, connectionId));
  if (g.skipped) return skip(g.skipped);
  const [claim] = await withSystem((tx) => tx<{ t: string }[]>`update pos_connections set reconcile_started_at = now()
    where id = ${connectionId} and (reconcile_started_at is null or reconcile_started_at < now() - interval '15 minutes')
    returning to_char(reconcile_started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`);
  if (!claim) return skip("already running");
  try {
    const r = await openReader(connectionId, now, o);
    const windows = await withSystem((tx) => planWindows(tx, r.conn, now));
    let done = 0, orders = 0;
    let stop: WindowEnd | null = null;
    for (const w of windows) {
      if (overBudget(r)) {
        stop = "budget";
        break;
      }
      const iv = await windowRow(r.conn, w);
      const end = iv.range_end;
      const advance = async (tx: Tx) => {
        await tx`update pos_connections set watermark_at = greatest(coalesce(watermark_at, ${end}), ${end}), last_reconciled_at = ${now} where id = ${connectionId}`;
      };
      if (iv.state === "done") {
        await withSystem(advance);
        done++;
        continue;
      }
      if (iv.state === "contract_violation") {
        // on record from an earlier run and never read again here: the window waits for the owner
        stop = "contract";
        break;
      }
      const res = await readInterval(r, iv, "updated_at", advance);
      orders += res.orders;
      if (res.end === "done") done++;
      else {
        stop = res.end;
        break;
      }
    }
    if (stop !== "budget" && stop !== "contract") {
      await withSystem((tx) => afterWindows(tx, r.ctx, now));
      if (stop === null) await countCheck(r);
    }
    const [wm] = await withSystem((tx) => tx<{ w: Date | null }[]>`select watermark_at as w from pos_connections where id = ${connectionId}`);
    return {
      windows: done,
      orders,
      pending: stop === "drift" || stop === "contract" || stop === "busy" ? windows.length - done : 0,
      more: stop === "budget",
      watermark: wm?.w ? wm.w.toISOString() : null,
    };
  } finally {
    await withSystem((tx) => tx`update pos_connections set reconcile_started_at = null where id = ${connectionId} and reconcile_started_at = ${claim.t}::text::timestamptz`);
  }
}

/**
 * Database only, after the windows: ask for a detail read of at most 200 orders that look stuck (stage `returning`, or still
 * placed to delivered 14 days after placing) and were last applied more than 24 hours ago, at most once a day each; re-match
 * the orders the next Meta sync may change (ad unknown, numbers not downloaded, no delivery inside the re-fetch window); date the creatives (`attr_snapshot`); drain the dirty set; resume an unfinished backfill.
 */
async function afterWindows(tx: Tx, ctx: ConnectionCtx, now: Date): Promise<void> {
  const slot = reconcileSlot(now).toISOString();
  const ref = refOf(ctx);
  const dayAgo = new Date(now.getTime() - REREAD_AFTER_MS);
  const stuck = await tx<{ order_external_id: string; brand_id: string }[]>`
    select o.order_external_id, o.brand_id from pos_orders o
    left join pos_order_refresh f on f.connection_id = o.connection_id and f.order_external_id = o.order_external_id
    where o.connection_id = ${ctx.id}
      and (o.stage = 'returning' or (o.stage in ('placed', 'confirmed', 'shipped', 'delivered') and o.placed_at < ${new Date(now.getTime() - UNRESOLVED_AGE_MS)}))
      and o.applied_at < ${dayAgo}
      and (f.connection_id is null or (f.applied_seq >= f.requested_seq and f.requested_at < ${dayAgo}))
    order by o.applied_at, o.order_external_id limit ${UNRESOLVED_LIMIT}`;
  for (const s of stuck) await markDirty(tx, { id: ctx.id, brandId: s.brand_id }, s.order_external_id, "unresolved", now);
  // re-match what the next Meta sync may change (T9-R6): an ad not in the mirror yet, a day whose numbers are not downloaded
  // yet, and a "no delivery" verdict for an order placed inside the 7-day re-fetch window (8 days covers any time zone).
  // Never `delivery_unknown`: those days can no longer be downloaded, so the verdict is final.
  // M2: an ad not in the mirror is looked for again for 30 days after the order was placed, then it stays "Not in Ads Pilot yet"
  await enqueueRematchSet(tx, { id: ctx.id, tenantId: ctx.tenantId }, `retry:${slot}`, tx`exists (
    select 1 from pos_order_matches m where m.order_id = o.id and m.is_current
      and ((m.state = 'unknown_ad' and m.reason = 'not_in_mirror' and coalesce(o.placed_at, o.first_seen_at) >= ${new Date(now.getTime() - NOT_IN_MIRROR_RETRY_MS)})
        or (m.state = 'unknown_ad' and m.reason = 'insights_not_synced')
        or (m.state = 'conflict' and m.reason = 'ad_not_delivering' and coalesce(o.placed_at, o.first_seen_at) >= ${new Date(now.getTime() - 8 * 86_400_000)})))`);
  // I6: a sale order with no current decision (its re-match ran while the switch was off, or never ran) is queued again,
  // at most UNDECIDED_LIMIT per run, keyed by the slot
  await enqueueRematchSet(tx, { id: ctx.id, tenantId: ctx.tenantId }, `retry:${slot}`,
    tx`o.order_kind = 'sale' and not exists (select 1 from pos_order_matches m where m.order_id = o.id and m.is_current)`, UNDECIDED_LIMIT);
  await enqueue(tx, { kind: "attr_snapshot", lane: "internal", brandId: ctx.brandId, tenantId: ctx.tenantId, payload: { brandId: ctx.brandId }, idempotencyKey: `attr_snapshot:${ctx.brandId}:${slot}` });
  if ((await dirtyBatch(tx, ctx.id, 1)).length > 0) await enqueueDrain(tx, ref, now);
  const [open] = await tx`select 1 from pos_sync_intervals where connection_id = ${ctx.id} and kind = 'backfill' and state <> 'done' limit 1`;
  if (open) await enqueuePosJob(tx, ref, "pos_backfill", `pos_backfill:${ctx.id}:resume:${slot}`);
}

/**
 * At most one count check per run: the most recent closed Manila day, only if it has no count_check row yet and the
 * ledger covers it (after the cutoff, or inside finished backfill intervals). One list read with `pageSize: 1` on basis
 * `inserted_at`; its total is compared with the ledger's orders placed that day. A mismatch leaves the row `failed`.
 */
async function countCheck(r: Reader): Promise<void> {
  const dayEnd = manilaMidnight(r.now.getTime());
  const dayStart = new Date(dayEnd - DAY);
  const due = await withSystem(async (tx) => {
    const [seen] = await tx`select 1 from pos_sync_intervals where connection_id = ${r.conn.id} and kind = 'count_check' and range_start = ${dayStart} and range_end = ${new Date(dayEnd)}`;
    if (seen) return false;
    const [c] = await tx<{ cutoff: Date | null }[]>`select backfill_cutoff_at as cutoff from pos_connections where id = ${r.conn.id}`;
    if (!c?.cutoff) return false;
    if (dayStart.getTime() >= c.cutoff.getTime()) return true;
    const [b] = await tx<{ all_done: boolean | null; earliest: Date | null }[]>`
      select bool_and(state = 'done') filter (where range_start < ${new Date(Math.min(dayEnd, c.cutoff.getTime()))} and range_end > ${dayStart}) as all_done,
        min(range_start) filter (where state = 'done') as earliest
      from pos_sync_intervals where connection_id = ${r.conn.id} and kind = 'backfill'`;
    return b?.all_done === true && b.earliest !== null && b.earliest.getTime() <= dayStart.getTime();
  });
  if (!due) return;
  const res = await r.adapter.listOrders({ basis: "inserted_at", from: dayStart, to: new Date(dayEnd - 1), page: 1, pageSize: 1 });
  await withSystem(async (tx) => {
    const [l] = await tx<{ n: number }[]>`select count(*)::int as n from pos_orders where connection_id = ${r.conn.id} and placed_at >= ${dayStart} and placed_at < ${new Date(dayEnd)}`;
    const ok = l.n === res.totalEntries;
    await tx`insert into pos_sync_intervals (brand_id, connection_id, kind, basis, range_start, range_end, state, total_pages, total_entries, orders_applied, attempts, error_code, started_at, finished_at)
      values (${r.conn.brandId}, ${r.conn.id}, 'count_check', 'inserted_at', ${dayStart}, ${new Date(dayEnd)}, ${ok ? "done" : "failed"}, ${res.totalPages},
        ${res.totalEntries}, ${l.n}, 1, ${ok ? null : "count_mismatch"}, ${r.now}, ${r.now})
      on conflict do nothing`;
  });
}

/**
 * The drain: one detail read per dirty order (oldest request first), applied through the ledger (a 404 through
 * `markRemoved`), then marked applied with the sequence read before the fetch, so a hint that arrived during the read keeps
 * the order dirty. Duplicate hints are one row, so one read. An order that turns dirty while the drain runs, or is hinted
 * again after its read, is read (again) in the same run, up to `limit` reads in all.
 *
 * One drain per shop at a time, by the queue's own lease: a drain whose job started after another drain job of the same shop
 * that is still running (lease not expired) skips as "already running", and the earlier one reads what it would have read.
 * A drain whose worker died loses its lease (15 minutes) and holds nothing back. Waits (reads nothing) while the contract is
 * unproven.
 */
export async function runDrain(connectionId: string, now: Date, o: { limit?: number; jobId?: string } = {}): Promise<{ read: number; more: boolean; skipped?: string }> {
  const limit = Math.max(1, o.limit ?? DRAIN_LIMIT);
  const jobId = o.jobId && UUID.test(o.jobId) ? o.jobId : null;
  const skipped = await withSystem(async (tx) => {
    const g = await gate(tx, connectionId);
    if (g.skipped) return g.skipped;
    if (!proven(g.conn!.contract)) return "contract not proven";
    const [earlier] = await tx`select 1 from jobs j
      where j.kind = 'pos_drain' and j.payload->>'connectionId' = ${connectionId} and j.status = 'running' and j.locked_until > now()
        and j.id is distinct from ${jobId}::uuid
        and (${jobId}::uuid is null or (j.started_at, j.id) < (select m.started_at, m.id from jobs m where m.id = ${jobId}::uuid))
      limit 1`;
    return earlier ? "already running" : null;
  });
  if (skipped) return { read: 0, more: false, skipped };

  const started = Date.now();
  const budgetMs = testLimits?.budgetMs ?? JOB_BUDGET_MS;
  /** each order read in this run, with the request it answered */
  const attempted = new Map<string, bigint>();
  const due = (b: { orderExternalId: string; requestedSeq: bigint }) => !attempted.has(b.orderExternalId) || b.requestedSeq > attempted.get(b.orderExternalId)!;
  let r: Reader | null = null;
  let read = 0;
  let stopped = false;
  reading: for (;;) {
    if (read >= limit) {
      stopped = true;
      break;
    }
    const next = (await withSystem((tx) => dirtyBatch(tx, connectionId, limit - read + attempted.size))).filter(due).slice(0, limit - read);
    if (next.length === 0) break;
    r ??= await openReader(connectionId, now, {});
    for (const b of next) {
      if (read > 0 && Date.now() - started >= budgetMs) {
        stopped = true;
        break reading;
      }
      attempted.set(b.orderExternalId, b.requestedSeq);
      const raw = await r.adapter.getOrder(b.orderExternalId);
      read++;
      if (raw !== null && idText(raw[F.id]) !== b.orderExternalId) {
        // the detail path answered with another order: the id contract does not hold
        await stopFeed(r.conn.id, r.keyText, "contract_violation");
        return { read, more: false };
      }
      const ctx = r.ctx;
      await withSystem(async (tx) => {
        if (raw) await applyOrderSnapshot(tx, ctx, raw, "detail", now);
        else if ((await markRemoved(tx, ctx, b.orderExternalId, now)).orderId === null) {
          // the shop has no such order and the ledger never held it (a made-up id from a leaked webhook secret, or a test
          // order deleted before its first read): forget the request, unless it was hinted again during this read
          await tx`delete from pos_order_refresh where connection_id = ${connectionId} and order_external_id = ${b.orderExternalId}
            and requested_seq <= ${b.requestedSeq}::bigint`;
          return;
        }
        await markApplied(tx, connectionId, b.orderExternalId, b.requestedSeq);
      });
    }
  }
  const more = await withSystem(async (tx) => {
    if (read > 0) await tx`update pos_connections set last_applied_at = ${now} where id = ${connectionId}`;
    if (!stopped) return false;
    // at most `attempted.size` dirty rows can be ones this run already answered: one more row settles the question
    return (await dirtyBatch(tx, connectionId, attempted.size + 1)).some(due);
  });
  return { read, more };
}

/**
 * A POS sync job (pos_backfill, pos_reconcile, pos_drain): the run, settled by `posSettled` with the key saved when the job
 * started, and its immediate continuation `<key>:+` when, and only when, it stopped for its own budget.
 *
 * Its end state is its own (`posSettled`): a rate limit or a lock defers the lane without using an attempt; a refused key, IP
 * or permission stops the feed with our own code and fails the job; on the last attempt, or when the job cannot run at all,
 * the connection becomes needs_attention (`contract_violation` for an answer that is not the provider's JSON, else
 * `unreachable`), so a sync that keeps failing never stalls silently. Each of these writes changes only a connection that is
 * not disconnected or paused and whose key is still the one saved when the job started. A skipped run returns `{ skipped }`.
 */
export async function runSyncJob<R extends { more: boolean; skipped?: string }>(job: JobRow, run: (connectionId: string, now: Date) => Promise<R>): Promise<R | { skipped: string }> {
  const connectionId = String(job.payload?.connectionId ?? "");
  const keySavedAt = await withSystem((tx) => keyStamp(tx, connectionId));
  const r = await posSettled(connectionId, async () => run(connectionId, await withSystem((tx) => appNow(tx))), {
    finalAttempt: (job.attempts ?? 0) >= (job.max_attempts ?? 5),
    keySavedAt,
  });
  if (r.skipped) return { skipped: r.skipped };
  if (r.more === true)
    await withSystem((tx) => enqueue(tx, {
      kind: job.kind, lane: posLane(connectionId), brandId: job.brand_id, tenantId: job.tenant_id, payload: { connectionId },
      idempotencyKey: `${job.idempotency_key}:+`, priority: PRIORITY[job.kind] ?? 60,
    }));
  return r;
}
