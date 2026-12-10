import type { Preset } from "@/domain/measurement";
import { minorUnitDigits } from "@/lib/money";
import { AuthError } from "@/server/auth";
import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { loadCampaigns, resultOf, statusOf } from "@/ui/campaign-data";
import { readScope } from "@/ui/scope";

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  // neutralise spreadsheet formulas and quote everything
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};
function major(minor: bigint | null, currency: string | null) {
  if (minor === null) return "";
  let digits = 2;
  try {
    digits = currency ? minorUnitDigits(currency) : 2;
  } catch {
    /* unknown currency: keep two decimals */
  }
  return (Number(minor) / 10 ** digits).toFixed(digits);
}

/** Campaign report as CSV for the current filters. Aggregates only: no customer or lead-level data. */
export async function GET(req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await requireUser();
  let ctx;
  try {
    ctx = await loadBrand(user, brandId);
  } catch (e) {
    if (e instanceof AuthError) return new Response("Not found", { status: 404 });
    throw e;
  }
  const url = new URL(req.url);
  const sp = Object.fromEntries(url.searchParams.entries());
  const scope = await readScope(brandId, ctx.accounts, sp);
  const preset = (ctx.brand.outcome_preset ?? "ecommerce") as Preset;
  const q = (sp.q ?? "").trim().toLowerCase();
  const status = ["active", "paused", "issues"].includes(sp.status ?? "") ? sp.status : null;
  const rows = (await brandRead(brandId, (tx) => loadCampaigns(tx, brandId, scope.accountIds, scope.w.since, scope.w.until))).filter(
    (r) => (!status || statusOf(r).key === status) && (!q || r.name.toLowerCase().includes(q)),
  );
  const head = ["campaign_id", "campaign", "ad_account", "currency", "status", "objective", "since", "until", "spend", "results", "result_type", "cost_per_result", "impressions", "outbound_clicks", "meta_attributed_revenue"];
  const lines = rows.map((c) => {
    const r = resultOf(c, preset);
    const cpr = r.count !== null && r.count > 0n && c.spend ? c.spend / r.count : null;
    return [c.meta_id, c.name, c.ad_account_meta_id, c.currency, statusOf(c).label, c.objective, scope.w.since, scope.w.until, c.days ? major(c.spend ?? 0n, c.currency) : "", r.count ?? "", r.unit, major(cpr, c.currency), c.days ? (c.impressions ?? 0n) : "", c.days ? (c.clicks ?? 0n) : "", major(c.revenue, c.currency)].map(cell).join(",");
  });
  const name = `campaigns-${ctx.brand.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${scope.w.since}-to-${scope.w.until}.csv`;
  return new Response([head.join(","), ...lines].join("\r\n") + "\r\n", {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
  });
}
