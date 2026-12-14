import { createHash } from "node:crypto";
import { sql, type Db, type Tx } from "@/lib/db";
import { MetaApiError, nextAfter } from "./errors";
import { ADS_POSTS_NOT_ACCEPTED, ADS_POSTS_NOT_LISTED, isInvalidRequest, nextPagePostsCursor, readPagePostsCursor } from "./page-posts";
import type { GraphClientHooks } from "./graph-client";
import type {
  AccountActivity,
  CreativeInfo,
  HistoryPage,
  MediaImage,
  MediaKey,
  MediaSource,
  MediaVideo,
  PagePost,
  AccountInfo,
  AdSetSpec,
  AdSpec,
  AssetKind,
  CampaignSpec,
  CreativeSpec,
  DiscoveredAsset,
  InsightRow,
  MetaAdapter,
  MetaObjectSnapshot,
  ObjectLevel,
  Page,
  TokenInfo,
  VideoUploadInput,
  WindowReach,
  CustomAudienceInfo, DeliveryEstimate, InterestResult, LookalikeSpec, PostGone, WebsiteAudienceSpec,
  OrganicFormat, OrganicNumbers, OrganicPlatform, OrganicPost,
} from "./types";
import { askedFigures, ORGANIC_FIGURES, postMedia } from "./types";

/**
 * Deterministic Meta simulator. Every id starts with "demo_" and every name carries "(DEMO)" so
 * demo data can never be mistaken for live data. State lives in demo_meta_state so the web app,
 * the worker and tests see the same simulated world. Faults can be injected for acceptance tests.
 *
 * This adapter is only selected for connections whose adapter column is 'demo'. It is never a
 * silent fallback for a live connection.
 */

export const DEMO_WORLD = {
  business: { id: "demo_biz_1", name: "RD Morales Media (DEMO)" },
  accounts: [
    { id: "act_demo_ph", name: "RD Masterclass PH (DEMO)", currency: "PHP", tz: "Asia/Manila", relationship: "owned" as const, pages: ["demo_page_rd", "demo_page_shop"] },
    { id: "act_demo_us", name: "BEX Shop US (DEMO)", currency: "USD", tz: "America/Los_Angeles", relationship: "owned" as const, pages: ["demo_page_shop"] },
    { id: "act_demo_client", name: "Client Brand PH (DEMO)", currency: "PHP", tz: "Asia/Manila", relationship: "client" as const, pages: ["demo_page_client"] },
    { id: "act_demo_ash", name: "AI Side Hustle PH (DEMO)", currency: "PHP", tz: "Asia/Manila", relationship: "owned" as const, pages: ["demo_page_ash"] },
  ],
  pages: [
    { id: "demo_page_rd", name: "RD Morales (DEMO)", ig: "demo_ig_rd" },
    { id: "demo_page_shop", name: "BEX Shop (DEMO)", ig: null },
    { id: "demo_page_client", name: "Client Brand (DEMO)", ig: null },
    { id: "demo_page_ash", name: "AI Side Hustle Masterclass (DEMO)", ig: null },
  ],
  igAccounts: [{ id: "demo_ig_rd", name: "@rdmorales.demo", page: "demo_page_rd" }],
  datasets: [{ id: "demo_ds_1", name: "Masterclass Pixel (DEMO)", accounts: ["act_demo_ph", "act_demo_us", "act_demo_ash"] }],
  leadForms: [{ id: "demo_form_1", name: "Masterclass Waitlist (DEMO)", page: "demo_page_rd" }],
};

export type DemoFault =
  /** `path`: only the read of that object (for example a Page's token read before one post), as Meta throttles one call. */
  | { type: "throttle"; account?: string; path?: string; times: number; regainSeconds: number }
  | { type: "write_timeout_after_apply"; op: string; times: number }
  | { type: "write_timeout_before_apply"; op: string; times: number }
  | { type: "token_revoked" }
  | { type: "video_processing_error"; times: number }
  | { type: "review_reject"; reason: string }
  | { type: "pause_fail"; metaId: string }
  /** Meta refuses a write as invalid (e.g. a policy or spec error), for partial-failure tests. */
  | { type: "write_invalid"; op: string; times: number; message: string }
  /** Sticky until clearFaults: every read that needs this permission fails with Meta's (#200) permission error. */
  | { type: "permission_missing"; permission: string }
  /**
   * Meta pages a list oddly. overlap: a page after the first starts again with the previous page's last item.
   * same_cursor: a page asked for with a cursor hands back that same cursor as its next one.
   */
  | { type: "duplicate_page"; edge: "published_posts" | "ig_media"; mode: "overlap" | "same_cursor"; times: number }
  /**
   * Meta's page says there is a next page (`paging.next`) but gives no cursor: the live adapter's PagingFault, made
   * through the same check. `at`: only the page asked for with this cursor (null: the first page; omitted: any page).
   */
  | { type: "paging_fault"; edge: "published_posts" | "ig_media"; at?: string | null; times: number }
  /** Meta answers a read of `path` with its invalid-request refusal (#100, for example a field the edge does not accept). */
  | { type: "read_invalid"; path: string; times: number }
  /** The activity log read fails (a transient error) on any page after the first `afterPages` pages. */
  | { type: "activity_partial"; afterPages: number; times: number }
  /** Sticky until clearFaults: Meta refuses the activity log for every account as unsupported (an invalid request). */
  | { type: "activity_unsupported" }
  /** Sticky until clearFaults: Meta refuses the activity log for lack of permission (#200). */
  | { type: "activity_permission" };

/** Meta's names for an object level inside activity event types (SEEN in Meta's SDK enum). */
const ACTIVITY_LEVEL: Partial<Record<string, string>> = { campaign: "campaign", adset: "ad_set", ad: "ad" };
/** The page size of the simulated activity log. */
const ACTIVITY_PAGE = 25;
/** Meta's docs: the activity log returns one week's data by default. */
const ACTIVITY_WINDOW_MS = 7 * 86_400_000;

export interface AdProfile {
  cpmMinor: number; // cost per 1000 impressions in minor units
  ctrBp: number; // outbound CTR in basis points
  lpvRateBp: number; // landing page views per outbound click
  regRateBp: number; // registrations (CompleteRegistration) per LPV
  purchaseRateBp: number; // pixel purchases per LPV
  purchaseValueMinor: number;
  hookRateBp: number; // 3-second plays per impression
}

type Obj = Record<string, unknown> & { id: string; account: string; level: ObjectLevel | "video" | "image" | "post" | "ig_media" | "audience" };

function h(s: string): number {
  return parseInt(createHash("sha256").update(s).digest("hex").slice(0, 8), 16);
}

/** Demo Targeting Search catalogue. Fixture ids; Meta's real ids come only from Meta. */
const DEMO_INTERESTS: ReadonlyArray<InterestResult> = [
  { id: "demo_int_real_estate", name: "Real estate", path: ["Interests", "Business and industry", "Real estate"], audienceSize: 410_000_000 },
  { id: "demo_int_re_investing", name: "Real estate investing", path: ["Interests", "Business and industry", "Real estate", "Real estate investing"], audienceSize: 28_000_000 },
  { id: "demo_int_personal_finance", name: "Personal finance", path: ["Interests", "Business and industry", "Personal finance"], audienceSize: 210_000_000 },
  { id: "demo_int_investment", name: "Investment", path: ["Interests", "Business and industry", "Investment"], audienceSize: 240_000_000 },
  { id: "demo_int_passive_income", name: "Passive income", path: ["Interests", "Business and industry", "Passive income"], audienceSize: 19_000_000 },
  { id: "demo_int_entrepreneurship", name: "Entrepreneurship", path: ["Interests", "Business and industry", "Entrepreneurship"], audienceSize: 330_000_000 },
  { id: "demo_int_property_mgmt", name: "Property management", path: ["Interests", "Business and industry", "Real estate", "Property management"], audienceSize: 12_000_000 },
];

function demoPost(p: Record<string, unknown> & { id: string }, pageId: string): PagePost {
  return {
    id: p.id, pageMetaId: pageId, message: (p.message as string) ?? null, createdTime: p.created_time ? new Date(String(p.created_time)) : null,
    pictureUrl: `fixture://thumb/${p.id}`, ...postMedia(demoFormat(p.media_type), ((p.video_id ?? p.image_hash) as string | undefined) ?? null), permalink: p.is_published === false ? null : `https://facebook.example/${p.id}`,
    isPublished: (p.is_published as boolean | undefined) ?? true, isHidden: (p.is_hidden as boolean | undefined) ?? false, eligibleForPromotion: (p.eligible as boolean | undefined) ?? true,
    promotableId: p.id, ctaType: (p.cta_type as string) ?? null, ctaLink: (p.cta_link as string) ?? null,
  };
}

function demoFormat(t: unknown): OrganicFormat {
  const v = String(t ?? "").toUpperCase();
  return v === "VIDEO" ? "video" : v === "IMAGE" ? "image" : v === "CAROUSEL" || v === "CAROUSEL_ALBUM" || v === "ALBUM" ? "carousel" : "other";
}

function demoChildren(p: Record<string, unknown>): OrganicPost["children"] {
  return ((p.children as Array<{ id: string; media_type?: string }> | undefined) ?? []).map((c) => ({ id: c.id, format: String(c.media_type).toUpperCase() === "VIDEO" ? "video" : "image" }));
}

/** A simulated Page post as published_posts returns it. */
function demoPagePost(p: Record<string, unknown> & { id: string }, pageId: string): OrganicPost {
  return {
    platform: "facebook", sourceId: p.id, ownerId: pageId, ownerName: DEMO_WORLD.pages.find((x) => x.id === pageId)?.name ?? null,
    format: demoFormat(p.media_type), productType: null, caption: (p.message as string) ?? null,
    permalink: p.is_published === false ? null : `https://facebook.example/${p.id}`, thumbnailUrl: `fixture://thumb/${p.id}`,
    mediaRef: ((p.video_id ?? p.image_hash) as string | undefined) ?? null, children: demoChildren(p),
    publishedAt: p.created_time ? new Date(String(p.created_time)) : null, updatedAt: p.updated_time ? new Date(String(p.updated_time)) : null,
    isPublished: (p.is_published as boolean | undefined) ?? true, ctaType: (p.cta_type as string) ?? null, ctaLink: (p.cta_link as string) ?? null,
    eligibleForPromotion: (p.eligible as boolean | undefined) ?? true, ineligibleReason: (p.ineligible_reason as string) ?? null,
  };
}

/** A simulated Instagram media as {ig-user}/media returns it. */
function demoIgMedia(m: Record<string, unknown> & { id: string; account: string }): OrganicPost {
  return {
    platform: "instagram", sourceId: m.id, ownerId: m.account, ownerName: DEMO_WORLD.igAccounts.find((x) => x.id === m.account)?.name ?? null,
    format: demoFormat(m.media_type), productType: (m.media_product_type as string) ?? null, caption: (m.caption as string) ?? null,
    permalink: `https://instagram.example/p/${m.id}`, thumbnailUrl: `fixture://thumb/${m.id}`, mediaRef: null, children: demoChildren(m),
    publishedAt: m.timestamp ? new Date(String(m.timestamp)) : null, updatedAt: null, isPublished: true, ctaType: null, ctaLink: null,
    eligibleForPromotion: (m.eligible as boolean | undefined) ?? null, ineligibleReason: (m.ineligible_reason as string) ?? null,
  };
}

