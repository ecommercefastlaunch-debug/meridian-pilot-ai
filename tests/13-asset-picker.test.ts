import { describe, expect, it } from "vitest";
import { brandAssets, businessLabel, groupChoices, type PickKind } from "@/ui/asset-choices";

const row = (kind: PickKind, meta_id: string, name: string, extra: Partial<{ business_id: string | null; business_name: string | null; account_status: number | null; used_elsewhere: boolean; seen_on: string | null }> = {}) => ({
  id: `id-${meta_id}`, kind, meta_id, name, currency: kind === "ad_account" ? "PHP" : null,
  account_status: null, business_id: null, business_name: null, seen_on: null, used_elsewhere: false, ...extra,
});

describe("Brand setup asset picker", () => {
  it("groups each kind by Business Manager, named ones first, unknown owner last", () => {
    const g = groupChoices([
      row("ad_account", "act_3", "Zeta", { business_id: "b2", business_name: "Zenith Main BM", account_status: 1 }),
      row("ad_account", "act_1", "Ogimi Old", { business_id: "b1", business_name: "OGIMI BM", account_status: 2 }),
      row("ad_account", "act_2", "Ogimi Main", { business_id: "b1", business_name: "OGIMI BM", account_status: 1 }),
      row("ad_account", "act_4", "Personal", { account_status: 1 }),
      row("ad_account", "act_5", "Agency", { business_id: "b9", account_status: 1 }),
      row("page", "p1", "OGIMI", { business_id: "b1", business_name: "OGIMI BM" }),
      row("dataset", "px1", "OGIMI Pixel", { business_id: "b1", business_name: "OGIMI BM", seen_on: "Ogimi Main" }),
    ]);
    expect(g.ad_account.map((x) => x.label)).toEqual(["OGIMI BM", "Zenith Main BM", "Business Manager b9", "Business Manager not shown by Meta"]);
    // active accounts come before disabled ones inside a group
    expect(g.ad_account[0].items.map((i) => i.name)).toEqual(["Ogimi Main", "Ogimi Old"]);
    expect(g.page[0].items[0].metaId).toBe("p1");
    expect(g.dataset[0].items[0].seenOn).toBe("Ogimi Main");
  });

  it("never invents a Business Manager name", () => {
    expect(businessLabel(null, null)).toBe("Business Manager not shown by Meta");
    expect(businessLabel("123", null)).toBe("Business Manager 123");
    expect(businessLabel("123", "OGIMI BM")).toBe("OGIMI BM");
  });

  it("keeps an ad account another brand uses visible but marked", () => {
    const g = groupChoices([row("ad_account", "act_9", "Taken", { used_elsewhere: true, account_status: 1 })]);
    expect(g.ad_account[0].items[0].usedElsewhere).toBe(true);
  });
});

describe("Connections: per-brand setup", () => {
  const asset = (kind: PickKind, meta_id: string, name: string, business_id: string | null = null, business_name: string | null = null) => ({
    id: `id-${meta_id}`, kind, meta_id, name, currency: kind === "ad_account" ? "PHP" : null, account_status: kind === "ad_account" ? 1 : null,
    business_id, business_name, seen_on: null,
  });
  const grant = (brand_id: string, kind: PickKind, meta_id: string) => ({
    grant_id: `g-${brand_id}-${meta_id}`, brand_id, asset_id: `id-${meta_id}`, kind, meta_id, verification_status: "unverified", verification_detail: null,
  });
  const ws = {
    assets: [
      asset("business", "bm1", "OGIMI BM", "bm1", "OGIMI BM"),
      asset("business", "bm2", "Zenith BM", "bm2", "Zenith BM"),
      asset("ad_account", "act_1", "Ogimi Main", "bm1", "OGIMI BM"),
      asset("ad_account", "act_2", "Ogimi Backup", "bm1", "OGIMI BM"),
      asset("ad_account", "act_3", "Zenith", "bm2", "Zenith BM"),
      asset("page", "p1", "Ogimi Wellness", "bm1", "OGIMI BM"),
      asset("page", "p2", "Ogimi PH", "bm1", "OGIMI BM"),
      asset("page", "p3", "Aardvark Page", "bm2", "Zenith BM"),
      asset("dataset", "px1", "OGIMI", "bm1", "OGIMI BM"),
      asset("dataset", "px2", "OGIMI Shop", "bm1", "OGIMI BM"),
    ],
    grants: [
      grant("ogimi", "business", "bm1"), grant("ogimi", "ad_account", "act_1"), grant("ogimi", "ad_account", "act_2"),
      grant("ogimi", "page", "p1"), grant("ogimi", "page", "p2"), grant("ogimi", "dataset", "px1"),
      grant("other", "ad_account", "act_3"),
    ],
  };

  it("shows several of each kind for one brand, by name", () => {
    const b = brandAssets(ws, "ogimi");
    expect(b.assigned.business.map((g) => g.name)).toEqual(["OGIMI BM"]);
    expect(b.assigned.ad_account.map((g) => g.name)).toEqual(["Ogimi Main", "Ogimi Backup"]);
    expect(b.assigned.page.map((g) => g.name)).toEqual(["Ogimi Wellness", "Ogimi PH"]);
    expect(b.assigned.dataset.map((g) => g.meta_id)).toEqual(["px1"]);
  });

  it("offers only what the brand does not have yet, its own Business Managers first", () => {
    const b = brandAssets(ws, "ogimi");
    expect(b.choices.business.flatMap((g) => g.items.map((i) => i.metaId))).toEqual(["bm2"]);
    expect(b.choices.dataset.flatMap((g) => g.items.map((i) => i.metaId))).toEqual(["px2"]);
    expect(b.choices.dataset[0].ofBrand).toBe(true);
    // a Page of another Business Manager is still offered (Pages can be shared), after the brand's own
    expect(b.choices.page.map((g) => g.label)).toEqual(["Zenith BM"]);
  });

  it("keeps an ad account with one brand", () => {
    const ogimi = brandAssets(ws, "ogimi");
    expect(ogimi.choices.ad_account[0].items.find((i) => i.metaId === "act_3")?.usedElsewhere).toBe(true);
    const other = brandAssets(ws, "other");
    expect(other.choices.ad_account.flatMap((g) => g.items).filter((i) => i.usedElsewhere).map((i) => i.metaId).sort()).toEqual(["act_1", "act_2"]);
    // Pages and pixels can be shared by brands
    expect(other.choices.page.flatMap((g) => g.items).every((i) => !i.usedElsewhere)).toBe(true);
  });

  it("searches by name, ID and Business Manager", () => {
    expect(brandAssets(ws, "other", "zenith").choices.business.flatMap((g) => g.items.map((i) => i.metaId))).toEqual(["bm2"]);
    expect(brandAssets(ws, "other", "px2").choices.dataset.flatMap((g) => g.items.map((i) => i.metaId))).toEqual(["px2"]);
    expect(brandAssets(ws, "other", "ogimi bm").choices.page.flatMap((g) => g.items.map((i) => i.metaId)).sort()).toEqual(["p1", "p2"]);
  });
});
