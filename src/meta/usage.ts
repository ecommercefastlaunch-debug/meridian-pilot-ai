/**
 * Parses Meta usage / throttle headers into a single snapshot per lane.
 *   X-App-Usage                 {"call_count":N,"total_cputime":N,"total_time":N}           (percent of app limit)
 *   X-Ad-Account-Usage          {"acc_id_util_pct":N,"reset_time_duration":S,"ads_api_access_tier":"..."}
 *   X-Business-Use-Case-Usage   {"<business_id>":[{"type":"ads_management","call_count":N,"total_cputime":N,
 *                                 "total_time":N,"estimated_time_to_regain_access":MIN,"ads_api_access_tier":"..."}]}
 *   X-FB-Ads-Insights-Throttle  {"app_id_util_pct":N,"acc_id_util_pct":N,"ads_api_access_tier":"..."}
 */
export interface UsageSnapshot {
  maxPct: number | null;            // highest utilisation seen across headers (0-100+)
  regainAfterMs: number | null;     // when Meta says access returns
  accessTier: string | null;
  byHeader: Record<string, unknown>;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : null;
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function parseUsageHeaders(get: (name: string) => string | null): UsageSnapshot {
  const out: UsageSnapshot = { maxPct: null, regainAfterMs: null, accessTier: null, byHeader: {} };
  const bump = (pct: number | null) => {
    if (pct !== null) out.maxPct = Math.max(out.maxPct ?? 0, pct);
  };
  const regain = (ms: number | null) => {
    if (ms !== null && ms > 0) out.regainAfterMs = Math.max(out.regainAfterMs ?? 0, ms);
  };

  const app = parseJson(get("x-app-usage")) as Record<string, unknown> | null;
  if (app) {
    out.byHeader["x-app-usage"] = app;
    bump(num(app.call_count));
    bump(num(app.total_cputime));
    bump(num(app.total_time));
  }

  const acct = parseJson(get("x-ad-account-usage")) as Record<string, unknown> | null;
  if (acct) {
    out.byHeader["x-ad-account-usage"] = acct;
    bump(num(acct.acc_id_util_pct));
    const reset = num(acct.reset_time_duration);
    if ((num(acct.acc_id_util_pct) ?? 0) >= 100 && reset !== null) regain(reset * 1000);
    if (typeof acct.ads_api_access_tier === "string") out.accessTier = acct.ads_api_access_tier;
  }

  const buc = parseJson(get("x-business-use-case-usage")) as Record<string, Array<Record<string, unknown>>> | null;
  if (buc && typeof buc === "object") {
    out.byHeader["x-business-use-case-usage"] = buc;
    for (const entries of Object.values(buc)) {
      for (const e of Array.isArray(entries) ? entries : []) {
        bump(num(e.call_count));
        bump(num(e.total_cputime));
        bump(num(e.total_time));
        const mins = num(e.estimated_time_to_regain_access);
        if (mins !== null && mins > 0) regain(mins * 60_000);
        if (typeof e.ads_api_access_tier === "string") out.accessTier = e.ads_api_access_tier;
      }
    }
  }

  const ins = parseJson(get("x-fb-ads-insights-throttle")) as Record<string, unknown> | null;
  if (ins) {
    out.byHeader["x-fb-ads-insights-throttle"] = ins;
    bump(num(ins.app_id_util_pct));
    bump(num(ins.acc_id_util_pct));
    if (typeof ins.ads_api_access_tier === "string") out.accessTier = ins.ads_api_access_tier;
  }
  return out;
}

/** Capped exponential backoff with full jitter. */
export function backoffMs(attempt: number, baseMs = 2_000, capMs = 15 * 60_000, rand = Math.random): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(rand() * exp) + Math.floor(baseMs / 2);
}
