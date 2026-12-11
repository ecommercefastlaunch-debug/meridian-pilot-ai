import { createHash } from "node:crypto";
import { sql, type Db, type Tx } from "@/lib/db";
import { MetaApiError } from "./errors";
import type { GraphClientHooks } from "./graph-client";
import type {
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
} from "./types";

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
  | { type: "throttle"; account?: string; times: number; regainSeconds: number }
  | { type: "write_timeout_after_apply"; op: string; times: number }
  | { type: "write_timeout_before_apply"; op: string; times: number }
  | { type: "token_revoked" }
  | { type: "video_processing_error"; times: number }
  | { type: "review_reject"; reason: string }
  | { type: "pause_fail"; metaId: string };

export interface AdProfile {
  cpmMinor: number; // cost per 1000 impressions in minor units
  ctrBp: number; // outbound CTR in basis points
  lpvRateBp: number; // landing page views per outbound click
  regRateBp: number; // registrations (CompleteRegistration) per LPV
  purchaseRateBp: number; // pixel purchases per LPV
  purchaseValueMinor: number;
  hookRateBp: number; // 3-second plays per impression
}

type Obj = Record<string, unknown> & { id: string; account: string; level: ObjectLevel | "video" };

function h(s: string): number {
  return parseInt(createHash("sha256").update(s).digest("hex").slice(0, 8), 16);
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
    const t = await this.takeFault("throttle", (f) => !f.account || f.account === account);
    if (t) {
      await this.hooks?.afterResponse?.({ maxPct: 100, regainAfterMs: t.regainSeconds * 1000, accessTier: "development_access", byHeader: { "x-business-use-case-usage": { demo: [{ call_count: 100, estimated_time_to_regain_access: t.regainSeconds / 60 }] } } }, `demo-${Date.now()}`);
      throw new MetaApiError("throttled", "User request limit reached", { code: 80004, subcode: 2446079, retryAfterMs: t.regainSeconds * 1000 });
    }
    await this.hooks?.afterResponse?.({ maxPct: 12, regainAfterMs: null, accessTier: "development_access", byHeader: {} }, `demo-${Date.now()}`);
  }

  private async writeGate(op: string, account: string, apply: () => Promise<{ id: string }>): Promise<{ id: string }> {
    await this.gate("POST", op, account);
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
    const objs = await this.all(adAccountId, level);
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
      lifetimeBudgetMinor: null,
      bidStrategy: (o.bid_strategy as string) ?? null,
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
        optimization_goal: spec.optimizationGoal,
        promoted_object: spec.promotedObject,
        placements: { publisher_platforms: (spec.targeting.publisher_platforms as string[]) ?? ["facebook", "instagram"] },
        start_time: spec.startTime ?? null,
        end_time: spec.endTime ?? null,
        updated_time: new Date().toISOString(),
      });
      return { id };
    });
  }

  async createCreative(adAccountId: string, spec: CreativeSpec) {
    return this.writeGate("createCreative", adAccountId, async () => {
      const id = await this.nextId("creative");
      await this.put({ id, account: adAccountId, level: "creative", name: `${spec.name} [${spec.clientRef}]`, page_id: spec.pageId, video_id: spec.videoId, link: spec.linkUrl, headline: spec.headline, message: spec.primaryText, cta: spec.ctaType });
      return { id };
    });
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
    void level;
  }

  async setDailyBudget(_level: "campaign" | "adset", metaId: string, dailyBudgetMinor: bigint) {
    const o = await this.byId(metaId);
    await this.gate("POST", metaId, o?.account);
    if (!o) throw new MetaApiError("not_found", `Object ${metaId} does not exist`, { code: 100 });
    if (!o.daily_budget) throw new MetaApiError("invalid", "This object does not own a daily budget", { code: 100 });
    if (await this.takeFault("write_timeout_after_apply", (f) => f.op === "setDailyBudget")) {
      await this.put({ ...o, daily_budget: dailyBudgetMinor.toString(), updated_time: new Date().toISOString() });
      throw new MetaApiError("ambiguous", `Network failure or timeout on POST ${metaId}: AbortError`);
    }
    await this.put({ ...o, daily_budget: dailyBudgetMinor.toString(), updated_time: new Date().toISOString() });
  }

  async setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null) {
    const o = await this.byId(adsetId);
    await this.gate("POST", adsetId, o?.account);
    if (!o || o.level !== "adset") throw new MetaApiError("not_found", `Object ${adsetId} does not exist`, { code: 100 });
    const now = await this.now();
    if (startTime && o.start_time && new Date(String(o.start_time)) <= now && startTime !== o.start_time) throw new MetaApiError("invalid", "The start time cannot be changed after the ad set has started", { code: 100, subcode: 1487007 });
    const start = startTime ?? (o.start_time as string | null);
    const end = endTime ?? (o.end_time as string | null);
    if (start && end && Date.parse(end) <= Date.parse(start)) throw new MetaApiError("invalid", "End time must be after start time", { code: 100, subcode: 1487007 });
    await this.put({ ...o, start_time: start, end_time: end, updated_time: new Date().toISOString() });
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
  static async humanEdit(db: Db, metaId: string, patch: Record<string, unknown>) {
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
      for (const f of ["spendMinor", "impressions", "outboundClicks", "linkClicks", "landingPageViews", "video3sPlays", "videoThruplays", "videoP25", "videoP50", "videoP75", "videoP95", "videoP100"] as const) {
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
