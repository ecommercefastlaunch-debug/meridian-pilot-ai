import { beforeAll, describe, expect, it } from "vitest";
import { filterFor, matchesSearch, type Choice } from "@/ui/account-filter";
import { brandSetup, businessLabel, loadWorkspace } from "@/ui/asset-choices";
import { deleteBrandAccount, saveBrandAccount } from "@/domain/brand-accounts";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";

const c = (id: string, businessId: string | null, extra: Partial<Choice> = {}): Choice => ({ id: `id-${id}`, metaId: id, name: id, businessId, ...extra });

describe("account form lists", () => {
  const setup = {
    adAccounts: [c("act_1", "bm1"), c("act_2", "bm1"), c("act_3", "bm2"), c("act_4", null)],
    pages: [c("p_own", "bm1"), c("p_other", "bm2"), c("p_none", null)],
    pixels: [c("px_on", "bm1", { parent: "act_1" }), c("px_bm", "bm1", { parent: "act_2" }), c("px_far", "bm2", { parent: "act_3" })],
  };

  it("lists only the chosen Business Manager's ad accounts", () => {
    expect(filterFor(setup, "bm1", null).adAccounts.map((a) => a.metaId)).toEqual(["act_1", "act_2"]);
    expect(filterFor(setup, "bm2", null).adAccounts.map((a) => a.metaId)).toEqual(["act_3"]);
    expect(filterFor(setup, "_none", null).adAccounts.map((a) => a.metaId)).toEqual(["act_4"]);
  });

  it("puts the Business Manager's own Pages first and still offers the others", () => {
    const f = filterFor(setup, "bm1", null);
    expect(f.pagesOwn.map((p) => p.metaId)).toEqual(["p_own"]);
    expect(f.pagesOther.map((p) => p.metaId)).toEqual(["p_other", "p_none"]);
  });

  it("offers the pixels on the chosen ad account first, then the Business Manager's, never another's", () => {
    const f = filterFor(setup, "bm1", "act_1");
    expect(f.pixelsOnAccount.map((p) => p.metaId)).toEqual(["px_on"]);
    expect(f.pixelsOwn.map((p) => p.metaId)).toEqual(["px_bm"]);
  });

  it("finds an option by any words of its name, ID or Business Manager, in any case", () => {
    const text = "jkerwere · act_1862391281849304 · PHP";
    expect(matchesSearch(text, "")).toBe(true);
    expect(matchesSearch(text, "JKER")).toBe(true);
    expect(matchesSearch(text, "1862391")).toBe(true);
    expect(matchesSearch(text, "php jker")).toBe(true);
    expect(matchesSearch(text, "jker usd")).toBe(false);
    expect(matchesSearch("Business Manager 1768422383745879 (1 ad account, you are not in it)", "17684")).toBe(true);
  });

  it("never invents a Business Manager name", () => {
    expect(businessLabel(null, null)).toBe("No Business Manager shown by Meta");
    expect(businessLabel("123", null)).toBe("Business Manager 123");
    expect(businessLabel("123", "OGIMI BM")).toBe("OGIMI BM");
  });
});

