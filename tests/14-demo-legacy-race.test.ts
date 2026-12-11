import { beforeAll, describe, expect, it } from "vitest";
import { DemoAdapter, db, freshDemo } from "./helpers";

// The demo's pre-existing "Legacy" campaign is created on first use by both the structure and the
// insights sync, which run in parallel. Seen in CI as "No PHP spend for masterclass" (test 01).
const day = (offset: number) => {
  const d = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date())}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const legacy = async () => (await db()<{ kind: string }[]>`select kind from demo_meta_state where meta_id like 'demo_%_legacy' order by kind`).map((r) => r.kind);

describe("demo legacy campaign", () => {
  beforeAll(async () => {
    await freshDemo();
  });

  it("finishes a half-written legacy campaign instead of reporting no ads", async () => {
    // the moment another sync has written the campaign but not yet its ad set and ad
    await db()`delete from demo_meta_state where meta_id in ('demo_adset_legacy', 'demo_ad_legacy')`;
    expect(await legacy()).toEqual(["campaign"]);
    const rows = await new DemoAdapter().getInsightsDaily("act_demo_ph", "ad", day(-30), day(0));
    expect(rows.some((r) => r.objectMetaId === "demo_ad_legacy" && (r.spendMinor ?? 0n) > 0n)).toBe(true);
    expect(await legacy()).toEqual(["ad", "adset", "campaign"]);
  });

  it("creates it once when several syncs ask at the same time", async () => {
    await db()`delete from demo_meta_state where meta_id like 'demo_%_legacy'`;
    const results = await Promise.all(Array.from({ length: 6 }, () => new DemoAdapter().getInsightsDaily("act_demo_ph", "ad", day(-30), day(0))));
    for (const rows of results) expect(rows.some((r) => r.objectMetaId === "demo_ad_legacy")).toBe(true);
    expect(await legacy()).toEqual(["ad", "adset", "campaign"]);
  });
});
