import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, drain, DemoAdapter, sys } from "./helpers";
import { grantScopes, ORGANIC_KINDS } from "./organic-helpers";
import { at, countingFactory, cycleBrand, setNow } from "./cycle-helpers";
import type { AdapterFactory } from "@/domain/executor";
import { makeDemoVideo, type DemoIds } from "@/demo/seed";
import { FixtureDriveClient } from "@/drive/fixture";
import { createGoogleConnection } from "@/drive/inbox";
import { createFolderBatch } from "@/launch/batch";
import { startLibrarySync } from "@/library/sync";
import { refreshCandidates } from "@/autopilot/discovery";
import { exchange, issueCode, principalFor, registerClient, type McpPrincipal, type Scope } from "@/mcp/oauth";
import { handleRpc } from "@/mcp/server";
import { currentPlans, type PlanActionRow } from "@/cycle/plans";
import { manilaDate } from "@/cycle/clock";
import { addDaysLocal } from "@/domain/slots";
import { decryptSecret, encryptSecret, sha256Hex } from "@/lib/crypto";

/**
 * Each valid creative source traced through the connector only (brief step 7; decision 8): a Drive video, a published
 * Facebook post, an unpublished (dark) post and an Instagram reel each go from the library to one ad and one receipt, driven
 * the way Duet drives the day (one MCP tools/call per routine through handleRpc, with a real OAuth token as the owner) and
 * the library refresh through its own jobs. At every hop the SAME identity is asserted: the candidate key, source type,
 * source id and version in the evidence the planner got, the allowed move, the stored plan action, the test row, the schedule
 * item, the creative payload the simulated Meta stored, the reviewed start and end on the ad set, and the receipt; and none
 * of the other sources' identifiers appears in that creative's payload.
 *
 * Simulated Meta only (APP_ENV=demo, DemoAdapter), synthetic data, the local test database and a fake clock: no money moves.
 */

// every adapter the cycle builds is counted (reads and writes), as tests/41 does
const meta = vi.hoisted(() => ({ factory: null as AdapterFactory | null }));
vi.mock("@/meta", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/meta")>();
  return {
    ...real,
    adapterForConnection: (id: string, priority: Parameters<typeof real.adapterForConnection>[1] = "read", d?: Parameters<typeof real.adapterForConnection>[2]) =>
      meta.factory ? meta.factory(id, priority) : real.adapterForConnection(id, priority, d),
  };
});
const { adapterForConnection: realAdapter } = await vi.importActual<typeof import("@/meta")>("@/meta");

// the owner's Setup form is posted through its server action, with a real session cookie (as tests/40)
let session = "";
class Redirected extends Error {
  constructor(readonly url: string) { super(`redirect ${url}`); }
}
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (session ? { value: session } : undefined) }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Redirected(url); } }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
const settingsActions = await import("@/app/actions-autopilot");

const TODAY = manilaDate(new Date());
let dayN = 0;
/** A Manila day of its own for each case (each source has an open slot on its day). */
const nextDay = () => addDaysLocal(TODAY, ++dayN);
const LINK = "https://rdmorales.example/masterclass";
/** Final wave M13: links in a caption's first 80 characters (with a scheme, with www., a bare domain), a handle and a phone number. */
const CAPTION_LINKS = "Deal at https://leak-one.example/x www.leak-two.example leak-three.example.net/buy @leakhandle +63 917 555 0199 ";
const LINK_LEAKS = /leak-one|leak-two|leak-three|leakhandle|917 555/i;
const CAPTION_TAIL = " And the rest of this long caption, well past any hook, ends with the words zebra-tail-marker.";
const IDENTITY = "inbox@demo-project.iam.gserviceaccount.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let brand: string;
let acct: string;
let ids: DemoIds;
let duet: McpPrincipal;
/** The connector's own bearer and refresh tokens, as Duet holds them: never in a reply. */
const duetTokens: string[] = [];
/** The second, newer passed copy variant of the traced Drive video: a substitution would send its text. */
let siblingVariant: string;

// ------------------------------------------------------------------------------------------ the connector

