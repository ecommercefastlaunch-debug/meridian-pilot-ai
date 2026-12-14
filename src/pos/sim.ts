import { randomUUID } from "node:crypto";
import { withSystem, type Db } from "@/lib/db";
import { log } from "@/lib/log";
import { PosApiError, type PosAdapter, type PosHooks, type PosListPage, type PosListQuery, type PosShopInfo, type RawOrder } from "@/pos/types";
import { parseLossless, parsePosTime } from "@/pos/pancake/normalize";

/**
 * The simulated Pancake shop (design 7.1). It keeps its orders, its shop details and the faults to inject in
 * `pos_sim_state`, serves them through the same contract as PancakeAdapter, and raises the same PosApiError kinds. Every
 * acceptance test uses it; it never opens a socket. Orders are stored as JSON text and served through parseLossless, so
 * what a test puts is read exactly as the live client would read the provider's body.
 */
export type SimFault =
  | { type: "rate_limit"; times: number; retryAfterS?: number }
  | { type: "server_error"; times: number; atPage?: number }
  | { type: "locked"; times: number }
  | { type: "forbidden"; code: 105 | 114 }
  | { type: "page_shift"; atPage: number; insert: Record<string, unknown> }
  | { type: "detail_404"; orderId: string }
  | { type: "window_ignored" };

type Call = "shop" | "list" | "detail";
const ENDPOINT: Record<Call, string> = {
  shop: "GET /shops/{shop}",
  list: "GET /shops/{shop}/orders",
  detail: "GET /shops/{shop}/orders/{order}",
};
type StoredOrder = { json: string; listOmits: string[]; seq: number };
/** `uid` is the fault's identity (usage rows point at it); `seq` only orders faults and may repeat after a rollback. */
type StoredFault = SimFault & { seq: number; uid: string };

async function nextSeq(db: Db, connectionId: string, kind: string): Promise<number> {
  const [r] = await db<{ n: number }[]>`select coalesce(max((data->>'seq')::int), 0) + 1 as n from pos_sim_state where connection_id = ${connectionId} and kind = ${kind}`;
  return Number(r.n);
}

async function putState(db: Db, connectionId: string, kind: string, key: string, data: Record<string, unknown>): Promise<number> {
  const rows = await db`insert into pos_sim_state (brand_id, connection_id, kind, key, data)
    select brand_id, id, ${kind}, ${key}, ${db.json(data as never)} from pos_connections where id = ${connectionId}
    on conflict (connection_id, kind, key) do update set data = excluded.data
    returning key`;
  return rows.length;
}

async function putOrder(db: Db, connectionId: string, order: Record<string, unknown>, listOmits: string[]): Promise<number> {
  const id = order.id;
  if ((typeof id !== "string" || id === "") && !(typeof id === "number" && Number.isSafeInteger(id))) throw new Error("A simulated order needs an id");
  const key = String(id);
  const [old] = await db<{ seq: number }[]>`select (data->>'seq')::int as seq from pos_sim_state where connection_id = ${connectionId} and kind = 'order' and key = ${key}`;
  const seq = old ? Number(old.seq) : await nextSeq(db, connectionId, "order");
  return putState(db, connectionId, "order", key, { json: JSON.stringify(order), listOmits, seq });
}
const NO_CONNECTION = "No such POS connection for the simulated shop";

export const SimShop = {
  async info(db: Db, connectionId: string, i: PosShopInfo): Promise<void> {
    if (!(await putState(db, connectionId, "info", "shop", { ...i }))) throw new Error(NO_CONNECTION);
  },
  /** Upsert by id: the list and the detail serve the latest revision. `listOmits` names fields the list leaves out (the detail keeps them). */
  async put(db: Db, connectionId: string, order: Record<string, unknown>, o: { listOmits?: string[] } = {}): Promise<void> {
    if (!(await putOrder(db, connectionId, order, o.listOmits ?? []))) throw new Error(NO_CONNECTION);
  },
  async fault(db: Db, connectionId: string, f: SimFault): Promise<void> {
    const seq = await nextSeq(db, connectionId, "fault");
    const uid = randomUUID();
    if (!(await putState(db, connectionId, "fault", uid, { ...f, seq, uid }))) throw new Error(NO_CONNECTION);
  },
  async clearFaults(db: Db, connectionId: string): Promise<void> {
    await db`delete from pos_sim_state where connection_id = ${connectionId} and kind in ('fault', 'fault_used')`;
  },
};

export class SimPosAdapter implements PosAdapter {
  constructor(
    private readonly db: Db,
    private readonly connectionId: string,
    private readonly hooks?: PosHooks,
  ) {}

  /** As in the live client, the hook never changes the call's outcome: its failure is logged by class only. */
  private async after(call: Call, status: number): Promise<void> {
    try {
      await this.hooks?.afterCall?.(ENDPOINT[call], status);
    } catch (err) {
      log.warn("pos afterCall hook failed", { errorClass: err instanceof Error ? err.name : typeof err, endpoint: ENDPOINT[call] });
    }
  }

  /** The faults still armed, oldest first: a counted fault is spent once it has fired `times` times. */
  private async faults(): Promise<StoredFault[]> {
    const rows = await this.db<{ data: StoredFault; used: number }[]>`
      select f.data, (select count(*) from pos_sim_state u where u.connection_id = f.connection_id and u.kind = 'fault_used' and u.data->>'fault' = f.key)::int as used
      from pos_sim_state f where f.connection_id = ${this.connectionId} and f.kind = 'fault'`;
    return rows
      .filter((r) => !("times" in r.data) || Number(r.used) < r.data.times)
      .filter((r) => r.data.type !== "page_shift" || Number(r.used) === 0)
      .map((r) => r.data)
      .sort((a, b) => a.seq - b.seq || a.uid.localeCompare(b.uid));
  }

