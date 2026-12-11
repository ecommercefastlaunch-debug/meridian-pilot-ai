import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { audit } from "./audit";

/**
 * "Refresh now": queue a fresh download of campaigns and spend for the ad accounts in scope, ahead of
 * the hourly schedule. Strictly limited so it can never be used to hammer Meta:
 *   - at most once per ad account every 15 minutes, whoever asks (the key is per account and window);
 *   - nothing is queued while a download for that account is already waiting or running;
 *   - nothing is queued while Meta has paused calls for that account;
 *   - the downloads go through the same worker, lanes and hourly call budgets as scheduled ones
 *     (src/meta/guard.ts), so a refresh only moves work earlier, it never adds a way around a limit.
 */
export const REFRESH_COOLDOWN_MS = 15 * 60_000;

export class RefreshError extends UserError {}

export interface RefreshResult {
  started: string[];
  busy: string[];
  cooling: Array<{ account: string; availableAt: Date }>;
  paused: Array<{ account: string; until: Date }>;
}

export async function requestRefresh(tx: Db, brandId: string, adAccountIds: string[], userId: string, now = new Date()): Promise<RefreshResult> {
  if (adAccountIds.length === 0) throw new RefreshError("This brand has no ad account yet. Add one in Connections first.");
  // only accounts really mapped to this brand, whatever the form said
  const accounts = await tx<{ meta_id: string; tenant_id: string; verified: boolean }[]>`
    select ag.meta_id, b.tenant_id, ag.verification_status = 'verified' as verified
    from asset_grants ag join brands b on b.id = ag.brand_id
    where ag.brand_id = ${brandId} and ag.kind = 'ad_account' and ag.meta_id = any(${adAccountIds})`;
  if (accounts.length === 0) throw new RefreshError("None of these ad accounts belong to this brand.");
  const out: RefreshResult = { started: [], busy: [], cooling: [], paused: [] };
  const window = Math.floor(now.getTime() / REFRESH_COOLDOWN_MS);
  for (const a of accounts) {
    await tx`select pg_advisory_xact_lock(hashtext(${`refresh:${a.meta_id}`}))`;
    const lane = laneForAccount(a.meta_id);
    const [state] = await tx<{ busy: number; last_refresh: Date | null; suspended_until: Date | null }[]>`
      select
        (select count(*)::int from jobs where kind in ('sync_insights','sync_structure') and status in ('queued','running')
           and payload->>'adAccountId' = ${a.meta_id}) as busy,
        (select max(created_at) from jobs where idempotency_key like ${`refresh:%:${a.meta_id}:%`}) as last_refresh,
        (select suspended_until from lane_state where lane = ${lane} and suspended_until > ${now}) as suspended_until`;
    if (state.suspended_until) { out.paused.push({ account: a.meta_id, until: state.suspended_until }); continue; }
    if (state.busy > 0) { out.busy.push(a.meta_id); continue; }
    if (state.last_refresh && now.getTime() - state.last_refresh.getTime() < REFRESH_COOLDOWN_MS) {
      out.cooling.push({ account: a.meta_id, availableAt: new Date(state.last_refresh.getTime() + REFRESH_COOLDOWN_MS) });
      continue;
    }
    const base = { lane, brandId, tenantId: a.tenant_id, payload: { brandId, adAccountId: a.meta_id, reason: "manual" } };
    if (!a.verified) await enqueue(tx, { ...base, kind: "verify_grant", priority: 14, idempotencyKey: `refresh:verify:${a.meta_id}:${window}` });
    await enqueue(tx, { ...base, kind: "sync_structure", priority: 24, idempotencyKey: `refresh:structure:${a.meta_id}:${window}` });
    await enqueue(tx, { ...base, kind: "sync_insights", priority: 26, idempotencyKey: `refresh:insights:${a.meta_id}:${window}` });
    out.started.push(a.meta_id);
  }
  await audit(tx, { brandId, actor: `user:${userId}`, action: "sync.refresh_requested", detail: { started: out.started, busy: out.busy, cooling: out.cooling.map((c) => c.account), paused: out.paused.map((p) => p.account) } });
  return out;
}

/** One plain sentence for the page. `names` maps ad account ids to what the person sees. */
export function refreshMessage(r: RefreshResult, names: (id: string) => string, time: (d: Date) => string): string {
  const parts: string[] = [];
  if (r.started.length) parts.push(`Refreshing ${r.started.map(names).join(", ")} from Meta. New numbers show in a few minutes; reload the page to see them.`);
  if (r.busy.length) parts.push(`${r.busy.map(names).join(", ")} is already downloading.`);
  for (const c of r.cooling) parts.push(`${names(c.account)} was refreshed less than 15 minutes ago; you can refresh it again at ${time(c.availableAt)}.`);
  for (const p of r.paused) parts.push(`Meta has paused calls for ${names(p.account)} until ${time(p.until)}; it refreshes on its own after that.`);
  return parts.join(" ");
}

export interface RefreshState {
  /** A download for an account in scope is waiting or running (manual or scheduled). */
  running: boolean;
  runningSince: Date | null;
  /** Set when that download is held back (Meta's limits or our call budget) until this time. */
  waitingUntil: Date | null;
  /** When "Refresh now" can be used again for every account in scope; null when it can be used now. */
  availableAt: Date | null;
}

/** What the "Refresh now" button shows, for the accounts in scope. Reads only stored jobs. */
export async function refreshState(tx: Db, adAccountIds: string[], now = new Date()): Promise<RefreshState> {
  if (adAccountIds.length === 0) return { running: false, runningSince: null, waitingUntil: null, availableAt: null };
  const [r] = await tx<{ running_since: Date | null; due: Date | null; last_refresh: Date | null }[]>`
    select
      (select min(coalesce(started_at, created_at)) from jobs where kind in ('sync_insights','sync_structure') and status in ('queued','running')
         and payload->>'adAccountId' = any(${adAccountIds})) as running_since,
      (select min(run_after) from jobs where kind in ('sync_insights','sync_structure') and status in ('queued','running')
         and payload->>'adAccountId' = any(${adAccountIds})) as due,
      (select min(m) from (select max(created_at) as m from jobs where idempotency_key like 'refresh:%'
         and payload->>'adAccountId' = any(${adAccountIds}) group by payload->>'adAccountId') x) as last_refresh`;
  const until = r.last_refresh ? new Date(r.last_refresh.getTime() + REFRESH_COOLDOWN_MS) : null;
  return {
    running: !!r.running_since,
    runningSince: r.running_since,
    waitingUntil: r.due && r.due.getTime() > now.getTime() + 60_000 ? r.due : null,
    availableAt: until && until > now ? until : null,
  };
}
