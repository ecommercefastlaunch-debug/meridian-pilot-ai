import { sql, withBrandScope, type Tx } from "@/lib/db";
import { effectivePolicy, type EffectivePolicy } from "@/domain/policy";
import { isStale } from "@/domain/sync";
import type { SessionUser, Role } from "@/server/auth";
import { AuthError } from "@/server/auth";

/** Everything a brand page needs to show its state honestly: access, connection, freshness, controls. */
export interface BrandContext {
  brand: { id: string; name: string; is_demo: boolean; outcome_preset: string | null; language: string; status: string };
  role: Role;
  accounts: Array<{ metaId: string; name: string | null; currency: string | null; timezone: string | null; connection: string; verification: string; lastSync: Date | null; stale: boolean; lastError: string | null }>;
  disconnected: boolean;
  anyStale: boolean;
  automationStopped: boolean;
  policy: EffectivePolicy;
  openAlerts: { critical: number; warning: number };
  pendingDecisions: number;
}

export async function loadBrand(user: SessionUser, brandId: string): Promise<BrandContext> {
  const role = user.roles[brandId];
  if (!role) throw new AuthError("You do not have access to this brand", 404);
  return withBrandScope([brandId], async (tx) => {
    const [brand] = await tx<BrandContext["brand"][]>`select id, name, is_demo, outcome_preset, language, status from brands where id = ${brandId}`;
    if (!brand) throw new AuthError("Brand not found", 404);
    const policy = await effectivePolicy(tx, brandId);
    const maxAge = policy.brand?.max_data_age_minutes ?? 120;
    const rows = await tx<{ meta_id: string; verification_status: string; name: string | null; currency: string | null; timezone_name: string | null; conn: string | null; last_success_at: Date | null; label: string | null; last_error: string | null }[]>`
      select ag.meta_id, ag.verification_status, ma.name, ma.currency, ma.timezone_name, mc.status as conn, ss.last_success_at, ss.last_error,
        (select ba.name from brand_accounts ba where ba.brand_id = ag.brand_id and ba.ad_account_meta_id = ag.meta_id) as label
      from asset_grants ag
      left join meta_assets ma on ma.id = ag.asset_id
      left join meta_connections mc on mc.id = ma.connection_id
      left join sync_state ss on ss.brand_id = ag.brand_id and ss.ad_account_meta_id = ag.meta_id and ss.kind = 'insights'
      where ag.brand_id = ${brandId} and ag.kind = 'ad_account' order by label nulls last, ma.name`;
    const accounts = rows.map((r) => ({
      metaId: r.meta_id,
      name: r.name,
      /** The brand account's own name ("Account 1"), when the ad account is in one. */
      label: r.label,
      currency: r.currency,
      timezone: r.timezone_name,
      connection: r.conn ?? "missing",
      verification: r.verification_status,
      lastSync: r.last_success_at,
      stale: isStale(r.last_success_at, maxAge),
      lastError: r.last_error,
    }));
    const [ctl] = await tx<{ automation_stopped: boolean }[]>`select automation_stopped from automation_controls where brand_id = ${brandId}`;
    const alerts = await tx<{ severity: string; n: bigint }[]>`select severity, count(*)::bigint as n from alerts where brand_id = ${brandId} and status = 'open' group by severity`;
    const [{ n: pending }] = await tx<{ n: bigint }[]>`select count(*)::bigint as n from proposals p where p.brand_id = ${brandId} and p.status = 'pending'
      and not exists (select 1 from jobs j where j.idempotency_key = 'exec:' || p.id || ':' || p.version and j.status in ('queued','running'))`;
    return {
      brand,
      role,
      accounts,
      disconnected: accounts.some((a) => a.connection !== "active"),
      anyStale: accounts.some((a) => a.stale),
      automationStopped: !!ctl?.automation_stopped,
      policy,
      openAlerts: { critical: Number(alerts.find((a) => a.severity === "critical")?.n ?? 0n), warning: Number(alerts.find((a) => a.severity === "warning")?.n ?? 0n) },
      pendingDecisions: Number(pending),
    };
  });
}

/** Run a read for one brand with row-level security on. Pages never read across brands. */
export function brandRead<T>(brandId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withBrandScope([brandId], fn);
}

export async function envelopeFor(brandId: string, currency: string): Promise<{ committedMinor: bigint; reservedMinor: bigint; unknownExposure: boolean }> {
  return withBrandScope([brandId], async (tx) => {
    const owners = await tx<{ daily_budget_minor: bigint | null; lifetime_budget_minor: bigint | null; end_time: Date | null }[]>`
      select o.daily_budget_minor, o.lifetime_budget_minor, o.end_time from meta_objects o
      join meta_assets ma on ma.kind = 'ad_account' and ma.meta_id = o.ad_account_meta_id
      where o.brand_id = ${brandId} and o.is_budget_owner and o.status = 'ACTIVE' and ma.currency = ${currency}
        and coalesce(o.effective_status,'') not in ('DELETED','ARCHIVED','DISAPPROVED','CAMPAIGN_PAUSED')
        and (o.end_time is null or o.end_time > now())
        and not exists (select 1 from meta_objects c where c.meta_id = o.campaign_meta_id and c.meta_id <> o.meta_id and coalesce(c.status, '') <> 'ACTIVE')`;
    let committed = 0n;
    let unknown = false;
    for (const o of owners) {
      if (o.daily_budget_minor !== null) committed += o.daily_budget_minor;
      else if (o.lifetime_budget_minor !== null && !o.end_time) unknown = true;
    }
    const [{ held }] = await tx<{ held: bigint | null }[]>`select sum(daily_delta_minor)::bigint as held from budget_reservations where brand_id = ${brandId} and currency = ${currency} and status = 'held'`;
    return { committedMinor: committed, reservedMinor: held ?? 0n, unknownExposure: unknown };
  });
}

export async function brandsForUser(user: SessionUser) {
  const ids = Object.keys(user.roles);
  if (!ids.length) return [];
  return withBrandScope(ids, (tx) => tx<{ id: string; name: string; is_demo: boolean }[]>`select id, name, is_demo from brands where status <> 'archived' order by name`);
}

export { sql };
