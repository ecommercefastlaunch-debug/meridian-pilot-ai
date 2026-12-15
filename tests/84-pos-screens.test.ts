import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  POS_SOURCE_SENTENCE, POS_UNREADABLE, COUNTS_DIFFER, CONNECT_SHOP, META_PURCHASES, adCells, campaignCells, campaignNotes, creativeLines, figureText, homeLines, orderRefText,
  posCampaignPage, posCampaigns, posCreatives, posHome, posUnmatched, resultHeader, resultLabel, shopCountLine,
} from "@/ui/pos-data";
import { sha256Hex } from "@/lib/crypto";
import { loadCampaigns } from "@/ui/campaign-data";
import type { Preset } from "@/domain/measurement";
import { PosAdTable, PosCampaignCells, PosCreativeDetail, PosCreativeTable, PosHomeBlock } from "@/ui/pos-blocks";
import { UnmatchedDrawer } from "@/ui/unmatched-drawer";
import { correctMatchAction } from "@/app/actions-attribution";

/**
 * With `fault.pos` the shop reader runs a statement the database refuses (`fault.columns`: the campaign columns' reader);
 * with `fault.verified` the spy counts calls.
 */
const fault = vi.hoisted(() => ({ pos: false, columns: false, verifiedCalls: 0 }));
vi.mock("@/attribution/report", async (orig) => {
  const real = await orig<typeof import("@/attribution/report")>();
  return {
    ...real,
    shopSummary: async (tx: Db, ...rest: Parameters<typeof real.shopSummary> extends [unknown, ...infer R] ? R : never) => {
      if (fault.pos) await tx`select 1 / 0`;
      return real.shopSummary(tx, ...rest);
    },
    campaignPosColumns: async (tx: Db, ...rest: Parameters<typeof real.campaignPosColumns> extends [unknown, ...infer R] ? R : never) => {
      if (fault.columns) await tx`select 1 / 0`;
      return real.campaignPosColumns(tx, ...rest);
    },
  };
});
// the correction action runs for real: a session cookie, and the redirect it ends with caught as the page's ?msg= / ?error=
const session = vi.hoisted(() => ({ token: "" }));
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (session.token ? { value: session.token } : undefined) }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Redirected(url); } }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
// the side panel needs the browser's router; its content is what is checked here
vi.mock("@/ui/dialog", () => ({ SidePanel: ({ children }: { children: ReactNode }) => children, FocusReturn: () => null }));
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
  fault.columns = false;
  fault.verifiedCalls = 0;
  session.token = "";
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
    expect(lines.pendingCod).toBe("3 orders, PHP 3,600.00 delivered, not collected yet (COD due)");
    expect(lines.coverage).toBe("Matched to an ad: 25 of 25 orders (100%) · PHP 18,000.00 of PHP 18,000.00 (100%)");
    expect(lines.unmatched).toBe("Unmatched across the shop: 0 orders, PHP 0.00");
    expect(lines.feeds).toMatch(/^Orders synced Dec 28, 12:00 PM · Meta synced (not yet|[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M)$/);
    // the shop's own count (whole shop, Manila days) beside Placed, with the one sentence that says why the two can differ
    expect(home.shopTotals).toEqual([{ currency: "PHP", count: 25, withheld: null }]);
    expect(shopCountLine(home.shopTotals![0])).toBe("The shop's own count for these dates: 25 orders");
    expect(COUNTS_DIFFER).toMatch(/^The shop's own count .+ Orders placed .+\.$/);
    expect(figureText({ unavailable: "no spend" }, "PHP")).toBe("Unavailable: no spend");
  });

  it("I4 the headline CPP and ROAS come from orders matched to Meta ads; whole-shop totals are labelled and come second", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const kept16 = { status: 16, cod: 1200, total_price: 1200, status_history: [{ status: 0, updated_at: "2026-12-02T02:00:00" }, { status: 3, updated_at: "2026-12-03T02:00:00" },
      { status: 16, updated_at: "2026-12-05T02:00:00" }], updated_at: "2026-12-05T02:00:00" };
    // an organic order typed in by staff, and a marketplace order: both kept, neither from a Meta ad
    await ingest(ex.connectionId, { id: "900101970", ...kept16, link: undefined });
    await ingest(ex.connectionId, { id: "900101971", ...kept16, link: undefined, order_sources_name: "Shopee" });
    const home = await read((tx) => posHome(tx, brand, [ACCT], W, NOW));
    const s = home.summaries![0];
    // whole-shop totals count every source: 17 kept, PHP 20,400.00
    expect([s.kept, s.netCollectedMinor]).toEqual([17, { value: 2_040_000n }]);
    // the matched ratios leave the organic and marketplace orders out: still 15 kept, PHP 400.00 and 3.00x
    expect(s.matched).toMatchObject({ kept: 15, netCollectedMinor: { value: 1_800_000n }, collectedCpp: { value: 40_000n }, collectedRoasX100: { value: 300 } });
    const lines = homeLines(s, W);
    expect([lines.cpp, lines.roas]).toEqual(["PHP 400.00", "3.00×"]);
    expect([lines.net, lines.kept]).toEqual(["PHP 20,400.00", "17"]);
    expect(lines.wholeShopRatios).toBe("Whole shop, all sources: Collected CPP PHP 352.94 · Collected ROAS 3.40×");
    const out = html(createElement(PosHomeBlock, { home, window: W, reviewHref: "/r", owner: false }));
    for (const t of ["Collected CPP (orders matched to Meta ads)", "Collected ROAS (orders matched to Meta ads)", "Net collected (whole shop, all sources)",
      "Kept purchases (whole shop, all sources)", "Orders placed (whole shop, all sources)"]) expect(out).toContain(t);
    // the whole-shop ratio is placed after the matched one
    expect(out.indexOf("Whole shop, all sources: Collected CPP")).toBeGreaterThan(out.indexOf("Collected CPP (orders matched to Meta ads)"));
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
    expect(both.pos).toEqual({ on: true, noShop: false, authority: "crm", summaries: null, shopTotals: null, error: "Could not be read" });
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

// ------------------------------------------------------------------------------------------ fix round 1

/** A link and a phone number planted in a name: neither may reach any screen. */
const PLANT = "www.planted.example 0917 555 0123";
const PLANTED = /planted|555 0123|5550123/;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

async function signInAs(userId: string) {
  session.token = randomUUID() + randomUUID();
  await db()`insert into sessions (user_id, token_hash, expires_at) values (${userId}, ${sha256Hex(session.token)}, ${new Date(Date.now() + 3_600_000)})`;
}

/** Posts the drawer's form to the real action and returns what the page would show (?msg= or ?error=). */
async function post(fields: Record<string, string>): Promise<{ url: string; error: string | null; msg: string | null }> {
  const fd = new FormData();
  fd.set("brandId", brand);
  fd.set("returnTo", `/b/${brand}?unmatched=1`);
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  try {
    await correctMatchAction(fd);
  } catch (e) {
    if (!(e instanceof Redirected)) throw e;
    const q = new URL(e.url, "http://x").searchParams;
    return { url: e.url, error: q.get("error"), msg: q.get("msg") };
  }
  throw new Error("the action did not redirect");
}

const presetOf = async (): Promise<Preset> => (await db()<{ p: Preset }[]>`select outcome_preset as p from brands where id = ${brand}`)[0].p;

describe("sales attribution screens: fix round 1", () => {
  it("names and order numbers from the shop or Meta pass the cleaner on every surface; the shadow line is shown as given", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    await db()`update meta_objects set name = ${`Ad A ${PLANT}`} where brand_id = ${brand} and level = 'ad' and meta_id = ${EXAMPLE_IDS.adA}`;
    await db()`update meta_objects set name = ${`Ad B ${PLANT}`} where brand_id = ${brand} and level = 'ad' and meta_id = ${EXAMPLE_IDS.adB}`;
    await db()`update meta_objects set name = ${`Broad ${PLANT}`} where brand_id = ${brand} and level = 'adset' and meta_id = ${EXAMPLE_IDS.adsetA}`;
    await db()`update library_assets set name = ${`Video ${PLANT}`} where brand_id = ${brand} and id = ${ex.assetId}`;
    // an owner's target cost per purchase, so the campaign page has its shadow lines
    await db()`insert into offer_economics (brand_id, offer_id, version, currency, revenue_minor, target_cpp_minor) values (${brand}, ${ids.offers.masterclass}, 1, 'PHP', 120000, 45000)`;
    const conflict = await ingest(ex.connectionId, { id: "900101902", display_id: "09170000000", ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adB });
    const linked = await ingest(ex.connectionId, { id: "900101903", display_id: "https://planted.example/x" });
    await ingest(ex.connectionId, { id: "900101904", display_id: "SO-1001" });

    const d = await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW));
    expect(d.rows).toHaveLength(3);
    expect(d.rows!.map((o) => orderRefText(o)).sort()).toEqual(["#SO-1001", `order ${conflict.slice(0, 8)}`, `order ${linked.slice(0, 8)}`].sort());
    const drawer = html(createElement(UnmatchedDrawer, { data: d, window: W, filter: "all", closeHref: "/c", filterHref: () => "/f", brandId: brand, returnTo: "/r", canCorrect: true }));
    expect(drawer).toContain("#SO-1001");
    expect(drawer).toContain("Use Ad A");
    expect(drawer).toContain("Use Ad B");

    const page = await read((tx) => posCampaignPage(tx, brand, { ...ex.scope, campaignId: EXAMPLE_IDS.campaign }, NOW));
    expect(page.shadow.length).toBeGreaterThan(0);
    for (const line of page.shadow) expect(line).toMatch(/^If Autopilot used collected sales: .+ Not used for decisions\.$/);
    expect(page.shadow.join(" ")).toContain("If Autopilot used collected sales: Broad would hold (above your PHP 450 target). Not used for decisions.");
    const table = html(createElement(PosAdTable, { report: page.report, shadow: page.shadow, error: null, currency: "PHP" }));
    expect(table).toContain("If Autopilot used collected sales: Broad would hold");

    const cr = await read((tx) => posCreatives(tx, brand, ex.scope, NOW));
    const mine = cr.rows!.filter((r) => r.assetId === ex.assetId);
    const detail = html(createElement(PosCreativeDetail, { rows: mine, name: cr.names.get(ex.assetId)!, error: null, rangeLabel: "Dec 1 – Dec 7" }));
    const perf = html(createElement(PosCreativeTable, { rows: cr.rows, names: cr.names, error: null, detailHref: () => "/d", rangeLabel: "Dec 1 – Dec 7" }));
    expect(detail).toContain("Video · 2 ads");
    expect(table).toContain("Ad A");

    for (const out of [drawer, table, detail, perf, JSON.stringify(d.adNames), page.shadow.join(" "), [...cr.names.values()].join(" "), JSON.stringify(page.report!.rows.map(adCells))])
      expect(out).not.toMatch(PLANTED);
  });

  it("T15-R1: Purchases (Meta-reported) only where the campaign's result is purchases", async () => {
    const preset = await presetOf();
    expect(preset).toBe("paid_training");
    await seedPosExample(brand, owner.id, { now: NOW });
    const rows = await read((tx) => loadCampaigns(tx, brand, [ACCT], W.from, W.to));
    // the example's campaign has no objective of its own: on this paid-training brand its result is registrations
    const leads = rows.find((c) => c.meta_id === EXAMPLE_IDS.campaign)!;
    const sales = rows.find((c) => c.objective === "OUTCOME_SALES")!;
    expect([!!leads, !!sales]).toEqual([true, true]);
    expect(resultLabel(leads, preset, true)).toBe("Results");
    expect(resultLabel(sales, preset, true)).toBe(META_PURCHASES);
    expect(resultLabel(sales, preset, false)).toBe("Results");
    // the shared header says purchases only when every campaign shown counts purchases
    expect(resultHeader(rows, preset, true)).toBe("Results");
    expect(resultHeader([sales], preset, true)).toBe(META_PURCHASES);
    expect(resultHeader([sales], preset, false)).toBe("Results");
  });

  it("T15-R2: switched on with no Pancake connection, Home and Campaigns are as with the switch off", async () => {
    const before = await read((tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    const rows = await read((tx) => loadCampaigns(tx, brand, [ACCT], W.from, W.to));
    const preset = await presetOf();
    await enableAttribution(brand, owner.id);
    await db()`update attribution_settings set purchase_authority = 'pos' where brand_id = ${brand}`;
    const scope = { accountIds: [ACCT], ...W };
    const look = () => read(async (tx) => ({
      home: await posHome(tx, brand, [ACCT], W, NOW),
      cols: await posCampaigns(tx, brand, scope, NOW),
      page: await posCampaignPage(tx, brand, { ...scope, campaignId: EXAMPLE_IDS.campaign }, NOW),
      creatives: await posCreatives(tx, brand, scope, NOW),
      unmatched: await posUnmatched(tx, brand, scope, "all", NOW),
      blocks: await homeBlocks(tx, brand, [ACCT], NOW, W),
    }));
    const none = await look();
    expect(none.home).toEqual({ on: false, noShop: true, authority: "crm", summaries: null, shopTotals: null, error: null });
    expect([none.cols.on, none.page.on, none.creatives.on, none.unmatched.on]).toEqual([false, false, false, false]);
    expect(none.blocks).toEqual({ ...before, verifiedNote: null });
    expect(fault.verifiedCalls).toBe(2);
    // Home: one plain line pointing to Connections, nothing else
    const block = html(createElement(PosHomeBlock, { home: none.home, window: W, reviewHref: "/r", owner: true }));
    expect(block).toContain(CONNECT_SHOP);
    expect(block).not.toMatch(/Collected sales|Review unmatched|Contribution/);
    expect(html(createElement(PosHomeBlock, { home: none.home, window: W, reviewHref: "/r", owner: false }))).toBe("");
    // Campaigns: no extra columns and today's header
    expect(resultHeader(rows, preset, none.cols.on)).toBe("Results");
    expect(rows.every((c) => resultLabel(c, preset, none.cols.on) === "Results")).toBe(true);

    // a disconnected shop with no orders is still no connection; one that holds orders is one
    const c = await seedPosConnection(brand, { shopId: EXAMPLE_IDS.shop, accounts: [ACCT], moneyConfirmed: true, watermarkAt: NOW });
    await db()`update pos_connections set status = 'disconnected' where id = ${c.id}`;
    expect((await look()).home).toMatchObject({ on: false, noShop: true });
    await db()`update pos_connections set status = 'active' where id = ${c.id}`;
    await ingest(c.id, { id: "900101801", ad_id: EXAMPLE_IDS.adA });
    await db()`update pos_connections set status = 'disconnected' where id = ${c.id}`;
    const held = await look();
    expect([held.home.on, held.home.noShop, held.cols.on, held.blocks.verifiedNote]).toEqual([true, false, true, POS_SOURCE_SENTENCE]);
  });

  it("T15-R3: Contribution is for owners; collected sales, ratios, counts and coverage for every role", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const home = await read((tx) => posHome(tx, brand, ex.scope.accountIds, W, NOW));
    const forOwner = html(createElement(PosHomeBlock, { home, window: W, reviewHref: "/r", owner: true }));
    const forOthers = html(createElement(PosHomeBlock, { home, window: W, reviewHref: "/r", owner: false }));
    expect(forOwner).toContain("Contribution");
    expect(forOwner).toContain("Needs your costs: cost of goods");
    expect(forOthers).not.toMatch(/Contribution|Needs your costs/);
    for (const t of ["Net collected", "PHP 18,000.00", "Collected CPP", "PHP 400.00", "3.00×", "Kept purchases", "Orders placed", "Pending COD", "Matched to an ad: 25 of 25 orders (100%)", "Review unmatched"])
      expect(forOthers).toContain(t);
  });

  it("I3 orders pending reconciliation show beside net collected, CPP and ROAS on every screen", () => {
    const f = (pending: number) => ({
      currency: "PHP", spendMinor: 100_000n, metaPurchases: 3n, placed: 5, kept: 4, netCollectedMinor: { value: 400_000n }, costPerPlaced: { value: 20_000n },
      collectedCpp: { value: 25_000n }, collectedRoasX100: { value: 400 }, settledPct: 80, mature: true, pendingMoney: pending,
    });
    const shop = (pending: number) => ({
      ...f(pending), contribution: { unavailable: "needs your costs: cost of goods" }, pendingCod: { orders: 0, minor: 0n, basis: null, unavailable: null }, groups: null, underReturned: null,
      coverage: null, unmatched: null, provisional: 0, shippingChargedMinor: 0n, withheld: null,
      feed: { watermarkAt: null, metaSyncedAt: null } as never, matched: { kept: 4, netCollectedMinor: { value: 400_000n }, collectedCpp: { value: 25_000n }, collectedRoasX100: { value: 400 }, pendingMoney: pending },
    }) as never;
    const note = "(incomplete: 2 orders pending)";
    const h = homeLines(shop(2));
    for (const v of [h.net, h.cpp, h.roas]) expect(v).toContain(note);
    expect(homeLines(shop(1)).net).toContain("(incomplete: 1 order pending)");
    for (const v of [h.spend, h.kept, h.placed]) expect(v).not.toContain("incomplete");
    expect(h.wholeShopRatios).toBe(`Whole shop, all sources: Collected CPP PHP 250.00 ${note} · Collected ROAS 4.00× ${note}`);
    const ad = { ...f(2), adMetaId: AD_UNKNOWN, adName: "Ad", adsetMetaId: null, audienceKind: null, campaignMetaId: null, adAccountMetaId: ACCT, managed: false };
    const c = adCells(ad);
    for (const v of [c.net, c.cpp, c.roas]) expect(v).toContain(note);
    expect(c.costPerPlaced).not.toContain("incomplete");
    const cr = creativeLines({ ...f(2), assetId: "a", ads: [ad], postOnly: 0, notRecorded: 0 }, "Creative");
    expect(cr.head).toContain(`Collected CPP PHP 250.00 ${note}`);
    expect(cr.head).toContain(`ROAS 4.00× ${note}`);
    const cells = campaignCells(f(2));
    for (const v of [cells.cpp, cells.roas]) expect(v).toContain(note);
    // nothing pending: no note
    const none = homeLines(shop(0));
    for (const v of [none.net, none.cpp, none.roas, adCells({ ...ad, pendingMoney: 0 }).net]) expect(v).not.toContain("incomplete");
  });

  it("M4/M5 Pending COD names its basis or why it is withheld, and a scope with no orders says No orders", () => {
    const base = {
      currency: "PHP", spendMinor: 100_000n, metaPurchases: 0n, placed: 0, kept: 0, netCollectedMinor: { value: 0n }, costPerPlaced: { unavailable: "no orders" },
      collectedCpp: { unavailable: "no kept purchases" }, collectedRoasX100: { value: 0 }, settledPct: 0, mature: false, pendingMoney: 0,
      contribution: { unavailable: "needs your costs: cost of goods" }, pendingCod: { orders: 0, minor: 0n, basis: null, unavailable: null }, groups: null, underReturned: null,
      coverage: null, unmatched: null, provisional: 0, shippingChargedMinor: 0n, withheld: null, feed: { watermarkAt: null, metaSyncedAt: null },
      matched: { kept: 0, netCollectedMinor: { value: 0n }, collectedCpp: { unavailable: "no kept purchases" }, collectedRoasX100: { value: 0 }, pendingMoney: 0 },
    };
    const empty = homeLines(base as never);
    expect(empty.title).toContain("No orders");
    expect(empty.title).not.toMatch(/settled|still collecting/);
    expect(homeLines({ ...base, placed: 4, settledPct: 50 } as never).title).toContain("50% settled, still collecting");
    const cod = (p: object) => homeLines({ ...base, placed: 4, pendingCod: { orders: 2, ...p } } as never).pendingCod;
    expect(cod({ minor: 240_000n, basis: "merchandise", unavailable: null })).toBe("2 orders, PHP 2,400.00 delivered, not collected yet (merchandise value)");
    expect(cod({ minor: 240_000n, basis: "mixed", unavailable: null })).toBe("2 orders, PHP 2,400.00 delivered, not collected yet (COD due, or the merchandise value where COD due is missing)");
    expect(cod({ minor: null, basis: null, unavailable: "an amount could not be read" })).toBe("2 orders delivered, not collected yet (amount unavailable: an amount could not be read)");
  });

  it("campaign cells without a row, and with a failed read", async () => {
    const none = "Not in the POS report for these dates";
    expect(campaignCells(null)).toEqual({ placed: none, kept: none, cpp: none, roas: none });
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    expect((await read((tx) => posCampaigns(tx, brand, ex.scope, NOW))).columns?.has(EXAMPLE_IDS.campaign)).toBe(true);
    fault.columns = true;
    const cols = await read((tx) => posCampaigns(tx, brand, ex.scope, NOW));
    expect(cols).toEqual({ on: true, columns: null, error: POS_UNREADABLE });
    const cells = html(createElement(PosCampaignCells, { f: null, error: cols.error }));
    expect(cells.match(/Could not be read/g)).toHaveLength(4);
    expect(cells).not.toMatch(/>0<|NaN|null/);
  });

  it("two currencies on Home: one block each, never mixed", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    // version 1 values PHP and VND: a VND sale matched to a PHP ad account makes a second, VND, summary
    await ingest(ex.connectionId, { id: "900101960", ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adA, order_currency: "VND", cod: 500000, total_price: 500000 });
    const home = await read((tx) => posHome(tx, brand, ex.scope.accountIds, W, NOW));
    expect(home.summaries!.map((s) => s.currency).sort()).toEqual(["PHP", "VND"]);
    const out = html(createElement(PosHomeBlock, { home, window: W, reviewHref: "/r", owner: true }));
    const blocks = out.split("<article").slice(1);
    expect(blocks).toHaveLength(2);
    const php = blocks.find((b) => b.includes("Collected sales (Pancake POS) PHP"))!;
    const vnd = blocks.find((b) => b.includes("Collected sales (Pancake POS) VND"))!;
    expect(php).toContain("PHP 18,000.00");
    expect(php).not.toContain("VND");
    expect(vnd).not.toContain("PHP");
    expect(vnd).not.toMatch(/NaN|null|undefined/);
  });

  it("the correction action: the session's owner only, and only a choice the drawer offers", async () => {
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const conflict = await ingest(ex.connectionId, { id: "900101902", ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adB });
    const second = await ingest(ex.connectionId, { id: "900101905", ad_id: EXAMPLE_IDS.adB, p_utm_content: EXAMPLE_IDS.adA });
    const conflicts = async () => (await read((tx) => posUnmatched(tx, brand, ex.scope, "all", NOW))).counts.conflict;
    expect(await conflicts()).toBe(2);

    // no session: sign in first; a viewer or an operator (whatever role the form claims) is refused
    expect((await post({ orderId: conflict, choice: `ad:${EXAMPLE_IDS.adB}` })).url).toBe("/login");
    for (const who of [ids.users.viewer, ids.users.operator]) {
      await signInAs(who);
      const r = await post({ orderId: conflict, choice: `ad:${EXAMPLE_IDS.adB}`, role: "owner" });
      expect([r.error === null, r.msg]).toEqual([false, null]);
    }
    expect(await conflicts()).toBe(2);

    // the owner: a choice that is not one of the drawer's is refused before anything is read or written
    await signInAs(owner.id);
    for (const choice of ["", "ad:", "ad:12ab", `${EXAMPLE_IDS.adB}`, "adB", "unattributed ", "ad:1 or 1=1"]) {
      const r = await post({ orderId: conflict, choice });
      expect(r.error).toBe(choice === "unattributed " ? null : "Choose one of the ads on the order, or leave it unmatched.");
      if (choice === "unattributed ") {
        // the form value is trimmed as every field is: this one is a real "leave unmatched"
        expect(r.msg).toBe("The order is left unmatched.");
      }
    }
    expect(await conflicts()).toBe(1);
    // an ad the order did not carry is refused by correctMatch, and nothing changes
    const stranger = await post({ orderId: second, choice: `ad:${AD_UNKNOWN}` });
    expect(stranger.error).not.toBeNull();
    expect(stranger.msg).toBeNull();
    expect(await conflicts()).toBe(1);
    // one of the ads it carried: the order counts for it, and the page says so
    const ok = await post({ orderId: second, choice: `ad:${EXAMPLE_IDS.adA}` });
    expect([ok.error, ok.msg]).toEqual([null, "The order now counts for the ad you chose."]);
    expect(ok.url.startsWith(`/b/${brand}?unmatched=1&msg=`)).toBe(true);
    expect(await conflicts()).toBe(0);
  });
});
