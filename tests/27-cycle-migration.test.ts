import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, seedLegacyBrandAutopilot, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { saveEconomics } from "@/autopilot/economics";
import { saveSettings } from "@/autopilot/settings";
import { effectivePolicy } from "@/domain/policy";

/** Migration 0013: the daily cycle installs switched off, and the old Autopilot paths are lowered or stopped. */
const PHP = (n: number) => BigInt(n * 100);
const MIGRATIONS = path.resolve(import.meta.dirname, "..", "migrations");
const one = async (q: string) => (await db().unsafe<{ n: number }[]>(q))[0].n;
let ids: DemoIds;
let brand: string;

const TABLES = ["cycle_settings", "cycle_authorizations", "cycle_runs", "daily_plans", "plan_actions", "plan_review_events",
  "cycle_summaries", "research_runs", "research_skips", "skill_versions"];

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
});

describe("migration 0013", () => {
  it("installs the cycle switched off and lowers old autopilot authority", async () => {
    await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${ids.users.owner}`));
    await db()`insert into portfolio_limits (tenant_id, currency, daily_limit_minor) values (${ids.tenantId}, 'PHP', ${PHP(50_000)}) on conflict (tenant_id, currency) do update set daily_limit_minor = excluded.daily_limit_minor`;
    await sys((tx) => saveSettings(tx, brand, { accountIds: ["act_demo_ph"], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"], dailyBudgetMinor: PHP(5000), reserveMinor: PHP(500), testAllocationMinor: PHP(1000), testDailyMinor: PHP(300), testMaxSpendMinor: PHP(1200), testMaxDays: 5 }, "test"));
    await seedLegacyBrandAutopilot(brand, ids.users.owner); // the pre-0013 state the cutover lowers
    await db()`insert into assistant_routines (brand_id, ad_account_meta_id, kind, local_time, timezone, status) values (${brand}, 'act_demo_ph', 'find_test', '09:00', 'Asia/Manila', 'active')`;
    expect((await effectivePolicy(db(), brand, null)).mode).toBe("autopilot");
    expect(await one("select count(*)::int n from autopilot_settings where status='running'")).toBe(1);
    const versionsBefore = await one("select count(*)::int n from policy_versions");

    // re-run the cutover block of the migration
    const body = await readFile(path.join(MIGRATIONS, "0013_daily_cycle.sql"), "utf8");
    const cutover = body.slice(body.indexOf("-- cutover") + "-- cutover".length);
    expect(cutover.length).toBeGreaterThan(100);
    await sys((tx) => tx.unsafe(cutover));

    expect(await one("select count(*)::int n from cycle_settings where enabled")).toBe(0);
    expect(await one("select count(*)::int n from assistant_routines where status <> 'stopped'")).toBe(0);
    expect(await one("select count(*)::int n from assistant_routines where status_reason = 'Replaced by the daily cycle'")).toBe(1);
    const pol = await effectivePolicy(db(), brand, null);
    expect(pol.mode).not.toBe("autopilot");
    expect(pol.mode).toBe("approval");
    const [{ notes }] = await db()<{ notes: string }[]>`select notes from policy_versions where id = ${pol.brand!.id}`;
    expect(notes).toBe("Lowered by migration 0013: the daily cycle now runs changes");
    expect(await one("select count(*)::int n from policy_versions")).toBe(versionsBefore + 1);
    expect(await one("select count(*)::int n from autopilot_settings where status='running'")).toBe(0);

    // running it again changes nothing
    await sys((tx) => tx.unsafe(cutover));
    expect(await one("select count(*)::int n from policy_versions")).toBe(versionsBefore + 1);
  });

  it("study videos default to the owner as source", async () => {
    await db()`insert into study_videos (brand_id, youtube_id, url) values (${brand}, 'abcdefghijk', 'https://youtu.be/abcdefghijk')`;
    const [r] = await db()<{ source: string; topic: string | null }[]>`select source, topic from study_videos where youtube_id = 'abcdefghijk'`;
    expect(r.source).toBe("owner");
    expect(r.topic).toBeNull();
  });

  it("keeps plan review events append-only", async () => {
    const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date) values (${brand}, 'act_demo_ph', '2026-12-13') returning id`;
    await db()`insert into plan_review_events (brand_id, plan_id, plan_version, user_id, choice, via) values (${brand}, ${p.id}, 1, ${ids.users.owner}, 'approved', 'app')`;
    await expect(db()`update plan_review_events set choice = 'disapproved'`).rejects.toThrow(/append-only/);
    await expect(db()`delete from plan_review_events`).rejects.toThrow(/append-only/);
  });

  it("still lets a brand, a plan or a user be deleted: cascades skip the append-only check (M1)", async () => {
    const brand2 = ids.brands.shop;
    const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date) values (${brand2}, 'act_demo_us', '2026-12-13') returning id`;
    await db()`insert into plan_review_events (brand_id, plan_id, plan_version, user_id, choice, via) values (${brand2}, ${p.id}, 1, ${ids.users.owner}, 'approved', 'app')`;
    // a user who reviewed a plan can be removed: the event keeps no user id
    const [u] = await db()<{ id: string }[]>`insert into users (tenant_id, email, name, password_hash) values (${ids.tenantId}, 'reviewer-m1@demo.local', 'Reviewer', 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA') returning id`;
    const [p2] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date) values (${brand2}, 'act_demo_us', '2026-12-14') returning id`;
    await db()`insert into plan_review_events (brand_id, plan_id, plan_version, user_id, choice, via) values (${brand2}, ${p2.id}, 1, ${u.id}, 'approved', 'app')`;
    await db()`delete from users where id = ${u.id}`;
    expect((await db()<{ user_id: string | null }[]>`select user_id from plan_review_events where plan_id = ${p2.id}`)[0].user_id).toBeNull();
    // a plan, then the whole demo brand
    await db()`delete from daily_plans where id = ${p2.id}`;
    expect(await one(`select count(*)::int n from plan_review_events where plan_id = '${p2.id}'`)).toBe(0);
    await db()`delete from brands where id = ${brand2}`;
    expect(await one(`select count(*)::int n from plan_review_events where brand_id = '${brand2}'`)).toBe(0);
    // a direct change is still refused
    await expect(db()`delete from plan_review_events where plan_id in (select id from daily_plans where brand_id = ${brand})`).rejects.toThrow(/append-only/);
  });

  it("rollback drops every 0013 table", async () => {
    expect(await one("select count(to_regclass('public.daily_plans'))::int n")).toBe(1);
    const down = (await readFile(path.join(MIGRATIONS, "rollback", "0013_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
    class Rollback extends Error {}
    await expect(db().begin(async (tx) => {
      await tx.unsafe(down);
      for (const t of TABLES) {
        const [r] = await tx.unsafe<{ r: string | null }[]>(`select to_regclass('public.${t}')::text as r`);
        expect(r.r).toBeNull();
      }
      const cols = await tx.unsafe<{ n: number }[]>(`select count(*)::int n from information_schema.columns where table_name = 'study_videos' and column_name in ('source', 'topic')`);
      expect(cols[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect(await one("select count(to_regclass('public.daily_plans'))::int n")).toBe(1);
  });
});
