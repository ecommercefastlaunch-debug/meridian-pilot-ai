import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { ADSET_A, AD_A, AD_B, CAMPAIGN_1, seedAd, seedPosConnection, seedSpend, without0019 } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { AuthError } from "@/server/auth";
import { HANDLERS } from "@/jobs/handlers";
import type { JobRow } from "@/jobs/queue";
import { historyFrom } from "@/domain/sync";
import { POS_KINDS } from "@/pos/jobs";
import { ATTRIBUTION_OFF, attributionInstalled, attributionOn, attributionSettings, setAttributionEnabled } from "@/attribution/settings";

/** Task 1 of the sales attribution plan: migration 0019, the per-brand switch, the job registry and the offline guard. */
const MIGRATIONS = path.resolve(import.meta.dirname, "..", "migrations");
const TABLES = [
  "attribution_settings", "pos_connections", "pos_shop_accounts", "pos_brand_rules", "pos_routes", "pos_orders", "pos_order_status_events",
  "pos_order_adjustments", "pos_order_links", "pos_order_evidence", "pos_order_matches", "pos_order_xref", "pos_sync_intervals", "pos_order_refresh",
  "pos_diagnostic_runs", "pos_cost_inputs", "attr_ad_creative_history", "attr_adset_audience_history", "attr_tag_audit", "pos_sim_state", "pos_calls",
];
const REFUSAL = "Imported orders exist; this rollback would delete them. Keep migration 0019.";
const up = () => readFile(path.join(MIGRATIONS, "0019_sales_attribution.sql"), "utf8");
const down = async () => (await readFile(path.join(MIGRATIONS, "rollback", "0019_down.sql"), "utf8")).replace(/^\s*(begin|commit);\s*$/gim, "");
class Rollback extends Error {}
const ACCT = "act_demo_ph";
let ids: DemoIds;
let brand: string;

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
});

