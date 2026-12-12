import { afterAll } from "vitest";
import { closeDb, sql, withSystem } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";
import { seedDemo, type DemoIds } from "@/demo/seed";
import { DemoAdapter } from "@/meta/demo-adapter";
import { setAgentProvider } from "@/agents/llm";
import { drain } from "@/worker/run";
import { tick } from "@/jobs/scheduler";

resetEnvCache();

export async function resetDb() {
  const tables = await sql()<{ tablename: string }[]>`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`;
  await sql().unsafe(`truncate ${tables.map((t) => `"${t.tablename}"`).join(", ")} restart identity cascade`);
  setAgentProvider(null);
}

let cached: DemoIds | null = null;
/** Fresh database with the demo tenant. */
export async function freshDemo(opts: { withVideos?: boolean } = {}): Promise<DemoIds> {
  await resetDb();
  cached = await seedDemo(opts);
  return cached;
}

export const db = () => sql();
export const sys = withSystem;
export { DemoAdapter, drain, tick };

afterAll(async () => {
  await closeDb();
});

/**
 * The state a brand was in before migration 0013: a brand-wide Autopilot policy and Autopilot "running".
 * The app can no longer create it (savePolicyVersion refuses brand-scope autopilot, I1); it is seeded here only
 * for tests of the cutover itself and of the legacy discovery machinery the daily cycle still reuses.
 */
export async function seedLegacyBrandAutopilot(brandId: string, userId: string): Promise<{ policyVersionId: string }> {
  return withSystem(async (tx) => {
    const [s] = await tx<{ currency: string; daily_budget_minor: bigint; reserve_minor: bigint; test_allocation_minor: bigint | null; scale_step_pct: number; scale_cooldown_hours: number; min_purchases: number; conversion_lag_hours: number; offer_ids: string[]; goal_event: string }[]>`
      select currency, daily_budget_minor, reserve_minor, test_allocation_minor, scale_step_pct, scale_cooldown_hours, min_purchases, conversion_lag_hours, offer_ids, goal_event
      from autopilot_settings where brand_id = ${brandId}`;
    const [p] = await tx<{ id: string }[]>`insert into policies (brand_id, scope) values (${brandId}, 'brand')
      on conflict (brand_id, scope, coalesce(ad_account_meta_id,''), coalesce(campaign_meta_id,'')) do update set brand_id = excluded.brand_id returning id`;
    const [{ next }] = await tx<{ next: number }[]>`select coalesce(max(version), 0) + 1 as next from policy_versions where policy_id = ${p.id}`;
    const [v] = await tx<{ id: string }[]>`
      insert into policy_versions (policy_id, brand_id, version, mode, autopilot_actions, outcome_metric, currency, daily_envelope_minor, reserve_minor,
        experiment_allocation_minor, max_increase_pct_bp, cooldown_hours, min_conversions, attribution_maturity_hours, allowed_offer_ids, notes, created_by)
      values (${p.id}, ${brandId}, ${next}, 'autopilot', ${["launch_test", "schedule_delivery", "create_paused", "activate", "pause", "resume", "change_budget"]},
        ${s.goal_event.toLowerCase()}, ${s.currency}, ${s.daily_budget_minor}, ${s.reserve_minor}, ${s.test_allocation_minor}, ${s.scale_step_pct * 100},
        ${s.scale_cooldown_hours}, ${s.min_purchases}, ${s.conversion_lag_hours}, ${s.offer_ids}, 'Seeded pre-0013 brand-wide Autopilot (test only)', ${userId})
      returning id`;
    await tx`update policies set current_version_id = ${v.id} where id = ${p.id}`;
    await tx`update autopilot_settings set status = 'running', policy_version_id = ${v.id}, started_by = ${userId}, started_at = now(), next_review_at = now() where brand_id = ${brandId}`;
    return { policyVersionId: v.id };
  });
}
