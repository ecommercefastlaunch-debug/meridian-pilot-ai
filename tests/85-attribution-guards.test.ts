import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterAll, afterEach, describe, expect, it, onTestFinished } from "vitest";
import { db, drain, freshDemo, sys, tick } from "./helpers";
import { at, countingFactory, cycleBrand, cycleSeed, demoAdset, measurableStep, setNow, stampSync } from "./cycle-helpers";
import { AD_A, AD_B, PLANTED_KEY, SHOP_A, without0019 } from "./pos-helpers";
import { order } from "./pos-fixtures";
import { withBrandScope, type Tx } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";
import { sha256Hex, stableStringify } from "@/lib/crypto";
import { jsonSafe } from "@/lib/json";
import { addDaysLocal, localDate } from "@/domain/slots";
import { applyRetention } from "@/domain/retention";
import { enqueue } from "@/jobs/queue";
import { setAgentProvider } from "@/agents/llm";
import { ask, facts } from "@/autopilot/chat";
import { decisionEvidence, movesInputFor } from "@/cycle/evidence";
import { refreshData } from "@/cycle/refresh";
import { makeDemoVideo } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { syncLocalAssets } from "@/library/sync";
import { refreshCandidates } from "@/autopilot/discovery";
import { publishPlans, reviewAction, currentPlans, submitPlan } from "@/cycle/plans";
import { runCutoff } from "@/cycle/cutoff";
import { verifiedProfit, ownerNumbers } from "@/cycle/numbers";
import { setAttributionEnabled } from "@/attribution/settings";
import { runTagAudit } from "@/attribution/tag-audit";
import { creativeAt, snapshotHistory } from "@/attribution/history";
import { rematchOrder } from "@/attribution/match";
import { linkCrm } from "@/attribution/crosswalk";
import { shopSummary } from "@/attribution/report";
import { applyOrderSnapshot, loadConnectionCtx } from "@/pos/ledger";
import { parseLossless } from "@/pos/lossless";
import { posLane } from "@/pos/keys";
import type { RawOrder } from "@/pos/types";
import { EXAMPLE_IDS, seedPosExample } from "@/demo/pos-example";
import { handlePosWebhook } from "@/server/pos-inbound";
import { InboundError } from "@/server/inbound";
import { homeBlocks, POS_SOURCE_SENTENCE } from "@/ui/home-data";
import { homeLines, META_PURCHASES, posHome, resultLabel } from "@/ui/pos-data";
import { CRM_NOT_MEASURED, NO_REF, posPanelData, sampleRef } from "@/ui/pos-panel-data";