type CallResult = { result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> }; error?: { message: string } };
let rpcId = 0;
/** Every connector reply, serialized as Duet receives it. */
const replies: string[] = [];
const text = (r: CallResult) => r.result?.content[0]?.text ?? r.error?.message ?? "";
/** One Duet routine call at a Manila time; fails the test on an error. */
async function routine(date: string, hhmm: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  await setNow(at(date, hhmm));
  const r = (await handleRpc({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, duet)) as CallResult;
  replies.push(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  expect(r.result?.isError, `${name} at ${hhmm}: ${text(r)}`).toBeFalsy();
  return r.result!.structuredContent!;
}
/** A real token through the OAuth path (cycle:operate, as the owner). */
async function connect(userId: string, scopes: Scope[]): Promise<McpPrincipal> {
  const c = await registerClient({ client_name: "Duet", redirect_uris: [REDIRECT] });
  const verifier = randomBytes(32).toString("base64url");
  const code = await sys((tx) => issueCode(tx, { clientId: c.client_id, userId, tenantId: ids.tenantId, brandIds: [brand], scopes, codeChallenge: createHash("sha256").update(verifier).digest("base64url"), redirectUri: REDIRECT, resource: null }));
  const t = await exchange(new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: REDIRECT }));
  duetTokens.push(...[t.access_token, (t as { refresh_token?: string }).refresh_token].filter((x): x is string => !!x));
  return (await principalFor(`Bearer ${t.access_token}`))!;
}

function countMeta() {
  const m = countingFactory({ inner: (id, p) => realAdapter(id, p) });
  meta.factory = m.factory;
  return m;
}

/** The library refresh through its own jobs (the organic sync included). */
async function libraryRefresh(date: string, hhmm: string) {
  await setNow(at(date, hhmm));
  await sys((tx) => startLibrarySync(tx, brand, { reason: "manual" }));
  await drain(undefined, 200, ORGANIC_KINDS);
}

const plans = (date: string) => sys((tx) => currentPlans(tx, brand, date));

/** The owner saves Setup with these creative sources (the same form, posted by the owner's session). */
async function ownerSavesSources(sources: string[]) {
  const fd = new FormData();
  const fields: Record<string, string | string[]> = {
    brandId: brand, returnTo: `/b/${brand}/autopilot`, currency: "PHP", markets: "PH", accountIds: acct, offerIds: ids.offers.masterclass, creativeSources: sources,
    testMaxSpend: "1200", testMaxDays: "5", minPurchases: "3", lagHours: "72", scaleStep: "20", cooldown: "48",
  };
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  try {
    await settingsActions.saveAutopilotSettingsAction(fd);
  } catch (e) {
    if (!(e instanceof Redirected)) throw e;
    expect(new URL(e.url, "http://x").searchParams.get("error")).toBeNull();
    return;
  }
  throw new Error("the Setup action did not redirect");
}

// ------------------------------------------------------------------------------------------ the brand

