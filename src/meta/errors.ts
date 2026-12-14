/**
 * Classification of Meta Graph/Marketing API failures. The class decides retry behaviour:
 *   throttled          -> suspend the lane for the reported recovery period (or capped backoff + jitter)
 *   auth               -> token expired/revoked: stop, require reconnection, never retry
 *   permission         -> missing scope or asset role: stop, surface to operator
 *   invalid            -> bad request: never retry
 *   policy             -> ad policy / review / restriction: stop workflow, surface reason
 *   not_found          -> object missing (deleted or wrong account)
 *   transient          -> 5xx / network before the request was sent or on a read: retry with backoff
 *   ambiguous          -> a WRITE whose outcome is unknown (timeout, connection reset after send):
 *                         reconcile against Meta before any retry; block replay if still unknown
 */
export type MetaErrorClass = "throttled" | "auth" | "permission" | "invalid" | "policy" | "not_found" | "transient" | "ambiguous";

export class MetaApiError extends Error {
  constructor(
    public readonly errorClass: MetaErrorClass,
    message: string,
    public readonly info: {
      code?: number;
      subcode?: number;
      fbtraceId?: string;
      httpStatus?: number;
      userTitle?: string;
      userMessage?: string;
      retryAfterMs?: number;
      isTransient?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "MetaApiError";
  }
  get retryable() {
    return this.errorClass === "throttled" || this.errorClass === "transient";
  }
}

// Throttling codes per https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
const THROTTLE_CODES = new Set([4, 17, 32, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014]);
// 613/1487742 account calls, 613/5044001 mutation QPS, 613/4841018 concurrent edits, 613/1487632 budget change
// limit, 613/1487225 ad creation limit, 613/1996 inconsistent volume, 17/1885172 spend-cap change limit.
const THROTTLE_SUBCODES = new Set([2446079, 1487742, 1504022, 1504039, 1885172, 1996, 5044001, 4841018, 1487632, 1487225]);
// Auth: 190 invalid/expired token, 102 session, 463/467 expired, 458 app not installed, 460 password changed
const AUTH_CODES = new Set([102, 190]);
const PERMISSION_CODES = new Set([10, 200, 294, 299, 3]);
// Subcodes Meta documents for ad review / policy / account restrictions (non-exhaustive, see docs/meta-capabilities.md)
const POLICY_SUBCODES = new Set([1487390, 1885183, 2446173, 1487194, 1815694, 1870034]);

export function classifyGraphError(
  httpStatus: number,
  body: { error?: { code?: number; error_subcode?: number; message?: string; fbtrace_id?: string; is_transient?: boolean; error_user_title?: string; error_user_msg?: string } } | null,
  retryAfterMs?: number,
): MetaApiError {
  const e = body?.error ?? {};
  const code = e.code;
  const subcode = e.error_subcode;
  const info = {
    code,
    subcode,
    fbtraceId: e.fbtrace_id,
    httpStatus,
    userTitle: e.error_user_title,
    userMessage: e.error_user_msg,
    retryAfterMs,
    isTransient: e.is_transient,
  };
  const msg = e.message ?? `HTTP ${httpStatus}`;
  if ((code !== undefined && THROTTLE_CODES.has(code)) || (subcode !== undefined && THROTTLE_SUBCODES.has(subcode)) || httpStatus === 429) {
    return new MetaApiError("throttled", msg, info);
  }
  if (code !== undefined && AUTH_CODES.has(code)) return new MetaApiError("auth", msg, info);
  if (code !== undefined && PERMISSION_CODES.has(code)) return new MetaApiError("permission", msg, info);
  if (subcode !== undefined && POLICY_SUBCODES.has(subcode)) return new MetaApiError("policy", msg, info);
  if (code === 100 && /does not exist|cannot be loaded|Unsupported get request/i.test(msg)) return new MetaApiError("not_found", msg, info);
  if (httpStatus >= 500 || e.is_transient || code === 1 || code === 2) return new MetaApiError("transient", msg, info);
  return new MetaApiError("invalid", msg, info);
}

/**
 * A listing page that says there is a next page (`paging.next`) but gives no cursor to ask for it. The end of a listing
 * is never inferred: this is a fault of the read (class `invalid`, never retried as is), not the last page.
 */
export class PagingFault extends MetaApiError {
  constructor() {
    super("invalid", "Meta said the listing has a next page but gave no position to continue from");
    this.name = "PagingFault";
  }
}

/** The cursor of the next page, or null when Meta says there is none. A `next` without a cursor throws a PagingFault. */
export function nextAfter(paging: { cursors?: { after?: string }; next?: string } | undefined): string | null {
  if (!paging?.next) return null;
  const after = paging.cursors?.after;
  if (typeof after !== "string" || after === "") throw new PagingFault();
  return after;
}

/** The report is still being built at Meta. Not a failure: the run stays pending and is polled again later. */
export class ReportStillRunning extends MetaApiError {
  constructor() {
    super("transient", "Async insights did not complete in time; the report is still running and will be read when it finishes");
    this.name = "ReportStillRunning";
  }
}
/** Meta ended the report without a result ("Job Failed" or "Job Skipped"). */
export class ReportFailed extends MetaApiError {
  constructor(status: string) {
    super("transient", `Async insights ${status}`);
    this.name = "ReportFailed";
  }
}

/**
 * Meta refused a read because the result is too large for one request ("Please reduce the amount of data you're asking
 * for"). The same days are then asked in smaller pieces. Matched on Meta's wording and its data-limit subcode; the exact
 * codes are UNVERIFIED against live traffic.
 */
export function isSizeError(err: unknown): boolean {
  if (!(err instanceof MetaApiError)) return false;
  return err.info.subcode === 1487534 || /reduce the amount of data/i.test(err.message);
}
