import { createHmac } from "node:crypto";
import { env } from "@/lib/env";
import { classifyGraphError, MetaApiError } from "./errors";
import { parseUsageHeaders, type UsageSnapshot } from "./usage";
import { GRAPH_API_VERSION } from "./version";

/**
 * What a request belongs to when its URL does not say: an asynchronous report is polled and paged by its report id alone,
 * so the ad account it was submitted for travels with each of those calls. Passed per call, never kept on the client.
 */
export interface RequestContext {
  account?: string;
}

export interface GraphClientHooks {
  /** Called before every request; throws LaneDeferred when the lane must wait. */
  beforeRequest?: (method: string, path: string, ctx?: RequestContext) => Promise<void>;
  /** Called after every call with parsed usage headers, Meta's request id and the outcome (for the call log). */
  afterResponse?: (usage: UsageSnapshot, requestId: string | null, outcome?: CallOutcome) => Promise<void>;
}

export interface CallOutcome {
  method: "GET" | "POST";
  /** URL path only, never the query string (which carries the token). */
  path: string;
  httpStatus: number | null;
  errorCode?: number;
  errorClass?: string;
  /** The ad account the call was made for, when the caller said so (see RequestContext). */
  account?: string;
  /** How long Meta says to wait (usage headers or Retry-After), on a throttled call. */
  retryAfterMs?: number;
}

export interface GraphClientOptions {
  accessToken: string;
  appSecret?: string;
  version?: string;
  baseUrl?: string;
  timeoutMs?: number;
  hooks?: GraphClientHooks;
  fetchImpl?: typeof fetch;
}

const inflight = new Map<string, Promise<unknown>>();

/**
 * Minimal Graph API client. Server-side only. Adds appsecret_proof, classifies errors,
 * reports usage headers, de-duplicates concurrent identical GETs, and marks timed-out writes
 * as ambiguous (the caller must reconcile before retrying).
 */
export class GraphClient {
  private readonly version: string;
  private readonly base: string;
  private readonly proof: string | null;
  constructor(private readonly opts: GraphClientOptions) {
    this.version = opts.version ?? GRAPH_API_VERSION;
    this.base = opts.baseUrl ?? env().META_GRAPH_BASE;
    this.proof = opts.appSecret ? createHmac("sha256", opts.appSecret).update(opts.accessToken).digest("hex") : null;
  }

  /**
   * A path under the pinned version, or an absolute URL on Meta's Graph host (for example a paging.next URL). The token
   * is attached to whatever this returns, so an absolute URL on any other host, or not over https, is refused here,
   * before any network call. No caller passes an absolute URL today (paging uses the `after` cursor).
   */
  url(path: string): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) {
      let u: URL | null = null;
      try {
        u = new URL(path);
      } catch {
        u = null;
      }
      if (!u || u.protocol !== "https:" || !this.allowedHosts().has(u.hostname.toLowerCase()) || u.username || u.password) {
        throw new MetaApiError("invalid", "Refused a Graph request to an address that is not Meta's Graph API");
      }
      return path;
    }
    return `${this.base}/${this.version}/${path.replace(/^\//, "")}`;
  }

  /** graph.facebook.com and the configured Graph base's own host (META_GRAPH_BASE). */
  private allowedHosts(): Set<string> {
    const hosts = new Set(["graph.facebook.com"]);
    try {
      hosts.add(new URL(this.base).hostname.toLowerCase());
    } catch {
      // a malformed base adds nothing
    }
    return hosts;
  }

  async get<T>(path: string, params: Record<string, string | number | undefined> = {}, ctx?: RequestContext): Promise<T> {
    const u = new URL(this.url(path));
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
    const key = u.toString();
    const existing = inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = this.request<T>("GET", u, undefined, ctx).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  async post<T>(path: string, body: Record<string, unknown>, ctx?: RequestContext): Promise<T> {
    return this.request<T>("POST", new URL(this.url(path)), body, ctx);
  }

  /** Batch up to 50 compatible GETs in one HTTP request (Graph batch API). */
  async batchGet<T>(relativeUrls: string[]): Promise<Array<{ ok: true; body: T } | { ok: false; error: MetaApiError }>> {
    if (relativeUrls.length > 50) throw new Error("Graph batch limit is 50 requests");
    const res = await this.request<Array<{ code: number; body: string } | null>>("POST", new URL(`${this.base}/`), {
      batch: JSON.stringify(relativeUrls.map((relative_url) => ({ method: "GET", relative_url: `${this.version}/${relative_url}` }))),
      include_headers: "false",
    });
    return res.map((r) => {
      if (!r) return { ok: false as const, error: new MetaApiError("transient", "batch item timed out") };
      const parsed = safeJson(r.body);
      if (r.code >= 200 && r.code < 300) return { ok: true as const, body: parsed as T };
      return { ok: false as const, error: classifyGraphError(r.code, parsed as never) };
    });
  }

  private async request<T>(method: "GET" | "POST", u: URL, body: Record<string, unknown> | undefined, ctx?: RequestContext): Promise<T> {
    const account = ctx?.account;
    await this.opts.hooks?.beforeRequest?.(method, u.pathname, ctx);
    const form = new URLSearchParams();
    if (method === "GET") {
      u.searchParams.set("access_token", this.opts.accessToken);
      if (this.proof) u.searchParams.set("appsecret_proof", this.proof);
    } else {
      form.set("access_token", this.opts.accessToken);
      if (this.proof) form.set("appsecret_proof", this.proof);
      for (const [k, v] of Object.entries(body ?? {})) {
        if (v === undefined || v === null) continue;
        form.set(k, typeof v === "object" ? JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val)) : String(v));
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(u, {
        method,
        body: method === "POST" ? form : undefined,
        headers: method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      // The request may or may not have reached Meta. Reads are safe to retry; writes are ambiguous.
      const cls = method === "POST" ? "ambiguous" : "transient";
      await this.opts.hooks?.afterResponse?.({ maxPct: null, regainAfterMs: null, accessTier: null, byHeader: {} }, null, { method, path: u.pathname, httpStatus: null, errorClass: cls, account });
      throw new MetaApiError(cls, `Network failure or timeout on ${method} ${u.pathname}: ${(err as Error).name}`);
    } finally {
      clearTimeout(timeout);
    }
    const usage = parseUsageHeaders((n) => res.headers.get(n));
    const requestId = res.headers.get("x-fb-trace-id") ?? res.headers.get("x-fb-request-id");
    const text = await res.text();
    const json = safeJson(text);
    if (!res.ok || (json && typeof json === "object" && "error" in (json as object))) {
      const retryAfterMs = usage.regainAfterMs ?? (res.headers.get("retry-after") ? Number(res.headers.get("retry-after")) * 1000 : undefined);
      const err = classifyGraphError(res.status, json as never, retryAfterMs ?? undefined);
      await this.opts.hooks?.afterResponse?.(usage, requestId, { method, path: u.pathname, httpStatus: res.status, errorCode: err.info.code, errorClass: err.errorClass, account, retryAfterMs: retryAfterMs ?? undefined });
      if (method === "POST" && res.status >= 500 && err.errorClass === "transient") {
        // 5xx on a write: Meta may have applied it. Treat as ambiguous.
        throw new MetaApiError("ambiguous", err.message, err.info);
      }
      throw err;
    }
    await this.opts.hooks?.afterResponse?.(usage, requestId, { method, path: u.pathname, httpStatus: res.status, account });
    return json as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
