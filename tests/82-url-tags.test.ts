import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, freshDemo, sys } from "./helpers";
import { makePausedLaunch } from "./flows";
import { enableAttribution, without0019 } from "./pos-helpers";
import type { DemoIds } from "@/demo/seed";
import { makeDemoVideo } from "@/demo/seed";
import { ASH, editorDropsThreeHooks, setupSideHustle } from "@/demo/side-hustle";
import { FixtureDriveClient } from "@/drive/fixture";
import { proposeLaunch } from "@/agents/strategist";
import { setAgentProvider } from "@/agents/llm";
import { addDaysLocal, localDate } from "@/domain/slots";
import { approveBatch, createBatch, executeItem, getItems, type ItemRow } from "@/domain/schedule";
import { approveFolderBatch, createFolderBatch, saveFolderSettings, type FolderSettings } from "@/launch/batch";
import { startLibrarySync } from "@/library/sync";
import { createReuseBatch } from "@/reuse/post";
import { buildUrlTags, HELPER_URL_TAGS, LEGACY_URL_TAGS, urlTagsFor } from "@/domain/url-tags";

/**
 * Task 13 of the sales attribution plan: one builder for the url_tags of NEW ads Ads Pilot launches. Off (no row, a row
 * without both `enabled` and `tag_helper`, 0019 absent, or any failure to read the switch) it gives today's string byte for
 * byte; on, it adds
 * the ad set id and leaves out any parameter the destination link already sets. Post-reuse ads keep sending no tags (R5).
 * Every launch runs against the simulated Meta adapter; the tests read what that adapter stored.
 */
const TODAY = "utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_content={{ad.id}}";