beforeAll(async () => {
  const c = await cycleBrand();
  brand = c.brand; acct = c.acct; ids = c.ids;
  // the owner's Page posts (published, plus the earlier ad's dark post and its creative) and the linked Instagram account
  await DemoAdapter.seedOrganicFixture(db());
  await DemoAdapter.seedAudienceFixture(db());
  // fixture data only: the audience fixture's hidden and shared-link posts are not sources here, and the newest published
  // video (pub_3) would take the one exploration slot from the reel on every day (newest first)
  await db()`delete from demo_meta_state where kind = 'post' and meta_id in ('demo_page_rd_hidden_1', 'demo_page_rd_ineligible_1', 'demo_page_rd_pub_3')`;
  // a caption longer than a hook (80 characters): its tail must never reach the planner or the connector
  await db()`update demo_meta_state set data = jsonb_set(data, '{message}', to_jsonb(data->>'message' || ${CAPTION_TAIL})) where kind = 'post' and meta_id = 'demo_page_rd_pub_1'`;
  await db()`update demo_meta_state set data = jsonb_set(data, '{caption}', to_jsonb(${CAPTION_LINKS} || (data->>'caption') || ${CAPTION_TAIL})) where kind = 'ig_media' and meta_id = 'demo_ig_rd_reel_1'`;

  // one Drive creative, imported and prepared (its copy passes the claims check), as the owner's Drive import leaves it
  await sys(async (tx) => {
    await FixtureDriveClient.folder(tx, "fld_traces", "Trace creatives", null, [IDENTITY]);
    await createGoogleConnection(tx, ids.tenantId, { kind: "fixture" }, ids.users.owner);
  });
  await sys(async (tx) => FixtureDriveClient.putFile(tx, { fileId: "trace_file_a_0001", parentId: "fld_traces", name: "trace-a.mp4", bytes: await makeDemoVideo(2, "A"), owner: IDENTITY, visibleTo: [IDENTITY] }));
  await sys((tx) => createFolderBatch(tx, { brandId: brand, userId: ids.users.owner, offerId: ids.offers.masterclass, links: ["https://drive.google.com/drive/folders/fld_traces"], paths: [], remember: false }));
  await drain(undefined, 60, ["launch_scan", "launch_import", "launch_covers"]);
  await db()`update variants set internal_screening = 'passed' where offer_id = ${ids.offers.masterclass} and internal_screening = 'needs_review'`;
  // a second passed copy of the same video and offer, newer than the first, with its own text: the launch must still send the
  // planned variant's copy (a launch that took the newest copy of the video would send this one). Its own candidate is set
  // aside below, like the file's other siblings
  const [sib] = await db()<{ id: string }[]>`insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids, internal_screening, screening, created_by, created_at)
    select va.brand_id, va.video_id, va.offer_id, 'Sibling copy', 'Sibling copy text that must never reach this ad.', 'Sibling headline', va.description, va.cta_type, va.language, va.claim_ids, 'passed', va.screening, va.created_by, va.created_at + interval '1 hour'
    from variants va join videos v on v.id = va.video_id where v.original_filename = 'trace-a.mp4' and va.offer_id = ${ids.offers.masterclass} returning id`;
  siblingVariant = sib.id;
  // fixture data only: the demo brand's other Drive video is set aside (excluded stays excluded at every refresh), so
  // the two ranked slots of a day are this file's sources
  await libraryRefresh(TODAY, "09:00");
  await sys((tx) => refreshCandidates(tx, brand));
  await db()`update discovery_candidates c set status = 'excluded', blocked_reason = 'Set aside for this file' where brand_id = ${brand} and source = 'drive'
    and (not exists (select 1 from videos v where v.id = c.video_id and v.original_filename = 'trace-a.mp4') or c.variant_id = ${siblingVariant})`;
  expect((await db()`select count(*)::int as n from discovery_candidates where brand_id = ${brand} and source = 'drive' and status = 'eligible'`)[0].n).toBe(1);

  // the Meta connection holds a stored (encrypted) token, as a real connection does; the simulated adapter never uses it, and
  // its value must never reach a connector reply
  const stored = encryptSecret(`EAAtrace${randomBytes(12).toString("hex")}`);
  await db()`update meta_connections set token_ciphertext = ${stored.ciphertext}, token_key_version = ${stored.keyVersion} where tenant_id = ${ids.tenantId} and adapter = 'demo'`;
  // the owner reconnected Meta allowing the organic numbers (both insights permissions)
  await grantScopes("read_insights", "instagram_manage_insights");
  // the owner switches Posts and Instagram on in Setup (owner-only; Instagram starts off)
  session = randomUUID() + randomUUID();
  await db()`insert into sessions (user_id, token_hash, expires_at) values (${ids.users.owner}, ${sha256Hex(session)}, ${new Date(Date.now() + 3_600_000)})`;
  await ownerSavesSources(["drive", "posts", "instagram"]);
  expect((await db()`select creative_sources from autopilot_settings where brand_id = ${brand}`)[0].creative_sources).toEqual(["drive", "posts", "instagram"]);
  // fixture data only: the Instagram image is set aside, so the exploration lines of a day are the reel and the published
  // post (with fewer than three comparable videos, both are on the exploration route, newest first)
  await libraryRefresh(TODAY, "09:30");
  await sys((tx) => refreshCandidates(tx, brand));
  await db()`update discovery_candidates set status = 'excluded', blocked_reason = 'Set aside for this file' where brand_id = ${brand} and key = ${`instagram:demo_ig_rd_image_1:${ids.offers.masterclass}`}`;
  await db()`update cycle_settings set enabled_at = ${at(TODAY, "00:00")} where brand_id = ${brand}`;
  duet = await connect(ids.users.owner, ["schedule:read", "cycle:operate"]);
}, 240_000);

