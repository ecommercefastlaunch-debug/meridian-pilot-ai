import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import { enableAttribution, seedPosConnection, without0019 } from "./pos-helpers";
import { order } from "./pos-fixtures";
import { withBrandScope, type Db, type Tx } from "@/lib/db";
import type { DemoIds } from "@/demo/seed";
import { EXAMPLE_IDS, seedPosExample } from "@/demo/pos-example";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { correctMatch, rematchOrder } from "@/attribution/match";
import { UNKNOWN_AD_LABEL } from "@/attribution/labels";
import { homeBlocks } from "@/ui/home-data";
import {
  POS_SOURCE_SENTENCE, POS_UNREADABLE, COUNTS_DIFFER, adCells, creativeLines, figureText, homeLines, posCampaignPage, posCreatives, posHome, posUnmatched, shopCountLine,
} from "@/ui/pos-data";

/** With `fault.pos` the shop reader runs a statement the database refuses; with `fault.verified` the spy counts calls. */
const fault = vi.hoisted(() => ({ pos: false, verifiedCalls: 0 }));
vi.mock("@/attribution/report", async (orig) => {
  const real = await orig<typeof import("@/attribution/report")>();
  return { ...real, shopSummary: async (tx: Db, ...rest: Parameters<typeof real.shopSummary> extends [unknown, ...infer R] ? R : never) => {
    if (fault.pos) await tx`select 1 / 0`;
    return real.shopSummary(tx, ...rest);
  } };
});
vi.mock("@/cycle/numbers", async (orig) => {
  const real = await orig<typeof import("@/cycle/numbers")>();
  return { ...real, verifiedProfit: async (...args: Parameters<typeof real.verifiedProfit>) => {
    fault.verifiedCalls += 1;
    return real.verifiedProfit(...args);
  } };
});

/**
 * Task 15 of the sales attribution plan: Home, Campaigns and Creatives show the POS figures beside Meta's own, and one
 * Review unmatched drawer, all from the Task 11 and 12 readers. Proven through the pages' data loaders (`src/ui/pos-data.ts`,
 * `homeBlocks`) under the pages' role, on synthetic data and a fixed clock. Every id is synthetic; the planted customer
 * values are marker strings.
 */
const ACCT = "act_demo_ph";
// 28 December, 12:00 PM in Manila: the worked example's week is then 1 to 7 December (21 days back), mature
const NOW = new Date("2026-12-28T04:00:00Z");
const W = { from: "2026-12-01", to: "2026-12-07" };
const LINK = "https://shop.example/example-video";
const AD_UNKNOWN = "120210000000009999";

let ids: DemoIds;
let brand: string;
let owner: { id: string; role: "owner" };

const read = <T>(fn: (tx: Tx) => Promise<T>) => withBrandScope([brand], fn);

beforeEach(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
  owner = { id: ids.users.owner, role: "owner" };
  fault.pos = false;
  fault.verifiedCalls = 0;
  // the demo's own Meta numbers are dated by the real clock; every figure below comes from rows these tests write
  await db()`delete from insights_daily where brand_id = ${brand}`;
});

/** One synthetic order of the example's shop, placed on 2 December, applied through the ledger and matched, as the worker would. */
async function ingest(cid: string, o: Record<string, unknown> & { id: string }): Promise<string> {
  const raw = order({
    shop_id: EXAMPLE_IDS.shop, link: LINK, cod: 1200, total_price: 1200, status: 3, inserted_at: "2026-12-02T02:00:00", updated_at: "2026-12-03T02:00:00",
    bill_full_name: "MARKER_NAME", bill_phone_number: "MARKER_PHONE", shipping_address: { full_address: "MARKER_ADDRESS" }, note: "MARKER_NOTE", ...o,
  });
  const id = await sys(async (tx) => (await applyOrderSnapshot(tx, (await loadConnectionCtx(tx, cid))!, raw, "detail", NOW)).orderId!);
  await sys((tx) => rematchOrder(tx, id, NOW));
  return id;
}

