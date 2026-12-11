import { describe, expect, it } from "vitest";
import { businessLabel, groupChoices, type PickKind } from "@/ui/asset-choices";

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