beforeEach(async () => {
  meta.factory = null;
  await db()`delete from meta_calls`; // each case starts with Meta's hourly call budget unused
  await db()`delete from lane_state`;
  // an earlier case's launched test is closed (archived on the simulated Meta), so each source has an open slot on its day
  const launched = (await db()<{ id: string | null }[]>`
    select unnest(array[i.campaign_meta_id, i.adset_meta_id, i.ad_meta_id]) as id from schedule_items i join schedule_batches b on b.id = i.batch_id
    where b.brand_id = ${brand} and b.requested_by = 'agent:cycle'`).map((r) => r.id).filter((x): x is string => !!x);
  await db()`update demo_meta_state set data = data || '{"status":"ARCHIVED"}'::jsonb where meta_id = any(${launched})`;
  await db()`update meta_objects set status = 'ARCHIVED', effective_status = 'ARCHIVED' where meta_id = any(${launched})`;
  await db()`update discovery_tests set state = 'cancelled' where brand_id = ${brand} and created_by = 'agent:cycle' and state <> 'cancelled'`;
  await db()`update schedule_items set status = 'cancelled' where batch_id in (select id from schedule_batches where brand_id = ${brand} and requested_by = 'agent:cycle')`;
});
afterEach(() => {
  meta.factory = null;
});

// ------------------------------------------------------------------------------------------ the trace

interface Trace {
  day: string;
  key: string;
  line: { key: string; sourceType: string; assetId: string | null; postId: string | null };
  move: { moveId: string; candidateKey: string; proposed: { candidateKey: string; sourceType: string; sourceRef: string; assetVersion: string } };
  action: PlanActionRow;
  writes: string[];
  reads: string[];
  creative: { id: string; sent: Record<string, unknown> | null; story_id: string | null; video_id: string | null; message: string | null; headline: string | null };
  adset: { start_time: string | null; end_time: string | null };
  test: { source: string; source_ref: string; candidate_key: string; state: string; schedule_item_id: string };
  item: { video_id: string | null; source_post_id: string | null; source_creative_id: string | null; source_ig_media_id: string | null; slot_start: Date; slot_end: Date; ad_meta_id: string };
}

/** Noon of one source's day, through the connector: the library refresh, the 12:00 refresh, the evidence and the plan. */
async function noon(key: string) {
  const day = nextDay();
  await libraryRefresh(day, "11:30");
  await routine(day, "12:00", "refresh_data");
  const ev = await routine(day, "12:05", "get_decision_evidence", { account: acct });
  const line = (ev.candidates as Trace["line"][]).find((c) => c.key === key)!;
  expect(line, `${key} is in the evidence`).toBeTruthy();
  const move = (ev.allowedMoves as Trace["move"][]).find((m) => m.moveId === `launch_test:${key}`)!;
  expect(move, `${key} is offered; offered: ${JSON.stringify((ev.allowedMoves as Array<{ moveId: string }>).map((m) => m.moveId))}`).toBeTruthy();
  // the move carries the line's identity (its source id and the version it was planned on)
  expect(move.candidateKey).toBe(key);
  expect(move.proposed).toMatchObject({ candidateKey: key, sourceType: line.sourceType });
  expect(move.proposed.assetVersion).toBeTruthy();
  const sub = await routine(day, "12:05", "submit_plan", { account: acct, summary: "Test one source.", actions: [{ move_id: move.moveId }] });
  expect(sub.rejected).toEqual([]);
  return { day, ev, line, move };
}

/** The evening of that day, through the connector: the 18:00 refresh, the 8 PM publish and the 10 PM run (Meta counted). */
async function evening(day: string, before22?: () => Promise<void>) {
  await routine(day, "18:00", "refresh_data");
  await routine(day, "20:00", "publish_evening_review");
  await before22?.();
  const m = countMeta();
  const reply = await routine(day, "22:00", "run_cutoff");
  meta.factory = null;
  return { m, reply: reply as unknown as { plans: Array<{ actions: Array<{ id: string; kind: string; exec_status: string; reason: string | null }> }> } };
}