describe("sales attribution: Home, Campaigns, Creatives and the drawer", () => {
  it("Home's block for the worked example", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    expect(ex.scope).toEqual({ accountIds: [ACCT], ...W });
    const home = await read((tx) => posHome(tx, brand, [ACCT], W, NOW));
    expect([home.on, home.authority, home.error, home.summaries?.length]).toEqual([true, "crm", null, 1]);
    const lines = homeLines(home.summaries![0], W);
    expect(lines.title).toBe("Collected sales (Pancake POS) · orders placed Dec 1 to Dec 7 · 88% settled");
    expect([lines.spend, lines.net, lines.kept, lines.cpp, lines.roas]).toEqual(["PHP 6,000.00", "PHP 18,000.00", "15", "PHP 400.00", "3.00×"]);
    expect(lines.placed).toBe("25");
    expect(lines.stages).toContain("Collected (per POS status) 15");
    expect(lines.stages).not.toContain("Status not recognised");
    expect([...lines.stages.matchAll(/\d+/g)].reduce((n, m) => n + Number(m[0]), 0)).toBe(25);
    expect(lines.contribution).toMatch(/^Needs your costs: cost of goods/);
    expect(lines.pendingCod).toBe("3 orders, PHP 3,600.00 delivered, not collected yet");
    expect(lines.coverage).toBe("Matched to an ad: 25 of 25 orders (100%) · PHP 18,000.00 of PHP 18,000.00 (100%)");
    expect(lines.unmatched).toBe("Unmatched across the shop: 0 orders, PHP 0.00");
    expect(lines.feeds).toMatch(/^Orders synced Dec 28, 12:00 PM · Meta synced (not yet|[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M)$/);
    // the shop's own count (whole shop, Manila days) beside Placed, with the one sentence that says why the two can differ
    expect(home.shopTotals).toEqual([{ currency: "PHP", count: 25, withheld: null }]);
    expect(shopCountLine(home.shopTotals![0])).toBe("The shop's own count for these dates: 25 orders");
    expect(COUNTS_DIFFER).toMatch(/^The shop's own count .+ Orders placed .+\.$/);
    expect(figureText({ unavailable: "no spend" }, "PHP")).toBe("Unavailable: no spend");
  });

  it("with authority crm the verified line stands and the POS block is labelled; with pos it is replaced", async () => {
    const before = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    expect(fault.verifiedCalls).toBe(1);
    await enableAttribution(brand, owner.id);
    await seedPosConnection(brand, { shopId: EXAMPLE_IDS.shop, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    const crm = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    expect(crm.verifiedNote).toBeNull();
    expect(crm.verified).toEqual(before.verified);
    expect(fault.verifiedCalls).toBe(2);
    expect((await read((tx) => posHome(tx, brand, [ACCT], W, NOW))).authority).toBe("crm");
    await db()`update attribution_settings set purchase_authority = 'pos' where brand_id = ${brand}`;
    const pos = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    expect(pos.verifiedNote).toBe("Order records now come from Pancake POS");
    expect(POS_SOURCE_SENTENCE).toBe("Order records now come from Pancake POS");
    expect(pos.verified).toEqual([]);
    expect(pos.verifiedError).toBeNull();
    expect(fault.verifiedCalls).toBe(2); // not called
    expect(pos.blocks).toEqual(crm.blocks);
    expect((await read((tx) => posHome(tx, brand, [ACCT], W, NOW))).authority).toBe("pos");
  });

  it("a failed POS read does not take Home down", async () => {
    await seedPosExample(brand, owner.id, { now: NOW });
    const ok = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    fault.pos = true;
    const both = await read(async (tx) => ({ pos: await posHome(tx, brand, [ACCT], W, NOW), home: await homeBlocks(tx, brand, [ACCT], NOW, W) }));
    expect(both.pos).toEqual({ on: true, authority: "crm", summaries: null, shopTotals: null, error: "Could not be read" });
    expect(POS_UNREADABLE).toBe("Could not be read");
    expect(both.home.blocks).toEqual(ok.blocks);
    expect(both.home.blocks.every((b) => b.error === null)).toBe(true);
  });

  it("the switch off shows nothing new", async () => {
    const before = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    await enableAttribution(brand, owner.id);
    const c = await seedPosConnection(brand, { shopId: EXAMPLE_IDS.shop, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    await ingest(c.id, { id: "900101801", ad_id: EXAMPLE_IDS.adA });
    // even with Pancake as the source, a brand switched off is shown exactly as today
    await db()`update attribution_settings set enabled = false, purchase_authority = 'pos' where brand_id = ${brand}`;
    const off = await read(async (tx) => ({
      home: await posHome(tx, brand, [ACCT], W, NOW),
      campaign: await posCampaignPage(tx, brand, { accountIds: [ACCT], ...W, campaignId: EXAMPLE_IDS.campaign }, NOW),
      creatives: await posCreatives(tx, brand, { accountIds: [ACCT], ...W }, NOW),
      unmatched: await posUnmatched(tx, brand, { accountIds: [ACCT], ...W }, "all", NOW),
      blocks: await homeBlocks(tx, brand, [ACCT], NOW, W),
    }));
    expect([off.home.on, off.campaign.on, off.creatives.on, off.unmatched.on]).toEqual([false, false, false, false]);
    expect([off.home.summaries, off.campaign.report, off.creatives.rows, off.unmatched.rows]).toEqual([null, null, null, null]);
    expect(off.blocks).toEqual({ ...before, verifiedNote: null });
  });

  it("the drawer's rows have a reason in plain words and no customer field", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    await ingest(ex.connectionId, { id: "900101901" }); // a link without any ad id
    const conflict = await ingest(ex.connectionId, { id: "900101902", ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adB });
    await ingest(ex.connectionId, { id: "900101903", ad_id: AD_UNKNOWN, p_utm_content: AD_UNKNOWN });
    const d = await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW));
    expect([d.on, d.error, d.unavailable]).toEqual([true, null, null]);
    expect(d.rows).toHaveLength(3);
    for (const r of d.rows!) expect(Object.keys(r).sort()).toEqual(["candidates", "displayRef", "orderId", "placedAt", "reasonText", "route", "stage"]);
    expect(d.rows!.map((r) => r.reasonText).sort()).toEqual(["Conflict: two different ad ids", "No ad id: the order carried no ad id", `Unknown ad: ${UNKNOWN_AD_LABEL.not_in_mirror}`]);
    expect(JSON.stringify(d)).not.toMatch(/MARKER_|shop\.example/);
    expect(d.counts).toEqual({ all: 3, no_ad_id: 1, conflict: 1, unknown_ad: 1, route_not_confirmed: 0, needs_brand: 0 });
    // only the conflict has actions: one per ad id it carried, named as Ads Pilot knows the ad
    expect(d.conflicts).toEqual([conflict]);
    expect(d.rows!.find((r) => r.orderId === conflict)!.candidates).toEqual([EXAMPLE_IDS.adA, EXAMPLE_IDS.adB]);
    expect(d.adNames).toEqual({ [EXAMPLE_IDS.adA]: "Ad A · Example video (DEMO)", [EXAMPLE_IDS.adB]: "Ad B · Example video (DEMO)" });
    const only = await read((tx) => posUnmatched(tx, brand, ex.scope, "conflict", NOW));
    expect(only.rows!.map((r) => r.orderId)).toEqual([conflict]);
    expect(only.counts.all).toBe(3);
  });

  it("only an owner settles a conflict", async () => {
    const src = readFileSync(path.resolve(import.meta.dirname, "..", "src", "app", "actions-attribution.ts"), "utf8");
    const actions = [...src.matchAll(/export async function (\w+)\(fd: FormData\)/g)].map((m) => m[1]);
    expect(actions).toEqual(["correctMatchAction"]);
    expect((src.match(/runAction\(fd, \["owner"\]/g) ?? []).length).toBe(1);
    // the brand and the role come from the session (runAction), never from a form field
    expect(src).not.toMatch(/field\(fd, "role"\)/);
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const conflict = await ingest(ex.connectionId, { id: "900101902", ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adB });
    await expect(read((tx) => correctMatch(tx, brand, conflict, { adMetaId: EXAMPLE_IDS.adB }, { id: ids.users.operator, role: "operator" }, NOW))).rejects.toThrow(/Only the owner/);
    expect((await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW))).counts.conflict).toBe(1);
    await read((tx) => correctMatch(tx, brand, conflict, { adMetaId: EXAMPLE_IDS.adB }, owner, NOW));
    expect((await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW))).counts).toMatchObject({ all: 0, conflict: 0 });
  });

  it("the campaign page's ads and a creative's detail", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const page = await read((tx) => posCampaignPage(tx, brand, { ...ex.scope, campaignId: EXAMPLE_IDS.campaign }, NOW));
    expect([page.on, page.error, page.report?.rows.length, page.report?.levelOnly]).toEqual([true, null, 2, 0]);
    const cells = page.report!.rows.map((r) => adCells(r));
    expect(cells.map((c) => [c.name, c.audience, c.spend, c.metaPurchases, c.placed, c.kept, c.costPerPlaced, c.cpp, c.net, c.roas, c.settled])).toEqual([
      ["Ad A · Example video (DEMO)", "Broad", "PHP 3,000.00", "14", "15", "6", "PHP 200.00", "PHP 500.00", "PHP 7,200.00", "2.40×", "80%"],
      ["Ad B · Example video (DEMO)", "Interest set", "PHP 3,000.00", "11", "10", "9", "PHP 300.00", "PHP 333.33", "PHP 10,800.00", "3.60×", "100%"],
    ].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    // without a target cost per purchase there is no shadow line
    expect(page.shadow).toEqual([]);
    const cr = await read((tx) => posCreatives(tx, brand, ex.scope, NOW));
    const video = cr.rows!.find((r) => r.assetId === ex.assetId)!;
    const lines = creativeLines(video, cr.names.get(ex.assetId) ?? "Creative");
    expect(lines.head).toBe("Example video (DEMO) · 2 ads · Spend PHP 6,000.00 · Placed 25 · Kept 15 · Collected CPP PHP 400.00 · ROAS 3.00×");
    expect(lines.ads.map((a) => `${a.audience} · ${a.name} · Kept ${a.kept} · CPP ${a.cpp}`).sort()).toEqual([
      "Broad · Ad A · Example video (DEMO) · Kept 6 · CPP PHP 500.00", "Interest set · Ad B · Example video (DEMO) · Kept 9 · CPP PHP 333.33",
    ]);
    expect(lines.foot).toBe("Matched to this post but not to one ad: 0 · Creative on that date not recorded: 0");
  });

  it('Review Focus 4: a stopped feed prints "Orders not synced since", never zeros', async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    await db()`update pos_connections set watermark_at = ${new Date("2026-12-03T04:00:00Z")} where id = ${ex.connectionId}`;
    const home = await read((tx) => posHome(tx, brand, [ACCT], W, NOW));
    const lines = homeLines(home.summaries![0], W);
    const stale = "Unavailable: Orders not synced since Dec 3, 12:00 PM";
    expect([lines.cpp, lines.net, lines.roas, lines.kept, lines.placed]).toEqual([stale, stale, stale, stale, stale]);
    expect(lines.title).toBe("Collected sales (Pancake POS) · orders placed Dec 1 to Dec 7 · Orders not synced since Dec 3, 12:00 PM");
    for (const l of Object.values(lines)) expect(l).not.toMatch(/(^| )PHP 0\.00|(^| )0 orders/);
    expect(shopCountLine(home.shopTotals![0])).toBe("The shop's own count for these dates: Unavailable: Orders not synced since Dec 3, 12:00 PM");
    const page = await read((tx) => posCampaignPage(tx, brand, { ...ex.scope, campaignId: EXAMPLE_IDS.campaign }, NOW));
    for (const r of page.report!.rows) expect(adCells(r).cpp).toBe(stale);
    const d = await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW));
    expect([d.rows, d.unavailable]).toEqual([[], "Orders not synced since Dec 3, 12:00 PM"]);
  });

  it("Review Focus 1: without 0019 Home is today's Home", async () => {
    await without0019(async (tx) => {
      expect((await posHome(tx, brand, [ACCT], W, NOW)).on).toBe(false);
      expect((await homeBlocks(tx, brand, [ACCT], NOW)).verifiedNote).toBeNull();
      expect((await posUnmatched(tx, brand, { accountIds: [ACCT], ...W }, "all", NOW)).on).toBe(false);
    });
  });
});
