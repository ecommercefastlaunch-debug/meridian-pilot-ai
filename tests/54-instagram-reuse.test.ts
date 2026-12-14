import { beforeAll, describe, expect, it } from "vitest";
import { db, DemoAdapter, drain, sys } from "./helpers";
import { grantScopes, ORGANIC_KINDS } from "./organic-helpers";
import { approvedAudience, at, baseAuthorization, countingFactory, cycleBrand, setNow, stampSync } from "./cycle-helpers";
import { candidateByKey, creativeRefusedReason, DRIVE_OFF, POSTS_OFF, refreshCandidates } from "@/autopilot/discovery";
import { saveSettings } from "@/autopilot/settings";
import { startLibrarySync } from "@/library/sync";
import { decisionEvidence } from "@/cycle/evidence";
import { manilaDate } from "@/cycle/clock";
import { addDaysLocal } from "@/domain/slots";
import { currentPlans, publishPlans, submitPlan, toAction, type PlanActionRow } from "@/cycle/plans";
import { revalidatePlans } from "@/cycle/revalidate";
import { runCutoff } from "@/cycle/cutoff";
import { checkInstagramEligibility, IG_MANY_OFFERS, IG_NO_OFFER, IG_NOT_CHECKED, IG_NOT_GRANTED, instagramSource, INSTAGRAM_OFF } from "@/reuse/instagram";
import { CYCLE_ACTIONS, saveCycleAuthorization } from "@/cycle/authorization";
import { ask } from "@/autopilot/chat";
import { resetEnvCache } from "@/lib/env";
import { MetaApiError } from "@/meta/errors";
import { adapterForConnection } from "@/meta";
import type { AdapterFactory } from "@/domain/executor";
import type { MetaAdapter } from "@/meta/types";
import type { DemoIds } from "@/demo/seed";
import { GraphAdapter } from "@/meta/graph-adapter";

/**
 * An Instagram post becomes an ad from its own media id (brief steps 7 and 9; decision 7). The source starts switched off;
 * once the owner ticks it, the brand's Instagram media are candidates, checked for identity, access, format, Meta's own
 * "can be promoted" answer, landing page and pixel, offered on the same calendar and slots as any test, read again once at
 * 10 PM, and launched with a creative that names the media and the account: never a Facebook id, never a re-upload.
 * Demo data only: the simulated adapter and the local test database.
 */

const TODAY = manilaDate(new Date());
const NOON = at(TODAY, "12:00");
const NEXT = addDaysLocal(TODAY, 1);
const NEXT2 = addDaysLocal(TODAY, 2);
const NEXT3 = addDaysLocal(TODAY, 3);
const NEXT4 = addDaysLocal(TODAY, 4);
const NEXT5 = addDaysLocal(TODAY, 5);
const NEXT6 = addDaysLocal(TODAY, 6);
const NEXT7 = addDaysLocal(TODAY, 7);
const NEXT8 = addDaysLocal(TODAY, 8);
const NEXT9 = addDaysLocal(TODAY, 9);
const INTEREST = { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance",
  targeting: { geo_locations: { countries: ["PH"] }, flexible_spec: [{ interests: [{ id: "demo_int_personal_finance" }] }] } } as const;
const SOURCES = ["drive", "posts", "instagram"];

let brand: string;
let acct: string;
let ids: DemoIds;
let owner: { id: string; role: "owner" };

async function sync(when: Date) {
  await setNow(when);
  await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
  await drain(undefined, 200, ORGANIC_KINDS);
}

beforeAll(async () => {
  const c = await cycleBrand();
  brand = c.brand; acct = c.acct; ids = c.ids; owner = c.owner;
  await DemoAdapter.seedOrganicFixture(db());
  await db()`delete from demo_meta_state where kind = 'post' and meta_id in ('demo_page_rd_hidden_1', 'demo_page_rd_ineligible_1')`;
  await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts"] }, "test"));
  await grantScopes("read_insights", "instagram_manage_insights");
  await sync(NOON);
  await stampSync(brand, acct, new Date(NOON.getTime() - 30 * 60_000));
}, 120_000);

/** Wraps the real adapter: `before` runs ahead of every call (it may throw), and launch writes are recorded as "op:id". */
function hookFactory(before: (prop: string, args: unknown[]) => void): { factory: AdapterFactory; writes: string[] } {
  const writes: string[] = [];
  const factory: AdapterFactory = async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          before(prop, args);
          if (/^(create|upload)/.test(prop)) writes.push(`${prop}:${String(args.find((a) => typeof a === "string"))}`);
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
  return { factory, writes };
}

const key = (media: string) => `instagram:${media}:${ids.offers.masterclass}`;

/** Plans exactly this candidate at noon on `day` (other sources set aside, so the Instagram media take the open slots). */
async function planned(candidateKey: string, day: string): Promise<PlanActionRow> {
  await setNow(at(day, "12:00"));
  await sys((tx) => refreshCandidates(tx, brand));
  await db()`update discovery_candidates set status = 'excluded' where brand_id = ${brand} and source <> 'instagram' and status = 'eligible'`;
  await stampSync(brand, acct, at(day, "11:30"));
  const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00")));
  const m = e.allowedMoves.find((x) => x.candidateKey === candidateKey);
  expect(m, `${candidateKey} offered`).toBeTruthy();
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Instagram case", actions: [{ move_id: m!.moveId }] }, at(day, "12:00"), "test"));
  expect(rejected).toEqual([]);
  const [p] = await sys((tx) => currentPlans(tx, brand, day));
  return p.actions.find((a) => a.kind === "launch_test" && a.candidateKey === candidateKey)!;
}