describe("sales attribution: schema, switch, registry, offline guard", () => {
  it("A1.2 Pancake and Webcake hosts are refused", async () => {
    for (const u of ["https://pos.pages.fm/api/v1/shops/1/orders", "https://pos.pancake.ph/x", "https://docs.pancake.biz/x", "https://api.webcake.io/x"])
      await expect(fetch(u)).rejects.toThrow("Outbound POS traffic is blocked in tests");
    await expect(fetch("https://graph.facebook.com/v24.0/me")).rejects.toThrow("Outbound Meta traffic is blocked in tests");
    expect(process.env.POS_LIVE_ADAPTER).toBe("forbidden");
  });

  it("the switch is off until an owner turns it on", async () => {
    expect(await sys((tx) => attributionSettings(tx, brand))).toEqual({ enabled: false, purchaseAuthority: "crm", tagHelper: false, maturityDays: null });
    await expect(sys((tx) => setAttributionEnabled(tx, brand, true, { id: ids.users.operator, role: "operator" }))).rejects.toBeInstanceOf(AuthError);
    await sys((tx) => setAttributionEnabled(tx, brand, true, { id: ids.users.owner, role: "owner" }));
    expect(await sys((tx) => attributionOn(tx, brand))).toBe(true);
    expect(await sys((tx) => attributionOn(tx, ids.brands.shop))).toBe(false);
    expect((await db()`select action from audit_log where brand_id = ${brand} and action like 'attribution.%'`).map((r) => r.action)).toEqual(["attribution.enabled"]);
  });

  it("every new table is isolated by brand", async () => {
    const pol = await db()<{ tablename: string }[]>`select tablename from pg_policies where policyname = 'brand_isolation' and tablename = any(${TABLES}) order by tablename`;
    expect(pol.map((p) => p.tablename)).toEqual([...TABLES].sort());
    const rls = await db()<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relname = any(${TABLES}) order by c.relname`;
    expect(rls.map((r) => r.relname)).toEqual([...TABLES].sort());
    expect(rls.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
    const withBrand = await db()<{ table_name: string }[]>`
      select table_name from information_schema.columns where table_schema = 'public' and column_name = 'brand_id' and is_nullable = 'NO' and table_name = any(${TABLES})`;
    expect(withBrand.length).toBe(TABLES.length);

    await seedPosConnection(brand);
    const count = (b: string) => withBrandScope([b], async (tx) => (await tx<{ n: number }[]>`select count(*)::int as n from pos_connections`)[0].n);
    expect(await count(ids.brands.shop)).toBe(0);
    expect(await count(brand)).toBe(1);
  });

  it("0019 can run twice", async () => {
    const body = await up();
    await expect(db().begin(async (tx) => {
      await tx.unsafe(body);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
  });

  it("rollback refuses over imported orders", async () => {
    const conn = await seedPosConnection(brand, { shopId: "900003" });
    await db()`insert into pos_orders (brand_id, connection_id, order_external_id) values (${brand}, ${conn.id}, '42')`;
    const body = await down();
    await expect(db().begin((tx) => tx.unsafe(body))).rejects.toThrow(REFUSAL);
    const present = await db()<{ n: number }[]>`select count(*)::int as n from pg_class where relkind = 'r' and relname = any(${TABLES})`;
    expect(present[0].n).toBe(TABLES.length);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders`)[0].n).toBe(1);
    await db()`delete from pos_orders`;
  });

  it("rollback drops everything when no order exists", async () => {
    const body = await down();
    await expect(db().begin(async (tx) => {
      await tx.unsafe(body);
      const left = await tx<{ n: number }[]>`select count(*)::int as n from pg_class where relname = any(${TABLES})`;
      expect(left[0].n).toBe(0);
      const col = await tx<{ n: number }[]>`select count(*)::int as n from information_schema.columns where table_name = 'library_creatives' and column_name = 'url_tags'`;
      expect(col[0].n).toBe(0);
      const mig = await tx<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '0019_sales_attribution.sql'`;
      expect(mig[0].n).toBe(0);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '0019_sales_attribution.sql'`)[0].n).toBe(1);
  });

  it("every POS job kind is registered", async () => {
    expect(POS_KINDS).toEqual(["pos_check", "pos_diagnose", "pos_backfill", "pos_reconcile", "pos_drain", "attr_rematch", "attr_snapshot", "attr_tag_audit"]);
    expect(POS_KINDS.every((k) => typeof HANDLERS[k] === "function")).toBe(true);
    for (const k of POS_KINDS) expect(await HANDLERS[k]({ kind: k, payload: {} } as unknown as JobRow)).toEqual({ skipped: "not built yet" });
  });

  it("the seed helpers satisfy the mirror's own constraints", async () => {
    const { assetId } = await seedAd(brand, ACCT, { ad: AD_A, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Test ad A" });
    expect((await db()<{ n: number }[]>`select count(*)::int as n from library_assets where id = ${assetId} and brand_id = ${brand}`)[0].n).toBe(1);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from library_ads where ad_meta_id = ${AD_A} and asset_id = ${assetId}`)[0].n).toBe(1);
    const objs = await db()<{ level: string; parent_meta_id: string | null; campaign_meta_id: string | null }[]>`
      select level, parent_meta_id, campaign_meta_id from meta_objects where meta_id = any(${[AD_A, ADSET_A, CAMPAIGN_1]}) order by level`;
    expect(objs).toEqual([
      { level: "ad", parent_meta_id: ADSET_A, campaign_meta_id: CAMPAIGN_1 },
      { level: "adset", parent_meta_id: CAMPAIGN_1, campaign_meta_id: CAMPAIGN_1 },
      { level: "campaign", parent_meta_id: null, campaign_meta_id: CAMPAIGN_1 },
    ]);
    // a second ad on the same video and creative: the parents and the creative are not duplicated
    const creative = "120210000000000901";
    await seedAd(brand, ACCT, { ad: AD_B, adset: ADSET_A, campaign: CAMPAIGN_1, name: "Test ad B", creative, assetId, isMultiAsset: true });
    expect((await db()<{ creative_meta_id: string | null }[]>`select creative_meta_id from meta_objects where meta_id = ${AD_B}`)[0].creative_meta_id).toBe(creative);
    expect(await db()`select asset_id, is_multi_asset from library_creatives where creative_meta_id = ${creative}`).toEqual([{ asset_id: assetId, is_multi_asset: true }]);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from meta_objects where meta_id = ${ADSET_A}`)[0].n).toBe(1);

    await seedSpend(brand, ACCT, AD_A, "2026-12-01", 10000n);
    expect(await db()`select impressions, spend_minor, currency from insights_daily where level = 'ad' and object_meta_id = ${AD_A} and date = '2026-12-01'`)
      .toEqual([{ impressions: 1000n, spend_minor: 10000n, currency: "PHP" }]);
    await seedSpend(brand, ACCT, AD_A, "2026-12-02", 5000n, { historySince: "2026-10-01" });
    expect(await sys((tx) => historyFrom(tx, brand, [ACCT]))).toBe("2026-10-01");
  });

  it("without 0019 the switch reads off", async () => {
    await without0019(async (tx) => {
      expect(await attributionInstalled(tx)).toBe(false);
      expect(await attributionSettings(tx, brand)).toEqual(ATTRIBUTION_OFF);
      expect(await attributionOn(tx, brand)).toBe(false);
    });
    // the rollback was undone: the brand's switch (turned on above) is still there
    expect(await sys((tx) => attributionInstalled(tx))).toBe(true);
    expect(await sys((tx) => attributionOn(tx, brand))).toBe(true);
  });
});