/** The whole day of one source, then the rows it left on our side and on the simulated Meta. */
async function trace(key: string): Promise<Trace> {
  const { day, line, move } = await noon(key);
  const { m, reply } = await evening(day);
  const [plan] = await plans(day);
  expect(plan.actions).toHaveLength(1);
  const action = plan.actions[0];
  const r = action.receipt as { campaign: string; adset: string; ad: string; test_id: string };
  expect(action.execStatus, JSON.stringify([action.skipReason, action.receipt])).toBe("executed");
  // what the connector replied for the 10 PM run is that same action, executed
  expect(reply.plans.flatMap((p) => p.actions)).toEqual([expect.objectContaining({ id: action.id, kind: "launch_test", exec_status: "executed" })]);
  const [ad] = await db()<{ creative: string }[]>`select data->>'creative_id' as creative from demo_meta_state where kind = 'ad' and meta_id = ${r.ad}`;
  const [creative] = await db()<Trace["creative"][]>`select meta_id as id, data->'sent' as sent, data->>'story_id' as story_id, data->>'video_id' as video_id,
    data->>'message' as message, data->>'headline' as headline from demo_meta_state where kind = 'creative' and meta_id = ${ad.creative}`;
  const [adset] = await db()<Trace["adset"][]>`select data->>'start_time' as start_time, data->>'end_time' as end_time from demo_meta_state where kind = 'adset' and meta_id = ${r.adset}`;
  const [test] = await db()<Trace["test"][]>`select t.source, t.source_ref, c.key as candidate_key, t.state, t.schedule_item_id from discovery_tests t join discovery_candidates c on c.id = t.candidate_id where t.id = ${r.test_id}`;
  const [item] = await db()<Trace["item"][]>`select video_id, source_post_id, source_creative_id, source_ig_media_id, slot_start, slot_end, ad_meta_id from schedule_items where id = ${test.schedule_item_id}`;
  return { day, key, line, move, action, writes: m.writes, reads: m.reads, creative, adset, test, item };
}

/** The hops every source shares: plan action, test row, schedule item, ad set calendar and receipt carry the planned identity. */
function commonHops(t: Trace, sourceType: string, sourceRef: string) {
  expect(t.line).toMatchObject({ key: t.key, sourceType });
  if (sourceType !== "drive") expect(t.line.postId).toBe(sourceRef);
  expect(t.move.proposed).toMatchObject({ candidateKey: t.key, sourceType, sourceRef });
  expect(t.action).toMatchObject({ kind: "launch_test", moveId: t.move.moveId, candidateKey: t.key, sourceType, sourceRef, assetVersion: t.move.proposed.assetVersion, startAt: at(t.day, "22:30") });
  expect(t.test).toMatchObject({ candidate_key: t.key, source: sourceType === "drive" ? "drive" : sourceType, state: "scheduled" });
  const r = t.action.receipt as { campaign: string; adset: string; ad: string; test_id: string; start: string; end: string };
  for (const id of [r.campaign, r.adset, r.ad, r.test_id]) expect(id).toBeTruthy();
  expect(t.item.ad_meta_id).toBe(r.ad);
  // the reviewed calendar: the plan action's start and end, on the schedule item, on the ad set and in the receipt
  expect(t.action.endAt).toBeTruthy();
  expect(t.item.slot_start).toEqual(t.action.startAt);
  expect(t.item.slot_end).toEqual(t.action.endAt);
  expect(new Date(t.adset.start_time!)).toEqual(t.action.startAt);
  expect(new Date(t.adset.end_time!)).toEqual(t.action.endAt);
  expect(r.start).toBe(t.action.startAt!.toISOString());
  expect(r.end).toBe(t.action.endAt!.toISOString());
  // one campaign, one ad set, one ad
  for (const op of ["createCampaign", "createAdSet", "createAd"]) expect(t.writes.filter((w) => w.startsWith(`${op}:`)), op).toHaveLength(1);
}

/**
 * Every source's identifiers: none but its own may appear in a creative's payload. (The brand's Instagram account, demo_ig_rd,
 * is the identity every ad of the Page shows on Instagram placements, so it is sent with every source; only an Instagram
 * post also sends a media id.)
 */