/**
 * Task 16 of the sales attribution plan: the guards. The live Autopilot reads nothing new (its inputs are byte-identical with the
 * feature on and off, and no live-path module reaches the new code beyond the edges named below), nothing arms itself, a brand
 * switched off is as before, the chat gets scoped totals only, retention prunes what it should and keeps what a match needs,
 * and the repository holds no real identifier. Simulated Meta and a simulated shop only; every id is synthetic.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// 28 December 2026, 12:00 PM in Manila: the worked example's week is then 1 to 7 December, mature (as in tests/84)
const NOW = new Date("2026-12-28T04:00:00Z");
const W = { from: "2026-12-01", to: "2026-12-07" };
const ACCT = "act_demo_ph";
const POS_KINDS = ["pos_check", "pos_diagnose", "pos_backfill", "pos_reconcile", "pos_drain", "attr_rematch", "attr_snapshot", "attr_tag_audit"];

afterEach(() => setAgentProvider(null));
afterAll(async () => { await setNow(new Date()); });

// ------------------------------------------------------------------------------------------ helpers

/** The example's two ads in the mirror with their week of spend, as `seedPosExample` writes them, but nothing of the shop. */
async function exampleMirrorOnly(brand: string, account: string, now: Date): Promise<void> {
  const I = EXAMPLE_IDS;
  const to = addDaysLocal(localDate("Asia/Manila", now), -21);
  const from = addDaysLocal(to, -6);
  const days = Array.from({ length: 7 }, (_, i) => addDaysLocal(from, i));
  const since = new Date(`${addDaysLocal(from, -30)}T00:00:00+08:00`);
  await sys(async (tx) => {
    const obj = (level: string, metaId: string, parent: string | null, name: string, creative: string | null) => tx`
      insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, management,
        creative_meta_id, meta_updated_time, last_synced_at)
      values (${brand}, ${account}, ${level}, ${metaId}, ${parent}, ${I.campaign}, ${name}, 'ACTIVE', 'ACTIVE', 'monitor_only', ${creative}, ${since}, ${since})
      on conflict (ad_account_meta_id, level, meta_id) do nothing`;
    await obj("campaign", I.campaign, null, "Example campaign (DEMO)", null);
    await obj("adset", I.adsetA, I.campaign, "Broad (DEMO)", null);
    await obj("adset", I.adsetB, I.campaign, "Interest set (DEMO)", null);
    await obj("ad", I.adA, I.adsetA, "Ad A · Example video (DEMO)", "120210000000001901");
    await obj("ad", I.adB, I.adsetB, "Ad B · Example video (DEMO)", "120210000000001902");
    const [asset] = await tx<{ id: string }[]>`insert into library_assets (brand_id, kind, source, name, ad_account_meta_id) values (${brand}, 'video', 'meta', 'Example video (DEMO)', ${account}) returning id`;
    for (const [ad, creative] of [[I.adA, "120210000000001901"], [I.adB, "120210000000001902"]] as const) {
      await tx`insert into library_creatives (brand_id, ad_account_meta_id, creative_meta_id, asset_id, name, is_multi_asset) values (${brand}, ${account}, ${creative}, ${asset.id}, 'Example video (DEMO)', false)`;
      await tx`insert into library_ads (brand_id, ad_account_meta_id, ad_meta_id, asset_id, creative_meta_id) values (${brand}, ${account}, ${ad}, ${asset.id}, ${creative})`;
    }
    for (const [i, day] of days.entries()) {
      const spend = i === 6 ? 300_000n - 42_857n * 6n : 42_857n;
      for (const ad of [I.adA, I.adB]) {
        await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, actions, fetched_at)
          values (${brand}, ${account}, 'ad', ${ad}, ${day}, 'PHP', ${spend}, 5000, ${tx.json({ purchase: 2 } as never)}, ${new Date(`${addDaysLocal(day, 1)}T12:00:00+08:00`)})`;
      }
    }
  });
}

/** What turns the feature fully on beside the cycle: the shop, its orders and matches (no mirror), a tag audit, history, the switch. */
async function featureOn(brand: string, ownerId: string, account: string, now: Date): Promise<void> {
  await seedPosExample(brand, ownerId, { now, account, mirror: false });
  await sys((tx) => runTagAudit(tx, brand, now));
  await sys((tx) => snapshotHistory(tx, brand, now));
  // fully on: Pancake is also the brand's source for sales and profit (the owner's choice, R8); the tag helper stays off
  await db()`update attribution_settings set purchase_authority = 'pos' where brand_id = ${brand}`;
  const [s] = await db()<{ enabled: boolean; tag_helper: boolean; purchase_authority: string }[]>`select enabled, tag_helper, purchase_authority from attribution_settings where brand_id = ${brand}`;
  expect(s).toEqual({ enabled: true, tag_helper: false, purchase_authority: "pos" });
  const [n] = await db()<{ orders: number; matches: number; tags: number; hist: number }[]>`
    select (select count(*)::int from pos_orders where brand_id = ${brand}) as orders,
      (select count(*)::int from pos_order_matches where brand_id = ${brand} and is_current) as matches,
      (select count(*)::int from attr_tag_audit where brand_id = ${brand}) as tags,
      (select count(*)::int from attr_ad_creative_history where brand_id = ${brand}) as hist`;
  // never vacuous: the shop, its matches, the audit and history are really there
  expect(n.orders).toBe(25);
  expect(n.matches).toBe(25);
  expect(n.tags).toBeGreaterThan(0);
  expect(n.hist).toBeGreaterThan(0);
}

/** Every UUID replaced by its order of first appearance, so two runs in two databases compare. */
function withoutUuids(v: unknown): string {
  const seen = new Map<string, string>();
  return stableStringify(jsonSafe(v)).replace(UUID_G, (u) => {
    if (!seen.has(u)) seen.set(u, `uuid#${seen.size + 1}`);
    return seen.get(u)!;
  });
}

// The cycle day of tests/41's "Duet's routines run the day…" (and tests/34's cases): three managed ad sets, a noon plan, the
// owner's review, the 10 PM cutoff through countingFactory.
const D = "2026-12-12";
const PHP = (n: number) => BigInt(Math.round(n * 100));
const IDENTITY = "inbox@guard.test";
const TEST = "demo_g85_test", LOSER = "demo_g85_lose", READY = "demo_g85_ready";
const OBJECTS = [
  { adset: TEST, campaign: "demo_g85_c_test", name: "Guard test 1", budget: PHP(300) },
  { adset: LOSER, campaign: "demo_g85_c_lose", name: "Guard old winner", budget: PHP(3700) },
  { adset: READY, campaign: "demo_g85_c_ready", name: "Guard ready test", budget: PHP(300) },
];

/** A fresh database with the cycle brand, its three ad sets and their evidence, and the example's mirror ads and spend. */
async function cycleWorld() {
  const w = await cycleBrand();
  await measurableStep(w.brand, w.owner);
  await setNow(at(D, "12:00"));
  for (const o of OBJECTS) await demoAdset(w.brand, w.acct, w.owner, o);
  await db()`update meta_objects set manual_override_until = null, pause_reason = null where brand_id = ${w.brand}`;
  await stampSync(w.brand, w.acct, at(D, "21:30"));
  const seed = cycleSeed(w.brand, w.acct, w.ids, at(D, "11:30"));
  await seed.discoveryTest({ adset: TEST, campaign: "demo_g85_c_test", state: "testing", daily: PHP(300), startedAt: at("2026-12-06", "10:00"), key: "g85:test" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(TEST, d, PHP(200), 0);
  await seed.discoveryTest({ adset: LOSER, campaign: "demo_g85_c_lose", state: "scaling", daily: PHP(3700), startedAt: at("2026-11-20", "10:00"), key: "g85:lose" });
  for (const d of ["2026-12-07", "2026-12-08", "2026-12-09"]) await seed.insight(LOSER, d, PHP(1000), 0);
  await seed.increase({ adset: LOSER, previous: PHP(3000), next: PHP(3700), effectiveAt: at("2026-11-28", "22:00"), status: "passed", baseline: { from: "2026-11-24", to: "2026-11-26", spend: PHP(9000), purchases: 30 } });
  await seed.discoveryTest({ adset: READY, campaign: "demo_g85_c_ready", state: "ready_to_scale", daily: PHP(300), startedAt: at("2026-12-05", "10:00"), key: "g85:ready" });
  for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) await seed.insight(READY, d, PHP(200), 2);
  // the example's ads and spend are the same mirror in both readings: only the shop side differs
  await exampleMirrorOnly(w.brand, w.acct, at(D, "12:00"));
  // I10: two prepared Drive creatives (as tests/34 sets them up), so the day can launch a test
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_guardday", "Guard creatives", null, [IDENTITY]);
    await createGoogleConnection(tx, w.ids.tenantId, { kind: "fixture", identityEmail: IDENTITY }, w.ids.users.owner);
  });
  for (const n of ["a", "b"]) {
    const clip = await makeDemoVideo(2 + "ab".indexOf(n), n === "a" ? "A" : "B");
    await sys((tx) => FixtureDriveClient.putFile(tx, { fileId: `g85_file_${n}_0001`, parentId: "fld_guardday", name: `guard-${n}.mp4`, bytes: clip, owner: IDENTITY, visibleTo: [IDENTITY] }));
  }
  await sys((tx) => createFolderBatch(tx, { brandId: w.brand, userId: w.ids.users.owner, offerId: w.ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_guardday"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${w.ids.offers.masterclass} and internal_screening = 'needs_review'`;
  // one import transaction gives both clips the same created_at: spread the tie by file name so the order never depends on the disk
  await db()`update videos v set created_at = v.created_at - make_interval(secs => r.n * 0.001)
    from (select id, row_number() over (partition by created_at order by original_filename, id) - 1 as n from videos where brand_id = ${w.brand}) r
    where v.id = r.id and r.n > 0`;
  await sys((tx) => syncLocalAssets(tx, w.brand));
  await sys((tx) => refreshCandidates(tx, w.brand));
  return w;
}

/**
 * I10: the refresh, the one live-path run that executes new code (structure sync's audience record, tick's POS block, the
 * library sync's url_tags), on the simulated adapter (APP_ENV=demo: no outbound call), then the 21:30 stamp the cutoff reads.
 */
async function refreshed(brand: string, acct: string, now: Date): Promise<void> {
  await setNow(now);
  await refreshData(brand, now, { caller: "test", factory: countingFactory().factory });
  await stampSync(brand, acct, at(D, "21:30"));
}

/** The day: noon plan, 8 PM publish, the owner's review, the 10 PM cutoff (with the POS side first when `pos`). */
async function cycleDay(pos: boolean) {
  const { brand, acct, owner } = await cycleWorld();
  const noon = at(D, "12:00");
  if (pos) await featureOn(brand, owner.id, acct, noon);
  await refreshed(brand, acct, noon);
  // the day launches a test too (I10): the launch_test move the rules offer
  const ev = await sys((tx) => decisionEvidence(tx, brand, acct, noon));
  const launch = ev.allowedMoves.find((x) => x.kind === "launch_test");
  expect(launch, "a launch_test move is offered").toBeTruthy();
  const moves = [`pause:${TEST}`, `pause:${LOSER}`, `budget_increase:${READY}`, launch!.moveId];
  const { rejected } = await sys((tx) => submitPlan(tx, brand, { account: acct, summary: "Guard day", actions: moves.map((m) => ({ move_id: m })) }, noon, "test"));
  expect(rejected).toEqual([]);
  await sys((tx) => publishPlans(tx, brand, at(D, "20:00"), "test"));
  const [plan] = await sys((tx) => currentPlans(tx, brand, D));
  const by = (m: string) => plan.actions.find((a) => a.moveId === m)!;
  await sys((tx) => reviewAction(tx, brand, owner, by(`pause:${LOSER}`).id, "approve", "app", at(D, "20:30")));
  await sys((tx) => reviewAction(tx, brand, owner, by(`pause:${TEST}`).id, "disapprove", "app", at(D, "20:30")));
  const c = countingFactory();
  await setNow(at(D, "22:00"));
  const report = await runCutoff(brand, at(D, "22:00"), { caller: "test", factory: c.factory });
  const [counts] = await db()<Record<string, number>[]>`
    select (select count(*)::int from tracking_health) as tracking_health, (select count(*)::int from crm_events) as crm_events,
      (select count(*)::int from discovery_tests) as discovery_tests, (select count(*)::int from plan_actions) as plan_actions,
      (select count(*)::int from cycle_authorizations) as cycle_authorizations, (select count(*)::int from alerts) as alerts`;
  // two actions of one plan share priority and created_at (one insert), so the report lists them in id order, which is
  // random in either run: compare them in a fixed order (by what they are), then by order of first appearance
  const sorted = { ...report, plans: report.plans.map((p) => ({ ...p, actions: [...p.actions].sort((a, b) => `${a.kind}|${a.reason}|${a.exec_status}`.localeCompare(`${b.kind}|${b.reason}|${b.exec_status}`)) })) };
  const launched = plan.actions.find((a) => a.moveId === launch!.moveId)!;
  const [run] = await db()<{ exec_status: string }[]>`select exec_status from plan_actions where id = ${launched.id}`;
  return { writes: [...c.writes], report: withoutUuids(sorted), counts, launch: run.exec_status, posOrders: (await db()<{ n: number }[]>`select count(*)::int as n from pos_orders`)[0].n };
}

// ------------------------------------------------------------------------------------------ the import graph

type Edge = { from: string; to: string };

/** Resolves an import specifier of `from` to a file under src, null for a package; throws on anything it cannot resolve. */
function resolveSpec(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) if (existsSync(c) && statSync(c).isFile()) return c;
  throw new Error(`Cannot resolve "${spec}" in ${rel(from)}`);
}

/** Dynamic imports whose specifier is not a literal, by file (each names a package, never our own code). Anything else throws. */
const NON_LITERAL_IMPORTS: Record<string, number> = { "src/study/viewer.ts": 1 };

/** Every import of a file: static, re-export and dynamic; `typeOnly` marks `import type` / `export type` (erased at build). */
function importsOf(file: string): Array<{ spec: string; typeOnly: boolean }> {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Array<{ spec: string; typeOnly: boolean }> = [];
  let nonLiteral = 0;
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause;
      const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : null;
      const typeOnly = !!c && (c.isTypeOnly || (!c.name && !!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
      out.push({ spec: (n.moduleSpecifier as ts.StringLiteral).text, typeOnly });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
      const named = n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements : null;
      out.push({ spec: (n.moduleSpecifier as ts.StringLiteral).text, typeOnly: n.isTypeOnly || (!!named && named.length > 0 && named.every((e) => e.isTypeOnly)) });
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = n.arguments[0];
      if (a && ts.isStringLiteralLike(a)) out.push({ spec: a.text, typeOnly: false });
      else nonLiteral++;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (nonLiteral !== (NON_LITERAL_IMPORTS[rel(file)] ?? 0)) throw new Error(`${rel(file)} has ${nonLiteral} dynamic import(s) that cannot be followed`);
  return out;
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? filesUnder(p) : /\.tsx?$/.test(f) ? [p] : [];
  });

/** The new code: what the live path may reach only through the edges named in ENTRY_EDGES. */
const inZone = (r: string) => /^src\/(attribution|pos)\//.test(r) || r === "src/domain/url-tags.ts";

/** Walks every non-type import from `roots`; returns the edges into the zone and the zone files reached. */
function walk(roots: string[], plant: Edge[] = []): { entries: Edge[]; edges: Edge[]; zone: Set<string>; reached: Set<string> } {
  const seen = new Set<string>();
  const entries: Edge[] = [];
  const edges: Edge[] = [];
  const zone = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    // `plant` adds an import a file does not have, so the test can prove a new edge would be caught
    const targets = [
      ...importsOf(f).filter((i) => !i.typeOnly).map((i) => resolveSpec(f, i.spec)),
      ...plant.filter((e) => e.from === rel(f)).map((e) => path.join(ROOT, e.to)),
    ];
    for (const to of targets) {
      if (!to) continue;
      edges.push({ from: rel(f), to: rel(to) });
      if (inZone(rel(to))) {
        zone.add(rel(to));
        if (!inZone(rel(f))) entries.push({ from: rel(f), to: rel(to) });
      }
      stack.push(to);
    }
  }
  return { entries, edges, zone, reached: new Set([...seen].map(rel)) };
}

/**
 * The bridges: files outside the new code that the live path loads and that load the new code themselves. Each is pinned to
 * the live-path files that load it today, so a NEW live-path import of an existing bridge fails here, not only a new edge
 * into the new code.
 */
const BRIDGE_IMPORTERS: Record<string, string[]> = {
  // Home's switch read: only the chat reaches it
  "src/ui/home-data.ts": ["src/autopilot/chat.ts"],
  // tick (and through it pos/schedule): only the refresh Duet calls
  "src/jobs/scheduler.ts": ["src/cycle/refresh.ts"],
  // structure sync (records audiences): the refresh, the freshness check and the library sync
  "src/domain/sync.ts": ["src/cycle/freshness.ts", "src/cycle/refresh.ts", "src/library/sync.ts"],
  // the library sync (keeps url_tags): the Drive inbox, launch sources, media and organic inventory
  "src/library/sync.ts": ["src/drive/inbox.ts", "src/launch/sources.ts", "src/library/media.ts", "src/library/organic.ts"],
};

/** For each bridge, the reached files that import it (sorted, unique). */
const bridgeImporters = (g: { edges: Edge[] }) =>
  Object.fromEntries(Object.keys(BRIDGE_IMPORTERS).map((b) => [b, [...new Set(g.edges.filter((e) => e.to === b).map((e) => e.from))].sort()]));

/** The live Autopilot: the cycle, the agents, the Autopilot (the chat included: it is a reader), the guards, rules, budget, executor, launch. */
const LIVE_ROOTS = () => [
  ...filesUnder(path.join(SRC, "cycle")), ...filesUnder(path.join(SRC, "agents")), ...filesUnder(path.join(SRC, "autopilot")),
  ...["guards", "rules", "budget", "executor", "launch"].map((f) => path.join(SRC, "domain", `${f}.ts`)),
];

/**
 * Each edge from the live path into the new code, and why it is allowed. Nothing else may enter.
 */
const ENTRY_EDGES: Array<Edge & { why: string }> = [
  { from: "src/autopilot/chat.ts", to: "src/attribution/report.ts", why: "the chat's collected_sales fact: scoped totals from the screens' readers (Task 16)" },
  { from: "src/ui/home-data.ts", to: "src/attribution/settings.ts", why: "Home's switch and its pos_connections/pos_orders query, reached through the chat (Task 15)" },
  { from: "src/launch/publish.ts", to: "src/domain/url-tags.ts", why: "the URL tags of a Drive launch, today's string unless its own switch is on (Task 13)" },
  { from: "src/domain/schedule.ts", to: "src/domain/url-tags.ts", why: "the URL tags of a scheduled launch (Task 13)" },
  { from: "src/agents/strategist.ts", to: "src/domain/url-tags.ts", why: "the URL tags of an agent launch (Task 13)" },
  { from: "src/domain/sync.ts", to: "src/attribution/settings.ts", why: "structure sync asks whether to record audiences (Task 4); writes attribution tables only" },
  { from: "src/domain/sync.ts", to: "src/attribution/history.ts", why: "structure sync records ad set audiences, dated (Task 4); writes attribution tables only" },
  { from: "src/library/sync.ts", to: "src/attribution/settings.ts", why: "the library sync keeps creatives' url_tags when installed (Task 4/13)" },
  { from: "src/jobs/scheduler.ts", to: "src/pos/schedule.ts", why: "tick queues the current slot's POS work (Task 7); its own savepoint, enqueue only" },
];
/** Every file of the new code the live path may load through those edges: the readers and the switch, never a provider client, the ledger or a job. */
const ZONE_ALLOWED = new Set([
  "src/attribution/report.ts", "src/attribution/settings.ts", "src/attribution/history.ts", "src/attribution/evidence.ts", "src/attribution/labels.ts",
  "src/attribution/maturity.ts", "src/pos/status.ts", "src/pos/money.ts", "src/pos/schedule.ts", "src/pos/keys.ts", "src/domain/url-tags.ts",
]);

// ------------------------------------------------------------------------------------------ the tests

describe("sales attribution: the live Autopilot is untouched (A6.2, R4)", () => {
  it("A6.2 the planner's and the 10 PM run's inputs are identical", async () => {
    // (a) one database, one simulated now: the same mirror and spend, then only the shop side and the switch are added
    const { brand, acct, owner } = await cycleWorld();
    const now = at(D, "12:00");
    // each reading follows a refresh (I10), so the code the refresh runs is in both
    await refreshed(brand, acct, now);
    const E1 = stableStringify(jsonSafe(await sys((tx) => decisionEvidence(tx, brand, acct, now))));
    const M1 = stableStringify(jsonSafe(await sys((tx) => movesInputFor(tx, brand, acct, now))));
    await featureOn(brand, owner.id, acct, now);
    await refreshed(brand, acct, now);
    const E2 = stableStringify(jsonSafe(await sys((tx) => decisionEvidence(tx, brand, acct, now))));
    const M2 = stableStringify(jsonSafe(await sys((tx) => movesInputFor(tx, brand, acct, now))));
    expect(E1.length).toBeGreaterThan(100);
    expect(E2).toBe(E1);
    expect(M2).toBe(M1);

    // (b) the day, in two fresh databases: nothing more, then the feature fully on
    const off = await cycleDay(false);
    const on = await cycleDay(true);
    expect(off.posOrders).toBe(0);
    expect(on.posOrders).toBe(25);
    expect(off.writes.length).toBeGreaterThan(0);
    // the launch ran on both sides (never vacuous)
    expect([off.launch, on.launch]).toEqual(["executed", "executed"]);
    expect(on.writes).toEqual(off.writes);
    expect(on.report).toBe(off.report);
    // (c) nothing the guards or the planner read was written differently
    expect(on.counts).toEqual(off.counts);
  }, 300_000);

  it("nothing on the live path imports the new code", () => {
    // the brief's direct check: no live-path file names the new folders (type imports included)
    const NEW = /@\/(pos|attribution)\b|\/(pos|attribution)\//;
    const direct = LIVE_ROOTS().filter((f) => rel(f) !== "src/autopilot/chat.ts");
    for (const f of direct) for (const i of importsOf(f)) expect(NEW.test(i.spec), `${rel(f)} imports ${i.spec}`).toBe(false);

    // the readers and screens never load a provider client, the connection store, the sync or the simulated shop
    const PROVIDER = /@\/pos\/(pancake|connect|sync|sim)\b/;
    const screens = [
      "src/attribution/report.ts", "src/attribution/readiness.ts", "src/attribution/reconcile.ts", "src/attribution/maturity.ts", "src/ui/unmatched-drawer.tsx", "src/ui/home-data.ts",
      ...readdirSync(path.join(SRC, "ui")).filter((f) => /^pos-.*\.tsx?$/.test(f)).map((f) => `src/ui/${f}`),
      "src/app/b/[brandId]/page.tsx", "src/app/b/[brandId]/campaigns/page.tsx", "src/app/b/[brandId]/campaigns/[campaignId]/page.tsx",
      "src/app/b/[brandId]/creatives/page.tsx", "src/app/b/[brandId]/creatives/performance/page.tsx",
    ];
    expect(screens.filter((f) => f.startsWith("src/ui/pos-")).length).toBeGreaterThanOrEqual(4);
    for (const f of screens) for (const i of importsOf(path.join(ROOT, f))) expect(PROVIDER.test(i.spec), `${f} imports ${i.spec}`).toBe(false);
    // the provider's own folder is loaded only from inside src/pos
    for (const f of filesUnder(SRC)) {
      if (rel(f).startsWith("src/pos/")) continue;
      for (const i of importsOf(f)) expect(/@\/pos\/pancake\/|\/pancake\//.test(i.spec), `${rel(f)} imports ${i.spec}`).toBe(false);
    }

    // the real guard: the whole import graph from the live path (static, re-export and dynamic; type-only left out)
    const g = walk(LIVE_ROOTS());
    expect(g.reached.has("src/autopilot/chat.ts")).toBe(true);
    const allowed = new Set(ENTRY_EDGES.map((e) => `${e.from} -> ${e.to}`));
    for (const e of g.entries) expect(allowed.has(`${e.from} -> ${e.to}`), `unexpected edge ${e.from} -> ${e.to}`).toBe(true);
    // every allowed edge is real (a stale allowance would hide a future one)
    const found = new Set(g.entries.map((e) => `${e.from} -> ${e.to}`));
    for (const e of ENTRY_EDGES) expect(found.has(`${e.from} -> ${e.to}`), `allowed edge not found: ${e.from} -> ${e.to}`).toBe(true);
    for (const z of g.zone) expect(ZONE_ALLOWED.has(z), `the live path reaches ${z}`).toBe(true);
    // each bridge is loaded by exactly the live-path files named for it
    expect(bridgeImporters(g)).toEqual(BRIDGE_IMPORTERS);
    expect(g.edges.some((e) => e.from === "src/jobs/scheduler.ts" && e.to === "src/pos/schedule.ts")).toBe(true);
    // M17: tick keeps its own savepoint helper; it never loads the cycle's records statically
    expect(importsOf(path.join(SRC, "jobs", "scheduler.ts")).map((i) => i.spec)).not.toContain("@/cycle/records");
    // the launch call sites reach only the tag builder, and it reaches only the logger
    expect(importsOf(path.join(SRC, "domain", "url-tags.ts")).filter((i) => !i.typeOnly).map((i) => resolveSpec(path.join(SRC, "domain", "url-tags.ts"), i.spec)).map((r) => (r ? rel(r) : r))).toEqual(["src/lib/log.ts"]);

    // a planted new live-path import of an existing bridge is caught, and so is a planted new edge into the new code
    const planted = walk(LIVE_ROOTS(), [{ from: "src/cycle/plans.ts", to: "src/ui/home-data.ts" }, { from: "src/cycle/moves.ts", to: "src/domain/sync.ts" }]);
    expect(bridgeImporters(planted)["src/ui/home-data.ts"]).toEqual(["src/autopilot/chat.ts", "src/cycle/plans.ts"]);
    expect(bridgeImporters(planted)["src/domain/sync.ts"]).toContain("src/cycle/moves.ts");
    expect(bridgeImporters(planted)).not.toEqual(BRIDGE_IMPORTERS);
    const into = walk(LIVE_ROOTS(), [{ from: "src/cycle/plans.ts", to: "src/pos/sync.ts" }]);
    expect(into.entries.filter((e) => !allowed.has(`${e.from} -> ${e.to}`))).toEqual([{ from: "src/cycle/plans.ts", to: "src/pos/sync.ts" }]);
    expect([...into.zone].filter((z) => !ZONE_ALLOWED.has(z))).toContain("src/pos/sync.ts");
    // the walker is not blind: it follows a dynamic import, skips a type-only one and refuses what it cannot resolve
    expect(walk([path.join(SRC, "jobs", "scheduler.ts")]).zone.has("src/pos/schedule.ts")).toBe(true);
    expect(() => resolveSpec(path.join(SRC, "x.ts"), "@/no/such/module")).toThrow(/Cannot resolve/);
  });

  it("no job arms its own future run", () => {
    // the code only: a comment that says "nothing here passes runAfter" is not a call
    const printer = ts.createPrinter({ removeComments: true });
    const code = (f: string) => printer.printFile(ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    const files = [...filesUnder(path.join(SRC, "pos")), ...filesUnder(path.join(SRC, "attribution"))];
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) expect(code(f).includes("runAfter"), `${rel(f)} passes runAfter`).toBe(false);
    // the check sees a real one
    expect(code(path.join(SRC, "jobs", "queue.ts")).includes("runAfter")).toBe(true);
  });
});

describe("sales attribution: matching, the switch and the chat", () => {
  it("a second import leaves every match as it was", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const ex = await seedPosExample(brand, ids.users.owner, { now: NOW });
    const matches = async () => stableStringify(jsonSafe(await db()`
      select o.order_external_id, m.is_current, m.level, m.state, m.reason, m.ad_account_meta_id, m.campaign_meta_id, m.adset_meta_id, m.ad_meta_id, m.post_id,
        m.creative_meta_id, m.asset_id, m.audience_key, m.resolved_basis, m.method, m.rule_version, m.route_config_version, m.provisional, m.decided_by
      from pos_order_matches m join pos_orders o on o.id = m.order_id where m.brand_id = ${brand} order by o.order_external_id, m.is_current, m.state`));
    const count = async () => (await db()<{ n: number }[]>`select count(*)::int as n from pos_order_matches where brand_id = ${brand}`)[0].n;
    const before = { rows: await count(), matches: await matches() };
    expect(before.rows).toBe(25);
    // every order again, exactly as the shop serves it, through the ledger; then whatever re-match that queued
    const stored = await db()<{ json: string }[]>`select data->>'json' as json from pos_sim_state where connection_id = ${ex.connectionId} and kind = 'order' order by key`;
    expect(stored).toHaveLength(25);
    await sys(async (tx) => {
      const ctx = (await loadConnectionCtx(tx, ex.connectionId))!;
      for (const s of stored) await applyOrderSnapshot(tx, ctx, parseLossless(s.json) as RawOrder, "detail", NOW);
    });
    await drain(undefined, 20, ["attr_rematch"]);
    expect(await count()).toBe(before.rows);
    expect(await matches()).toBe(before.matches);
  });

  it("A6.6 switching a brand off", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const owner = { id: ids.users.owner, role: "owner" as const };
    await db()`delete from insights_daily where brand_id = ${brand}`;
    const ex = await seedPosExample(brand, owner.id, { now: NOW });
    const SECRET = "t85-hook-secret-not-a-real-one";
    const [c] = await db()<{ hook_id: string; tenant_id: string }[]>`
      update pos_connections p set hook_secret_sha256 = ${sha256Hex(SECRET)} from brands b where p.id = ${ex.connectionId} and b.id = p.brand_id returning p.hook_id, b.tenant_id`;
    const read = <T>(fn: (tx: Tx) => Promise<T>) => withBrandScope([brand], fn);
    const homeOf = async () => {
      const h = await read((tx) => posHome(tx, brand, [ACCT], W, NOW));
      return { on: h.on, lines: h.summaries ? h.summaries.map((s) => homeLines(s, W)) : null };
    };
    const snapshot = async () => stableStringify(jsonSafe({
      orders: await db()`select * from pos_orders where brand_id = ${brand} order by order_external_id`,
      crm: await db()`select * from crm_events where brand_id = ${brand} order by id`,
      sync: await db()`select * from sync_state where brand_id = ${brand} order by ad_account_meta_id, kind`,
      insights: await db()`select * from insights_daily where brand_id = ${brand} order by ad_account_meta_id, level, object_meta_id, date`,
    }));
    const homeOn = await homeOf();
    expect(homeOn.on).toBe(true);
    expect(homeOn.lines![0].net).toBe("PHP 18,000.00");
    const before = await snapshot();
    const calls = async () => (await db()<{ n: number }[]>`select count(*)::int as n from pos_calls where brand_id = ${brand}`)[0].n;
    const callsBefore = await calls();

    await sys((tx) => setAttributionEnabled(tx, brand, false, owner));
    // every provider job, run through the worker's own loop, stops at the switch and reads nothing
    const kinds = ["pos_check", "pos_backfill", "pos_reconcile", "pos_drain", "pos_diagnose"];
    for (const kind of kinds) {
      await sys((tx) => enqueue(tx, { kind, lane: posLane(ex.connectionId), brandId: brand, tenantId: c.tenant_id, payload: { connectionId: ex.connectionId }, idempotencyKey: `t85:${kind}` }));
    }
    await drain(undefined, 10, kinds);
    const jobs = await db()<{ kind: string; status: string; result: Record<string, unknown> | null }[]>`select kind, status, result from jobs where idempotency_key like 't85:%' order by kind`;
    expect(jobs.map((j) => j.kind).sort()).toEqual([...kinds].sort());
    for (const j of jobs) expect({ kind: j.kind, status: j.status, skipped: j.result?.skipped }).toEqual({ kind: j.kind, status: "succeeded", skipped: "off" });
    expect(await calls()).toBe(callsBefore);
    // the webhook takes the authentic delivery and keeps nothing (I9: a refusal would make Pancake stop delivering); a
    // delivery without the secret still answers as if the hook did not exist
    const hook = JSON.stringify({ id: "900101001", shop_id: EXAMPLE_IDS.shop, updated_at: "2026-12-27T01:00:00" });
    expect(await handlePosWebhook(c.hook_id, hook, SECRET, NOW)).toEqual({ status: 200, outcome: "dropped" });
    const refused = await handlePosWebhook(c.hook_id, hook, "not-the-secret", NOW).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(InboundError);
    expect((refused as InboundError).status).toBe(404);
    // tick queues no POS job for the brand
    const posJobs = async () => (await db()<{ id: string }[]>`select id from jobs where brand_id = ${brand} and kind = any(${POS_KINDS}) order by id`).map((r) => r.id).join(",");
    const jobsBeforeTick = await posJobs();
    await tick(NOW);
    expect(await posJobs()).toBe(jobsBeforeTick);
    // no screen and no chat fact shows anything new
    expect((await homeOf()).on).toBe(false);
    const { f } = await sys((tx) => facts(tx, brand, { account: ACCT, range: { since: W.from, until: W.to, label: "Dec 1 to Dec 7" } }, "owner"));
    expect(f.collected_sales).toBeUndefined();
    // and nothing stored changed
    expect(await snapshot()).toBe(before);

    // on again: the same figures, and the hook answers (the secret was right all along)
    await sys((tx) => setAttributionEnabled(tx, brand, true, owner));
    expect(await homeOf()).toEqual(homeOn);
    expect((await handlePosWebhook(c.hook_id, hook, SECRET, NOW)).status).toBe(200);
  });

  it("the chat gets scoped aggregates only", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const owner = { id: ids.users.owner, role: "owner" as const };
    await db()`delete from insights_daily where brand_id = ${brand}`;
    await seedPosExample(brand, owner.id, { now: NOW });
    await setNow(NOW);
    // the chat answers in the request here (the agent runtime), as in tests/23
    const was = process.env.CHAT_PROVIDER;
    process.env.CHAT_PROVIDER = "api";
    resetEnvCache();
    onTestFinished(() => { if (was === undefined) delete process.env.CHAT_PROVIDER; else process.env.CHAT_PROVIDER = was; resetEnvCache(); });
    let n = 0;
    const capture = async (user: { id: string; role: "owner" | "operator" }) => {
      let req: { facts?: Record<string, unknown> } = {};
      setAgentProvider({ name: "anthropic", run: async <T,>(r: typeof req) => { req = r; return { reply: "ok", question: null, actions: [] } as T; } });
      await ask(brand, user, { threadId: null, clientId: `t85-${++n}-xxxxxxxx`, text: "How much did the example video collect?", context: { account: ACCT, range: { since: W.from, until: W.to, label: "Dec 1 to Dec 7" } } });
      return req;
    };
    const req = await capture(owner);
    const all = JSON.stringify(req);
    for (const t of ["collected_sales", "PHP 18,000.00", "PHP 400.00", "3.00×"]) expect(all).toContain(t);
    const sales = req.facts!.collected_sales as { source: string; collected_basis: string; window: string; per_currency: Array<Record<string, unknown>>; top_campaigns: Array<Record<string, string>> };
    expect([sales.source, sales.collected_basis, sales.window]).toEqual(["Pancake POS, by order date", "Collected (per POS status)", "Dec 1 to Dec 7"]);
    // FW-R1: the headline ratios are the matched orders', in the screens' words; the whole shop's come second, labelled
    expect(sales.per_currency).toEqual([expect.objectContaining({
      currency: "PHP", spend: "PHP 6,000.00", unmatched_orders: "0",
      collected_cpp: { label: "Collected CPP (orders matched to Meta ads)", value: "PHP 400.00" },
      collected_roas: { label: "Collected ROAS (orders matched to Meta ads)", value: "3.00×" },
      whole_shop: { label: "Whole shop, all sources", net_collected: "PHP 18,000.00", kept_purchases: "15", placed: "25", collected_cpp: "PHP 400.00", collected_roas: "3.00×" },
    })]);
    expect(Object.keys(sales.per_currency[0]).indexOf("whole_shop")).toBeGreaterThan(Object.keys(sales.per_currency[0]).indexOf("collected_roas"));
    expect(sales.top_campaigns).toEqual([{ id: EXAMPLE_IDS.campaign, placed: "25", kept: "15", collected_cpp: "PHP 400.00" }]);
    // no order, shop, ad, address or key of any kind
    const [{ refs }] = await db()<{ refs: string[] }[]>`select array_agg(display_ref) || array_agg(order_external_id) || array_agg(id::text) as refs from pos_orders where brand_id = ${brand}`;
    expect(refs.length).toBe(75);
    for (const r of [...refs, EXAMPLE_IDS.shop, SHOP_A, EXAMPLE_IDS.adA, EXAMPLE_IDS.adB, AD_A, AD_B, PLANTED_KEY, "api_key", "https://"]) expect(all, r).not.toContain(r);
    // the campaign's name is in the untrusted names block, not among the facts
    expect(JSON.stringify(req.facts)).not.toContain("Example campaign (DEMO)");
    expect(all).toContain("Example campaign (DEMO)");
    expect(req.facts!.verified_profit).not.toBe(POS_SOURCE_SENTENCE);
    // a member gets the same totals (no contribution is in them) and still no verified profit
    const member = await capture({ id: ids.users.operator, role: "operator" });
    expect(member.facts!.collected_sales).toEqual(req.facts!.collected_sales);
    expect(member.facts!.verified_profit).toBe("shown to the owner only");
    // the owner chose Pancake for sales and profit: the verified line is Home's sentence
    await db()`update attribution_settings set purchase_authority = 'pos' where brand_id = ${brand}`;
    expect((await capture(owner)).facts!.verified_profit).toBe("Order records now come from Pancake POS");
  });

  it("one purchase authority per stream: neither source adds the other's sales, and Meta's purchases are only labelled (T16-R1)", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const owner = { id: ids.users.owner, role: "owner" as const };
    await db()`delete from insights_daily where brand_id = ${brand}`;
    await setNow(NOW);
    // the CRM side alone: two purchases in the week
    for (const [i, day] of ["2026-12-02", "2026-12-03"].entries()) {
      await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency, ad_meta_id, match_method)
        values (${brand}, 'csv', ${`900101${String(i + 1).padStart(3, "0")}`}, 'purchase', ${new Date(`${day}T10:00:00+08:00`)}, 120000, 'PHP', ${EXAMPLE_IDS.adA}, 'ad_id')`;
    }
    const crmSide = async () => stableStringify(jsonSafe({
      verified: await sys((tx) => verifiedProfit(tx, brand, W, NOW)),
      numbers: await sys((tx) => ownerNumbers(tx, brand, ACCT, W, NOW)),
    }));
    const crmBefore = await crmSide();
    // the POS side arrives (the same two sales among its orders), and is linked to the CRM events
    await seedPosExample(brand, owner.id, { now: NOW });
    expect(await sys((tx) => linkCrm(tx, brand))).toBe(2);
    const posOf = async () => (await withBrandScope([brand], (tx) => shopSummary(tx, brand, { accountIds: [ACCT], ...W }, NOW)))[0];
    const pos = await posOf();
    // with authority crm: no POS sale reaches the CRM figures (spend and Meta's purchases aside, which the mirror added)
    const crmAfter = JSON.parse(await crmSide()) as { verified: unknown; numbers: { purchases: unknown } };
    expect(stableStringify(crmAfter.verified)).toBe(stableStringify((JSON.parse(crmBefore) as { verified: unknown }).verified));
    // with authority pos: no CRM sale reaches the POS figures (two more CRM purchases change nothing)
    await db()`update attribution_settings set purchase_authority = 'pos' where brand_id = ${brand}`;
    await db()`insert into crm_events (brand_id, source, external_id, event_type, occurred_at, value_minor, currency, ad_meta_id, match_method)
      values (${brand}, 'csv', 'CRM-ONLY-1', 'purchase', ${new Date("2026-12-04T10:00:00+08:00")}, 500000, 'PHP', ${EXAMPLE_IDS.adB}, 'ad_id')`;
    const posAfter = await posOf();
    expect(stableStringify(jsonSafe({ ...posAfter, feed: null }))).toBe(stableStringify(jsonSafe({ ...pos, feed: null })));
    expect([posAfter.kept, "value" in posAfter.netCollectedMinor ? posAfter.netCollectedMinor.value : null]).toEqual([15, 1_800_000n]);
    // and Home does not show the CRM figure beside it: its own sentence instead
    const home = await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [ACCT], NOW, W));
    expect([home.verified, home.verifiedNote]).toEqual([[], POS_SOURCE_SENTENCE]);
    // Meta's own purchases are their own labelled column, never added to kept purchases or net sales
    expect(posAfter.metaPurchases! > 0n && posAfter.metaPurchases !== 15n).toBe(true);
    expect(homeLines(posAfter, W).kept).toBe("15");
    expect(resultLabel({ objective: "OUTCOME_SALES", purchases: 24n, leads: null, registrations: null, days: 7 } as never, "ecommerce", true)).toBe(META_PURCHASES);
    // the Connections panel never shows the overlap as 0: linked, it is the count; unlinked, "Not measured yet"
    expect((await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!.crmLine).toBe("2 order records arrive through both the CRM import and Pancake. Only the chosen source is counted.");
    await db()`delete from pos_order_xref where brand_id = ${brand}`;
    const panel = (await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!;
    expect([panel.crmOverlap, panel.crmLine]).toEqual([null, CRM_NOT_MEASURED]);
    expect(CRM_NOT_MEASURED).toContain("Not measured yet");
  });

  it("the panel prints a sample's order number only when it is fit to show", async () => {
    expect([sampleRef("EX-1001"), sampleRef("SO_77"), sampleRef(123456)]).toEqual(["EX-1001", "SO_77", "123456"]);
    for (const bad of ["09170000000", "+639170000000", "0917-000-0000", "MARKER_NAME 0917", "https://planted.example/x", "<b>x</b>", "", null, undefined, { a: 1 }])
      expect(sampleRef(bad), String(bad)).toBe(NO_REF);
    // through the panel's own reader, from a stored diagnostic report
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const ex = await seedPosExample(brand, ids.users.owner, { now: NOW });
    await db()`update pos_connections set money_confirmed_at = null where id = ${ex.connectionId}`;
    const report = { money: { currencies: { PHP: 3 }, unknownCurrency: 0, badAmount: 0, samples: [
      { displayRef: "EX-1", amount: "PHP 1,200.00", placedManila: "Dec 8, 10:00 AM" },
      { displayRef: "09170000000", amount: "PHP 1,300.00", placedManila: "Dec 8, 11:00 AM" },
      { displayRef: "https://planted.example/x", amount: "PHP 1,400.00", placedManila: "Dec 8, 12:00 PM" },
    ] } };
    await db()`insert into pos_diagnostic_runs (connection_id, brand_id, kind, state, sample_size, report, created_at) values (${ex.connectionId}, ${brand}, 'auto', 'done', 3, ${db().json(report as never)}, ${NOW})`;
    const p = (await withBrandScope([brand], (tx) => posPanelData(tx, brand, NOW)))!;
    expect(p.connection!.samples.map((s) => s.displayRef)).toEqual(["EX-1", NO_REF, NO_REF]);
  });
});

describe("sales attribution: retention and an older database", () => {
  it("retention prunes POS rows by the brand's own setting and leaves the rest", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    const now = new Date();
    const ex = await seedPosExample(brand, ids.users.owner, { now });
    // one order placed 100 days ago, through the ledger and matched like the rest
    const old = new Date(now.getTime() - 100 * 86_400_000).toISOString().slice(0, 19);
    const oldId = await sys(async (tx) => {
      const ctx = (await loadConnectionCtx(tx, ex.connectionId))!;
      const r = await applyOrderSnapshot(tx, ctx, order({ id: "900101990", display_id: "EX-1990", shop_id: EXAMPLE_IDS.shop, ad_id: EXAMPLE_IDS.adA, p_utm_content: EXAMPLE_IDS.adA, p_utm_source: "facebook",
        link: "https://shop.example/example-video", cod: 1200, total_price: 1200, inserted_at: old, updated_at: old }), "detail", now);
      await rematchOrder(tx, r.orderId!, now);
      return r.orderId!;
    });
    // two returns of orders placed 100 days ago: one return placed 10 days ago (kept, so its original must stay: the cascade
    // would otherwise unlink it), one placed 95 days ago (both go)
    const at = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 19);
    const plain = (id: string, placed: string, o: Record<string, unknown> = {}) => order({ id, display_id: `EX-${id.slice(-4)}`, shop_id: EXAMPLE_IDS.shop, cod: 1200, total_price: 1200, inserted_at: placed, updated_at: placed, ...o });
    const linked = await sys(async (tx) => {
      const ctx = (await loadConnectionCtx(tx, ex.connectionId))!;
      const ids: Record<string, string> = {};
      for (const [id, placed, o] of [["900101991", at(100), {}], ["900101992", at(10), { order_returned_ids: ["900101991"], total_price: 400, cod: 400 }],
        ["900101993", at(100), {}], ["900101994", at(95), { order_returned_ids: ["900101993"], total_price: 400, cod: 400 }]] as const)
        ids[id] = (await applyOrderSnapshot(tx, ctx, plain(id, placed, o), "detail", now)).orderId!;
      return ids;
    });
    const links = async () => db()<{ ret: string; orig: string | null }[]>`select o.order_external_id as ret, l.related_order_id::text as orig from pos_order_links l join pos_orders o on o.id = l.order_id where l.brand_id = ${brand} order by 1`;
    expect(await links()).toEqual([{ ret: "900101992", orig: linked["900101991"] }, { ret: "900101994", orig: linked["900101993"] }]);
    await db()`update brands set insights_retention_days = 60 where id = ${brand}`;
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
    await db()`insert into pos_diagnostic_runs (connection_id, brand_id, kind, state, report, created_at) values
      (${ex.connectionId}, ${brand}, 'auto', 'done', '{}', ${daysAgo(100)}), (${ex.connectionId}, ${brand}, 'auto', 'done', '{}', ${daysAgo(10)})`;
    await db()`insert into pos_sync_intervals (brand_id, connection_id, kind, basis, range_start, range_end, state, finished_at) values
      (${brand}, ${ex.connectionId}, 'incremental', 'updated_at', ${daysAgo(101)}, ${daysAgo(100)}, 'done', ${daysAgo(100)}),
      (${brand}, ${ex.connectionId}, 'incremental', 'updated_at', ${daysAgo(99)}, ${daysAgo(98)}, 'pending', null),
      (${brand}, ${ex.connectionId}, 'incremental', 'updated_at', ${daysAgo(3)}, ${daysAgo(2)}, 'done', ${daysAgo(2)})`;
    await db()`insert into pos_calls (brand_id, connection_id, at, endpoint, http_status) values
      (${brand}, ${ex.connectionId}, ${daysAgo(8)}, 'GET /shops/{shop}/orders', 200), (${brand}, ${ex.connectionId}, ${daysAgo(1)}, 'GET /shops/{shop}/orders', 200)`;
    const history = async () => stableStringify(jsonSafe({
      creative: await db()`select * from attr_ad_creative_history where brand_id = ${brand} order by id`,
      audience: await db()`select * from attr_adset_audience_history where brand_id = ${brand} order by id`,
    }));
    const historyBefore = await history();
    const current = async () => stableStringify(jsonSafe(await db()`select o.order_external_id, m.state, m.ad_meta_id, m.creative_meta_id, m.asset_id, m.audience_key, m.resolved_basis
      from pos_order_matches m join pos_orders o on o.id = m.order_id where m.brand_id = ${brand} and m.is_current order by o.order_external_id`));

    const out = await sys((tx) => applyRetention(tx));
    expect(out[brand]).toBeGreaterThanOrEqual(1);
    // the old order and its match are gone; the example's 25 stay
    expect(await db()`select 1 from pos_orders where id = ${oldId}`).toHaveLength(0);
    expect(await db()`select 1 from pos_order_matches where order_id = ${oldId}`).toHaveLength(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_orders where brand_id = ${brand}`)[0].n).toBe(27);
    // the kept return still points at its original; the old pair is gone
    expect(await links()).toEqual([{ ret: "900101992", orig: linked["900101991"] }]);
    expect((await db()<{ id: string }[]>`select order_external_id as id from pos_orders where brand_id = ${brand} and order_external_id like '9001019%' order by 1`).map((r) => r.id)).toEqual(["900101991", "900101992"]);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_diagnostic_runs where brand_id = ${brand} and created_at < ${daysAgo(90)}`)[0].n).toBe(0);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_diagnostic_runs where brand_id = ${brand}`)[0].n).toBeGreaterThanOrEqual(1);
    expect((await db()<{ state: string }[]>`select state from pos_sync_intervals where brand_id = ${brand} order by range_start`).map((r) => r.state)).toEqual(["pending", "done"]);
    expect((await db()<{ n: number }[]>`select count(*)::int as n from pos_calls where brand_id = ${brand}`)[0].n).toBe(1);
    // no history row is pruned: every current match still resolves its creative from them, and a re-match changes nothing
    expect(await history()).toBe(historyBefore);
    const kept = await db()<{ id: string; ad: string; account: string; placed: Date; asset: string | null }[]>`
      select o.id, m.ad_meta_id as ad, m.ad_account_meta_id as account, o.placed_at as placed, m.asset_id::text as asset
      from pos_orders o join pos_order_matches m on m.order_id = o.id and m.is_current where o.brand_id = ${brand} and m.ad_meta_id is not null`;
    expect(kept.length).toBe(25);
    const before = await current();
    for (const k of kept) {
      expect((await sys((tx) => creativeAt(tx, brand, k.account, k.ad, k.placed))).assetId).toBe(k.asset);
      expect((await sys((tx) => rematchOrder(tx, k.id, now))).changed).toBe(false);
    }
    expect(await current()).toBe(before);
  });

  it("without 0019 retention and the chat behave as today", async () => {
    const ids = await freshDemo();
    const brand = ids.brands.masterclass;
    await without0019(async (tx) => {
      await applyRetention(tx);
      const { f } = await facts(tx, brand, {}, "owner");
      expect(f.collected_sales).toBeUndefined();
      expect(f.owner_numbers).toBeTruthy();
    });
  });
});