const actionOf = async (id: string) => toAction((await db()`select * from plan_actions where id = ${id}`)[0] as never);

/** Publishes at 8 PM and runs the 10 PM cutoff on `day`, counting every adapter call. */
async function cutoffOn(day: string) {
  await sys((tx) => publishPlans(tx, brand, at(day, "20:00"), "test"));
  await stampSync(brand, acct, at(day, "21:30"));
  await setNow(at(day, "22:00"));
  const counting = countingFactory();
  await runCutoff(brand, at(day, "22:00"), { caller: "test", factory: counting.factory });
  return counting;
}

async function planAndRun(candidateKey: string, day = TODAY) {
  const p = await planned(candidateKey, day);
  const counting = await cutoffOn(day);
  return { action: await actionOf(p.id), writes: counting.writes, reads: counting.reads };
}

describe("an Instagram post becomes an ad from its own media id", () => {
  it("Instagram is off until the owner ticks it", async () => {
    await sys((tx) => refreshCandidates(tx, brand));
    expect((await db()`select count(*)::int as n from discovery_candidates where source = 'instagram'`)[0].n).toBe(0);
  });

  it("a reel is offered, and a carousel Meta will not promote stays visible with its reason", async () => {
    await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
    await sys((tx) => refreshCandidates(tx, brand));
    const rows = await db()`select post_id, status, blocked_reason, asset_id from discovery_candidates where source = 'instagram' order by post_id`;
    expect(rows).toEqual([
      { post_id: "demo_ig_rd_carousel_1", status: "blocked", blocked_reason: "Meta says this Instagram post can't be promoted: This carousel has a product tag that can't be used in an ad (DEMO)", asset_id: null },
      { post_id: "demo_ig_rd_image_1", status: "eligible", blocked_reason: null, asset_id: null }, { post_id: "demo_ig_rd_reel_1", status: "eligible", blocked_reason: null, asset_id: null }]);
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, NOON));
    expect(e.allowedMoves.some((m) => m.proposed.sourceRef === "demo_ig_rd_carousel_1")).toBe(false);
    // the planner never sees an Instagram address (permalink or thumbnail) or an internal media id as a name
    const text = JSON.stringify(e);
    expect(text).not.toMatch(/instagram\.example|fixture:\/\/thumb|permalink|thumbnail/i);
    const reel = e.candidates.find((x) => x.key === key("demo_ig_rd_reel_1"))!;
    expect(reel).toMatchObject({ sourceType: "instagram", route: "explore", name: "60 seconds: how i check a deal." });
    // an Instagram reel is compared only with Instagram videos: none to compare with yet
    expect(reel.why).toMatch(/Organic: fewer than 3 comparable posts, so it is tried on the exploration route/);
  });

  it("the reel becomes an ad from its own media id: no Facebook id is made up and nothing is uploaded", async () => {
    const a = await planAndRun(key("demo_ig_rd_reel_1"));
    expect(a.action.execStatus, JSON.stringify([a.action.skipReason, a.action.receipt, a.writes])).toBe("executed");
    const [cr] = await db()`select data->'sent' as sent from demo_meta_state where kind = 'creative' order by data->>'updated_time' desc nulls last limit 1`;
    expect(cr.sent).toEqual({ objectStoryId: null, sourceInstagramMediaId: "demo_ig_rd_reel_1", instagramUserId: "demo_ig_rd", pageId: "demo_page_rd", videoId: null, imageHash: null, ctaType: "LEARN_MORE", linkUrl: "https://rdmorales.example/masterclass" });
    expect(a.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    // read once before anything was made, and the creative read back before switch-on
    expect(a.reads.filter((r) => r.startsWith("getInstagramMedia:")).length).toBeGreaterThanOrEqual(1);
    expect(a.reads.some((r) => r.startsWith("getCreative:"))).toBe(true);
    // the test's hypothesis names the post by its words, never an id
    const [t] = await db()<{ hypothesis: string; source: string; source_ref: string }[]>`select hypothesis, source, source_ref from discovery_tests where brand_id = ${brand} and source = 'instagram'`;
    expect(t).toMatchObject({ source: "instagram", source_ref: "demo_ig_rd_reel_1" });
    expect(t.hypothesis).toMatch(/^Instagram post \("60 seconds: how i check a deal\."\) can sell/);
    expect(t.hypothesis).not.toMatch(/demo_ig/);
  });

  it("denied reuse: Meta refuses the creative, the launch fails once and nothing replaces the post", async () => {
    await DemoAdapter.injectFault(db(), "deny", { type: "write_invalid", op: "createCreative", times: 1, message: "This media can't be used in an ad" });
    const a = await planAndRun(key("demo_ig_rd_image_1"), NEXT);
    expect(a.action.execStatus).toBe("failed");
    expect(a.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
    expect(a.writes.some((w) => /^(upload(Video|Image)|createAd):/.test(w))).toBe(false);
    expect((await db()`select state from discovery_tests where id = ${(a.action.receipt as { test_id: string }).test_id}`)[0].state).toBe("failed");
    // M6: nothing it created is left switched on
    const r = a.action.receipt as { batch_id: string; creativeRefused?: boolean; at: string };
    expect(r.creativeRefused).toBe(true);
    const made = (await db()<{ meta_id: string }[]>`select s.meta_id from launch_steps s join schedule_batches b on b.launch_id = s.launch_id where b.id = ${r.batch_id} and s.meta_id is not null`).map((x) => x.meta_id);
    expect(made.length).toBeGreaterThan(0);
    expect(await db()`select meta_id, data->>'status' as status from demo_meta_state where meta_id = any(${made}) and coalesce(data->>'status', 'PAUSED') <> 'PAUSED'`).toEqual([]);
    // the second night: the same media (the version Meta refused) is not offered again, and says why
    await setNow(at(NEXT2, "12:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    const why = creativeRefusedReason(new Date(r.at));
    expect(why).toMatch(/^Meta refused this creative on [A-Z][a-z]{2} \d{1,2}, \d{4}; it is not offered again until its source changes or 7 days have passed$/);
    expect(await sys((tx) => candidateByKey(tx, brand, key("demo_ig_rd_image_1")))).toMatchObject({ status: "blocked", blocked_reason: why });
    const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(NEXT2, "12:00")));
    expect(e.allowedMoves.some((m) => m.candidateKey === key("demo_ig_rd_image_1"))).toBe(false);
    // its source changes (a new caption): offered again
    await db()`update demo_meta_state set data = jsonb_set(data, '{caption}', to_jsonb(coalesce(data->>'caption', '') || ' (edited)')) where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    await sync(at(NEXT2, "12:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    expect(await sys((tx) => candidateByKey(tx, brand, key("demo_ig_rd_image_1")))).toMatchObject({ status: "eligible" });
  });


  it("another brand's Instagram account, and access lost after the plan, are both refused", async () => {
    const src = (await sys((tx) => instagramSource(tx, brand, "demo_ig_rd_reel_1")))!;
    const e = await sys((tx) => checkInstagramEligibility(tx, brand, { ...src, igUserId: "ig_other", igName: "@other" }, { adAccountId: acct, pageId: "demo_page_rd", igId: "demo_ig_rd", offerId: ids.offers.masterclass, destinationUrl: "https://rdmorales.example/masterclass" }, null));
    expect(e.reasons[0]).toBe("This Instagram post belongs to @other, which is not the Instagram account mapped to this brand");
    // the brand's own Instagram account, but not the one linked to the Page the ad runs under: its own sentence
    const page = await sys((tx) => checkInstagramEligibility(tx, brand, src, { adAccountId: acct, pageId: "demo_page_shop", igId: "demo_ig_rd", offerId: ids.offers.masterclass, destinationUrl: "https://rdmorales.example/masterclass" }, null));
    expect(page.reasons[0]).toBe("This Instagram post belongs to @rdmorales.demo, which is not linked to the Page this ad runs under");
    // the failed image test is closed: plan it again, then lose access
    await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${key("demo_ig_rd_image_1")}`;
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and source_ref = 'demo_ig_rd_image_1'`;
    const p = await planned(key("demo_ig_rd_image_1"), NEXT2);
    await DemoAdapter.injectFault(db(), "token_revoked", { type: "token_revoked" });
    await sync(at(NEXT2, "17:00"));
    await setNow(at(NEXT2, "18:00"));
    expect((await sys((tx) => revalidatePlans(tx, brand, at(NEXT2, "18:00")))).removed).toEqual([{ actionId: p.id, reason: expect.stringContaining("The post is no longer available") }]);
    await DemoAdapter.clearFaults(db());
    await db()`update meta_connections set status = 'active' where status <> 'active'`;
    await sync(at(NEXT2, "19:00"));
  });

  it("Meta says no at 10 PM: the launch is skipped with the reason and nothing is made; a throttled read defers it", async () => {
    await db()`update organic_sources set access = 'ok' where brand_id = ${brand}`;
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and source_ref = 'demo_ig_rd_image_1'`;
    await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${key("demo_ig_rd_image_1")}`;
    const p = await planned(key("demo_ig_rd_image_1"), NEXT3);
    // Meta's answer changes after the plan (the organic record still says eligible)
    await db()`update demo_meta_state set data = data || '{"eligible": false, "ineligible_reason": "Branded content without a partner (DEMO)"}'::jsonb where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    const c = await cutoffOn(NEXT3);
    expect(await actionOf(p.id)).toMatchObject({ execStatus: "skipped", skipReason: expect.stringContaining("Meta says this Instagram post can't be promoted: Branded content without a partner (DEMO)") });
    expect(c.writes).toEqual([]);
    await db()`update demo_meta_state set data = data || '{"eligible": true}'::jsonb - 'ineligible_reason' where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    // a throttle on the media read: deferred, nothing written
    const q = await planned(key("demo_ig_rd_image_1"), NEXT4);
    await DemoAdapter.injectFault(db(), "media_busy", { type: "throttle", path: "demo_ig_rd_image_1", times: 1, regainSeconds: 60 });
    const d = await cutoffOn(NEXT4);
    expect(await actionOf(q.id)).toMatchObject({ execStatus: "deferred" });
    expect(d.writes).toEqual([]);
    await DemoAdapter.clearFaults(db());
  });

  it("switched off again: the planned Instagram launch is removed at the re-check, and skipped at 10 PM if it was not", async () => {
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and source_ref = 'demo_ig_rd_image_1'`;
    await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${key("demo_ig_rd_image_1")}`;
    const p = await planned(key("demo_ig_rd_image_1"), NEXT5);
    await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts"] }, "test"));
    await setNow(at(NEXT5, "18:00"));
    expect((await sys((tx) => revalidatePlans(tx, brand, at(NEXT5, "18:00")))).removed).toEqual([{ actionId: p.id, reason: expect.stringContaining(INSTAGRAM_OFF) }]);
    // the next refresh keeps the rows visible, set aside with the reason
    await sys((tx) => refreshCandidates(tx, brand));
    expect((await db()`select distinct blocked_reason from discovery_candidates where brand_id = ${brand} and source = 'instagram' and status = 'blocked' and post_id <> 'demo_ig_rd_carousel_1'`).map((r) => r.blocked_reason)).toEqual([INSTAGRAM_OFF]);
    // planned on another day while on, switched off after the 6 PM re-check: the 10 PM run skips it and writes nothing
    await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
    const q = await planned(key("demo_ig_rd_image_1"), NEXT6);
    await setNow(at(NEXT6, "18:00"));
    expect((await sys((tx) => revalidatePlans(tx, brand, at(NEXT6, "18:00")))).removed).toEqual([]);
    await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts"] }, "test"));
    const c = await cutoffOn(NEXT6);
    expect(await actionOf(q.id)).toMatchObject({ execStatus: "skipped", skipReason: expect.stringContaining(INSTAGRAM_OFF) });
    expect(c.writes).toEqual([]);
    await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
  });
});

describe("more Instagram cases (J2 review)", () => {
  const reset = async (media: string) => {
    await db()`delete from meta_calls`; // each case starts with Meta's hourly call budget unused
    await db()`delete from lane_state`;
    await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and source_ref = ${media} and state <> 'cancelled'`;
    await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${key(media)}`;
  };

  it("an eligible row whose account is no longer granted, or whose offer no longer uses that account, is set aside at the next refresh", async () => {
    await sys((tx) => refreshCandidates(tx, brand));
    const eligible = async () => (await db()`select post_id from discovery_candidates where brand_id = ${brand} and source = 'instagram' and status = 'eligible' order by post_id`).map((r) => r.post_id);
    const reasons = async () => (await db()`select distinct blocked_reason from discovery_candidates where brand_id = ${brand} and source = 'instagram' and post_id = 'demo_ig_rd_image_1'`).map((r) => r.blocked_reason);
    expect(await eligible()).toContain("demo_ig_rd_image_1");
    const [grant] = await db()<{ id: string }[]>`select id from asset_grants where brand_id = ${brand} and kind = 'ig_account' and meta_id = 'demo_ig_rd'`;
    await db()`update asset_grants set brand_id = ${ids.brands.shop} where id = ${grant.id}`;
    try {
      await sys((tx) => refreshCandidates(tx, brand));
      expect(await eligible()).toEqual([]);
      expect(await reasons()).toEqual([IG_NOT_GRANTED]);
    } finally {
      await db()`update asset_grants set brand_id = ${brand} where id = ${grant.id}`;
    }
    await reset("demo_ig_rd_image_1");
    const [o] = await db()<{ default_ig_meta_id: string }[]>`select default_ig_meta_id from offers where id = ${ids.offers.masterclass}`;
    await db()`update offers set default_ig_meta_id = null where id = ${ids.offers.masterclass}`;
    try {
      await sys((tx) => refreshCandidates(tx, brand));
      // the stored rows named the masterclass offer: no longer offered, set aside with the reason
      expect((await db()`select status, blocked_reason from discovery_candidates where brand_id = ${brand} and key = ${key("demo_ig_rd_image_1")}`)[0]).toEqual({ status: "blocked", blocked_reason: IG_NO_OFFER });
      expect(await eligible()).toEqual([]);
    } finally {
      await db()`update offers set default_ig_meta_id = ${o.default_ig_meta_id} where id = ${ids.offers.masterclass}`;
    }
    await sys((tx) => refreshCandidates(tx, brand));
    expect(await eligible()).toContain("demo_ig_rd_image_1");
  });

  it("Part 2 final I5: a post is offered only when exactly one in-scope offer uses its account; the launch names the offer and its landing page", async () => {
    await reset("demo_ig_rd_image_1");
    const [{ name: offerName }] = await db()<{ name: string }[]>`select name from offers where id = ${ids.offers.masterclass}`;
    // a second in-scope offer on the same Instagram account: the post can no longer be paired with one offer
    const [o2] = await db()<{ id: string }[]>`insert into offers (brand_id, name, offer_type, markets, price_minor, currency, default_ig_meta_id, default_page_meta_id, approved_urls)
      values (${brand}, 'Second offer (DEMO)', 'product', ${["PH"]}, 60000, 'PHP', 'demo_ig_rd', 'demo_page_rd', ${["https://second.example/offer"]}) returning id`;
    const eligible = async () => (await db()`select post_id from discovery_candidates where brand_id = ${brand} and source = 'instagram' and status = 'eligible' order by post_id`).map((r) => r.post_id);
    try {
      await sys((tx) => saveSettings(tx, brand, { offerIds: [ids.offers.masterclass, o2.id] }, "test"));
      await sys((tx) => refreshCandidates(tx, brand));
      expect(await eligible()).toEqual([]);
      // still listed, set aside with the reason: the row stored for the masterclass and the row with no offer alike
      const rows = await db()<{ key: string; status: string; blocked_reason: string }[]>`select key, status, blocked_reason from discovery_candidates where brand_id = ${brand} and post_id = 'demo_ig_rd_image_1' order by key`;
      expect(rows).toEqual([
        { key: key("demo_ig_rd_image_1"), status: "blocked", blocked_reason: IG_MANY_OFFERS },
        { key: "instagram:demo_ig_rd_image_1:none", status: "blocked", blocked_reason: IG_MANY_OFFERS },
      ]);
      expect(IG_MANY_OFFERS).toBe("More than one offer uses this Instagram account, so Ads Pilot cannot tell which one this post is for");
      await setNow(at(addDaysLocal(TODAY, 10), "12:00"));
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(addDaysLocal(TODAY, 10), "12:00")));
      expect(e.allowedMoves.filter((m) => m.proposed.sourceType === "instagram")).toEqual([]);
    } finally {
      await sys((tx) => saveSettings(tx, brand, { offerIds: [ids.offers.masterclass] }, "test"));
      await db()`delete from discovery_candidates where brand_id = ${brand} and key like 'instagram:%:none'`;
    }
    // one offer again: offered, and the reason and the hypothesis name the offer and the landing page's host
    await sys((tx) => refreshCandidates(tx, brand));
    expect(await eligible()).toContain("demo_ig_rd_image_1");
    try {
      const p = await planned(key("demo_ig_rd_image_1"), addDaysLocal(TODAY, 10));
      expect(p.reason).toContain(` It is for ${offerName}; its button sends people to rdmorales.example. Starts `);
      expect(p.hypothesis).toContain(`can sell ${offerName}, its button sending people to rdmorales.example, at or below`);
      expect(p.reason).not.toMatch(/https?:/);
    } finally {
      // the plan is only read here: it is taken away so the cases below can plan the same post
      await db()`delete from daily_plans where brand_id = ${brand} and cycle_date = ${addDaysLocal(TODAY, 10)}`;
    }
  });

  it("C2: an Instagram post whose caption is only a link gets the neutral name on the card, in the reason and on the chat card", async () => {
    const day = addDaysLocal(TODAY, 10);
    await db()`update organic_posts set caption = 'https://shop.example.com/buy' where brand_id = ${brand} and source_id = 'demo_ig_rd_image_1'`;
    await reset("demo_ig_rd_image_1");
    try {
      const p = await planned(key("demo_ig_rd_image_1"), day);
      // the card's title reads the move's name (ui/autopilot-data.ts: an Instagram post has no library asset)
      const name = (p.proposed as { name?: string }).name;
      expect(name).toMatch(/^an Instagram post( from .+)?$/);
      expect(p.reason?.startsWith(`Test ${name} at `)).toBe(true);
      expect(p.reason).not.toContain("Test  at");
      const before = process.env.CHAT_PROVIDER;
      process.env.CHAT_PROVIDER = "api"; resetEnvCache();
      const t = await ask(brand, owner, { threadId: null, clientId: "ig-card-link-0001-xxxx", text: "Which creatives should I test next?", context: { account: acct } })
        .finally(() => { if (before === undefined) delete process.env.CHAT_PROVIDER; else process.env.CHAT_PROVIDER = before; resetEnvCache(); });
      const items = t.cards?.kind === "candidates" ? t.cards.items : [];
      const img = items.find((i) => i.source === "Instagram post" && i.hook === "https://shop.example.com/buy");
      expect(img, JSON.stringify(items.map((i) => i.name))).toBeTruthy();
      expect(img!.name).toMatch(/^an Instagram post( from .+)?$/);
    } finally {
      await db()`delete from daily_plans where brand_id = ${brand} and cycle_date = ${day}`;
      await db()`update organic_posts set caption = 'Masterclass doors open soon.' where brand_id = ${brand} and source_id = 'demo_ig_rd_image_1'`;
    }
  });

  it("Meta's owner of the media, when it reports one, must be the account the post was planned under (carried item, A3)", async () => {
    // Meta names another owner at 10 PM: refused with the mapping sentence, nothing is created
    await reset("demo_ig_rd_image_1");
    const day = addDaysLocal(TODAY, 20);
    // the reel's test from the cases above holds the one test slot: set aside here and put back at the end
    const open = await db()<{ id: string; state: string }[]>`select id, state from discovery_tests where brand_id = ${brand} and state <> 'cancelled'`;
    await db()`update discovery_tests set state = 'cancelled' where id = any(${open.map((t) => t.id)})`;
    try {
    const p = await planned(key("demo_ig_rd_image_1"), day);
    await db()`update demo_meta_state set data = data || '{"owner": "ig_someone_else"}'::jsonb where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    try {
      const c = await cutoffOn(day);
      expect(await actionOf(p.id)).toMatchObject({ execStatus: "skipped", skipReason: "This Instagram post belongs to another Instagram account, which is not the Instagram account mapped to this brand" });
      expect(c.writes).toEqual([]);
    } finally {
      await db()`update demo_meta_state set data = data - 'owner' where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    }
    // Meta returns no owner: judged on the stored record exactly as before, and the launch runs
    await reset("demo_ig_rd_image_1");
    const day2 = addDaysLocal(TODAY, 21);
    const q = await planned(key("demo_ig_rd_image_1"), day2);
    await sys((tx) => publishPlans(tx, brand, at(day2, "20:00"), "test"));
    await stampSync(brand, acct, at(day2, "21:30"));
    await setNow(at(day2, "22:00"));
    const noOwner: AdapterFactory = async (connectionId, priority) => {
      const inner = await adapterForConnection(connectionId, priority);
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (prop !== "getInstagramMedia" || typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            const m = await v.apply(target, args);
            return m && !("missing" in m) ? { ...m, metaOwnerId: null } : m;
          };
        },
      }) as MetaAdapter;
    };
    await runCutoff(brand, at(day2, "22:00"), { caller: "test", factory: noOwner });
    const a = await actionOf(q.id);
    expect(a.execStatus, JSON.stringify([a.skipReason, a.receipt])).toBe("executed");
    await db()`update discovery_tests set state = 'cancelled' where id = ${(a.receipt as { test_id: string }).test_id}`;
    } finally {
      for (const t of open) await db()`update discovery_tests set state = ${t.state} where id = ${t.id}`;
    }
  });

  it("Meta refuses the 10 PM read (not a throttle): skipped with a fixed sentence, Meta's own text only in the receipt", async () => {
    await reset("demo_ig_rd_image_1");
    const p = await planned(key("demo_ig_rd_image_1"), NEXT7);
    await sys((tx) => publishPlans(tx, brand, at(NEXT7, "20:00"), "test"));
    await stampSync(brand, acct, at(NEXT7, "21:30"));
    await setNow(at(NEXT7, "22:00"));
    const counting = countingFactory({ fail: { demo_ig_rd: () => new MetaApiError("permission", "(#10) Raw Meta text https://graph.example/x access_token=abc", { code: 10 }) } });
    await runCutoff(brand, at(NEXT7, "22:00"), { caller: "test", factory: counting.factory });
    const a = await actionOf(p.id);
    expect(a).toMatchObject({ execStatus: "skipped", skipReason: IG_NOT_CHECKED });
    expect(IG_NOT_CHECKED).toBe("The Instagram post could not be checked with Meta, so it was not sent. The next plan can offer it again.");
    expect(a.receipt).toMatchObject({ outcome: "skipped", detail: expect.stringContaining("Raw Meta text") });
    expect(counting.writes).toEqual([]);
  });

  it("a switch-on whose answer is lost: the Instagram test stays unknown with its money held", async () => {
    await reset("demo_ig_rd_image_1");
    const p = await planned(key("demo_ig_rd_image_1"), NEXT8);
    await sys((tx) => publishPlans(tx, brand, at(NEXT8, "20:00"), "test"));
    await stampSync(brand, acct, at(NEXT8, "21:30"));
    await setNow(at(NEXT8, "22:00"));
    let activated = false;
    const h = hookFactory((prop, args) => {
      if (prop === "setStatus" && args[2] === "ACTIVE") activated = true;
      if (prop === "getObject" && args[0] === "adset" && activated) throw new MetaApiError("transient", "Meta is temporarily unavailable");
    });
    await runCutoff(brand, at(NEXT8, "22:00"), { caller: "test", factory: h.factory });
    const a = await actionOf(p.id);
    expect(a.execStatus).toBe("ambiguous");
    const [t] = await db()<{ state: string; batch_id: string }[]>`select state, batch_id from discovery_tests where id = ${(a.receipt as { test_id: string }).test_id}`;
    expect(t.state).toBe("unknown");
    const [res] = await db()<{ status: string }[]>`select r.status from budget_reservations r join schedule_batches b on b.proposal_id = r.proposal_id where b.id = ${t.batch_id}`;
    expect(res.status).toBe("held");
    // nothing was re-sent: one creative from the media id, one campaign, ad set and ad
    for (const op of ["createCampaign", "createAdSet", "createCreative", "createAd"]) expect(h.writes.filter((w) => w.startsWith(`${op}:`))).toHaveLength(1);
    await db()`update discovery_tests set state = 'cancelled' where id = ${(a.receipt as { test_id: string }).test_id}`;
  });

  it("a second audience for a reel testing to broad: never offered while Instagram is off; with it on, one campaign, ad set and ad from the media id", async () => {
    await db()`delete from meta_calls`;
    await db()`delete from lane_state`;
    // the reel's broad test (TODAY) is open; the owner allows second audiences and approved one
    await db()`update discovery_tests set state = 'testing' where brand_id = ${brand} and source_ref = 'demo_ig_rd_reel_1' and audience_ref = 'broad' and state <> 'cancelled'`;
    await db()`update discovery_candidates set status = 'testing' where brand_id = ${brand} and key = ${key("demo_ig_rd_reel_1")}`;
    await sys((tx) => saveCycleAuthorization(tx, brand, { ...baseAuthorization(acct), actions: [...CYCLE_ACTIONS], expiresAt: at("2027-06-30", "00:00") }, owner));
    await approvedAudience(brand, acct, INTEREST);
    const day = NEXT9;
    await setNow(at(day, "12:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    await db()`update discovery_candidates set status = 'excluded' where brand_id = ${brand} and source <> 'instagram' and status = 'eligible'`;
    await stampSync(brand, acct, at(day, "11:30"));
    const second = (e: Awaited<ReturnType<typeof decisionEvidence>>) => e.allowedMoves.find((m) => m.candidateKey === key("demo_ig_rd_reel_1") && m.proposed.audienceRef === "interest:interest");
    // switched off: no second-audience line for the Instagram candidate
    await sys((tx) => saveSettings(tx, brand, { creativeSources: ["drive", "posts"] }, "test"));
    expect(second(await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00"))))).toBeUndefined();
    await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
    const m = second(await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00"))));
    expect(m, "the reel's second audience is offered").toBeTruthy();
    const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Second audience", actions: [{ move_id: m!.moveId }] }, at(day, "12:00"), "test"));
    expect(rejected).toEqual([]);
    const [p] = await sys((tx) => currentPlans(tx, brand, day));
    const planned2 = p.actions.find((a) => a.moveId === m!.moveId)!;
    const c = await cutoffOn(day);
    const a = await actionOf(planned2.id);
    expect(a, JSON.stringify([a.skipReason, a.receipt])).toMatchObject({ execStatus: "executed", audienceRef: "interest:interest" });
    // identity and eligibility were read again; one campaign, one ad set, one ad, one creative from the media id; nothing uploaded
    expect(c.reads.some((r) => r.startsWith("getInstagramMedia:"))).toBe(true);
    for (const op of ["createCampaign", "createAdSet", "createCreative", "createAd"]) expect(c.writes.filter((w) => w.startsWith(`${op}:`))).toHaveLength(1);
    expect(c.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    const r = a.receipt as { ad: string; adset: string };
    const [ad] = await db()`select data->>'creative_id' as creative from demo_meta_state where kind = 'ad' and meta_id = ${r.ad}`;
    const [cr] = await db()`select data->'sent' as sent from demo_meta_state where kind = 'creative' and meta_id = ${ad.creative}`;
    expect(cr.sent).toMatchObject({ objectStoryId: null, sourceInstagramMediaId: "demo_ig_rd_reel_1", instagramUserId: "demo_ig_rd", videoId: null, imageHash: null });
    const [adset] = await db()`select data->'targeting'->'flexible_spec' as spec from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
    expect(adset.spec).toEqual([{ interests: [{ id: "demo_int_personal_finance" }] }]);
    await sys((tx) => saveCycleAuthorization(tx, brand, baseAuthorization(acct), owner));
  });

  it("the chat card never names a candidate by its key: an Instagram post with no caption is 'an Instagram post'", async () => {
    await db()`update organic_posts set caption = null where brand_id = ${brand} and source_id = 'demo_ig_rd_image_1'`;
    await reset("demo_ig_rd_image_1");
    await db()`update discovery_candidates set status = 'excluded' where brand_id = ${brand} and source <> 'instagram'`;
    // the chat's demo reading (as tests/26): the fixture reply asks the server for the verified candidate cards
    const before = process.env.CHAT_PROVIDER;
    process.env.CHAT_PROVIDER = "api"; resetEnvCache();
    const t = await ask(brand, owner, { threadId: null, clientId: "ig-card-0001-xxxxxxxx", text: "Which creatives should I test next?", context: { account: acct } })
      .finally(() => { if (before === undefined) delete process.env.CHAT_PROVIDER; else process.env.CHAT_PROVIDER = before; resetEnvCache(); });
    expect(t.cards?.kind).toBe("candidates");
    const items = t.cards!.kind === "candidates" ? t.cards!.items : [];
    const img = items.find((i) => i.source === "Instagram post" && i.hook === null);
    expect(img, JSON.stringify(items.map((i) => i.name))).toBeTruthy();
    expect(img!.name).toMatch(/^an Instagram post( from .+)?$/);
    for (const i of items) expect(i.name).not.toMatch(/^(instagram|post|drive):|demo_ig_|demo_page_/);
  });
});

describe("the live creative body for an Instagram post (UNVERIFIED against Meta: docs/meta-capabilities.md)", () => {
  const spec = { name: "IG", pageId: "111", instagramUserId: "222", sourceInstagramMediaId: "333", ctaType: "LEARN_MORE", linkUrl: "https://shop.example/x", primaryText: "", headline: "", description: "", clientRef: "ig-test" };
  it("names the media and its account, never a story, a video or an image", async () => {
    const posts: Array<{ path: string; form: URLSearchParams }> = [];
    const g = new GraphAdapter("TOKEN", undefined, async (u, init) => {
      posts.push({ path: new URL(String(u)).pathname, form: new URLSearchParams(String(init?.body ?? "")) });
      return new Response(JSON.stringify({ id: "999" }));
    });
    await g.createCreative("act_1", spec);
    expect(posts).toHaveLength(1);
    const f = Object.fromEntries([...posts[0].form].filter(([k]) => k !== "access_token" && k !== "appsecret_proof"));
    expect(posts[0].path).toMatch(/\/act_1\/adcreatives$/);
    expect(f).toEqual({ object_id: "111", instagram_user_id: "222", source_instagram_media_id: "333", call_to_action: JSON.stringify({ type: "LEARN_MORE", value: { link: "https://shop.example/x" } }), name: f.name });
    expect(Object.keys(f)).not.toContain("instagram_actor_id");
  });
  it("refuses a body without the account, with a non-numeric id, or mixed with another source", async () => {
    const g = new GraphAdapter("TOKEN", undefined, async () => { throw new Error("must not be sent"); });
    await expect(g.createCreative("act_1", { ...spec, instagramUserId: null })).rejects.toThrow("An Instagram post needs the Instagram account it belongs to");
    await expect(g.createCreative("act_1", { ...spec, sourceInstagramMediaId: "demo_ig_rd_reel_1" })).rejects.toThrow("Refused a Meta id that is not a numeric Graph id");
    await expect(g.createCreative("act_1", { ...spec, objectStoryId: "111_444" })).rejects.toThrow(/reused as it is/);
  });
});


describe("a creative source unticked in Limits stops its candidates, as Instagram does (Part 2 final I4)", () => {
  /** Plans exactly this candidate at noon on `day`: every other offered row is set aside for the plan, then put back. */
  async function plannedOnly(candidateKey: string, day: string): Promise<PlanActionRow> {
    await setNow(at(day, "12:00"));
    await sys((tx) => refreshCandidates(tx, brand));
    const others = (await db()<{ id: string }[]>`update discovery_candidates set status = 'excluded' where brand_id = ${brand} and status = 'eligible' and key <> ${candidateKey} returning id`).map((r) => r.id);
    try {
      await stampSync(brand, acct, at(day, "11:30"));
      const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(day, "12:00")));
      const m = e.allowedMoves.find((x) => x.candidateKey === candidateKey);
      expect(m, `${candidateKey} offered`).toBeTruthy();
      const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Source case", actions: [{ move_id: m!.moveId }] }, at(day, "12:00"), "test"));
      expect(rejected).toEqual([]);
      const [p] = await sys((tx) => currentPlans(tx, brand, day));
      return p.actions.find((a) => a.kind === "launch_test" && a.candidateKey === candidateKey)!;
    } finally {
      await db()`update discovery_candidates set status = 'eligible' where id = any(${others})`;
    }
  }

  const cases = [
    { source: "post", box: "posts", reason: POSTS_OFF, day: 12 },
    { source: "drive", box: "drive", reason: DRIVE_OFF, day: 16 },
  ] as const;
  for (const c of cases) {
    it(`${c.source}: blocked at refresh with "${c.reason}", not offered at noon, removed at the 6 PM re-check and skipped at 10 PM`, async () => {
      await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and state not in ('cancelled', 'failed')`;
      await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
      // the Instagram cases above set the other sources aside (excluded): they are put back, and the refresh judges them again
      await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and source = ${c.source} and status = 'excluded'`;
      await sys((tx) => refreshCandidates(tx, brand));
      const [top] = await db()<{ key: string }[]>`select key from discovery_candidates where brand_id = ${brand} and source = ${c.source} and status = 'eligible' order by rank desc, key limit 1`;
      expect(top, `an eligible ${c.source} candidate`).toBeTruthy();
      const off = SOURCES.filter((x) => x !== c.box);
      try {
        // planned while on, unticked before 6 PM: the re-check removes it with the reason
        const d1 = addDaysLocal(TODAY, c.day);
        const p = await plannedOnly(top.key, d1);
        await sys((tx) => saveSettings(tx, brand, { creativeSources: off }, "test"));
        await setNow(at(d1, "18:00"));
        expect((await sys((tx) => revalidatePlans(tx, brand, at(d1, "18:00")))).removed).toEqual([{ actionId: p.id, reason: expect.stringContaining(c.reason) }]);
        // the next refresh keeps the rows listed, set aside with the reason, and the noon evidence offers none of them
        await sys((tx) => refreshCandidates(tx, brand));
        const rows = await db()<{ status: string; blocked_reason: string | null }[]>`select status, blocked_reason from discovery_candidates where brand_id = ${brand} and key = ${top.key}`;
        expect(rows).toEqual([{ status: "blocked", blocked_reason: c.reason }]);
        expect((await db()`select count(*)::int as n from discovery_candidates where brand_id = ${brand} and source = ${c.source} and status = 'eligible'`)[0].n).toBe(0);
        const d2 = addDaysLocal(TODAY, c.day + 1);
        await setNow(at(d2, "12:00"));
        await stampSync(brand, acct, at(d2, "11:30"));
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, at(d2, "12:00")));
        expect(e.allowedMoves.filter((m) => m.proposed.sourceType === c.source)).toEqual([]);
        // a row still marked eligible (stored before the refresh saw the box unticked) is filtered from the evidence too
        await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${top.key}`;
        const e2 = await sys((tx) => decisionEvidence(tx, brand, acct, at(d2, "12:00")));
        expect(e2.allowedMoves.filter((m) => m.candidateKey === top.key)).toEqual([]);
        // planned on another day while on, unticked after the 6 PM re-check: the 10 PM run skips it and writes nothing
        await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
        const d3 = addDaysLocal(TODAY, c.day + 2);
        const q = await plannedOnly(top.key, d3);
        await setNow(at(d3, "18:00"));
        expect((await sys((tx) => revalidatePlans(tx, brand, at(d3, "18:00")))).removed).toEqual([]);
        await sys((tx) => saveSettings(tx, brand, { creativeSources: off }, "test"));
        const run = await cutoffOn(d3);
        expect(await actionOf(q.id)).toMatchObject({ execStatus: "skipped", skipReason: expect.stringContaining(c.reason) });
        expect(run.writes).toEqual([]);
      } finally {
        await sys((tx) => saveSettings(tx, brand, { creativeSources: SOURCES }, "test"));
      }
    });
  }
});