describe("the builder", () => {
  it("A2.8 one builder, macros intact, collisions reported", async () => {
    expect(buildUrlTags({ helperOn: false, destinationUrl: "https://shop.example/p?utm_content=x" })).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
    expect(buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p" }).tags)
      .toBe("utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}");
    const c = buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p?utm_content=promo&ref=1" });
    expect(c.tags).toBe("utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}");
    expect(c.warnings).toEqual(["This link already sets utm_content; this ad cannot be told apart from others using the link"]);
    const src = (f: string) => readFileSync(f, "utf8");
    for (const f of ["src/agents/strategist.ts", "src/domain/schedule.ts", "src/launch/publish.ts"]) expect(src(f)).not.toContain("utm_source=facebook");
  });

  it("today's string and the helper's are the exact values, macros never encoded", () => {
    expect(LEGACY_URL_TAGS).toBe(TODAY);
    expect(HELPER_URL_TAGS).toBe("utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}&utm_term={{adset.id}}");
    for (const url of [null, "", "not a link", "https://shop.example/p", "https://shop.example/p?ref=1#utm_content=x", "https://shop.example/p?UTM_CONTENT=x"]) {
      expect(buildUrlTags({ helperOn: false, destinationUrl: url })).toEqual({ tags: TODAY, warnings: [] });
      expect(buildUrlTags({ helperOn: true, destinationUrl: url })).toEqual({ tags: HELPER_URL_TAGS, warnings: [] });
    }
    expect(HELPER_URL_TAGS).not.toMatch(/%7B|%7D/i);
  });

  it("each other parameter the link already sets is left as the link has it, in the helper's order", () => {
    const r = buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p?utm_term=t&utm_source=newsletter&utm_campaign=c&utm_medium=email" });
    expect(r.tags).toBe("utm_content={{ad.id}}");
    expect(r.warnings).toEqual([
      "This link already sets utm_source; the tag was left as the link has it",
      "This link already sets utm_medium; the tag was left as the link has it",
      "This link already sets utm_campaign; the tag was left as the link has it",
      "This link already sets utm_term; the tag was left as the link has it",
    ]);
    // an empty value still counts as set: the helper never overwrites the link
    expect(buildUrlTags({ helperOn: true, destinationUrl: "https://shop.example/p?utm_term=" }).tags).toBe("utm_source=facebook&utm_medium=paid&utm_content={{ad.id}}&utm_campaign={{campaign.id}}");
  });
});

let ids: DemoIds;
let owner: { id: string; role: string };
const MC = () => ids.brands.masterclass;
const SH = () => ids.brands.sidehustle;
const PAGE = "demo_page_rd";
const HIDDEN = `${PAGE}_hidden_1`;
const FOLDER = "fld_url_tags";

/** Sets the brand's two switches; the helper is on only when both are. */
const setSwitches = (brandId: string, enabled: boolean, helper: boolean) =>
  db()`update attribution_settings set enabled = ${enabled}, tag_helper = ${helper} where brand_id = ${brandId}`;
/** What a launch planned (plan.url_tags) and what the simulated Meta stored on each creative the launch made. */
async function launchTags(launchId: string) {
  const [l] = await db()<{ tags: string | null }[]>`select plan->>'url_tags' as tags from launches where id = ${launchId}`;
  const creatives = await db()<{ data: Record<string, unknown> }[]>`select d.data from launch_steps s join demo_meta_state d on d.meta_id = s.meta_id
    where s.launch_id = ${launchId} and s.step_key like 'creative:%' and s.status = 'done' order by s.step_key`;
  return { plan: l?.tags ?? null, creatives: creatives.map((c) => ({
    urlTags: (c.data.url_tags as string | null | undefined) ?? null,
    storyId: (c.data.story_id as string | null | undefined) ?? null,
    sentStory: ((c.data.sent as Record<string, unknown> | undefined)?.objectStoryId as string | null | undefined) ?? null,
  })) };
}

/** Each launch starts with the experiment allocation free again (earlier launches' ad sets count as ended). */
async function freeAllocation() {
  await db()`update budget_reservations set status = 'released' where status in ('held','committed')`;
  await db()`update meta_objects set end_time = now() - interval '1 day' where level = 'adset'`;
  await db()`update schedule_items set status = 'completed' where status in ('meta_scheduled','eligible','delivering','paused_draft_verified')`;
  await db()`delete from meta_calls`;
}

let approvedLink: string;
async function folderSettings(): Promise<FolderSettings> {
  const today = localDate("Asia/Manila", new Date());
  return {
    adAccountId: "act_demo_ph", pageId: PAGE, destinationUrl: approvedLink, countries: ["PH"], ageMin: 21, ageMax: 55, placements: "advantage",
    budgetBasis: "daily", budgetMinor: 50_000n, startDate: addDaysLocal(today, 2), startTime: "09:00", endDate: addDaysLocal(today, 5), endTime: "21:00", campaignMode: "new",
  };
}

/** Launch from folder (executeFolderBatch, src/launch/publish.ts) with one new video. Returns the launch id. */
async function folderLaunch(): Promise<string> {
  await freeAllocation();
  const batchId = await sys((tx) => createFolderBatch(tx, { brandId: MC(), userId: ids.users.owner, offerId: ids.offers.masterclass, links: [`https://drive.google.com/drive/folders/${FOLDER}`], paths: [], remember: false }));
  await drain(undefined, 40, ["launch_scan", "launch_import", "launch_covers"]);
  await sys(async (tx) => saveFolderSettings(tx, MC(), batchId, await folderSettings(), ids.users.owner));
  const [b] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${batchId}`;
  await sys((tx) => approveFolderBatch(tx, MC(), batchId, b.version, owner));
  await drain(undefined, 30, ["launch_batch_execute"]);
  const [done] = await db()<{ status: string; launch_id: string | null }[]>`select status, launch_id from schedule_batches where id = ${batchId}`;
  expect(done.status).toBe("scheduled");
  return done.launch_id!;
}

/** Existing-post reuse through the same folder path: its creative is made from the post id and carries no tags. */
async function postReuseLaunch(): Promise<string> {
  await freeAllocation();
  const [a] = await db()<{ asset_id: string }[]>`select asset_id from library_asset_keys where key_kind = 'story' and meta_key = ${HIDDEN}`;
  const batchId = await sys((tx) => createReuseBatch(tx, { brandId: MC(), userId: ids.users.owner, offerId: ids.offers.masterclass, assetId: a.asset_id, purpose: "reuse_post" }));
  await sys(async (tx) => saveFolderSettings(tx, MC(), batchId, { ...(await folderSettings()), pageId: PAGE }, ids.users.owner));
  await drain(undefined, 20, ["reuse_check", "audience_propose"]);
  const [b] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${batchId}`;
  await sys((tx) => approveFolderBatch(tx, MC(), batchId, b.version, owner));
  await drain(undefined, 20, ["launch_batch_execute"]);
  const [done] = await db()<{ status: string; launch_id: string | null }[]>`select status, launch_id from schedule_batches where id = ${batchId}`;
  expect(done.status).toBe("scheduled");
  return done.launch_id!;
}

let scheduled: ItemRow[];
/** A scheduled test (executeItem, src/domain/schedule.ts) run now. Returns the launch id. */
async function scheduleLaunch(n: number): Promise<string> {
  await freeAllocation();
  const it = scheduled[n];
  const [cur] = await db()<ItemRow[]>`select * from schedule_items where id = ${it.id}`;
  expect(await executeItem(cur.id, cur.version)).toMatchObject({ status: "meta_scheduled" });
  const [after] = await db()<{ launch_id: string }[]>`select launch_id from schedule_items where id = ${it.id}`;
  return after.launch_id;
}

let budget = 100_000n;
/** A launch planned by the strategist (proposeLaunch, src/agents/strategist.ts) and created paused. */
async function strategistLaunch(): Promise<string> {
  await freeAllocation();
  return (await makePausedLaunch(ids, budget++)).launchId;
}

beforeAll(async () => {
  ids = await freshDemo();
  owner = { id: ids.users.owner, role: "owner" };
  [{ link: approvedLink }] = await db()<{ link: string }[]>`select approved_urls[1] as link from offers where id = ${ids.offers.masterclass}`;
  // the scheduled path: three hooks on the side hustle brand, approved once, each executed in its own state below
  const ctx = await setupSideHustle(ids);
  await db()`update launch_templates set expires_at = null where id = ${ctx.templateId}`;
  const batchId = await editorDropsThreeHooks(ctx.connectionId, ctx.mappingId);
  const [bv] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${batchId}`;
  await sys((tx) => approveBatch(tx, batchId, bv.version, { id: ids.users.approver, role: "approver" }));
  scheduled = (await sys((tx) => getItems(tx, batchId))).sort((x, y) => x.slot_start!.getTime() - y.slot_start!.getTime());
  expect(scheduled).toHaveLength(3);
  // a fourth scheduled test from the same template, for the "attribution off, helper on" state
  const again = await sys((tx) => createBatch(tx, { brandId: SH(), templateId: ctx.templateId, videoIds: [scheduled[0].video_id!], source: "dashboard", requestedBy: `user:${ids.users.owner}` }));
  await drain(undefined, 10, ["schedule_prepare"]);
  const [av] = await db()<{ version: number }[]>`select version from schedule_batches where id = ${again.batchId}`;
  await sys((tx) => approveBatch(tx, again.batchId, av.version, { id: ids.users.approver, role: "approver" }));
  scheduled.push(...(await sys((tx) => getItems(tx, again.batchId))));
  expect(scheduled).toHaveLength(4);
  // the folder path: one new video in a simulated Drive folder the brand's Drive connection can see
  const clip = await makeDemoVideo(3, "A");
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, FOLDER, "URL tags", null, [ASH.inbox, ASH.editor]);
    await FixtureDriveClient.putFile(tx, { fileId: "lf_url_tags_video", parentId: FOLDER, name: "tags-hook.mp4", bytes: clip, owner: ASH.editor, visibleTo: [ASH.inbox, ASH.editor] });
  });
  // the post-reuse path needs the library (Page posts)
  await sys((tx) => startLibrarySync(tx, MC(), { reason: "manual" }));
  await drain(undefined, 200, ["library_sync", "library_history", "library_thumbs", "media_download"]);
}, 300_000);

// these cases run in order: each starts from the switches the case before left (no row, then rows, then helper states)
describe("launch paths", () => {
  it("with no settings row every launch path sends today's string", async () => {
    expect(await db()`select 1 from attribution_settings where brand_id = any(${[MC(), SH()]})`).toHaveLength(0);
    for (const launchId of [await strategistLaunch(), await scheduleLaunch(0), await folderLaunch()]) {
      const t = await launchTags(launchId);
      expect(t.plan).toBe(TODAY);
      expect(t.creatives.length).toBeGreaterThan(0);
      for (const c of t.creatives) expect(c.urlTags).toBe(TODAY);
    }
  }, 180_000);

  it("with the helper off every launch path sends today's string", async () => {
    await enableAttribution(MC(), ids.users.owner);
    await enableAttribution(SH(), ids.users.owner);
    const rows = await db()<{ enabled: boolean; tag_helper: boolean }[]>`select enabled, tag_helper from attribution_settings where brand_id = any(${[MC(), SH()]})`;
    expect(rows).toEqual([{ enabled: true, tag_helper: false }, { enabled: true, tag_helper: false }]);
    for (const launchId of [await strategistLaunch(), await scheduleLaunch(1), await folderLaunch()]) {
      const t = await launchTags(launchId);
      expect(t.plan).toBe(LEGACY_URL_TAGS);
      expect(t.creatives.length).toBeGreaterThan(0);
      for (const c of t.creatives) expect(c.urlTags).toBe(LEGACY_URL_TAGS);
    }
  }, 180_000);

  it("with attribution off and tag_helper on every launch path sends today's string", async () => {
    await setSwitches(MC(), false, true);
    await setSwitches(SH(), false, true);
    for (const launchId of [await strategistLaunch(), await scheduleLaunch(3), await folderLaunch()]) {
      const t = await launchTags(launchId);
      expect(t.plan).toBe(LEGACY_URL_TAGS);
      expect(t.creatives.length).toBeGreaterThan(0);
      for (const c of t.creatives) expect(c.urlTags).toBe(LEGACY_URL_TAGS);
    }
    await setSwitches(MC(), true, false);
    await setSwitches(SH(), true, false);
  }, 180_000);

  it("R5 a post-reuse launch sends no tags and keeps its post, helper on or off", async () => {
    for (const on of [false, true]) {
      await setSwitches(MC(), true, on);
      const t = await launchTags(await postReuseLaunch());
      expect(t.plan).toBe(on ? HELPER_URL_TAGS : LEGACY_URL_TAGS); // the plan's tags are never sent for a post
      expect(t.creatives).toEqual([{ urlTags: null, storyId: HIDDEN, sentStory: HIDDEN }]);
    }
    await setSwitches(MC(), true, false);
  }, 180_000);

  it("with the helper on a new video ad carries the ad set id", async () => {
    await setSwitches(MC(), true, true);
    await setSwitches(SH(), true, true);
    for (const launchId of [await strategistLaunch(), await scheduleLaunch(2), await folderLaunch()]) {
      const t = await launchTags(launchId);
      expect(t.plan).toBe(HELPER_URL_TAGS);
      expect(t.creatives.length).toBeGreaterThan(0);
      for (const c of t.creatives) expect(c.urlTags).toBe(HELPER_URL_TAGS);
    }
    await setSwitches(MC(), true, false);
    await setSwitches(SH(), true, false);
  }, 180_000);
});

class Undo extends Error {}
/** Runs fn in one system transaction that is always rolled back. */
async function rolledBack(fn: (tx: Parameters<Parameters<typeof sys>[0]>[0]) => Promise<void>): Promise<void> {
  try {
    await sys(async (tx) => {
      await fn(tx);
      throw new Undo();
    });
  } catch (e) {
    if (!(e instanceof Undo)) throw e;
  }
}

/** The brand's tag helper on, inside the given transaction (a row is made when the brand has none). */
const helperOnIn = (tx: Parameters<Parameters<typeof sys>[0]>[0], brandId: string) =>
  tx`insert into attribution_settings (brand_id, enabled, tag_helper) values (${brandId}, true, true) on conflict (brand_id) do update set enabled = true, tag_helper = true`;

describe("reading the switch", () => {
  beforeEach(async () => { await db()`update attribution_settings set tag_helper = false`; });
  afterEach(() => vi.restoreAllMocks());

  it("the helper is on only when the brand's attribution switch and tag_helper are both on", async () => {
    await rolledBack(async (tx) => {
      await tx`delete from attribution_settings where brand_id = ${MC()}`;
      expect(await urlTagsFor(tx, MC(), "https://shop.example/p")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
      await tx`insert into attribution_settings (brand_id, enabled, tag_helper) values (${MC()}, false, false)`;
      expect(await urlTagsFor(tx, MC(), "https://shop.example/p")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
      await tx`update attribution_settings set enabled = true where brand_id = ${MC()}`;
      expect(await urlTagsFor(tx, MC(), "https://shop.example/p?utm_content=x")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
      await tx`update attribution_settings set tag_helper = true where brand_id = ${MC()}`;
      expect(await urlTagsFor(tx, MC(), "https://shop.example/p")).toEqual({ tags: HELPER_URL_TAGS, warnings: [] });
      // the owner switches attribution off: the helper goes off with it, even though tag_helper stays true
      await tx`update attribution_settings set enabled = false where brand_id = ${MC()}`;
      expect(await urlTagsFor(tx, MC(), "https://shop.example/p")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
      // another brand's switch is not this brand's
      expect(await urlTagsFor(tx, SH(), "https://shop.example/p")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
    });
  });

  it("a collision is logged with the brand and the parameter names only", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => { lines.push(String(l)); });
    const silent = process.env.LOG_SILENT;
    delete process.env.LOG_SILENT;
    try {
      await rolledBack(async (tx) => {
        await helperOnIn(tx, MC());
        const r = await urlTagsFor(tx, MC(), "https://shop.example/p?utm_term=MARKER_TERM&utm_content=MARKER_CONTENT");
        expect(r.tags).toBe("utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}");
        expect(r.warnings).toEqual([
          "This link already sets utm_content; this ad cannot be told apart from others using the link",
          "This link already sets utm_term; the tag was left as the link has it",
        ]);
      });
    } finally {
      if (silent !== undefined) process.env.LOG_SILENT = silent;
    }
    const hit = lines.filter((l) => l.includes("url tags: collision"));
    expect(hit).toHaveLength(1);
    expect(JSON.parse(hit[0])).toMatchObject({ level: "info", brandId: MC(), parameters: ["utm_content", "utm_term"] });
    expect(hit[0]).not.toContain("MARKER");
    expect(hit[0]).not.toContain("shop.example");
  });

  it("a failing settings read never aborts the caller's transaction", async () => {
    await rolledBack(async (tx) => {
      await helperOnIn(tx, MC());
      expect((await urlTagsFor(tx, MC(), null)).tags).toBe(HELPER_URL_TAGS);
      await tx`alter table attribution_settings rename column tag_helper to tag_helper_x`;
      expect(await urlTagsFor(tx, MC(), null)).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
      expect(await tx`select 1 as ok`).toEqual([{ ok: 1 }]);
    });
    // the rename was rolled back with the transaction
    expect(await db()`select 1 from information_schema.columns where table_name = 'attribution_settings' and column_name = 'tag_helper'`).toHaveLength(1);
  });

  it("without 0019 the tags are today's", async () => {
    // only `tx` may be used inside without0019: the default agent provider records its run on its own connection
    setAgentProvider({ name: "fixture", run: async (_req, fixture) => fixture() });
    try {
      await without0019(async (tx) => {
        expect(await urlTagsFor(tx, MC(), null)).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
        expect(await urlTagsFor(tx, MC(), "https://shop.example/p?utm_content=x")).toEqual({ tags: LEGACY_URL_TAGS, warnings: [] });
        // the strategist's launch plan, made on the same transaction, carries today's string
        const variantIds = (await tx<{ id: string }[]>`select id from variants where brand_id = ${MC()} order by created_at`).map((v) => v.id);
        const { launchId } = await proposeLaunch(tx, { brandId: MC(), offerId: ids.offers.masterclass, variantIds, dailyBudgetMinor: 777_000n, createdBy: "agent:strategist" });
        const [l] = await tx<{ tags: string }[]>`select plan->>'url_tags' as tags from launches where id = ${launchId}`;
        expect(l.tags).toBe(TODAY);
      });
    } finally {
      setAgentProvider(null);
    }
  });

  it("each launch path takes its tags from the one builder, on its own transaction handle", () => {
    const calls = {
      "src/agents/strategist.ts": "url_tags: (await urlTagsFor(db, i.brandId, destination)).tags,",
      "src/domain/schedule.ts": "url_tags: (await urlTagsFor(tx, it.brand_id, t.destination_url)).tags,",
      "src/launch/publish.ts": "url_tags: (await urlTagsFor(tx, batch.brand_id, t.destination_url)).tags,",
    };
    for (const [f, call] of Object.entries(calls)) {
      const s = readFileSync(f, "utf8");
      expect(s).toContain(call);
      expect(s.split("urlTagsFor(").length - 1).toBe(1);
    }
    // the launch path never loads the new attribution or POS code
    const helper = readFileSync("src/domain/url-tags.ts", "utf8");
    expect(helper).not.toMatch(/from "@\/(attribution|pos)\//);
    // existing-post and Instagram creatives still send no url_tags (R5)
    const publish = readFileSync("src/launch/publish.ts", "utf8");
    for (const fn of ["async function postCreative", "async function instagramCreative"]) {
      const start = publish.indexOf(fn);
      expect(start).toBeGreaterThan(-1);
      const body = publish.slice(start, publish.indexOf("\n}\n", start));
      expect(body).not.toContain("urlTags");
    }
  });
});

/** Every module under src/ that `entry` loads, following static, re-exported and dynamic imports (type-only ones excluded). */
function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const resolve = (from: string, spec: string): string | null => {
    const base = spec.startsWith("@/") ? path.join("src", spec.slice(2)) : spec.startsWith(".") ? path.join(path.dirname(from), spec) : null;
    if (!base) return null; // a package
    for (const f of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) if (existsSync(f) && f.match(/\.tsx?$/)) return f;
    throw new Error(`cannot resolve ${spec} from ${from}`);
  };
  const visit = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    const src = readFileSync(f, "utf8");
    const specs = [
      ...[...src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+"([^"]+)"/gm)].map((m) => m[1]),
      ...[...src.matchAll(/^\s*import\s+"([^"]+)"/gm)].map((m) => m[1]),
      ...[...src.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]),
    ];
    for (const spec of specs) {
      const next = resolve(f, spec);
      if (next) visit(next);
    }
  };
  visit(entry);
  return seen;
}

describe("what the launch path loads", () => {
  it("the tag helper reaches no cycle, autopilot, reuse or Drive module (no import cycle into the launch path)", () => {
    const mods = [...reachable("src/domain/url-tags.ts")];
    expect(mods).toContain("src/lib/log.ts"); // the walker follows imports (Db is a type-only import)
    expect(mods.filter((m) => /^src\/(cycle|autopilot|reuse|drive|attribution|pos)\//.test(m))).toEqual([]);
    // nothing it loads imports a launch path back
    expect(mods.filter((m) => ["src/agents/strategist.ts", "src/domain/schedule.ts", "src/launch/publish.ts"].includes(m))).toEqual([]);
  });
});