const ALL_SOURCE_IDS = ["demo_page_rd_pub_1", "demo_page_rd_dark_1", "lib_cr_dark_1", "demo_ig_rd_reel_1", "demo_ig_rd_image_1"];
const noneOf = (payload: unknown, own: string[]) => {
  const s = JSON.stringify(payload);
  for (const x of ALL_SOURCE_IDS.filter((i) => !own.includes(i))) expect(s, `${x} in the payload`).not.toContain(`"${x}"`);
};

const key = (kind: "post" | "instagram", id: string) => `${kind}:${id}:${ids.offers.masterclass}`;
/** Per source: its trace, for the report-style checks after the cases. */
const traced = new Map<string, Trace>();

describe("each valid source, traced through the connector to one ad and one receipt", () => {
  it("a Drive video: the creative sends its own uploaded video and its own variant's copy", async () => {
    const [cand] = await db()<{ key: string; video_id: string; variant_id: string }[]>`select key, video_id, variant_id from discovery_candidates where brand_id = ${brand} and source = 'drive' and status = 'eligible' order by rank desc limit 1`;
    expect(cand, "a Drive candidate exists").toBeTruthy();
    const t = await trace(cand.key);
    traced.set("drive", t);
    commonHops(t, "drive", cand.video_id);
    expect(t.test.source_ref).toBe(cand.video_id);
    expect(t.item).toMatchObject({ video_id: cand.video_id, source_post_id: null, source_ig_media_id: null });
    expect(t.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
    expect(t.writes.filter((w) => w.startsWith("uploadVideo:"))).toHaveLength(1);
    // the video Meta received is the upload of THIS candidate's video (its own upload record and name), and the copy is its variant's
    const [up] = await db()<{ meta_video_id: string }[]>`select meta_video_id from meta_video_uploads where video_id = ${cand.video_id}`;
    expect(up.meta_video_id).toBe(t.creative.sent!.videoId);
    const [mv] = await db()<{ name: string }[]>`select data->>'name' as name from demo_meta_state where kind = 'video' and meta_id = ${up.meta_video_id}`;
    expect(mv.name).toMatch(/^trace-a\.mp4 /);
    const [v] = await db()<{ primary_text: string; headline: string }[]>`select primary_text, headline from variants where id = ${cand.variant_id}`;
    // the video had two passed copies when it launched (the sibling is newer); the creative carries the planned one's
    const copies = await db()<{ id: string; primary_text: string }[]>`select id, primary_text from variants where video_id = ${cand.video_id} and offer_id = ${ids.offers.masterclass} and internal_screening = 'passed' and superseded_by is null`;
    expect(copies.map((c) => c.id).sort()).toEqual([cand.variant_id, siblingVariant].sort());
    expect(cand.variant_id).not.toBe(siblingVariant);
    expect(t.creative.message).not.toBe(copies.find((c) => c.id === siblingVariant)!.primary_text);
    expect(t.creative.sent).toMatchObject({ objectStoryId: null, sourceInstagramMediaId: null, pageId: "demo_page_rd", linkUrl: LINK });
    expect({ message: t.creative.message, headline: t.creative.headline }).toEqual({ message: v.primary_text, headline: v.headline });
    noneOf(t.creative.sent, []);
  });

  it("a published Facebook post: the creative names that post and nothing else", async () => {
    const t = await trace(key("post", "demo_page_rd_pub_1"));
    traced.set("pub", t);
    commonHops(t, "post", "demo_page_rd_pub_1");
    expect(t.test.source_ref).toBe("demo_page_rd_pub_1");
    expect(t.item).toMatchObject({ source_post_id: "demo_page_rd_pub_1", video_id: null, source_ig_media_id: null });
    expect(t.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
    expect(t.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    // the post by its id and nothing of its own besides (no video, image or media id); the Page and its Instagram account are the
    // ad's identity on each placement, the button and link the post's own
    expect(t.creative.sent).toEqual({ objectStoryId: "demo_page_rd_pub_1", sourceInstagramMediaId: null, instagramUserId: "demo_ig_rd", pageId: "demo_page_rd", videoId: null, imageHash: null, ctaType: "LEARN_MORE", linkUrl: LINK });
    noneOf(t.creative.sent, ["demo_page_rd_pub_1"]);
  });

  it("an unpublished (dark) post: the earlier ad's creative is reused as it is, and it shows that post", async () => {
    const t = await trace(key("post", "demo_page_rd_dark_1"));
    traced.set("dark", t);
    commonHops(t, "post", "demo_page_rd_dark_1");
    expect(t.test.source_ref).toBe("demo_page_rd_dark_1");
    expect(t.item).toMatchObject({ source_post_id: "demo_page_rd_dark_1", video_id: null, source_ig_media_id: null });
    // no new creative: the ad points at lib_cr_dark_1, whose story is the planned post
    expect(t.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(0);
    expect(t.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    expect(t.creative).toMatchObject({ id: "lib_cr_dark_1", story_id: "demo_page_rd_dark_1" });
    noneOf({ story: t.creative.story_id, video: t.creative.video_id }, ["demo_page_rd_dark_1"]);
  });

  it("an Instagram reel: the creative names the media and its account, with no story, video or image", async () => {
    const t = await trace(key("instagram", "demo_ig_rd_reel_1"));
    traced.set("reel", t);
    commonHops(t, "instagram", "demo_ig_rd_reel_1");
    expect(t.test.source_ref).toBe("demo_ig_rd_reel_1");
    expect(t.item).toMatchObject({ source_ig_media_id: "demo_ig_rd_reel_1", source_post_id: null, video_id: null });
    expect(t.writes.filter((w) => w.startsWith("createCreative:"))).toHaveLength(1);
    expect(t.writes.some((w) => /^upload(Video|Image):/.test(w))).toBe(false);
    expect(t.creative.sent).toEqual({ objectStoryId: null, sourceInstagramMediaId: "demo_ig_rd_reel_1", instagramUserId: "demo_ig_rd", pageId: "demo_page_rd", videoId: null, imageHash: null, ctaType: "LEARN_MORE", linkUrl: LINK });
    noneOf(t.creative.sent, ["demo_ig_rd_reel_1"]);
  });


  it("what the connector gave the planner and the scheduler for these sources: no token, no Meta address, no caption beyond the name and hook", async () => {
    expect(traced.size).toBe(4);
    const all = replies.join("\n");
    expect(all).not.toMatch(/access_token|EAAB|appsecret|fbcdn|cdninstagram|paging/i);
    // the connection's actual stored token (and its stored ciphertext), and the connector's own tokens, appear in no reply
    const [conn] = await db()<{ token_ciphertext: string; token_key_version: number }[]>`select token_ciphertext, token_key_version from meta_connections
      where tenant_id = ${ids.tenantId} and adapter = 'demo' and token_ciphertext is not null`;
    expect(conn, "the test connection keeps a stored token").toBeTruthy();
    const secrets = [decryptSecret(conn.token_ciphertext, conn.token_key_version), conn.token_ciphertext, ...duetTokens];
    expect(duetTokens.length).toBeGreaterThan(0);
    for (const x of secrets) {
      expect(x.length).toBeGreaterThan(8);
      expect(all.includes(x), "a stored token in a connector reply").toBe(false);
    }
    // the simulated Meta's picture and permalink addresses (facebook.example, instagram.example, fixture://)
    expect(all).not.toMatch(/facebook\.example|instagram\.example|fixture:\/\//);
    // the only web address is the offer's own landing page
    const urls = [...new Set(all.match(/https?:\/\/[^\s"\\]+/g) ?? [])];
    expect(urls.filter((u) => !u.startsWith(LINK))).toEqual([]);
    // a caption is cut to its hook: the tail of a long caption (stored with the post) never leaves the server
    expect((await db()`select count(*)::int as n from organic_posts where brand_id = ${brand} and caption like '%zebra-tail-marker%'`)[0].n).toBe(2);
    expect(all).not.toContain("zebra-tail-marker");
    // M13: a link, handle or phone number in a caption's first 80 characters reaches no reply: not the name, hook, reason,
    // next-up line or hypothesis
    expect(all).not.toMatch(LINK_LEAKS);
    const stored = await db()<{ t: string }[]>`select coalesce(reason, '') || ' ' || coalesce(hypothesis, '') || ' ' || coalesce(proposed::text, '') || ' ' || coalesce(evidence::text, '') as t
      from plan_actions where plan_id in (select id from daily_plans where brand_id = ${brand})
      union all select coalesce(hypothesis, '') from discovery_tests where brand_id = ${brand}
      union all select coalesce(reasons::text, '') || ' ' || coalesce(blocked_reason, '') from discovery_candidates where brand_id = ${brand}`;
    expect(stored.filter((r) => LINK_LEAKS.test(r.t)).map((r) => r.t.slice(0, 200))).toEqual([]);
    // and what is left of a caption appears only as a candidate's name or hook, or in the sentences built from that name
    // (hypothesis, reason, why, and a past decision's lesson), never in any other field
    const captions = (await db()<{ caption: string }[]>`select left(caption, 60) as caption from organic_posts where brand_id = ${brand} and caption is not null
      union select left(data->>'message', 60) from demo_meta_state where kind = 'post' and meta_id = 'demo_page_rd_dark_1'`).map((r) => r.caption.toLowerCase());
    const ALLOWED = new Set(["name", "hook", "hypothesis", "reason", "why", "lesson"]);
    const leaks: string[] = [];
    const walk = (v: unknown, k: string) => {
      if (typeof v === "string") { for (const c of captions) if (v.toLowerCase().includes(c) && !ALLOWED.has(k)) leaks.push(`${k}: ${v.slice(0, 60)}`); }
      else if (Array.isArray(v)) v.forEach((x) => walk(x, k));
      else if (v && typeof v === "object") for (const [kk, x] of Object.entries(v)) walk(x, kk);
    };
    for (const r of replies) walk((JSON.parse(r) as CallResult).result?.structuredContent, "");
    expect(leaks).toEqual([]);
  });

  it("an Instagram post made ineligible on Meta between noon and 10 PM: skipped with its reason, nothing created, and the connector says so", async () => {
    // fixture: the image (set aside above) is offered again on this day. The earlier cases' tests were cancelled by beforeEach,
    // so their candidates compete too; the image is offered on its own (the noon helper asserts its move is there)
    await db()`update discovery_candidates set status = 'eligible', blocked_reason = null where brand_id = ${brand} and key = ${key("instagram", "demo_ig_rd_image_1")}`;
    const tests = async () => (await db()`select count(*)::int as n from discovery_tests where brand_id = ${brand} and source_ref = 'demo_ig_rd_image_1'`)[0].n;
    const before = await tests();
    const items = async () => (await db()`select count(*)::int as n from schedule_items where source_ig_media_id = 'demo_ig_rd_image_1'`)[0].n;
    const reservations = async () => (await db()`select count(*)::int as n from budget_reservations where brand_id = ${brand}`)[0].n;
    const itemsBefore = await items();
    const reservationsBefore = await reservations();
    const { day } = await noon(key("instagram", "demo_ig_rd_image_1"));
    const { m, reply } = await evening(day, async () => {
      await db()`update demo_meta_state set data = data || '{"eligible": false, "ineligible_reason": "Branded content without a partner (DEMO)"}'::jsonb where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    });
    try {
      const [plan] = await plans(day);
      const [a] = plan.actions;
      const reason = "Meta says this Instagram post can't be promoted: Branded content without a partner (DEMO)";
      expect(a).toMatchObject({ execStatus: "skipped", skipReason: reason, candidateKey: key("instagram", "demo_ig_rd_image_1") });
      expect(reply.plans.flatMap((p) => p.actions)).toEqual([{ id: a.id, kind: "launch_test", exec_status: "skipped", reason }]);
      expect(m.writes).toEqual([]);
      expect(await tests()).toBe(before);
      // no schedule item for the image, and no money reserved by the skipped launch
      expect(await items()).toBe(itemsBefore);
      expect(await reservations()).toBe(reservationsBefore);
    } finally {
      await db()`update demo_meta_state set data = data || '{"eligible": true}'::jsonb - 'ineligible_reason' where kind = 'ig_media' and meta_id = 'demo_ig_rd_image_1'`;
    }
  });
});
