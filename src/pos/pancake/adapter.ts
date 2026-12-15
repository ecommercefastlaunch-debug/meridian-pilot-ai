import { PosApiError, type PosAdapter, type PosListPage, type PosListQuery, type PosShopInfo, type RawOrder } from "@/pos/types";
import { PancakeClient, type PancakeClientOptions } from "./client";

/**
 * The live PosAdapter: three reads through PancakeClient (GET only). Response shapes are UNVERIFIED against a live shop
 * (a list is `{ data: [...], page_number, total_pages, total_entries }`, a detail `{ data: {...} }`, the shop
 * `{ shop: {...} }` or `{ data: {...} }`); a body that does not look like that stops with kind 'bad_json', it is never
 * read as empty. Built only inside a job handler, from a key decrypted there (Task 5).
 */
const LABEL_MAX = 200;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const idText = (v: unknown) => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);

export class PancakeAdapter implements PosAdapter {
  readonly #client: PancakeClient;

  constructor(o: PancakeClientOptions) {
    this.#client = new PancakeClient(o);
  }

  async shopInfo(): Promise<PosShopInfo> {
    const endpoint = "/shops/{shop}" as const;
    const body = await this.#client.get(endpoint);
    const shop = isObject(body) ? (isObject(body.shop) ? body.shop : isObject(body.data) ? body.data : null) : null;
    const shopId = shop ? idText(shop.id) : null;
    if (!shop || shopId === null) throw new PosApiError({ status: 200, endpoint: `GET ${endpoint}`, kind: "bad_json" });
    const name = typeof shop.name === "string" && shop.name.trim() !== "" ? shop.name.trim() : `Shop ${shopId}`;
    return {
      shopId,
      label: Array.from(name).slice(0, LABEL_MAX).join(""),
      currencyRaw: typeof shop.currency === "string" && shop.currency !== "" ? shop.currency : null,
    };
  }

  /**
   * One page of orders whose `basis` time falls in [from, to] (Unix seconds), removed orders included. `newestFirst` is not
   * sent: no sort parameter is documented (UNVERIFIED), so the provider's own order is returned.
   */
  async listOrders(q: PosListQuery): Promise<PosListPage> {
    const endpoint = "/shops/{shop}/orders" as const;
    const body = await this.#client.get(endpoint, {
      page_number: String(q.page),
      page_size: String(q.pageSize),
      startDateTime: String(Math.floor(q.from.getTime() / 1000)),
      endDateTime: String(Math.ceil(q.to.getTime() / 1000)),
      updateStatus: q.basis,
      include_removed: "1",
    });
    if (!isObject(body) || !Array.isArray(body.data) || !body.data.every(isObject) || !isCount(body.total_pages) || !isCount(body.total_entries))
      throw new PosApiError({ status: 200, endpoint: `GET ${endpoint}`, kind: "bad_json" });
    return {
      orders: body.data as RawOrder[],
      page: isCount(body.page_number) ? body.page_number : q.page,
      totalPages: body.total_pages,
      totalEntries: body.total_entries,
    };
  }

  async getOrder(orderId: string): Promise<RawOrder | null> {
    const endpoint = "/shops/{shop}/orders/{order}" as const;
    let body: unknown;
    try {
      body = await this.#client.get(endpoint, {}, orderId);
    } catch (err) {
      // only the provider's own not-found answer is "no such order": kind 'other' means the body parsed as JSON and carried
      // no code that means more (auth, ip, locked, rate); an unparsed 404, or one whose body is not a JSON object, is bad_json
      if (err instanceof PosApiError && err.kind === "other" && err.status === 404) return null;
      throw err;
    }
    if (!isObject(body) || !isObject(body.data)) throw new PosApiError({ status: 200, endpoint: `GET ${endpoint}`, kind: "bad_json" });
    return body.data as RawOrder;
  }
}