describe("sales attribution: documents and the repository", () => {
  it("A2.7 owner-run checks are documented apart and nothing here can go live", () => {
    const doc = readFileSync(path.join(ROOT, "docs", "sales-attribution.md"), "utf8");
    expect(doc).toContain("## Owner-run checks (need RD's approval; never run by tests)");
    const setup = readFileSync(path.join(ROOT, "tests", "setup-env.ts"), "utf8");
    expect(setup).toContain('process.env.META_LIVE_ADAPTER = "forbidden"');
    expect(setup).toContain('process.env.POS_LIVE_ADAPTER = "forbidden"');
    // the live host appears only where the fetch guard proves it refuses it: the guard's own comment, and tests/70's refusal
    // cases, each with an already-aborted signal
    const LIVE = ["pos", "pages", "fm"].join(".");
    const GUARD_FILES = new Set(["tests/setup-env.ts", "tests/70-attribution-schema.test.ts"]);
    const files = [...filesUnder(path.join(ROOT, "tests")), ...readdirSync(path.join(ROOT, "tests", "fixtures", "pos")).map((f) => path.join(ROOT, "tests", "fixtures", "pos", f)),
      ...filesUnder(path.join(ROOT, "e2e")), path.join(ROOT, "scripts", "seed-pos-demo.ts")];
    expect(files.length).toBeGreaterThan(50);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      if (!GUARD_FILES.has(rel(f))) expect(text.includes(LIVE), rel(f)).toBe(false);
      // there, every fetch is one the guard refuses before it leaves: each passes an already-aborted signal
      else for (const call of text.match(/fetch\([^;]*\)/g) ?? []) expect(call.includes("offline()"), `${rel(f)}: ${call}`).toBe(true);
    }
  });

  it("the repository holds no real identifier", () => {
    const glob = (dir: string, re: RegExp) => readdirSync(path.join(ROOT, dir)).filter((f) => re.test(f)).map((f) => path.join(ROOT, dir, f));
    const files = [
      ...glob("tests/fixtures/pos", /./), ...glob("tests", /^pos-.*\.ts$/), ...glob("tests", /^7\d-.*\.ts$/), ...glob("tests", /^8\d-.*\.ts$/),
      path.join(ROOT, "src/demo/pos-example.ts"), path.join(ROOT, "scripts/seed-pos-demo.ts"), ...glob("e2e", /^pos-.*\.spec\.ts$/),
    ];
    expect(files.length).toBeGreaterThan(20);
    // A long number is an id only in the fixture ranges, or one of the synthetic values these files use on purpose, listed
    // here one by one (a new one must be added by name). UUIDs are not ids; decimal digits are checked like any number.
    const RANGES = ["9000", "1202100", "1000000", "2000000"];
    const SYNTHETIC = new Set([
      "12345678901234567", // the brief's 17-digit example
      "9007199254740993", // 2^53 + 1, the lossless parser's precision probe (tests/71)
      "12345678901234567891", // a fraction too long for a double (tests/71)
      "00000000000000000001", // the fraction of 1.00000000000000000001 (tests/77)
      "1700000000", // a Unix time a date parser must refuse (tests/71)
      "0000000000", "120219999999999998", "120219999999999999", // ids that must be refused or are unknown (tests/78)
      "300000000000001", "300000000000005", "300000000000006", "300000000000008", "300000000000009", // Page ids (tests/72)
      "6003000000001", "23850000000000001", // an interest and a custom audience in targeting (tests/73, 80, 81, the demo)
      "09170000000", "639170000000", "9170000000", // a phone-shaped order number that must never be stored (tests/79, 83, 84, 85)
      "1234567890", "123456789012", // long plain order numbers that are not phone-shaped (tests/79, 85)
    ]);
    // tests/79's diagnostic orders: 9301… to 9409…, zeros, then at most one digit (some are built in a template)
    const DIAGNOSTIC_IDS = /^9[34]0\d0+\d?$/;
    const synthetic = (v: string) => RANGES.some((r) => v.startsWith(r)) || SYNTHETIC.has(v) || DIAGNOSTIC_IDS.test(v);
    // the rule is tight: a phone-shaped value, a run of one digit and an id outside the ranges are all refused
    // (built from pieces, so this file does not hold them itself)
    for (const v of ["0917" + "1234567", "1".repeat(10), "0".repeat(13), "1202112" + "34567890", "9310" + "0".repeat(9) + "017"]) expect(synthetic(v), v).toBe(false);
    // e-mail addresses only on names reserved for examples and local use (the demo's own users log in as …@demo.local)
    const RESERVED = /\.(local|test|example|invalid|localhost)$|(^|\.)example\.(com|net|org)$/;
    const PLANTED = /["']?(bill_full_name|bill_phone_number|full_address|customer_name|phone_number|bill_email|email|note|customer_note)["']?\s*:\s*["'`]([^"'`]*)["'`]/g;
    const bad: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const plain = text.replace(UUID_G, "");
      for (const m of plain.matchAll(/(?<![A-Za-z0-9_])\d{10,}(?![A-Za-z0-9_])/g)) if (!synthetic(m[0])) bad.push(`${rel(f)}: number ${m[0]}`);
      for (const m of text.matchAll(/@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) if (!RESERVED.test(m[1])) bad.push(`${rel(f)}: address @${m[1]}`);
      // +63 only before a listed synthetic number (bare, it appears only in this file's own pattern)
      for (const m of text.matchAll(/\+63(\d*)/g)) if (!(SYNTHETIC.has(m[1]) || (m[1] === "" && rel(f) === "tests/85-attribution-guards.test.ts"))) bad.push(`${rel(f)}: +63${m[1]}`);
      for (const m of text.matchAll(PLANTED)) if (m[2] !== "" && !m[2].startsWith("MARKER_")) bad.push(`${rel(f)}: ${m[1]} "${m[2]}"`);
    }
    expect(bad).toEqual([]);
    // the fixtures do plant every customer field, as markers
    const fixture = readFileSync(path.join(ROOT, "tests/fixtures/pos/orders.json"), "utf8");
    expect(fixture).toContain("MARKER_");
  });
});
