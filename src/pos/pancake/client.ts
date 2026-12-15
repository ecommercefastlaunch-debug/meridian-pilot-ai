import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { PosApiError, type PosErrorKind, type PosHooks } from "@/pos/types";
import { parseLossless } from "./normalize";

/**
 * The Pancake POS HTTP client (design 7.1 and 7.2). It can only read: `get` is its one request method and always sends
 * GET, to a host no setting changes. The API key is appended to the URL in one place, the `fetch` call below, and that
 * URL string never leaves it: every failure becomes a PosApiError with our own wording, no URL, no cause and never the
 * provider's message.
 */
export const PANCAKE_BASE = "https://pos.pages.fm/api/v1";
export const POS_LIVE_ADAPTER_FORBIDDEN = "A live Pancake client cannot be constructed here";

export type PancakeEndpoint = "/shops/{shop}" | "/shops/{shop}/orders" | "/shops/{shop}/orders/{order}";
export interface PancakeClientOptions {
  shopId: string;
  apiKey: string;
  hooks?: PosHooks;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const TIMEOUT_MS = 20_000;
/** At least this long between two calls of one client: under five reads a second. */
const MIN_GAP_MS = 200;
const MIN_RETRY_AFTER_MS = 1_000;
/** A provider value must not freeze a lane for days. */
const MAX_RETRY_AFTER_MS = 15 * 60 * 1000;
const SEGMENT = /^[0-9A-Za-z_-]{1,64}$/;

function errorCodeOf(body: unknown): number | null {
  if (typeof body !== "object" || body === null) return null;
  const c = (body as Record<string, unknown>).error_code;
  if (typeof c === "number" && Number.isSafeInteger(c)) return c;
  if (typeof c === "string" && /^\d{1,9}$/.test(c)) return Number(c);
  return null;
}

/** Error 105: key refused; 114: IP not allowed; other 403: permission; 109: locked; 429 or 106: rate; 5xx: server. */
function classify(status: number, code: number | null, successFalse: boolean): PosErrorKind | null {
  if (code === 105) return "auth";
  if (code === 114) return "ip";
  if (code === 109) return "locked";
  if (status === 429 || code === 106) return "rate";
  if (status === 401) return "auth";
  if (status === 403) return "permission";
  if (status >= 500) return "server";
  if (status < 200 || status >= 300 || successFalse) return "other";
  return null;
}

function retryAfterMs(header: string | null): number {
  let ms = 0;
  if (header) {
    const s = header.trim();
    if (/^\d+$/.test(s)) ms = Number(s) * 1000;
    else {
      const at = Date.parse(s);
      if (!Number.isNaN(at)) ms = at - Date.now();
    }
  }
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
}

function thrownKind(err: unknown): PosErrorKind {
  const e = err as { name?: unknown; message?: unknown; cause?: { message?: unknown } } | null;
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return "timeout";
  if (/redirect/i.test(String(e?.cause?.message ?? "")) || /redirect/i.test(String(e?.message ?? ""))) return "redirect";
  return "other";
}

export class PancakeClient {
  readonly #shopId: string;
  readonly #apiKey: string;
  readonly #hooks: PosHooks | undefined;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  #lastAt: number | null = null;
  #gate: Promise<void> = Promise.resolve();

  constructor(o: PancakeClientOptions) {
    // Tests set POS_LIVE_ADAPTER=forbidden; they may only build a client by injecting their own fetch.
    if (env().POS_LIVE_ADAPTER === "forbidden" && !o.fetchImpl) throw new Error(POS_LIVE_ADAPTER_FORBIDDEN);
    this.#shopId = o.shopId;
    this.#apiKey = o.apiKey;
    this.#hooks = o.hooks;
    this.#fetch = o.fetchImpl ?? fetch;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Waits until at least MIN_GAP_MS have passed since this client's previous call; calls are spaced one after another. */
  #pace(): Promise<void> {
    const turn = this.#gate.then(async () => {
      if (this.#lastAt !== null) {
        const wait = this.#lastAt + MIN_GAP_MS - Date.now();
        if (wait > 0) await this.#sleep(wait);
      }
      this.#lastAt = Date.now();
    });
    this.#gate = turn.catch(() => {});
    return turn;
  }

  /** The hook never changes the call's outcome: its own failure is logged by class only and the read goes on. */
  async #after(endpoint: string, status: number): Promise<void> {
    try {
      await this.#hooks?.afterCall?.(endpoint, status);
    } catch (err) {
      log.warn("pos afterCall hook failed", { errorClass: err instanceof Error ? err.name : typeof err, endpoint });
    }
  }

  /** One read. Returns the parsed body (ids kept exactly by parseLossless); throws PosApiError on every failure, 404 included (kind 'other' when the body is the provider's JSON, else 'bad_json'). */
  async get(endpoint: PancakeEndpoint, params: Record<string, string> = {}, orderId?: string): Promise<unknown> {
    const label = `GET ${endpoint}`;
    // a path segment is a plain id: never empty, never "." or "..", never anything a URL would reinterpret
    if (!SEGMENT.test(this.#shopId) || (endpoint.includes("{order}") && !SEGMENT.test(orderId ?? ""))) throw new PosApiError({ status: 0, endpoint: label, kind: "other" });
    const path = endpoint.replace("{shop}", this.#shopId).replace("{order}", orderId ?? "");
    await this.#pace();
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(`${PANCAKE_BASE}${path}?${new URLSearchParams({ ...params, api_key: this.#apiKey })}`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
    } catch (err) {
      await this.#after(label, 0);
      throw new PosApiError({ status: 0, endpoint: label, kind: thrownKind(err) });
    }
    const status = res.status;
    if (res.type === "opaqueredirect" || (status >= 300 && status < 400)) {
      await this.#after(label, status);
      throw new PosApiError({ status, endpoint: label, kind: "redirect" });
    }
    try {
      text = await res.text();
    } catch (err) {
      await this.#after(label, status);
      throw new PosApiError({ status, endpoint: label, kind: thrownKind(err) });
    }
    await this.#after(label, status);
    let body: unknown;
    let parsed = true;
    try {
      body = parseLossless(text);
    } catch {
      parsed = false;
    }
    const code = errorCodeOf(body);
    const successFalse = typeof body === "object" && body !== null && (body as Record<string, unknown>).success === false;
    const kind = classify(status, code, successFalse);
    // a body that is not the provider's JSON (a gateway page, a changed path) is bad_json unless its status already says more
    if (!parsed && (kind === null || kind === "other")) throw new PosApiError({ status, endpoint: label, kind: "bad_json" });
    // a not-found is the provider's own answer only as its JSON object (T2/I1): `null`, a bare string or an array is not, and
    // reading it as "no such order" would remove an order the shop still has
    const objectBody = typeof body === "object" && body !== null && !Array.isArray(body);
    if (kind === "other" && status === 404 && !objectBody) throw new PosApiError({ status, endpoint: label, kind: "bad_json" });
    if (kind) throw new PosApiError({ status, errorCode: code, endpoint: label, kind, retryAfterMs: kind === "rate" ? retryAfterMs(res.headers.get("retry-after")) : null });
    return body;
  }
}