  /**
   * Something happened in the shop: a fault fired, an order arrived. A real shop does not roll back with the caller's
   * transaction (a job that fails on a 429 rolls its own work back), so the change is committed on its own connection;
   * only when the connection itself is not committed yet (a test that seeds and reads in one transaction) does it use the
   * caller's. Usage is recorded as new rows, never as an update of a row the caller may hold.
   */
  private async inShop(fn: (db: Db) => Promise<boolean>): Promise<void> {
    if (!(await withSystem(fn))) await fn(this.db);
  }

  private async spend(f: StoredFault): Promise<void> {
    await this.inShop(async (db) => {
      const rows = await db`insert into pos_sim_state (brand_id, connection_id, kind, key, data)
        select brand_id, id, 'fault_used', ${randomUUID()}, ${db.json({ fault: f.uid } as never)} from pos_connections where id = ${this.connectionId}
        returning key`;
      return rows.length > 0;
    });
  }

  /** The first fault that applies to this call, if any, raised as the live client would raise it. */
  private async raiseFault(call: Call, page?: number): Promise<void> {
    for (const f of await this.faults()) {
      let err: PosApiError | null = null;
      const endpoint = ENDPOINT[call];
      if (f.type === "forbidden") err = new PosApiError({ status: 403, errorCode: f.code, endpoint, kind: f.code === 105 ? "auth" : "ip" });
      else if (f.type === "rate_limit") err = new PosApiError({ status: 429, endpoint, kind: "rate", retryAfterMs: Math.min(15 * 60 * 1000, Math.max(1000, (f.retryAfterS ?? 1) * 1000)) });
      else if (f.type === "server_error" && (f.atPage === undefined || (call === "list" && f.atPage === page))) err = new PosApiError({ status: 500, endpoint, kind: "server" });
      else if (f.type === "locked") err = new PosApiError({ status: 403, errorCode: 109, endpoint, kind: "locked" });
      if (err) {
        if ("times" in f) await this.spend(f);
        await this.after(call, err.status);
        throw err;
      }
    }
  }

  async shopInfo(): Promise<PosShopInfo> {
    await this.raiseFault("shop");
    const [info] = await this.db<{ data: PosShopInfo }[]>`select data from pos_sim_state where connection_id = ${this.connectionId} and kind = 'info' and key = 'shop'`;
    let out: PosShopInfo;
    if (info) out = { shopId: info.data.shopId, label: info.data.label, currencyRaw: info.data.currencyRaw ?? null };
    else {
      const [c] = await this.db<{ shop_external_id: string }[]>`select shop_external_id from pos_connections where id = ${this.connectionId}`;
      out = { shopId: c?.shop_external_id ?? "", label: "Simulated shop", currencyRaw: "PHP" };
    }
    await this.after("shop", 200);
    return out;
  }

  async listOrders(q: PosListQuery): Promise<PosListPage> {
    await this.raiseFault("list", q.page);
    const faults = await this.faults();
    for (const f of faults)
      if (f.type === "page_shift" && f.atPage === q.page) {
        // the order arrives while the caller is paging: it is in the shop from this read on. The caller must not hold
        // (have written, uncommitted) the same order row: the upsert on the shop's own connection would wait for it.
        await this.spend(f);
        await this.inShop(async (db) => (await putOrder(db, this.connectionId, f.insert, [])) > 0);
      }
    const ignoreWindow = faults.some((f) => f.type === "window_ignored");
    const rows = await this.db<{ data: StoredOrder }[]>`select data from pos_sim_state where connection_id = ${this.connectionId} and kind = 'order'`;
    const from = q.from.getTime(), to = q.to.getTime();
    const inWindow = rows
      .map((r) => {
        const order = parseLossless(r.data.json) as RawOrder;
        const at = parsePosTime(order[q.basis])?.getTime() ?? null;
        return { order, at, seq: r.data.seq, listOmits: r.data.listOmits };
      })
      .filter((o) => ignoreWindow || (o.at !== null && o.at >= from && o.at <= to))
      .sort((a, b) => ((a.at ?? 0) - (b.at ?? 0) || a.seq - b.seq) * (q.newestFirst ? -1 : 1));
    const size = Math.max(1, q.pageSize);
    const slice = inWindow.slice((q.page - 1) * size, q.page * size).map((o) => {
      const row: Record<string, unknown> = { ...o.order };
      for (const f of o.listOmits) delete row[f];
      return row as RawOrder;
    });
    await this.after("list", 200);
    return { orders: slice, page: q.page, totalPages: Math.ceil(inWindow.length / size), totalEntries: inWindow.length };
  }

  async getOrder(orderId: string): Promise<RawOrder | null> {
    await this.raiseFault("detail");
    const gone = (await this.faults()).some((f) => f.type === "detail_404" && f.orderId === orderId);
    const [row] = gone ? [] : await this.db<{ data: StoredOrder }[]>`select data from pos_sim_state where connection_id = ${this.connectionId} and kind = 'order' and key = ${orderId}`;
    await this.after("detail", row ? 200 : 404);
    return row ? (parseLossless(row.data.json) as RawOrder) : null;
  }
}