function todayIn(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export class DemoAdapter implements MetaAdapter {
  readonly kind = "demo" as const;
  constructor(
    private readonly hooks?: GraphClientHooks,
    private readonly db: () => Db = sql,
  ) {}

  // ------------------------------------------------------------------ state helpers
  /** Demo time follows the simulated clock (sim_clock), so future schedules can be played forward. */
  private async now(): Promise<Date> {
    const [row] = await this.db()<{ offset_ms: bigint }[]>`select offset_ms from sim_clock where id = 1`.catch(() => []);
    return new Date(Date.now() + Number(row?.offset_ms ?? 0));
  }
  private async put(o: Obj) {
    const db = this.db();
    await db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${o.account}, ${o.level}, ${o.id}, ${db.json(o as never)})
      on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
  }
  private async all(account: string, level: string): Promise<Obj[]> {
    const rows = await this.db()<{ data: Obj }[]>`select data from demo_meta_state where account_meta_id = ${account} and kind = ${level} order by meta_id`;
    return rows.map((r) => r.data);
  }
  private async byId(id: string): Promise<Obj | null> {
    const [row] = await this.db()<{ data: Obj }[]>`select data from demo_meta_state where meta_id = ${id} and kind <> 'fault' limit 1`;
    return row?.data ?? null;
  }
  private async nextId(prefix: string): Promise<string> {
    const [row] = await this.db()<{ n: number }[]>`
      insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('_', 'counter', ${prefix}, '{"n":1}')
      on conflict (account_meta_id, kind, meta_id) do update set data = jsonb_build_object('n', (demo_meta_state.data->>'n')::int + 1)
      returning (data->>'n')::int as n`;
    return `demo_${prefix}_${String(row.n).padStart(4, "0")}`;
  }

  // ------------------------------------------------------------------ faults (test & demo control surface)
  static async injectFault(db: Db, name: string, fault: DemoFault) {
    await db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('_', 'fault', ${name}, ${db.json(fault as never)})
      on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
  }
  static async clearFaults(db: Db) {
    await db`delete from demo_meta_state where kind = 'fault'`;
  }
  // ------------------------------------------------------------------ activity journal (the simulated account activity log)
  /** The simulated clock, for a static control that has no adapter instance. */
  private static async simNow(db: Db): Promise<Date> {
    const [row] = await db<{ offset_ms: bigint }[]>`select offset_ms from sim_clock where id = 1`.catch(() => []);
    return new Date(Date.now() + Number(row?.offset_ms ?? 0));
  }
  /**
   * Appends one entry to the account's activity journal, stamped `at` (the simulated clock). Rows are demo_meta_state rows of
   * kind 'activity' whose id sorts by time. No actor is recorded: Meta's actor fields are never read.
   */
  private static async journal(db: Db, account: string, at: Date, e: { eventType: string; objectId: string; level: string; applicationId: string; oldValue?: unknown; newValue?: unknown }) {
    const [row] = await db<{ n: number }[]>`
      insert into demo_meta_state (account_meta_id, kind, meta_id, data) values ('_', 'counter', 'activity', '{"n":1}')
      on conflict (account_meta_id, kind, meta_id) do update set data = jsonb_build_object('n', (demo_meta_state.data->>'n')::int + 1)
      returning (data->>'n')::int as n`;
    const extra = e.oldValue === undefined && e.newValue === undefined ? null : JSON.stringify({ old_value: e.oldValue ?? null, new_value: e.newValue ?? null });
    const data = { event_time: at.toISOString(), event_type: e.eventType, object_id: e.objectId, object_type: e.level.toUpperCase(), application_id: e.applicationId, extra_data: extra };
    await db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${account}, 'activity', ${`${data.event_time}|${String(row.n).padStart(8, "0")}`}, ${db.json(data as never)})`;
  }
  /** The entries an edit of `before` by `patch` makes in Meta's log: a budget, a run status, a schedule or a name change. */
  private static async journalEdit(db: Db, before: Obj, patch: Record<string, unknown>, applicationId: string) {
    const lvl = ACTIVITY_LEVEL[before.level];
    if (!lvl) return;
    const at = await DemoAdapter.simNow(db);
    const changed = (k: string) => k in patch && String(patch[k] ?? "") !== String(before[k] ?? "");
    const log = (eventType: string, k: string) => DemoAdapter.journal(db, before.account, at, { eventType, objectId: before.id, level: before.level, applicationId, oldValue: before[k] ?? null, newValue: patch[k] ?? null });
    if (lvl !== "ad" && changed("daily_budget")) await log(`update_${lvl}_budget`, "daily_budget");
    else if (lvl !== "ad" && changed("lifetime_budget")) await log(`update_${lvl}_budget`, "lifetime_budget");
    if (changed("status")) await log(`update_${lvl}_run_status`, "status");
    if (lvl !== "ad" && (changed("end_time") || changed("start_time"))) await log(lvl === "ad_set" ? "update_ad_set_duration" : "update_campaign_schedule", changed("end_time") ? "end_time" : "start_time");
    if (changed("name")) await log(`update_${lvl}_name`, "name");
  }
  /** This app's id as the simulated log records it on our own writes. */
  private static ownAppId(): string {
    return process.env.META_APP_ID ?? "demo_app";
  }
  private async journalOwn(before: Obj, patch: Record<string, unknown>) {
    await DemoAdapter.journalEdit(this.db(), before, patch, DemoAdapter.ownAppId());
  }
  private async journalCreate(account: string, id: string, level: "campaign" | "adset" | "ad") {
    const eventType = level === "campaign" ? "create_campaign_group" : level === "adset" ? "create_ad_set" : "create_ad";
    await DemoAdapter.journal(this.db(), account, await this.now(), { eventType, objectId: id, level, applicationId: DemoAdapter.ownAppId() });
  }

  private async takeFault<T extends DemoFault["type"]>(type: T, match?: (f: Extract<DemoFault, { type: T }>) => boolean): Promise<Extract<DemoFault, { type: T }> | null> {
    const rows = await this.db()<{ meta_id: string; data: DemoFault }[]>`select meta_id, data from demo_meta_state where kind = 'fault' and data->>'type' = ${type}`;
    for (const r of rows) {
      const f = r.data as Extract<DemoFault, { type: T }>;
      if (match && !match(f)) continue;
      if ("times" in f) {
        const remaining = (f as { times: number }).times - 1;
        if (remaining <= 0) await this.db()`delete from demo_meta_state where kind = 'fault' and meta_id = ${r.meta_id}`;
        else await this.db()`update demo_meta_state set data = jsonb_set(data, '{times}', ${remaining}::text::jsonb) where kind = 'fault' and meta_id = ${r.meta_id}`;
      }
      return f;
    }
    return null;
  }

  private async gate(method: "GET" | "POST", path: string, account?: string) {
    await this.hooks?.beforeRequest?.(method, account && !path.includes(account) ? `${account}/${path}` : path);
    if (await this.takeFault("token_revoked")) {
      // keep the revocation sticky
      await DemoAdapter.injectFault(this.db(), "token_revoked", { type: "token_revoked" });
      throw new MetaApiError("auth", "Error validating access token: The user has not authorized application.", { code: 190, subcode: 458 });
    }
    const t = await this.takeFault("throttle", (f) => (!f.account || f.account === account) && (!f.path || f.path === path));
    if (t) {
      await this.hooks?.afterResponse?.({ maxPct: 100, regainAfterMs: t.regainSeconds * 1000, accessTier: "development_access", byHeader: { "x-business-use-case-usage": { demo: [{ call_count: 100, estimated_time_to_regain_access: t.regainSeconds / 60 }] } } }, `demo-${Date.now()}`);
      throw new MetaApiError("throttled", "User request limit reached", { code: 80004, subcode: 2446079, retryAfterMs: t.regainSeconds * 1000 });
    }
    await this.hooks?.afterResponse?.({ maxPct: 12, regainAfterMs: null, accessTier: "development_access", byHeader: {} }, `demo-${Date.now()}`);
    if (method === "GET" && (await this.takeFault("read_invalid", (f) => f.path === path))) {
      throw new MetaApiError("invalid", "(#100) Tried accessing nonexisting field (DEMO)", { code: 100 });
    }
  }

  private async writeGate(op: string, account: string, apply: () => Promise<{ id: string }>): Promise<{ id: string }> {
    await this.gate("POST", op, account);
    const invalid = await this.takeFault("write_invalid", (f) => f.op === op);
    if (invalid) throw new MetaApiError("invalid", `${(invalid as { message?: string }).message ?? "Invalid parameter"} (DEMO)`, { code: 100 });
    if (await this.takeFault("write_timeout_before_apply", (f) => f.op === op)) {
      throw new MetaApiError("ambiguous", `Network failure or timeout on POST ${op}: AbortError`);
    }
    const result = await apply();
    if (await this.takeFault("write_timeout_after_apply", (f) => f.op === op)) {
      throw new MetaApiError("ambiguous", `Network failure or timeout on POST ${op}: AbortError`);
    }
    return result;
  }

  // ------------------------------------------------------------------ identity & discovery
  async debugToken(): Promise<TokenInfo> {
    const revoked = await this.db()`select 1 from demo_meta_state where kind = 'fault' and data->>'type' = 'token_revoked'`;
    return {
      valid: revoked.length === 0,
      userId: "demo_user_1",
      userName: "Demo Operator (DEMO)",
      scopes: ["ads_read", "ads_management", "business_management", "pages_show_list", "pages_read_engagement", "pages_manage_ads", "instagram_basic"],
      expiresAt: new Date(Date.now() + 55 * 86_400_000),
      dataAccessExpiresAt: new Date(Date.now() + 85 * 86_400_000),
      type: "user",
    };
  }

  async discoverAssets(kind: AssetKind, cursor: string | null, parentMetaId?: string): Promise<Page<DiscoveredAsset>> {
    await this.gate("GET", `discover/${kind}`);
    const W = DEMO_WORLD;
    let items: DiscoveredAsset[] = [];
    if (kind === "business") items = [{ kind, metaId: W.business.id, name: W.business.name, relationship: "owned", details: { verification_status: "verified" } }];
    if (kind === "ad_account")
      items = W.accounts.map((a) => ({
        kind,
        metaId: a.id,
        name: a.name,
        businessMetaId: W.business.id,
        relationship: a.relationship,
        currency: a.currency,
        timezoneName: a.tz,
        accountStatus: 1,
        tasks: ["MANAGE", "ADVERTISE", "ANALYZE"],
        canAdvertise: true,
      }));
    if (kind === "page") items = W.pages.map((p) => ({ kind, metaId: p.id, name: p.name, businessMetaId: W.business.id, relationship: p.id === "demo_page_client" ? "client" : "owned", tasks: ["ADVERTISE", "ANALYZE"] }));
    if (kind === "ig_account") items = W.igAccounts.filter((i) => !parentMetaId || i.page === parentMetaId).map((i) => ({ kind, metaId: i.id, name: i.name, parentMetaId: i.page }));
    if (kind === "dataset") items = W.datasets.filter((d) => !parentMetaId || d.accounts.includes(parentMetaId)).map((d) => ({ kind, metaId: d.id, name: d.name, parentMetaId: parentMetaId ?? null }));
    if (kind === "lead_form") items = W.leadForms.filter((f) => !parentMetaId || f.page === parentMetaId).map((f) => ({ kind, metaId: f.id, name: f.name, parentMetaId: f.page }));
    // paginate two at a time to exercise checkpointing
    const start = cursor ? Number(cursor) : 0;
    const slice = items.slice(start, start + 2);
    return { items: slice, nextCursor: start + 2 < items.length ? String(start + 2) : null };
  }

  async getAccount(adAccountId: string): Promise<AccountInfo> {
    await this.gate("GET", adAccountId, adAccountId);
    const a = DEMO_WORLD.accounts.find((x) => x.id === adAccountId);
    if (!a) throw new MetaApiError("not_found", `Object ${adAccountId} does not exist`, { code: 100 });
    return { metaId: a.id, name: a.name, currency: a.currency, timezoneName: a.tz, accountStatus: 1, disableReason: null, spendCapMinor: null, amountSpentMinor: null };
  }

  async verifyIdentity(adAccountId: string, pageId: string, igId?: string | null) {
    await this.gate("GET", `${adAccountId}/promote_pages`, adAccountId);
    const a = DEMO_WORLD.accounts.find((x) => x.id === adAccountId);
    const p = DEMO_WORLD.pages.find((x) => x.id === pageId);
    if (!a || !p) return { ok: false, detail: `Unknown ad account or Page` };
    if (!a.pages.includes(pageId)) return { ok: false, detail: `Page "${p.name}" is not promotable from ad account ${a.name}` };
    if (igId && p.ig !== igId) return { ok: false, detail: `Instagram account ${igId} is not connected to Page "${p.name}"` };
    return { ok: true, detail: `Page "${p.name}" can advertise from ${a.name}` };
  }

  async verifyDataset(adAccountId: string, datasetId: string) {
    await this.gate("GET", `${adAccountId}/adspixels`, adAccountId);
    const d = DEMO_WORLD.datasets.find((x) => x.id === datasetId);
    if (!d || !d.accounts.includes(adAccountId)) return { ok: false, detail: `Dataset ${datasetId} is not shared with ${adAccountId}` };
    return { ok: true, detail: `Dataset "${d.name}" available`, lastFiredAt: new Date(Date.now() - 20 * 60_000) };
  }

  // ------------------------------------------------------------------ structure
  async listObjects(adAccountId: string, level: ObjectLevel, cursor: string | null): Promise<Page<MetaObjectSnapshot>> {
    await this.gate("GET", `${adAccountId}/${level}s`, adAccountId);
    await this.ensureLegacy(adAccountId);
    // Like Meta's edges, the default list leaves out archived and deleted objects.
    const objs = (await this.all(adAccountId, level)).filter((o) => o.status !== "ARCHIVED" && o.status !== "DELETED" && !o.insights_only);
    const start = cursor ? Number(cursor) : 0;
    const slice = objs.slice(start, start + 50);
    return { items: await Promise.all(slice.map((o) => this.snapshot(o))), nextCursor: start + 50 < objs.length ? String(start + 50) : null };
  }

  async getObject(level: ObjectLevel, metaId: string): Promise<MetaObjectSnapshot> {
    const o = await this.byId(metaId);
    await this.gate("GET", metaId, o?.account);
    if (!o || o.level !== level) throw new MetaApiError("not_found", `Object ${metaId} does not exist`, { code: 100 });
    return this.snapshot(o);
  }

  private async effectiveStatus(o: Obj): Promise<string> {
    if (o.status === "DELETED" || o.status === "ARCHIVED") return String(o.status);
    if (o.review === "DISAPPROVED") return "DISAPPROVED";
    if (o.status === "PAUSED") {
      return o.level === "ad" ? "PAUSED" : o.level === "adset" ? "PAUSED" : "PAUSED";
    }
    const parentId = (o.adset_id ?? o.campaign_id) as string | undefined;
    if (o.level !== "campaign" && parentId) {
      const parent = await this.byId(parentId);
      if (parent && parent.status !== "ACTIVE") return o.level === "ad" ? (parent.level === "adset" ? "ADSET_PAUSED" : "CAMPAIGN_PAUSED") : "CAMPAIGN_PAUSED";
      if (parent && parent.level === "adset" && parent.campaign_id) {
        const c = await this.byId(String(parent.campaign_id));
        if (c && c.status !== "ACTIVE") return "CAMPAIGN_PAUSED";
      }
    }
    if (o.level === "ad" && o.review === "PENDING_REVIEW") return "PENDING_REVIEW";
    return "ACTIVE";
  }

  private async snapshot(o: Obj): Promise<MetaObjectSnapshot> {
    return {
      level: o.level as ObjectLevel,
      metaId: o.id,
      accountMetaId: o.account,
      parentMetaId: (o.level === "adset" ? o.campaign_id : o.level === "ad" ? o.adset_id : null) as string | null,
      campaignMetaId: (o.level === "campaign" ? o.id : (o.campaign_id ?? null)) as string | null,
      name: String(o.name),
      objective: (o.objective as string) ?? null,
      status: String(o.status ?? "PAUSED"),
      effectiveStatus: await this.effectiveStatus(o),
      dailyBudgetMinor: o.daily_budget ? BigInt(String(o.daily_budget)) : null,
      lifetimeBudgetMinor: o.lifetime_budget ? BigInt(String(o.lifetime_budget)) : null,
      bidStrategy: (o.bid_strategy as string) ?? null,
      ...(o.level === "adset" ? { targeting: (o.targeting as Record<string, unknown>) ?? null } : {}),
      optimizationGoal: (o.optimization_goal as string) ?? null,
      conversionEvent: ((o.promoted_object as Record<string, string> | undefined)?.custom_event_type as string) ?? null,
      specialAdCategories: (o.special_ad_categories as string[]) ?? [],
      placements: (o.placements as Record<string, unknown>) ?? { publisher_platforms: ["facebook", "instagram"] },
      startTime: o.start_time ? new Date(String(o.start_time)) : null,
      endTime: o.end_time ? new Date(String(o.end_time)) : null,
      reviewFeedback: (o.review_feedback as Record<string, unknown>) ?? null,
      issuesInfo: null,
      pageMetaId: (o.page_id as string) ?? null,
      linkUrl: (o.link as string) ?? null,
      updatedTime: o.updated_time ? new Date(String(o.updated_time)) : null,
      ...(o.level === "ad" ? { creativeMetaId: (o.creative_id as string) ?? null, createdTime: o.created_time ? new Date(String(o.created_time)) : o.activated_on ? new Date(`${o.activated_on}T00:00:00Z`) : null } : {}),
    };
  }

  /**
   * An existing, unmanaged campaign so imports start monitor-only with known outside spend.
   *
   * The structure and insights syncs run in parallel and both get here first. The campaign, ad set
   * and ad are written together under a lock, and the check looks for the ad (written last), so
   * neither sync can see the campaign without its ad and report zero spend for the account.
   */
  private async ensureLegacy(account: string) {
    if (account !== "act_demo_ph") return;
    if (await this.byId("demo_ad_legacy")) return;
    const db = this.db();
    const write = async (tx: Tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('demo_meta_state:legacy'))`;
      const [done] = await tx`select 1 from demo_meta_state where kind = 'ad' and meta_id = 'demo_ad_legacy'`;
      if (done) return;
      const now = new Date().toISOString();
      for (const o of [
        { id: "demo_campaign_legacy", account, level: "campaign", name: "Evergreen Retargeting (DEMO)", objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [], updated_time: now },
        { id: "demo_adset_legacy", account, level: "adset", name: "Retargeting 30d (DEMO)", campaign_id: "demo_campaign_legacy", status: "ACTIVE", daily_budget: "50000", optimization_goal: "OFFSITE_CONVERSIONS", promoted_object: { pixel_id: "demo_ds_1", custom_event_type: "COMPLETE_REGISTRATION" }, updated_time: now },
        { id: "demo_ad_legacy", account, level: "ad", name: "Legacy testimonial (DEMO)", campaign_id: "demo_campaign_legacy", adset_id: "demo_adset_legacy", status: "ACTIVE", review: "APPROVED", activated_on: addDays(todayIn("Asia/Manila"), -21), page_id: "demo_page_rd", updated_time: now },
      ] as Obj[]) {
        await tx`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${o.account}, ${o.level}, ${o.id}, ${tx.json(o as never)})
          on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
      }
    };
    await ("begin" in db ? db.begin(write) : db.savepoint(write));
  }

  async findByClientRef(adAccountId: string, level: ObjectLevel | "video", clientRef: string): Promise<string | null> {
    await this.gate("GET", `${adAccountId}/search`, adAccountId);
    const objs = await this.all(adAccountId, level);
    return objs.find((o) => String(o.name).includes(`[${clientRef}]`))?.id ?? null;
  }

  // ------------------------------------------------------------------ writes
  async uploadVideo(adAccountId: string, input: VideoUploadInput) {
    return this.writeGate("uploadVideo", adAccountId, async () => {
      const id = await this.nextId("video");
      const fail = await this.takeFault("video_processing_error");
      await this.put({ id, account: adAccountId, level: "video", name: `${input.name} (DEMO) [${input.clientRef}]`, video_status: fail ? "error" : "processing", polls: 0 });
      return { id };
    }).then((r) => ({ videoId: r.id }));
  }

  async getVideoStatus(videoId: string) {
    const o = await this.byId(videoId);
    await this.gate("GET", videoId, o?.account);
    if (!o) throw new MetaApiError("not_found", `Object ${videoId} does not exist`, { code: 100 });
    if (o.video_status === "error") return { status: "error" as const, detail: "Video processing failed: unsupported codec (DEMO)" };
    const polls = Number(o.polls ?? 0) + 1;
    const status = polls >= 2 ? "ready" : "processing";
    await this.put({ ...o, polls, video_status: status });
    return { status: status as "ready" | "processing" };
  }

  async createCampaign(adAccountId: string, spec: CampaignSpec) {
    return this.writeGate("createCampaign", adAccountId, async () => {
      const id = await this.nextId("campaign");
      await this.put({
        id,
        account: adAccountId,
        level: "campaign",
        name: `${spec.name} [${spec.clientRef}]`,
        objective: spec.objective,
        status: "PAUSED",
        special_ad_categories: spec.specialAdCategories,
        daily_budget: spec.dailyBudgetMinor ? spec.dailyBudgetMinor.toString() : null,
        updated_time: new Date().toISOString(),
      });
      await this.journalCreate(adAccountId, id, "campaign");
      return { id };
    });
  }

  async createAdSet(adAccountId: string, spec: AdSetSpec) {
    return this.writeGate("createAdSet", adAccountId, async () => {
      const campaign = await this.byId(spec.campaignId);
      if (!campaign) throw new MetaApiError("invalid", "Invalid parameter: campaign_id", { code: 100 });
      if (campaign.daily_budget && spec.dailyBudgetMinor) throw new MetaApiError("invalid", "Ad set budget cannot be set on a campaign budget campaign", { code: 100, subcode: 1885621 });
      if (spec.endTime && spec.startTime && Date.parse(spec.endTime) <= Date.parse(spec.startTime)) throw new MetaApiError("invalid", "End time must be after start time", { code: 100, subcode: 1487007 });
      if (spec.endTime && Date.parse(spec.endTime) <= (await this.now()).getTime()) throw new MetaApiError("invalid", "End time is in the past", { code: 100, subcode: 1487007 });
      const id = await this.nextId("adset");
      await this.put({
        id,
        account: adAccountId,
        level: "adset",
        name: `${spec.name} [${spec.clientRef}]`,
        campaign_id: spec.campaignId,
        status: "PAUSED",
        daily_budget: spec.dailyBudgetMinor ? spec.dailyBudgetMinor.toString() : null,
        lifetime_budget: spec.lifetimeBudgetMinor ? spec.lifetimeBudgetMinor.toString() : null,
        targeting: spec.targeting,
        optimization_goal: spec.optimizationGoal,
        promoted_object: spec.promotedObject,
        placements: { publisher_platforms: (spec.targeting.publisher_platforms as string[]) ?? ["facebook", "instagram"] },
        start_time: spec.startTime ?? null,
        end_time: spec.endTime ?? null,
        updated_time: new Date().toISOString(),
      });
      await this.journalCreate(adAccountId, id, "adset");
      return { id };
    });
  }

  async createCreative(adAccountId: string, spec: CreativeSpec) {
    return this.writeGate("createCreative", adAccountId, async () => {
      if (spec.sourceInstagramMediaId) {
        // Meta's rules as this build assumes them (UNVERIFIED live): the media as it is, of the account named, nothing else
        if (spec.objectStoryId || spec.videoId || spec.imageHash) throw new MetaApiError("invalid", "Invalid parameter: source_instagram_media_id cannot be combined with a post, video or image (DEMO)", { code: 100 });
        if (!spec.instagramUserId) throw new MetaApiError("invalid", "An Instagram post needs the Instagram account it belongs to", { code: 100 });
        const m = await this.byId(spec.sourceInstagramMediaId);
        if (!m || m.level !== "ig_media" || m.unavailable) throw new MetaApiError("invalid", "Invalid parameter: source_instagram_media_id does not exist or is not available (DEMO)", { code: 100 });
        if (m.eligible === false) throw new MetaApiError("invalid", "This Instagram post can't be used in an ad (not eligible for promotion) (DEMO)", { code: 100 });
        if (m.account !== spec.instagramUserId) throw new MetaApiError("invalid", "Invalid parameter: the media does not belong to instagram_user_id (DEMO)", { code: 100 });
        if (DEMO_WORLD.pages.find((p) => p.id === spec.pageId)?.ig !== spec.instagramUserId) throw new MetaApiError("invalid", "Invalid parameter: the Instagram account is not linked to this Page (DEMO)", { code: 100 });
      } else if (spec.objectStoryId) {
        const post = await this.byId(spec.objectStoryId);
        if (!post || post.level !== "post" || post.unavailable) throw new MetaApiError("invalid", "Invalid parameter: object_story_id does not exist or is not available", { code: 100 });
        if (post.eligible === false) throw new MetaApiError("invalid", "This post can't be used in an ad (not eligible for promotion) (DEMO)", { code: 100 });
      } else if (!spec.videoId && !spec.imageHash) throw new MetaApiError("invalid", "A creative needs a video, an image or an existing post", { code: 100 });
      if (spec.imageHash && !(await this.byId(spec.imageHash))) throw new MetaApiError("invalid", "Invalid parameter: image_hash not found in this ad account", { code: 100 });
      const id = await this.nextId("creative");
      const post = spec.objectStoryId ? await this.byId(spec.objectStoryId) : null;
      await this.put({
        id, account: adAccountId, level: "creative", name: `${spec.name} [${spec.clientRef}]`, page_id: post?.page_id ?? spec.pageId,
        video_id: spec.videoId ?? post?.video_id ?? null, image_hash: spec.videoId ? null : (spec.imageHash ?? post?.image_hash ?? null), cover_hash: spec.videoId ? (spec.imageHash ?? null) : null,
        story_id: spec.objectStoryId ?? null, link: post?.link ?? post?.cta_link ?? spec.linkUrl, headline: post ? (post.headline ?? null) : spec.headline, message: post ? (post.message ?? null) : spec.primaryText, cta: post?.cta ?? post?.cta_type ?? spec.ctaType,
        object_type: spec.objectStoryId ? "SHARE" : spec.videoId ? "VIDEO" : "SHARE",
        ig_media_id: spec.sourceInstagramMediaId ?? null,
        url_tags: spec.urlTags ?? null,
        // the exact payload, as sent (null for what was not sent)
        sent: {
          objectStoryId: spec.objectStoryId ?? null, sourceInstagramMediaId: spec.sourceInstagramMediaId ?? null, instagramUserId: spec.instagramUserId ?? null, pageId: spec.pageId,
          videoId: spec.videoId ?? null, imageHash: spec.imageHash ?? null, ctaType: spec.ctaType, linkUrl: spec.linkUrl,
        },
        updated_time: new Date().toISOString(),
      });
      return { id };
    });
  }

  async uploadImage(adAccountId: string, input: { bytes: Buffer; name: string }) {
    const r = await this.writeGate("uploadImage", adAccountId, async () => {
      const hash = createHash("sha256").update(input.bytes).digest("hex").slice(0, 32);
      if (!(await this.byId(hash))) await this.put({ id: hash, account: adAccountId, level: "image", name: input.name, hash, width: null, height: null, url: `fixture://img/${hash}` });
      return { id: hash };
    });
    return { hash: r.id, url: `fixture://img/${r.id}` };
  }

  async getCreative(adAccountId: string, creativeId: string): Promise<CreativeInfo> {
    await this.gate("GET", creativeId, adAccountId);
    const c = await this.byId(creativeId);
    if (!c || c.level !== "creative") throw new MetaApiError("not_found", `Object ${creativeId} does not exist`, { code: 100 });
    return demoCreativeInfo(adAccountId, c);
  }

  async createAd(adAccountId: string, spec: AdSpec) {
    return this.writeGate("createAd", adAccountId, async () => {
      const adset = await this.byId(spec.adsetId);
      const creative = await this.byId(spec.creativeId);
      if (!adset || !creative) throw new MetaApiError("invalid", "Invalid parameter: adset_id or creative", { code: 100 });
      const id = await this.nextId("ad");
      await this.put({
        id,
        account: adAccountId,
        level: "ad",
        name: `${spec.name} [${spec.clientRef}]`,
        adset_id: spec.adsetId,
        campaign_id: adset.campaign_id,
        creative_id: spec.creativeId,
        page_id: creative.page_id,
        link: creative.link,
        status: "PAUSED",
        review: "PENDING_REVIEW",
        profile: defaultProfile(spec.clientRef),
        updated_time: new Date().toISOString(),
      });
      await this.journalCreate(adAccountId, id, "ad");
      return { id };
    });
  }

  async setStatus(level: ObjectLevel, metaId: string, status: "ACTIVE" | "PAUSED") {
    const o = await this.byId(metaId);
    await this.gate("POST", metaId, o?.account);
    if (!o) throw new MetaApiError("not_found", `Object ${metaId} does not exist`, { code: 100 });
    if (status === "PAUSED" && (await this.takeFault("pause_fail", (f) => f.metaId === metaId))) {
      // keep failing for this object
      await DemoAdapter.injectFault(this.db(), `pause_fail:${metaId}`, { type: "pause_fail", metaId });
      throw new MetaApiError("transient", "An unexpected error has occurred. Please retry your request later.", { code: 2, isTransient: true });
    }
    if (await this.takeFault("write_timeout_after_apply", (f) => f.op === `setStatus:${status}`)) {
      await this.put({ ...o, status, updated_time: new Date().toISOString() });
      await this.journalOwn(o, { status });
      throw new MetaApiError("ambiguous", `Network failure or timeout on POST ${metaId}: AbortError`);
    }
    const patch: Record<string, unknown> = { status, updated_time: new Date().toISOString() };
    if (status === "ACTIVE" && o.level === "ad") {
      const reject = await this.takeFault("review_reject");
      if (reject) {
        patch.review = "DISAPPROVED";
        patch.review_feedback = { global: { "Misleading claims": reject.reason } };
      } else {
        patch.review = "APPROVED";
        patch.activated_on = o.activated_on ?? todayIn(DEMO_WORLD.accounts.find((a) => a.id === o.account)?.tz ?? "UTC", await this.now());
        delete o.paused_on;
      }
    }
    if (status === "PAUSED" && o.level === "ad") patch.paused_on = todayIn(DEMO_WORLD.accounts.find((a) => a.id === o.account)?.tz ?? "UTC", await this.now());
    await this.put({ ...o, ...patch });
    await this.journalOwn(o, { status });
    void level;
  }

  async setDailyBudget(_level: "campaign" | "adset", metaId: string, dailyBudgetMinor: bigint) {
    const o = await this.byId(metaId);
    await this.gate("POST", metaId, o?.account);
    if (!o) throw new MetaApiError("not_found", `Object ${metaId} does not exist`, { code: 100 });
    if (!o.daily_budget) throw new MetaApiError("invalid", "This object does not own a daily budget", { code: 100 });
    const refused = await this.takeFault("write_invalid", (f) => f.op === "setDailyBudget");
    if (refused) throw new MetaApiError("invalid", `${(refused as { message?: string }).message ?? "Invalid parameter"} (DEMO)`, { code: 100 });
    if (await this.takeFault("write_timeout_after_apply", (f) => f.op === "setDailyBudget")) {
      await this.put({ ...o, daily_budget: dailyBudgetMinor.toString(), updated_time: new Date().toISOString() });
      await this.journalOwn(o, { daily_budget: dailyBudgetMinor.toString() });
      throw new MetaApiError("ambiguous", `Network failure or timeout on POST ${metaId}: AbortError`);
    }
    await this.put({ ...o, daily_budget: dailyBudgetMinor.toString(), updated_time: new Date().toISOString() });
    await this.journalOwn(o, { daily_budget: dailyBudgetMinor.toString() });
  }

  async setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null) {
    const o = await this.byId(adsetId);
    await this.gate("POST", adsetId, o?.account);
    if (!o || o.level !== "adset") throw new MetaApiError("not_found", `Object ${adsetId} does not exist`, { code: 100 });
    const refused = await this.takeFault("write_invalid", (f) => f.op === "setAdSetSchedule");
    if (refused) throw new MetaApiError("invalid", `${(refused as { message?: string }).message ?? "Invalid parameter"} (DEMO)`, { code: 100 });
    const now = await this.now();
    if (startTime && o.start_time && new Date(String(o.start_time)) <= now && startTime !== o.start_time) throw new MetaApiError("invalid", "The start time cannot be changed after the ad set has started", { code: 100, subcode: 1487007 });
    const start = startTime ?? (o.start_time as string | null);
    const end = endTime ?? (o.end_time as string | null);
    if (start && end && Date.parse(end) <= Date.parse(start)) throw new MetaApiError("invalid", "End time must be after start time", { code: 100, subcode: 1487007 });
    await this.put({ ...o, start_time: start, end_time: end, updated_time: new Date().toISOString() });
    await this.journalOwn(o, { start_time: start, end_time: end });
  }

  // ------------------------------------------------------------------ creative library (read only)
  /** Tests lower this to exercise paging. */
  static historyPageSize = 50;
  private pageOf<T>(items: T[], cursor: string | null, size = DemoAdapter.historyPageSize): HistoryPage<T> {
    const start = cursor ? Number(cursor) : 0;
    const page = items.slice(start, start + size);
    return { items: page, nextCursor: start + size < items.length ? String(start + size) : null, total: items.length, read: page.length };
  }

  async listAdsHistory(adAccountId: string, cursor: string | null): Promise<HistoryPage<MetaObjectSnapshot>> {
    await this.gate("GET", `${adAccountId}/ads`, adAccountId);
    await this.ensureLegacy(adAccountId);
    // ads seen only in insights (Meta no longer lists them) are left out, as on Meta
    const ads = (await this.all(adAccountId, "ad")).filter((o) => !o.insights_only);
    const page = this.pageOf(ads, cursor);
    const parentIds = [...new Set(page.items.flatMap((o) => [o.adset_id, o.campaign_id].filter(Boolean).map(String)))];
    const parents = (await Promise.all(parentIds.map((id) => this.byId(id)))).filter((o): o is Obj => !!o);
    return { ...page, items: await Promise.all(page.items.map((o) => this.snapshot(o))), parents: await Promise.all(parents.map((o) => this.snapshot(o))) };
  }

  async listCreatives(adAccountId: string, cursor: string | null): Promise<HistoryPage<CreativeInfo>> {
    await this.gate("GET", `${adAccountId}/adcreatives`, adAccountId);
    const creatives = (await this.all(adAccountId, "creative")).filter((c) => !c.unavailable);
    const page = this.pageOf(creatives, cursor);
    return {
      ...page,
      items: page.items.map((c) => demoCreativeInfo(adAccountId, c)),
    };
  }

  async listAdImages(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaImage>> {
    await this.gate("GET", `${adAccountId}/adimages`, adAccountId);
    const page = this.pageOf(await this.all(adAccountId, "image"), cursor);
    return {
      ...page,
      items: page.items.map((i) => ({
        hash: i.id, name: String(i.name), url: `fixture://image/${i.id}`, width: 1080, height: 1080, originalWidth: 1080, originalHeight: 1080,
        createdTime: i.created_time ? new Date(String(i.created_time)) : null,
      })),
    };
  }

  async listAdVideos(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaVideo>> {
    await this.gate("GET", `${adAccountId}/advideos`, adAccountId);
    const page = this.pageOf((await this.all(adAccountId, "video")).filter((v) => !v.unavailable), cursor);
    return {
      ...page,
      items: page.items.map((v) => ({
        id: v.id, title: String(v.name), thumbnailUrl: `fixture://thumb/${v.id}`, durationMs: Number(v.duration_ms ?? 2000),
        createdTime: v.created_time ? new Date(String(v.created_time)) : null,
      })),
    };
  }

  async listPagePosts(pageId: string, cursor: string | null): Promise<HistoryPage<PagePost>> {
    // as the live adapter: the published posts (published_posts), then the posts made for ads (ads_posts), one listing
    const { edge, after } = readPagePostsCursor(cursor);
    if (edge === "published_posts") {
      await this.gate("GET", `${pageId}/published_posts`);
      const posts = await this.all(pageId, "post");
      const page = this.pageOf(posts.filter((p) => p.is_published !== false), after);
      return { items: page.items.filter((p) => !p.unavailable).map((p) => demoPost(p, pageId)), nextCursor: nextPagePostsCursor("published_posts", page.nextCursor) };
    }
    // Meta lists ads posts only for a connection allowed to manage campaigns: the refusal ends the listing with the plain
    // reason; its invalid-request refusal (#100) ends it with its own reason
    try {
      await this.gate("GET", `${pageId}/ads_posts`);
      await this.needPermission("pages_manage_ads");
      await this.needPermission("ads_management");
    } catch (err) {
      if (err instanceof MetaApiError && err.errorClass === "permission") return { items: [], nextCursor: null, attention: ADS_POSTS_NOT_LISTED };
      if (isInvalidRequest(err)) return { items: [], nextCursor: null, attention: ADS_POSTS_NOT_ACCEPTED };
      throw err;
    }
    // unpublished posts, and a published one Meta also returns there (`ads_post`: used in an ad)
    const posts = await this.all(pageId, "post");
    const page = this.pageOf(posts.filter((p) => p.is_published === false || p.ads_post === true), after);
    return { items: page.items.filter((p) => !p.unavailable).map((p) => demoPost(p, pageId)), nextCursor: nextPagePostsCursor("ads_posts", page.nextCursor) };
  }

  async getPost(pageId: string, postId: string): Promise<PagePost | PostGone> {
    // the live read first asks for the Page's token: a throttle there stays a throttle (path = the Page)
    await this.gate("GET", pageId);
    await this.gate("GET", postId);
    const p = await this.byId(postId);
    if (!p || p.level !== "post" || p.unavailable) return { missing: "deleted", detail: "Meta no longer returns this post (deleted, or removed by Meta) (DEMO)" };
    if (p.inaccessible) return { missing: "inaccessible", detail: "This connection has no role on the post's Page (DEMO)" };
    return demoPost(p, String(p.account ?? pageId));
  }

  // ------------------------------------------------------------------ organic inventory (read only)
  /** Meta's (#200) error when the connection lacks a permission the read needs (sticky permission_missing fault). */
  private async needPermission(permission: string) {
    if (await this.takeFault("permission_missing", (f) => f.permission === permission)) {
      throw new MetaApiError("permission", `(#200) Requires ${permission} permission (DEMO)`, { code: 200 });
    }
  }

  /** pageOf, with the duplicate_page fault applied to pages asked for with a cursor. */
  private async organicPage<T>(edge: "published_posts" | "ig_media", items: T[], cursor: string | null): Promise<HistoryPage<T>> {
    if (await this.takeFault("paging_fault", (f) => f.edge === edge && (f.at === undefined || f.at === cursor))) {
      nextAfter({ next: `https://graph.facebook.com/${edge}?after=`, cursors: {} }); // throws, as the live adapter does
    }
    const page = this.pageOf(items, cursor);
    const start = cursor ? Number(cursor) : 0;
    if (cursor === null || start <= 0) return page;
    const dup = await this.takeFault("duplicate_page", (f) => f.edge === edge);
    if (dup?.mode === "overlap") return { ...page, items: [items[start - 1], ...page.items], read: page.items.length + 1 };
    if (dup?.mode === "same_cursor") return { ...page, nextCursor: cursor };
    return page;
  }

  async listPublishedPosts(pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>> {
    await this.gate("GET", `${pageId}/published_posts`);
    await this.needPermission("pages_read_engagement");
    const posts = (await this.all(pageId, "post")).filter((p) => p.is_published !== false && !p.unavailable);
    const page = await this.organicPage("published_posts", posts, cursor);
    return { ...page, items: page.items.map((p) => demoPagePost(p, pageId)) };
  }

  /** Meta's answer when the Page token is used for an account or object that is not that Page's (or that owner's). */
  private static notYours(): MetaApiError {
    return new MetaApiError("permission", "(#10) Requires a role on the owner of this object (DEMO)", { code: 10 });
  }

  async listInstagramMedia(igUserId: string, pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>> {
    await this.gate("GET", `${igUserId}/media`);
    await this.needPermission("instagram_basic");
    if (DEMO_WORLD.pages.find((p) => p.id === pageId)?.ig !== igUserId) throw DemoAdapter.notYours();
    const media = (await this.all(igUserId, "ig_media")).filter((m) => !m.unavailable);
    const page = await this.organicPage("ig_media", media, cursor);
    return { ...page, items: page.items.map(demoIgMedia) };
  }

  async getInstagramMedia(igUserId: string, pageId: string, mediaId: string): Promise<OrganicPost | PostGone> {
    await this.gate("GET", mediaId);
    await this.needPermission("instagram_basic");
    if (DEMO_WORLD.pages.find((p) => p.id === pageId)?.ig !== igUserId) throw DemoAdapter.notYours();
    const m = await this.byId(mediaId);
    if (!m || m.level !== "ig_media" || m.unavailable) return { missing: "deleted", detail: "Meta no longer returns this media (deleted, or removed by Meta) (DEMO)" };
    if (m.account !== igUserId) throw DemoAdapter.notYours();
    // Meta's own owner of the media, as the live single read asks for it; a test may set `owner` to differ from the account
    return { ...demoIgMedia(m), metaOwnerId: (m.owner as string | undefined) ?? m.account };
  }

  async getOrganicNumbers(platform: OrganicPlatform, ownerId: string, pageId: string, sourceId: string, format: OrganicFormat): Promise<OrganicNumbers> {
    await this.gate("GET", `${sourceId}/insights`);
    await this.needPermission(platform === "facebook" ? "read_insights" : "instagram_manage_insights");
    const linked = platform === "facebook" ? ownerId === pageId : DEMO_WORLD.pages.find((p) => p.id === pageId)?.ig === ownerId;
    if (!linked) throw DemoAdapter.notYours();
    const o = await this.byId(sourceId);
    if (!o || o.level !== (platform === "facebook" ? "post" : "ig_media") || o.unavailable) throw new MetaApiError("not_found", `Object ${sourceId} does not exist (DEMO)`, { code: 100 });
    if (o.account !== ownerId) throw DemoAdapter.notYours();
    // only the figures the live adapter asks Meta for (same platform metrics, views for videos only)
    const asked = askedFigures(platform, format);
    const stored = (o.organic as Record<string, number | undefined> | undefined) ?? {};
    const out: OrganicNumbers = { sourceId, reach: null, views: null, engagements: null, saves: null, shares: null, clicks: null, unavailable: [] };
    for (const k of ORGANIC_FIGURES) {
      const v = asked.includes(k) ? stored[k] : undefined;
      if (v === undefined || v === null) out.unavailable.push(k);
      else out[k] = BigInt(v);
    }
    return out;
  }

  // ------------------------------------------------------------------ account activity log (read only)
  async listAccountActivity(adAccountId: string, cursor: string | null): Promise<Page<AccountActivity>> {
    await this.gate("GET", `${adAccountId}/activities`, adAccountId);
    if (await this.takeFault("activity_permission")) throw new MetaApiError("permission", "(#200) Requires ads_read permission to read the activity log (DEMO)", { code: 200 });
    if (await this.takeFault("activity_unsupported")) throw new MetaApiError("invalid", "(#100) Tried accessing nonexisting field (activities) (DEMO)", { code: 100 });
    const start = cursor ? Number(cursor) : 0;
    if (!Number.isInteger(start) || start < 0) throw new MetaApiError("invalid", "(#100) Invalid parameter: after (DEMO)", { code: 100 });
    const pageIndex = Math.floor(start / ACTIVITY_PAGE);
    if (await this.takeFault("activity_partial", (f) => pageIndex >= f.afterPages)) {
      throw new MetaApiError("transient", "An unexpected error has occurred. Please retry your request later. (DEMO)", { code: 2, isTransient: true });
    }
    const now = (await this.now()).getTime();
    // Meta's default window (one week), newest first
    const rows = (await this.db()<{ meta_id: string; data: Record<string, unknown> }[]>`
      select meta_id, data from demo_meta_state where account_meta_id = ${adAccountId} and kind = 'activity'`)
      .filter((r) => { const t = Date.parse(String(r.data.event_time)); return t >= now - ACTIVITY_WINDOW_MS && t <= now; })
      .sort((a, b) => Date.parse(String(b.data.event_time)) - Date.parse(String(a.data.event_time)) || (a.meta_id < b.meta_id ? 1 : a.meta_id > b.meta_id ? -1 : 0));
    const page = rows.slice(start, start + ACTIVITY_PAGE);
    const text = (v: unknown) => (v === undefined || v === null ? null : String(v));
    return {
      items: page.map(({ data: d }) => ({
        eventTime: new Date(String(d.event_time)).toISOString(), eventType: String(d.event_type ?? "").slice(0, 80), objectId: text(d.object_id), objectType: text(d.object_type),
        applicationId: text(d.application_id), extraData: text(d.extra_data)?.slice(0, 2000) ?? null,
      })),
      nextCursor: start + ACTIVITY_PAGE < rows.length ? String(start + ACTIVITY_PAGE) : null,
    };
  }

  private async audienceInfo(o: Obj): Promise<CustomAudienceInfo> {
    const now = await this.now();
    const populating = o.ready_at && new Date(String(o.ready_at)) > now;
    return {
      id: o.id, name: String(o.name), subtype: String(o.subtype), approxLower: populating ? null : ((o.size as number) ?? null), approxUpper: populating ? null : o.size ? Math.round((o.size as number) * 1.2) : null,
      deliveryStatus: populating ? 300 : ((o.delivery_status as number) ?? 200), operationStatus: populating ? 441 : 200, operationDetail: populating ? "Finding people who fit your audience criteria (DEMO)" : "Normal (DEMO)",
      originAudienceId: (o.origin as string) ?? null, ratio: (o.ratio as number) ?? null, retentionDays: (o.retention_days as number) ?? null, pixelId: (o.pixel as string) ?? null,
      customerFile: !!o.customer_file, ruleEvent: (o.event as string) ?? null,
    };
  }

  async listCustomAudiences(adAccountId: string, cursor: string | null): Promise<Page<CustomAudienceInfo>> {
    await this.gate("GET", `${adAccountId}/customaudiences`, adAccountId);
    const all = await this.all(adAccountId, "audience");
    const page = this.pageOf(all, cursor, 100);
    return { items: await Promise.all(page.items.map((o) => this.audienceInfo(o))), nextCursor: page.nextCursor };
  }

  async getCustomAudience(audienceId: string): Promise<CustomAudienceInfo> {
    await this.gate("GET", audienceId);
    const o = await this.byId(audienceId);
    if (!o || o.level !== "audience") throw new MetaApiError("not_found", `Audience ${audienceId} does not exist (DEMO)`, { code: 100 });
    return this.audienceInfo(o);
  }

  async searchInterests(adAccountId: string, q: string): Promise<InterestResult[]> {
    await this.gate("GET", "search?type=adinterest", adAccountId);
    const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    return DEMO_INTERESTS.filter((i) => words.some((w) => i.name.toLowerCase().includes(w) || i.path.some((p) => p.toLowerCase().includes(w)))).map((i) => ({ ...i, path: [...i.path] }));
  }

  async validateInterests(adAccountId: string, ids: string[]) {
    await this.gate("GET", "search?type=adinterestvalid", adAccountId);
    return ids.map((id) => {
      const i = DEMO_INTERESTS.find((x) => x.id === id);
      return { id, name: i?.name ?? "", valid: !!i, audienceSize: i?.audienceSize ?? null };
    });
  }

  async createLookalike(adAccountId: string, spec: LookalikeSpec) {
    return this.writeGate("createLookalike", adAccountId, async () => {
      const seed = await this.byId(spec.originAudienceId);
      if (!seed || seed.level !== "audience") throw new MetaApiError("invalid", "Invalid parameter: origin_audience_id (DEMO)", { code: 100 });
      if (((seed.size as number) ?? 0) < 100) throw new MetaApiError("invalid", "The source audience is too small: it needs at least 100 people (DEMO)", { code: 2654 });
      if (spec.ratio < 0.01 || spec.ratio > 0.2) throw new MetaApiError("invalid", "ratio must be between 0.01 and 0.20 (DEMO)", { code: 100 });
      const id = await this.nextId("demo_aud_");
      const readyAt = new Date((await this.now()).getTime() + 2 * 3_600_000);
      await this.put({ id, account: adAccountId, level: "audience", name: `${spec.name} [${spec.clientRef}]`, subtype: "LOOKALIKE", origin: spec.originAudienceId, ratio: spec.ratio, size: Math.round(1_200_000 * spec.ratio * 100), ready_at: readyAt.toISOString() });
      return { id };
    });
  }

  async createWebsiteAudience(adAccountId: string, spec: WebsiteAudienceSpec) {
    return this.writeGate("createWebsiteAudience", adAccountId, async () => {
      if (spec.retentionDays < 1 || spec.retentionDays > 180) throw new MetaApiError("invalid", "retention_days must be 1-180 (DEMO)", { code: 100 });
      const id = await this.nextId("demo_aud_");
      const size = spec.event === "Purchase" ? 420 : Math.round(900 * spec.retentionDays);
      await this.put({ id, account: adAccountId, level: "audience", name: `${spec.name} [${spec.clientRef}]`, subtype: "WEBSITE", pixel: spec.pixelId, retention_days: spec.retentionDays, event: spec.event, size });
      return { id };
    });
  }

  async findAudienceByClientRef(adAccountId: string, clientRef: string): Promise<string | null> {
    await this.gate("GET", `${adAccountId}/customaudiences`, adAccountId);
    return (await this.all(adAccountId, "audience")).find((a) => String(a.name).includes(clientRef))?.id ?? null;
  }

  async getTargetingSentence(adsetId: string): Promise<string[]> {
    await this.gate("GET", `${adsetId}/targetingsentencelines`);
    const o = await this.byId(adsetId);
    if (!o) throw new MetaApiError("not_found", `Ad set ${adsetId} does not exist (DEMO)`, { code: 100 });
    const t = (o.targeting ?? {}) as Record<string, unknown>;
    const lines: string[] = [];
    const geo = t.geo_locations as { countries?: string[] } | undefined;
    if (geo?.countries?.length) lines.push(`Location: ${geo.countries.join(", ")}`);
    lines.push(`Age: ${t.age_min ?? 18} - ${t.age_max === 65 || !t.age_max ? "65+" : t.age_max}`);
    const ca = (t.custom_audiences as Array<{ id: string }> | undefined) ?? [];
    if (ca.length) lines.push(`Custom Audience: ${ca.map((c) => c.id).join(", ")}`);
    const ex = (t.excluded_custom_audiences as Array<{ id: string }> | undefined) ?? [];
    if (ex.length) lines.push(`Excluded Custom Audience: ${ex.map((c) => c.id).join(", ")}`);
    const fs = (t.flexible_spec as Array<{ interests?: Array<{ id: string; name?: string }> }> | undefined) ?? [];
    const ints = fs.flatMap((f) => f.interests ?? []);
    if (ints.length) lines.push(`Interests: ${ints.map((i) => i.name ?? i.id).join(", ")}`);
    if ((t.targeting_automation as { advantage_audience?: number } | undefined)?.advantage_audience === 1) lines.push("Advantage+ audience: on (Meta may reach people beyond these suggestions)");
    return lines.map((l) => `${l} (DEMO)`);
  }

  async deliveryEstimate(adAccountId: string, targeting: Record<string, unknown>): Promise<DeliveryEstimate | null> {
    await this.gate("GET", `${adAccountId}/delivery_estimate`, adAccountId);
    const ca = (targeting.custom_audiences as Array<{ id: string }> | undefined) ?? [];
    if (ca.length) {
      let total = 0;
      for (const c of ca) {
        const a = await this.byId(c.id);
        if (!a || (a.ready_at && new Date(String(a.ready_at)) > (await this.now()))) return { ready: false, mau: null, dau: null, lower: null, upper: null };
        total += (a.size as number) ?? 0;
      }
      return { ready: true, mau: total, dau: Math.round(total * 0.35), lower: null, upper: null };
    }
    const fs = (targeting.flexible_spec as Array<{ interests?: Array<{ id: string }> }> | undefined) ?? [];
    const sizes = fs.flatMap((f) => f.interests ?? []).map((i) => DEMO_INTERESTS.find((x) => x.id === i.id)?.audienceSize ?? 0);
    const mau = sizes.length ? sizes.reduce((a, b) => a + b, 0) : 38_000_000;
    return { ready: true, mau, dau: Math.round(mau * 0.4), lower: null, upper: null };
  }

  /** Demo only: the account's audiences (website, buyers, video viewers, a CRM list, a ready lookalike, a too-small seed) and a dark post. */
  static async seedAudienceFixture(db: Db, account = "act_demo_ph", pageId = "demo_page_rd") {
    const put = (o: Obj) => db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${o.account}, ${o.level}, ${o.id}, ${db.json(o as never)}) on conflict (account_meta_id, kind, meta_id) do update set data = excluded.data`;
    const a = (id: string, o: Record<string, unknown>) => put({ id, account, level: "audience", ...o });
    await a("demo_aud_visitors_30", { name: "Website visitors 30 days", subtype: "WEBSITE", pixel: "demo_ds_1", retention_days: 30, event: null, size: 24_000 });
    await a("demo_aud_buyers_180", { name: "Registered 180 days", subtype: "WEBSITE", pixel: "demo_ds_1", retention_days: 180, event: "CompleteRegistration", size: 1_800 });
    await a("demo_aud_video_50", { name: "Video viewers 50% (30 days)", subtype: "ENGAGEMENT", retention_days: 30, size: 41_000 });
    await a("demo_aud_crm", { name: "Customer list (CRM upload)", subtype: "CUSTOM", customer_file: true, size: 3_200 });
    await a("demo_aud_lal_buyers", { name: "Lookalike 1% of Registered 180 days", subtype: "LOOKALIKE", origin: "demo_aud_buyers_180", ratio: 0.01, size: 1_200_000 });
    await a("demo_aud_tiny_seed", { name: "Webinar attendees (too small)", subtype: "WEBSITE", pixel: "demo_ds_1", retention_days: 30, size: 60, delivery_status: 300 });
    const iso = new Date(Date.now() - 9 * 86_400_000).toISOString();
    await put({ id: `${pageId}_dark_1`, account: pageId, level: "post", name: "Ad post", message: "Paano mag-invest sa real estate kahit maliit ang puhunan? Watch until the end.", media_type: "video", created_time: iso, is_published: false, cta_type: "LEARN_MORE", cta_link: "https://rdmorales.example/masterclass" });
    // an earlier ad's creative that shows the dark post (so reuse can take this creative as it is)
    await put({ id: "lib_cr_dark_1", account, level: "creative", name: "Real estate hook (dark post)", story_id: `${pageId}_dark_1`, page_id: pageId, message: "Paano mag-invest sa real estate kahit maliit ang puhunan? Watch until the end.", cta: "LEARN_MORE", link: "https://rdmorales.example/masterclass", object_type: "VIDEO" });
    await put({ id: `${pageId}_hidden_1`, account: pageId, level: "post", name: "Hidden post", message: "Old promo (hidden from the Page).", media_type: "image", created_time: iso, is_hidden: true, cta_type: "SIGN_UP", cta_link: "https://rdmorales.example/masterclass" });
    await put({ id: `${pageId}_ineligible_1`, account: pageId, level: "post", name: "Shared link post", message: "Shared someone else's article.", media_type: "other", created_time: iso, eligible: false });
    await put({ id: `${pageId}_deleted_1`, account: pageId, level: "post", name: "Deleted post", message: "This was deleted.", media_type: "image", created_time: iso, unavailable: true });
  }

  /**
   * Demo only: the organic inventory. Published posts on the masterclass Page (one video also posted by the shop Page)
   * and the linked Instagram account's reel, image and a carousel Meta will not promote, with their organic numbers.
   * Running it twice changes nothing.
   */
  static async seedOrganicFixture(db: Db) {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const link = "https://rdmorales.example/masterclass";
    const ig = { account: "demo_ig_rd", level: "ig_media", page: "demo_page_rd" } as const;
    const objs: Obj[] = [
      { id: "demo_page_rd_pub_1", account: "demo_page_rd", level: "post", name: "Published video", message: "Tatlong tanong bago ka bumili ng unang property mo.", media_type: "video", video_id: "org_vid_shared", created_time: ago(12),
        cta_type: "LEARN_MORE", cta_link: link, organic: { reach: 4200, views: 6100, engagements: 310, saves: 40, shares: 22, clicks: 131 } },
      { id: "demo_page_rd_pub_2", account: "demo_page_rd", level: "post", name: "Published image", message: "Ang checklist ko bago mag-invest.", media_type: "image", created_time: ago(8),
        organic: { reach: 900, engagements: 30 } },
      { id: "demo_page_rd_pub_3", account: "demo_page_rd", level: "post", name: "Published video (new)", message: "Live Q&A replay: real estate para sa first-timers.", media_type: "video", video_id: "org_vid_qa", created_time: ago(1),
        cta_type: "LEARN_MORE", cta_link: link },
      { id: "demo_page_shop_pub_1", account: "demo_page_shop", level: "post", name: "Shop video", message: "The same story, on the shop's Page.", media_type: "video", video_id: "org_vid_shared", created_time: ago(10) },
      { id: "demo_ig_rd_reel_1", ...ig, media_type: "VIDEO", media_product_type: "REELS", caption: "60 seconds: how I check a deal.", timestamp: ago(6), eligible: true,
        organic: { reach: 8000, views: 15000, engagements: 640, saves: 210, shares: 95 } },
      { id: "demo_ig_rd_image_1", ...ig, media_type: "IMAGE", media_product_type: "FEED", caption: "Masterclass doors open soon.", timestamp: ago(9), eligible: true,
        organic: { reach: 1200, engagements: 60, saves: 9, shares: 2 } },
      { id: "demo_ig_rd_carousel_1", ...ig, media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", caption: "Three mistakes first-time buyers make.", timestamp: ago(15), eligible: false,
        ineligible_reason: "This carousel has a product tag that can't be used in an ad (DEMO)",
        children: [{ id: "demo_ig_rd_carousel_1_c1", media_type: "IMAGE" }, { id: "demo_ig_rd_carousel_1_c2", media_type: "VIDEO" }, { id: "demo_ig_rd_carousel_1_c3", media_type: "IMAGE" }] },
    ];
    for (const o of objs) {
      await db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${o.account}, ${o.level}, ${o.id}, ${db.json(o as never)})
        on conflict (account_meta_id, kind, meta_id) do nothing`;
    }
  }


  async mediaSource(adAccountId: string, kind: "video" | "image", key: string): Promise<MediaSource | null> {
    await this.gate("GET", kind === "video" ? key : `${adAccountId}/adimages`, adAccountId);
    const o = await this.byId(key);
    if (!o || o.unavailable || o.level !== kind) return null;
    // same fixture content => same bytes, so duplicates across accounts can be verified by checksum
    const content = String(o.fixture_content ?? key);
    return kind === "video"
      ? { url: `fixture://video/${content}`, quality: "rendition", mime: "video/mp4", width: 320, height: 568, durationMs: 2000 }
      : { url: `fixture://image/${content}`, quality: "original", mime: "image/png", width: 64, height: 64 };
  }

  /**
   * Opt-in library history for an account (tests and the local demo): every case the Creatives library
   * has to handle, laid out on real dates relative to today. Running it twice changes nothing.
   */
  static async seedLibraryFixture(db: Db, account: "act_demo_ph" | "act_demo_us") {
    const tz = DEMO_WORLD.accounts.find((a) => a.id === account)!.tz;
    const today = todayIn(tz);
    const ago = (n: number) => addDays(today, -n);
    const iso = (d: string) => `${d}T02:00:00.000Z`;
    const future = new Date(Date.now() + 3 * 86_400_000);
    future.setUTCMinutes(0, 0, 0);
    const objs: Obj[] =
      account === "act_demo_ph"
        ? [
            { id: "lib_campaign_evergreen", account, level: "campaign", name: "Library Evergreen (DEMO)", objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [] },
            { id: "lib_adset_main", account, level: "adset", name: "Broad PH (DEMO)", campaign_id: "lib_campaign_evergreen", status: "ACTIVE", daily_budget: "60000", optimization_goal: "OFFSITE_CONVERSIONS", promoted_object: { pixel_id: "demo_ds_1", custom_event_type: "PURCHASE" } },
            { id: "lib_adset_old", account, level: "adset", name: "Old tests (DEMO)", campaign_id: "lib_campaign_evergreen", status: "ACTIVE", daily_budget: "40000", optimization_goal: "OFFSITE_CONVERSIONS" },
            { id: "lib_adset_future", account, level: "adset", name: "Launch next week (DEMO)", campaign_id: "lib_campaign_evergreen", status: "ACTIVE", daily_budget: "30000", start_time: future.toISOString(), optimization_goal: "OFFSITE_CONVERSIONS" },
            // media library
            { id: "lib_vid_testimonial", account, level: "video", name: "Testimonial-Ana.mp4", created_time: iso(ago(70)), fixture_content: "testimonial-ana", duration_ms: 2000 },
            { id: "lib_vid_oldhook", account, level: "video", name: "Hook-test-2025.mp4", created_time: iso(ago(305)), fixture_content: "old-hook", duration_ms: 2000 },
            { id: "lib_vid_launch", account, level: "video", name: "Launch-teaser.mp4", created_time: iso(ago(2)), fixture_content: "launch-teaser", duration_ms: 2000 },
            { id: "lib_vid_gone", account, level: "video", name: "Deleted-original.mp4", created_time: iso(ago(110)), unavailable: true },
            { id: "lib_img_unused", account, level: "image", name: "Unused-banner.png", created_time: iso(ago(15)), fixture_content: "unused-banner" },
            { id: "lib_img_card1", account, level: "image", name: "Card-1.png", created_time: iso(ago(25)), fixture_content: "card-1" },
            { id: "lib_img_card2", account, level: "image", name: "Card-2.png", created_time: iso(ago(25)), fixture_content: "card-2" },
            { id: "lib_img_card3", account, level: "image", name: "Card-3.png", created_time: iso(ago(25)), fixture_content: "card-3" },
            // creatives: two copies of one video, an old hook, a carousel, a scheduled launch, one with media Meta no longer serves
            { id: "lib_cr_ana_a", account, level: "creative", name: "Ana A", video_id: "lib_vid_testimonial", message: "Ana went from zero to her first sale in 9 days.", headline: "Start this week", cta: "LEARN_MORE", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" },
            { id: "lib_cr_ana_b", account, level: "creative", name: "Ana B", video_id: "lib_vid_testimonial", message: "What Ana wishes she knew before starting.", headline: "Watch Ana's story", cta: "LEARN_MORE", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" },
            { id: "lib_cr_oldhook", account, level: "creative", name: "Old hook", video_id: "lib_vid_oldhook", message: "Stop scrolling.", headline: "Old hook", cta: "SIGN_UP", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" },
            { id: "lib_cr_carousel", account, level: "creative", name: "Three cards", image_hash: "lib_img_card1", children: [{ kind: "image", key: "lib_img_card1" }, { kind: "image", key: "lib_img_card2" }, { kind: "image", key: "lib_img_card3" }], message: "Three ways to start.", headline: "Pick your path", cta: "SHOP_NOW", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd", object_type: "SHARE" },
            { id: "lib_cr_launch", account, level: "creative", name: "Launch teaser", video_id: "lib_vid_launch", message: "Doors open Monday.", headline: "Save your seat", cta: "SIGN_UP", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" },
            { id: "lib_cr_gone", account, level: "creative", name: "Gone", video_id: "lib_vid_gone", message: "An old video whose file is gone.", headline: "Old", cta: "LEARN_MORE", link: "https://rdmorales.example/masterclass", page_id: "demo_page_rd" },
            // ads
            { id: "lib_ad_ana_running", account, level: "ad", name: "Ana A · running (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_main", creative_id: "lib_cr_ana_a", status: "ACTIVE", review: "APPROVED", activated_on: ago(20), created_time: iso(ago(20)) },
            { id: "lib_ad_ana_paused", account, level: "ad", name: "Ana B · paused (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_old", creative_id: "lib_cr_ana_b", status: "PAUSED", review: "APPROVED", activated_on: ago(60), paused_on: ago(45), created_time: iso(ago(60)) },
            { id: "lib_ad_oldhook", account, level: "ad", name: "Old hook · archived (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_old", creative_id: "lib_cr_oldhook", status: "ARCHIVED", review: "APPROVED", activated_on: ago(300), paused_on: ago(280), created_time: iso(ago(300)) },
            { id: "lib_ad_carousel", account, level: "ad", name: "Three cards · running (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_main", creative_id: "lib_cr_carousel", status: "ACTIVE", review: "APPROVED", activated_on: ago(10), created_time: iso(ago(10)) },
            { id: "lib_ad_launch", account, level: "ad", name: "Launch teaser · scheduled (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_future", creative_id: "lib_cr_launch", status: "ACTIVE", review: "APPROVED", activated_on: ago(0), created_time: iso(ago(1)) },
            { id: "lib_ad_gone", account, level: "ad", name: "Gone media · completed (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_old", creative_id: "lib_cr_gone", status: "PAUSED", review: "APPROVED", activated_on: ago(100), paused_on: ago(90), created_time: iso(ago(100)) },
            { id: "lib_ad_insights_only", account, level: "ad", name: "Deleted ad (DEMO)", campaign_id: "lib_campaign_evergreen", adset_id: "lib_adset_old", status: "DELETED", insights_only: true, activated_on: ago(30), paused_on: ago(25) },
            // a published Page post that was never paid for
            { id: "demo_page_rd_post_1", account: "demo_page_rd", level: "post", name: "Page post", message: "Behind the scenes of the masterclass.", media_type: "video", created_time: iso(ago(5)) },
          ]
        : [
            { id: "lib_us_campaign", account, level: "campaign", name: "US Evergreen (DEMO)", objective: "OUTCOME_SALES", status: "ACTIVE", special_ad_categories: [] },
            { id: "lib_us_adset", account, level: "adset", name: "US Broad (DEMO)", campaign_id: "lib_us_campaign", status: "ACTIVE", daily_budget: "2000", optimization_goal: "OFFSITE_CONVERSIONS" },
            // the same testimonial bytes uploaded again in the US account (a different Meta video id)
            { id: "lib_us_vid_testimonial", account, level: "video", name: "ana_testimonial_final.mp4", created_time: iso(ago(40)), fixture_content: "testimonial-ana", duration_ms: 2000 },
            { id: "lib_us_cr_ana", account, level: "creative", name: "Ana US", video_id: "lib_us_vid_testimonial", message: "Ana's story, now in the US.", headline: "Start today", cta: "SHOP_NOW", link: "https://bexshop.example/starter", page_id: "demo_page_shop" },
            { id: "lib_us_ad_ana", account, level: "ad", name: "Ana US · running (DEMO)", campaign_id: "lib_us_campaign", adset_id: "lib_us_adset", creative_id: "lib_us_cr_ana", status: "ACTIVE", review: "APPROVED", activated_on: ago(14), created_time: iso(ago(14)) },
          ];
    for (const o of objs) {
      await db`insert into demo_meta_state (account_meta_id, kind, meta_id, data) values (${o.account}, ${o.level}, ${o.id}, ${db.json(o as never)})
        on conflict (account_meta_id, kind, meta_id) do nothing`;
    }
  }

  async getPreview(creativeId: string) {
    const c = await this.byId(creativeId);
    await this.gate("GET", `${creativeId}/previews`, c?.account);
    if (!c) return null;
    const page = DEMO_WORLD.pages.find((p) => p.id === c.page_id);
    const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]!);
    return {
      html: `<div class="demo-preview"><strong>${esc(page?.name)}</strong><span>Sponsored · DEMO PREVIEW</span><p>${esc(c.message)}</p><div>[video ${esc(c.video_id)}]</div><b>${esc(c.headline)}</b><em>${esc(c.cta)}</em></div>`,
    };
  }

  // ------------------------------------------------------------------ simulation controls (tests / demo)
  static async setAdProfile(db: Db, adId: string, profile: Partial<AdProfile>) {
    await db`update demo_meta_state set data = jsonb_set(data, '{profile}', (coalesce(data->'profile','{}'::jsonb) || ${db.json(profile as never)}))
      where meta_id = ${adId} and kind = 'ad'`;
  }
  /** Pretend an ad has been delivering since `days` ago. */
  static async backdateDelivery(db: Db, adId: string, days: number, tz = "Asia/Manila") {
    await db`update demo_meta_state set data = data || jsonb_build_object('activated_on', ${addDays(todayIn(tz), -days)}::text)
      where meta_id = ${adId} and kind = 'ad'`;
  }
  /** A person's edit in Ads Manager: applied to the simulated object and logged in the account's activity journal (simulated clock). */
  static async humanEdit(db: Db, metaId: string, patch: Record<string, unknown>) {
    const [before] = await db<{ data: Obj }[]>`select data from demo_meta_state where meta_id = ${metaId} and kind in ('campaign', 'adset', 'ad') limit 1`;
    if (before) await DemoAdapter.journalEdit(db, before.data, patch, "other_app");
    await db`update demo_meta_state set data = data || ${db.json({ ...patch, updated_time: new Date().toISOString() } as never)} where meta_id = ${metaId} and kind <> 'fault'`;
  }

  // ------------------------------------------------------------------ insights
  async getInsightsDaily(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<InsightRow[]> {
    await this.gate("GET", `${adAccountId}/insights`, adAccountId);
    await this.ensureLegacy(adAccountId);
    const acct = DEMO_WORLD.accounts.find((a) => a.id === adAccountId);
    if (!acct) return [];
    const ads = await this.all(adAccountId, "ad");
    const adsets = new Map((await this.all(adAccountId, "adset")).map((a) => [a.id, a]));
    const campaigns = new Map((await this.all(adAccountId, "campaign")).map((c) => [c.id, c]));
    const now = await this.now();
    const today = todayIn(acct.tz, now);
    const perAd: InsightRow[] = [];
    for (const ad of ads) {
      let from = ad.activated_on as string | undefined;
      if (!from) continue;
      let to = (ad.paused_on as string | undefined) ?? today;
      const adset = adsets.get(String(ad.adset_id));
      const campaign = campaigns.get(String(ad.campaign_id));
      // a scheduled ad set delivers only inside its start/end window (Meta native schedule)
      if (adset?.start_time) {
        const start = new Date(String(adset.start_time));
        if (start > now) continue;
        const sd = todayIn(acct.tz, start);
        if (sd > from) from = sd;
      }
      if (adset?.end_time) {
        const ed = todayIn(acct.tz, new Date(Math.min(Date.parse(String(adset.end_time)) - 1, now.getTime())));
        if (ed < to) to = ed;
      }
      const siblings = ads.filter((a) => a.adset_id === ad.adset_id && a.activated_on).length || 1;
      const budget = Number(adset?.daily_budget ?? campaign?.daily_budget ?? 0) / siblings;
      const p = { ...defaultProfile(ad.id), ...((ad.profile as Partial<AdProfile>) ?? {}) };
      for (let d = from < since ? since : from; d <= until && d <= to; d = addDays(d, 1)) {
        const noise = (h(`${ad.id}:${d}`) % 2000) / 10_000 + 0.9; // 0.9 .. 1.1
        const partial = d === today ? 0.55 : 1; // today's numbers are incomplete
        const spend = Math.round(budget * 0.93 * noise * partial);
        const impressions = Math.round((spend / Math.max(1, p.cpmMinor)) * 1000);
        const outbound = Math.round((impressions * p.ctrBp) / 10_000);
        const lpv = Math.round((outbound * p.lpvRateBp) / 10_000);
        // conversions mature over 3 days: recent days show a fraction of their eventual count
        const age = daysBetween(d, today);
        const maturity = age >= 3 ? 1 : [0.45, 0.75, 0.9][age];
        const regs = Math.floor(((lpv * p.regRateBp) / 10_000) * maturity);
        const purchases = Math.floor(((lpv * p.purchaseRateBp) / 10_000) * maturity);
        const plays = Math.round((impressions * p.hookRateBp) / 10_000);
        perAd.push({
          level: "ad",
          objectMetaId: ad.id,
          date: d,
          currency: acct.currency,
          spendMinor: BigInt(spend),
          impressions: BigInt(impressions),
          reach: BigInt(Math.round(impressions / 1.35)),
          outboundClicks: BigInt(outbound),
          linkClicks: BigInt(Math.round(outbound * 1.2)),
          clicks: BigInt(Math.round(outbound * 1.7)),
          landingPageViews: BigInt(lpv),
          video3sPlays: BigInt(plays),
          videoThruplays: BigInt(Math.round(plays * 0.32)),
          videoP25: BigInt(Math.round(plays * 0.55)),
          videoP50: BigInt(Math.round(plays * 0.35)),
          videoP75: BigInt(Math.round(plays * 0.22)),
          videoP95: BigInt(Math.round(plays * 0.14)),
          videoP100: BigInt(Math.round(plays * 0.11)),
          actions: { link_click: Math.round(outbound * 1.2), landing_page_view: lpv, complete_registration: regs, "offsite_conversion.fb_pixel_complete_registration": regs, purchase: purchases, "offsite_conversion.fb_pixel_purchase": purchases, video_view: plays },
          actionValuesMinor: { purchase: String(purchases * p.purchaseValueMinor), "offsite_conversion.fb_pixel_purchase": String(purchases * p.purchaseValueMinor) },
          // Meta does not return p95 for some placements; model an unavailable metric honestly
          unavailable: [],
        });
      }
    }
    if (level === "ad") return perAd;
    // roll up to the requested level by summing additive metrics only (reach is NOT additive)
    const keyOf = (r: InsightRow) => {
      const ad = ads.find((a) => a.id === r.objectMetaId)!;
      return level === "account" ? adAccountId : level === "campaign" ? String(ad.campaign_id) : String(ad.adset_id);
    };
    const map = new Map<string, InsightRow>();
    for (const r of perAd) {
      const k = `${keyOf(r)}|${r.date}`;
      const cur = map.get(k);
      if (!cur) {
        map.set(k, { ...r, level, objectMetaId: keyOf(r), reach: null, unavailable: ["reach"] , actions: { ...r.actions }, actionValuesMinor: { ...r.actionValuesMinor } });
        continue;
      }
      for (const f of ["spendMinor", "impressions", "outboundClicks", "linkClicks", "clicks", "landingPageViews", "video3sPlays", "videoThruplays", "videoP25", "videoP50", "videoP75", "videoP95", "videoP100"] as const) {
        cur[f] = ((cur[f] ?? 0n) + (r[f] ?? 0n)) as bigint;
      }
      for (const [a, v] of Object.entries(r.actions)) cur.actions[a] = (cur.actions[a] ?? 0) + v;
      for (const [a, v] of Object.entries(r.actionValuesMinor)) cur.actionValuesMinor[a] = String(BigInt(cur.actionValuesMinor[a] ?? "0") + BigInt(v));
    }
    // Simulated Meta-deduplicated daily reach at the requested level.
    for (const r of map.values()) {
      r.reach = BigInt(Math.round(Number(r.impressions ?? 0n) / 1.5));
      r.unavailable = [];
    }
    return [...map.values()];
  }

  async getWindowReach(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<WindowReach[]> {
    const rows = await this.getInsightsDaily(adAccountId, level, since, until);
    const sums = new Map<string, bigint>();
    for (const r of rows) sums.set(r.objectMetaId, (sums.get(r.objectMetaId) ?? 0n) + (r.impressions ?? 0n));
    // Simulated deduplicated window reach: grows sub-linearly with impressions (people see ads repeatedly).
    return [...sums.entries()].map(([id, imps]) => {
      const reach = BigInt(Math.round(Math.pow(Number(imps), 0.92)));
      return { objectMetaId: id, reach, frequencyMilli: reach > 0n ? (imps * 1000n) / reach : null };
    });
  }
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function defaultProfile(seed: string): AdProfile {
  const x = h(seed);
  return {
    cpmMinor: 9_000 + (x % 6_000), // PHP 90-150 CPM
    ctrBp: 80 + (x % 90), // 0.8%-1.7%
    lpvRateBp: 7_000 + (x % 1_500),
    regRateBp: 1_200 + (x % 900),
    purchaseRateBp: 150 + (x % 150),
    purchaseValueMinor: 199_700,
    hookRateBp: 2_500 + (x % 1_500),
  };
}

function demoCreativeInfo(adAccountId: string, c: Record<string, unknown> & { id: string }): CreativeInfo {
  const children = (c.children as MediaKey[] | undefined) ?? [];
  const media: MediaKey[] = children.length ? children : c.video_id ? [{ kind: "video", key: String(c.video_id) }] : c.image_hash ? [{ kind: "image", key: String(c.image_hash) }] : [];
  return {
    metaId: c.id,
    accountMetaId: adAccountId,
    name: String(c.name ?? ""),
    status: "ACTIVE",
    objectType: (c.object_type as string) ?? (c.video_id ? "VIDEO" : "SHARE"),
    primaryText: (c.message as string) ?? null,
    headline: (c.headline as string) ?? null,
    description: null,
    ctaType: (c.cta as string) ?? null,
    linkUrl: (c.link as string) ?? null,
    objectStoryId: (c.story_id as string) ?? null,
    effectiveObjectStoryId: (c.story_id as string) ?? `${c.page_id ?? "demo_page"}_${c.id}`,
    sourceInstagramMediaId: (c.ig_media_id as string | undefined) ?? null,
    storyPageId: (c.page_id as string | undefined) ?? (c.story_id ? null : "demo_page"),
    videoId: (c.video_id as string) ?? null,
    imageHash: (c.image_hash as string) ?? null,
    coverHash: (c.cover_hash as string) ?? null,
    thumbnailUrl: `fixture://thumb/${c.cover_hash ?? c.video_id ?? c.image_hash ?? c.id}`,
    media,
    isMultiAsset: media.length > 1,
    urlTags: (c.url_tags as string | null | undefined) ?? null,
  };
}