describe("brand accounts", () => {
  let ids: DemoIds;
  const assetId = async (kind: string, metaId: string) => (await db()<{ id: string }[]>`select id from meta_assets where kind = ${kind} and meta_id = ${metaId}`)[0].id;
  const grants = async (brandId: string) => (await db()<{ k: string }[]>`select kind || ':' || meta_id as k from asset_grants where brand_id = ${brandId} and kind in ('ad_account','page','dataset') order by 1`).map((r) => r.k);
  const save = (brandId: string, over: Partial<Parameters<typeof saveBrandAccount>[1]>) =>
    sys(async (tx) => saveBrandAccount(tx, { tenantId: ids.tenantId, brandId, userId: ids.users.owner, name: "Account 2", businessMetaId: "bm_other", adAccountAssetId: "", pageAssetId: "", datasetAssetId: null, ...over }));

  beforeAll(async () => {
    ids = await freshDemo();
    // a second Business Manager the person is not a member of: known only by id, with two ad accounts and a Page
    await db()`insert into meta_assets (tenant_id, connection_id, kind, meta_id, name, business_meta_id, parent_meta_id, currency, account_status) values
      (${ids.tenantId}, ${ids.connectionId}, 'ad_account', 'act_other_1', 'Other One', 'bm_other', null, 'PHP', 1),
      (${ids.tenantId}, ${ids.connectionId}, 'ad_account', 'act_other_2', 'Other Two', 'bm_other', null, 'PHP', 1),
      (${ids.tenantId}, ${ids.connectionId}, 'page', 'page_other', 'Other Page', 'bm_other', null, null, null),
      (${ids.tenantId}, ${ids.connectionId}, 'dataset', 'px_other', 'Other Pixel', null, 'act_other_1', null, null)`;
  });

  it("starts each demo brand with one named account", async () => {
    const ws = await loadWorkspace(ids.tenantId);
    const s = brandSetup(ws, ids.brands.masterclass);
    expect(s.accounts.map((a) => [a.name, a.adAccount.metaId, a.page.metaId, a.pixel?.metaId])).toEqual([["Account 1", "act_demo_ph", "demo_page_rd", "demo_ds_1"]]);
    expect(s.accounts[0].businessLabel).toBe("RD Morales Media (DEMO)");
    // the Business Manager known only by id is offered, marked as one the person is not in
    expect(s.businesses.find((b) => b.id === "bm_other")).toMatchObject({ label: "Business Manager bm_other", member: false, adAccounts: 2 });
    // ad accounts of other brands are shown as taken, with the brand's name
    expect(brandSetup(ws, ids.brands.masterclass, new Map([[ids.brands.shop, "BEX Shop"]])).adAccounts.find((a) => a.metaId === "act_demo_us")?.takenBy).toBe("brand BEX Shop");
  });

  it("adds a second account with its own ad account, Page and pixel", async () => {
    const r = await save(ids.brands.masterclass, { adAccountAssetId: await assetId("ad_account", "act_other_1"), pageAssetId: await assetId("page", "page_other"), datasetAssetId: await assetId("dataset", "px_other") });
    expect(r.created).toBe(true);
    expect(await grants(ids.brands.masterclass)).toEqual(["ad_account:act_demo_ph", "ad_account:act_other_1", "dataset:demo_ds_1", "dataset:px_other", "page:demo_page_rd", "page:page_other"]);
    // the new ad account is checked with Meta before anything can be created in it
    expect((await db()`select 1 from jobs where kind = 'verify_grant' and payload->>'adAccountId' = 'act_other_1'`).length).toBe(1);
  });

  it("refuses an ad account outside the chosen Business Manager", async () => {
    await expect(save(ids.brands.client, { name: "Wrong", businessMetaId: "bm_other", adAccountAssetId: await assetId("ad_account", "act_demo_client"), pageAssetId: await assetId("page", "demo_page_client") }))
      .rejects.toThrow(/not in the chosen Business Manager/);
  });

  it("keeps an ad account in one account and one brand", async () => {
    const page = await assetId("page", "page_other");
    await expect(save(ids.brands.masterclass, { name: "Again", adAccountAssetId: await assetId("ad_account", "act_other_1"), pageAssetId: page })).rejects.toThrow(/already used by Account 2/);
    await expect(save(ids.brands.client, { name: "Steal", adAccountAssetId: await assetId("ad_account", "act_other_1"), pageAssetId: page })).rejects.toThrow(/belongs to the brand/);
    await expect(save(ids.brands.masterclass, { name: "account 2", adAccountAssetId: await assetId("ad_account", "act_other_2"), pageAssetId: page })).rejects.toThrow(/already has an account named/);
  });

  it("editing swaps the brand's grants: the old ad account leaves, a shared Page stays", async () => {
    const [acct] = await db()<{ id: string }[]>`select id from brand_accounts where brand_id = ${ids.brands.masterclass} and name = 'Account 2'`;
    await save(ids.brands.masterclass, { id: acct.id, name: "OGIMI Backup", adAccountAssetId: await assetId("ad_account", "act_other_2"), pageAssetId: await assetId("page", "page_other") });
    expect(await grants(ids.brands.masterclass)).toEqual(["ad_account:act_demo_ph", "ad_account:act_other_2", "dataset:demo_ds_1", "page:demo_page_rd", "page:page_other"]);
    expect((await db()<{ action: string }[]>`select action from audit_log where target = 'act_other_1' order by created_at`).map((r) => r.action)).toEqual(["asset.mapped", "asset.removed"]);
  });

  it("deleting an account takes away only what no other account uses", async () => {
    const [acct] = await db()<{ id: string }[]>`select id from brand_accounts where brand_id = ${ids.brands.masterclass} and name = 'OGIMI Backup'`;
    expect(await sys((tx) => deleteBrandAccount(tx, ids.brands.masterclass, ids.users.owner, acct.id))).toBe("OGIMI Backup");
    expect(await grants(ids.brands.masterclass)).toEqual(["ad_account:act_demo_ph", "dataset:demo_ds_1", "page:demo_page_rd"]);
  });

  it("refuses to delete an account whose ad account has campaigns the app manages", async () => {
    const [acct] = await db()<{ id: string }[]>`select id from brand_accounts where brand_id = ${ids.brands.masterclass} and name = 'Account 1'`;
    await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, name, management) values (${ids.brands.masterclass}, 'act_demo_ph', 'campaign', 'test_managed_1', 'Managed (test)', 'managed')`;
    await expect(sys((tx) => deleteBrandAccount(tx, ids.brands.masterclass, ids.users.owner, acct.id))).rejects.toThrow(/campaigns this app manages/);
    expect((await db()`select 1 from brand_accounts where id = ${acct.id}`).length).toBe(1);
  });
});
