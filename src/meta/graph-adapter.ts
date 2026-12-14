import { env } from "@/lib/env";
import { parseDecimalToMinor, toBig } from "@/lib/money";
import { isSizeError, MetaApiError, nextAfter, PagingFault, ReportFailed, ReportStillRunning } from "./errors";
import { GraphClient, type GraphClientHooks } from "./graph-client";
import type {
  AccountActivity,
  AccountInfo,
  CreativeInfo,
  HistoryPage,
  MediaImage,
  MediaKey,
  MediaSource,
  MediaVideo,
  PagePost,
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
  InsightsReadOptions, ReachWindow, WindowReachRow,
  CustomAudienceInfo, DeliveryEstimate, InterestResult, LookalikeSpec, PostGone, WebsiteAudienceSpec,
  OrganicFormat, OrganicNumbers, OrganicPlatform, OrganicPost,
} from "./types";
import { askedFigures, attachmentFormat, FB_POST_METRICS, IG_MEDIA_METRICS, ORGANIC_FIGURES, postMedia } from "./types";

type Paged<T> = { data: T[]; paging?: { cursors?: { after?: string }; next?: string }; summary?: { total_count?: number } };
const totalOf = (r: { summary?: { total_count?: number } }) => (typeof r.summary?.total_count === "number" ? r.summary.total_count : null);

const OBJECT_FIELDS: Record<ObjectLevel, string> = {
  campaign:
    "id,name,objective,status,effective_status,daily_budget,lifetime_budget,budget_remaining,spend_cap,bid_strategy,special_ad_categories,start_time,stop_time,updated_time,issues_info",
  adset:
    "id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,budget_remaining,bid_strategy,optimization_goal,promoted_object,targeting,start_time,end_time,updated_time,issues_info",
  ad: "id,name,adset_id,campaign_id,status,effective_status,creative{id},ad_review_feedback,issues_info,updated_time,created_time",
  creative: "id,name,status,object_story_spec,effective_object_story_id,thumbnail_url",
};

const INSIGHT_FIELDS = [
  "spend",
  "impressions",
  "reach",
  "outbound_clicks",
  "inline_link_clicks",
  "clicks",
  "actions",
  "action_values",
  "video_play_actions",
  "video_thruplay_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions",
  "account_currency",
  "date_start",
  "date_stop",
].join(",");

/** Rows per page of an Insights read. */
const PAGE_ROWS = 500;
/** A plain GET is used only when the result is expected to fit in one page. */
export const SYNC_MAX_ROWS = PAGE_ROWS;
/** A plain GET that turns out larger is still read to the end, up to this many pages. */
const SYNC_MAX_PAGES = 10;

/**
 * Real Marketing API adapter. Every write sets status PAUSED at creation; activation is a separate,
 * authorised call made only by the execution service.
 */
export const LIVE_ADAPTER_FORBIDDEN = "A live Meta adapter cannot be constructed here";

export class GraphAdapter implements MetaAdapter {
  readonly kind = "graph" as const;
  private client: GraphClient;
  constructor(
    private readonly accessToken: string,
    private readonly hooks?: GraphClientHooks,
    private readonly fetchImpl?: typeof fetch,
    /** Waiting between report polls; replaced in tests and measurements so no real time passes. */
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    // Tests set META_LIVE_ADAPTER=forbidden; they may only build one by injecting their own fetch.
    if (env().META_LIVE_ADAPTER === "forbidden" && !fetchImpl) throw new Error(LIVE_ADAPTER_FORBIDDEN);
    this.client = new GraphClient({ accessToken, appSecret: env().META_APP_SECRET, hooks, fetchImpl });
  }

  async debugToken(): Promise<TokenInfo> {
    const appId = env().META_APP_ID;
    const appSecret = env().META_APP_SECRET;
    if (!appId || !appSecret) throw new MetaApiError("invalid", "META_APP_ID / META_APP_SECRET are not configured");
    const res = await this.client.get<{ data: { is_valid: boolean; user_id?: string; scopes?: string[]; expires_at?: number; data_access_expires_at?: number; type?: string } }>(
      "debug_token",
      { input_token: this.accessToken, access_token: `${appId}|${appSecret}` },
    );
    const me = res.data.is_valid ? await this.client.get<{ id: string; name: string }>("me", { fields: "id,name" }).catch(() => null) : null;
    return {
      valid: res.data.is_valid,
      userId: res.data.user_id ?? me?.id ?? null,
      userName: me?.name ?? null,
      scopes: res.data.scopes ?? [],
      expiresAt: res.data.expires_at ? new Date(res.data.expires_at * 1000) : null,
      dataAccessExpiresAt: res.data.data_access_expires_at ? new Date(res.data.data_access_expires_at * 1000) : null,
      type: res.data.type === "SYSTEM_USER" ? "system_user" : "user",
    };
  }

  async discoverAssets(kind: AssetKind, cursor: string | null, parentMetaId?: string): Promise<Page<DiscoveredAsset>> {
    const params = { limit: 100, after: cursor ?? undefined };
    switch (kind) {
      case "business": {
        const r = await this.client.get<Paged<{ id: string; name: string; verification_status?: string }>>("me/businesses", { ...params, fields: "id,name,verification_status" });
        return page(r, (b) => ({ kind, metaId: b.id, name: b.name, relationship: "owned", details: { verification_status: b.verification_status } }));
      }
      case "ad_account": {
        // Owned and client (shared) accounts of a business, or the user's own accounts when no business given.
        const fields = "id,name,currency,timezone_name,account_status,disable_reason,business{id},user_tasks";
        if (!parentMetaId) {
          try {
            const r = await this.client.get<Paged<AdAcct>>("me/adaccounts", { ...params, fields });
            return page(r, (a) => adAccount(a, a.business?.id ?? null, a.business ? "shared" : "personal"));
          } catch (e) {
            // The owning business is visible only with business_management, which a read-only
            // connection does not have. List the accounts without it; the owner stays unknown.
            if (!(e instanceof MetaApiError) || !/business_management/.test(e.message)) throw e;
            const r = await this.client.get<Paged<AdAcct>>("me/adaccounts", { ...params, fields: fields.replace(",business{id}", "") });
            return page(r, (a) => adAccount(a, null, undefined));
          }
        }
        const [edge, after] = decodeCursor(cursor, "owned_ad_accounts");
        const r = await this.client.get<Paged<AdAcct>>(`${parentMetaId}/${edge}`, { limit: 100, after: after ?? undefined, fields });
        const rel = edge === "owned_ad_accounts" ? "owned" : "client";
        const after2 = nextAfter(r.paging);
        const next = after2 !== null ? encodeCursor(edge, after2) : edge === "owned_ad_accounts" ? encodeCursor("client_ad_accounts", null) : null;
        return { items: r.data.map((a) => adAccount(a, parentMetaId, rel)), nextCursor: next };
      }
      case "page": {
        if (!parentMetaId) {
          // The owning business, like an ad account's, is visible only with business_management.
          try {
            const r = await this.client.get<Paged<{ id: string; name: string; tasks?: string[]; business?: { id: string } }>>("me/accounts", { ...params, fields: "id,name,tasks,business{id}" });
            return page(r, (p) => ({ kind, metaId: p.id, name: p.name, businessMetaId: p.business?.id ?? null, relationship: p.business ? "shared" : "personal", tasks: p.tasks ?? [] }));
          } catch (e) {
            if (!(e instanceof MetaApiError) || !/business_management/.test(e.message)) throw e;
            const r = await this.client.get<Paged<{ id: string; name: string; tasks?: string[] }>>("me/accounts", { ...params, fields: "id,name,tasks" });
            return page(r, (p) => ({ kind, metaId: p.id, name: p.name, relationship: "personal", tasks: p.tasks ?? [] }));
          }
        }
        const [edge, after] = decodeCursor(cursor, "owned_pages");
        const r = await this.client.get<Paged<{ id: string; name: string }>>(`${parentMetaId}/${edge}`, { limit: 100, after: after ?? undefined, fields: "id,name" });
        const rel = edge === "owned_pages" ? "owned" : "client";
        const after2 = nextAfter(r.paging);
        const next = after2 !== null ? encodeCursor(edge, after2) : edge === "owned_pages" ? encodeCursor("client_pages", null) : null;
        return { items: r.data.map((p) => ({ kind, metaId: p.id, name: p.name, businessMetaId: parentMetaId, relationship: rel })), nextCursor: next };
      }
      case "ig_account": {
        if (!parentMetaId) return { items: [], nextCursor: null };
        const r = await this.client.get<{ instagram_business_account?: { id: string; username?: string } }>(parentMetaId, { fields: "instagram_business_account{id,username}" });
        const ig = r.instagram_business_account;
        return { items: ig ? [{ kind, metaId: ig.id, name: ig.username ?? ig.id, parentMetaId }] : [], nextCursor: null };
      }
      case "dataset": {
        if (!parentMetaId) return { items: [], nextCursor: null };
        const r = await this.client.get<Paged<{ id: string; name: string; last_fired_time?: string }>>(`${parentMetaId}/adspixels`, { ...params, fields: "id,name,last_fired_time" });
        return page(r, (d) => ({ kind, metaId: d.id, name: d.name, parentMetaId, details: { last_fired_time: d.last_fired_time } }));
      }
      case "lead_form": {
        if (!parentMetaId) return { items: [], nextCursor: null };
        const r = await this.client.get<Paged<{ id: string; name: string; status?: string }>>(`${parentMetaId}/leadgen_forms`, { ...params, fields: "id,name,status" });
        return page(r, (f) => ({ kind, metaId: f.id, name: f.name, parentMetaId, details: { status: f.status } }));
      }
    }
  }

  async getAccount(adAccountId: string): Promise<AccountInfo> {
    const a = await this.client.get<{ id: string; name: string; currency: string; timezone_name: string; account_status: number; disable_reason?: number; spend_cap?: string; amount_spent?: string }>(
      adAccountId,
      { fields: "id,name,currency,timezone_name,account_status,disable_reason,spend_cap,amount_spent" },
    );
    return {
      metaId: a.id,
      name: a.name,
      currency: a.currency,
      timezoneName: a.timezone_name,
      accountStatus: a.account_status,
      disableReason: a.disable_reason ?? null,
      spendCapMinor: toBig(a.spend_cap ?? null),
      amountSpentMinor: toBig(a.amount_spent ?? null),
    };
  }

  async verifyIdentity(adAccountId: string, pageId: string, igId?: string | null) {
    // The ad account must be able to promote the Page: /act_x/promote_pages lists Pages usable for ads.
    let after: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await this.client.get<Paged<{ id: string; name: string }>>(`${adAccountId}/promote_pages`, { fields: "id,name", limit: 100, after });
      const hit = r.data.find((p) => p.id === pageId);
      if (hit) {
        if (igId) {
          const ig = await this.client.get<{ instagram_business_account?: { id: string } }>(pageId, { fields: "instagram_business_account{id}" });
          if (ig.instagram_business_account?.id !== igId) return { ok: false, detail: `Instagram account ${igId} is not connected to Page ${hit.name}` };
        }
        return { ok: true, detail: `Page "${hit.name}" can advertise from ${adAccountId}` };
      }
      const more = nextAfter(r.paging); // a next page without a cursor is a fault, never the end
      if (more === null) break;
      after = more;
    }
    return { ok: false, detail: `Page ${pageId} is not promotable from ad account ${adAccountId}` };
  }

  async verifyDataset(adAccountId: string, datasetId: string) {
    const r = await this.client.get<Paged<{ id: string; name: string; last_fired_time?: string }>>(`${adAccountId}/adspixels`, { fields: "id,name,last_fired_time", limit: 100 });
    const d = r.data.find((x) => x.id === datasetId);
    if (!d) return { ok: false, detail: `Dataset ${datasetId} is not shared with ${adAccountId}` };
    return { ok: true, detail: `Dataset "${d.name}" available`, lastFiredAt: d.last_fired_time ? new Date(d.last_fired_time) : null };
  }

  async listObjects(adAccountId: string, level: ObjectLevel, cursor: string | null): Promise<Page<MetaObjectSnapshot>> {
    const edge = level === "campaign" ? "campaigns" : level === "adset" ? "adsets" : level === "ad" ? "ads" : "adcreatives";
    const r = await this.client.get<Paged<Record<string, unknown>>>(`${adAccountId}/${edge}`, {
      fields: OBJECT_FIELDS[level],
      limit: 200,
      after: cursor ?? undefined,
    });
    return { items: r.data.map((o) => toSnapshot(level, adAccountId, o)), nextCursor: nextAfter(r.paging) };
  }

  async getObject(level: ObjectLevel, metaId: string): Promise<MetaObjectSnapshot> {
    const fields = OBJECT_FIELDS[level] + (level === "creative" ? "" : ",account_id");
    const o = await this.client.get<Record<string, unknown>>(metaId, { fields });
    return toSnapshot(level, o.account_id ? `act_${o.account_id}` : "", o);
  }

  async findByClientRef(adAccountId: string, level: ObjectLevel | "video", clientRef: string): Promise<string | null> {
    const edge = level === "campaign" ? "campaigns" : level === "adset" ? "adsets" : level === "ad" ? "ads" : level === "video" ? "advideos" : "adcreatives";
    const filtering = level === "video" || level === "creative" ? undefined : JSON.stringify([{ field: "name", operator: "CONTAIN", value: clientRef }]);
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await this.client.get<Paged<{ id: string; name?: string; title?: string }>>(`${adAccountId}/${edge}`, {
        fields: level === "video" ? "id,title" : "id,name",
        filtering,
        limit: 200,
        after,
      });
      const hit = r.data.find((o) => (o.name ?? o.title ?? "").includes(clientRef));
      if (hit) return hit.id;
      const more = nextAfter(r.paging); // a next page without a cursor is a fault, never the end
      if (more === null) return null;
      after = more;
    }
    return null;
  }

  /**
   * Daily results for one level and date range. A small, predictable result is read with one plain GET (no report to
   * submit, no wait before the first poll); a large one, or one whose size is unknown, goes through an asynchronous report.
   * Either way the read is complete or it throws: a missing continuation, a repeated cursor and a page cap are faults,
   * never the end of the data.
   */
  async getInsightsDaily(adAccountId: string, level: InsightRow["level"], since: string, until: string, opts: InsightsReadOptions = {}): Promise<InsightRow[]> {
    const query = {
      level,
      fields: `${INSIGHT_FIELDS},${level === "account" ? "account_id" : `${level}_id`}`,
      time_range: { since, until },
      time_increment: 1,
      action_report_time: "impression",
      // Each ad set's own attribution setting; 7d_view / 28d_view windows were removed on 2026-01-12.
      use_unified_attribution_setting: true,
    };
    const started = Date.now();
    const mode = opts.mode ?? "auto";
    const small = opts.expectedRows !== undefined && opts.expectedRows <= SYNC_MAX_ROWS;
    // a report already running for this request is never raced by a second request for the same data
    if (!opts.pendingRunId && (mode === "sync" || (mode === "auto" && small))) {
      try {
        const rows = await this.dailySync(adAccountId, query);
        opts.onRead?.({ mode: "sync", ms: Date.now() - started, rows: rows.length });
        return rows.map((r) => toInsight(level, r));
      } catch (err) {
        // Meta refused the plain GET as too large: it has ended, so the same range is asked once as a report
        if (!isSizeError(err) || mode === "sync") throw err;
      }
    }
    const rows = await this.dailyAsync(adAccountId, query, opts);
    opts.onRead?.({ mode: "async", ms: Date.now() - started, rows: rows.length });
    return rows.map((r) => toInsight(level, r));
  }

  private async dailySync(adAccountId: string, query: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const params: Record<string, string | number | undefined> = {};
    for (const [k, v] of Object.entries(query)) params[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
    return this.pageAll<Record<string, unknown>>(`${adAccountId}/insights`, { ...params, limit: PAGE_ROWS }, adAccountId, SYNC_MAX_PAGES);
  }

  private async dailyAsync(adAccountId: string, query: Record<string, unknown>, opts: InsightsReadOptions): Promise<Record<string, unknown>[]> {
    let runId = opts.pendingRunId ?? null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumed = runId !== null;
      if (!runId) {
        // Heavy reports use async insights: POST creates a report run, then poll and page results.
        const run = await this.client.post<{ report_run_id: string }>(`${adAccountId}/insights`, query);
        runId = run.report_run_id;
        await opts.onReportStarted?.(runId);
      }
      try {
        const rows = await this.collectAsync<Record<string, unknown>>(runId, adAccountId, opts.deadlineMs);
        await opts.onReportSettled?.(runId, "done");
        return rows;
      } catch (err) {
        // Only Meta's own word ends a run: it failed there, or Meta no longer has it. Anything else (a network error, a
        // throttle, a stopped worker, time running out) leaves it pending, and the next call resumes it.
        const gone = err instanceof MetaApiError && !(err instanceof ReportStillRunning) && (err instanceof ReportFailed || err.errorClass === "not_found" || err.errorClass === "invalid");
        if (!gone) throw err;
        await opts.onReportSettled?.(runId, "failed");
        // a run from an earlier attempt is replaced by one new report; a report that failed on its first try is not asked twice
        if (!resumed) throw err;
        runId = null;
      }
    }
    throw new MetaApiError("transient", "Async insights could not be read");
  }

  async getWindowReach(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<WindowReach[]> {
    // Reach is deduplicated by Meta only within one query: request the exact window and level, no time_increment.
    const rows = await this.pageAll<Record<string, string>>(`${adAccountId}/insights`, {
      level,
      fields: `reach,frequency,${level === "account" ? "account_id" : `${level}_id`}`,
      time_range: JSON.stringify({ since, until }),
      limit: PAGE_ROWS,
    }, adAccountId, 50);
    return rows.map((row) => toWindowReach(level, row));
  }

  /**
   * Several exact windows in one query (`time_ranges`): Meta returns one result set per range, each de-duplicated within
   * its own range, and every row carries the range it belongs to in date_start / date_stop. A row for a range that was not
   * asked for is a fault of the read, not data.
   */
  async getWindowReachMulti(adAccountId: string, level: InsightRow["level"], windows: ReachWindow[]): Promise<WindowReachRow[]> {
    if (windows.length === 0) return [];
    const asked = new Set(windows.map((w) => `${w.since}|${w.until}`));
    const rows = await this.pageAll<Record<string, string>>(`${adAccountId}/insights`, {
      level,
      fields: `reach,frequency,${level === "account" ? "account_id" : `${level}_id`},date_start,date_stop`,
      time_ranges: JSON.stringify(windows.map((w) => ({ since: w.since, until: w.until }))),
      limit: PAGE_ROWS,
    }, adAccountId, 50);
    return rows.map((row) => {
      if (!asked.has(`${row.date_start}|${row.date_stop}`)) throw new MetaApiError("invalid", "Meta returned a reach row for a date range that was not asked for");
      return { ...toWindowReach(level, row), since: row.date_start, until: row.date_stop };
    });
  }

  /** Every page of a listing. Running out of pages, or seeing a cursor twice, is a fault: the result would be partial. */
  private async pageAll<T>(path: string, params: Record<string, string | number | undefined>, account: string, maxPages: number): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const r = await this.client.get<Paged<T>>(path, { ...params, after }, { account });
      rows.push(...r.data);
      const more = nextAfter(r.paging); // a next page without a cursor is a fault, never the end
      if (more === null) return rows;
      if (seen.has(more)) throw new MetaApiError("transient", "Meta repeated a paging position; the result is incomplete");
      seen.add(more);
      after = more;
    }
    throw new MetaApiError("transient", `The result has more than ${maxPages} pages; it was not read to the end`);
  }

  private async collectAsync<T>(reportRunId: string, adAccountId: string, deadlineMs?: number): Promise<T[]> {
    // Poll gently: wait first (reports rarely finish within seconds), then back off to every 20 s.
    // 45 polls take about 13 minutes, inside the worker's 15-minute job lease. The ad account travels with every poll and
    // page: their URLs hold only the report id, and the calls must be counted and paced under the account's own lane.
    const POLLS = 45;
    for (let i = 0; i < POLLS; i++) {
      const wait = Math.min(20_000, 4_000 + i * 1_000);
      if (deadlineMs !== undefined && Date.now() + wait > deadlineMs) throw new ReportStillRunning();
      await this.sleep(wait);
      const s = await this.client.get<{ async_status: string; async_percent_completion: number }>(reportRunId, { fields: "async_status,async_percent_completion" }, { account: adAccountId });
      if (s.async_status === "Job Completed") break;
      if (s.async_status === "Job Failed" || s.async_status === "Job Skipped") throw new ReportFailed(s.async_status);
      if (i === POLLS - 1) throw new ReportStillRunning();
    }
    return this.pageAll<T>(`${reportRunId}/insights`, { limit: PAGE_ROWS }, adAccountId, 200);
  }

  async uploadVideo(adAccountId: string, input: VideoUploadInput): Promise<{ videoId: string }> {
    if (!input.fileUrl) throw new MetaApiError("invalid", "Graph upload requires a signed file_url readable by Meta");
    // Name carries the client reference so a timed-out upload can be reconciled with findByClientRef('video').
    const r = await this.client.post<{ id: string }>(`${adAccountId}/advideos`, { file_url: input.fileUrl, name: `${input.name} [${input.clientRef}]` });
    return { videoId: r.id };
  }

  async getVideoStatus(videoId: string) {
    const r = await this.client.get<{ status?: { video_status?: string; processing_phase?: { status?: string; errors?: unknown[] } } }>(videoId, { fields: "status" });
    const vs = r.status?.video_status;
    if (vs === "ready") return { status: "ready" as const };
    if (vs === "error") return { status: "error" as const, detail: JSON.stringify(r.status?.processing_phase?.errors ?? []) };
    return { status: "processing" as const };
  }

  async createCampaign(adAccountId: string, spec: CampaignSpec) {
    return this.client.post<{ id: string }>(`${adAccountId}/campaigns`, {
      name: `${spec.name} [${spec.clientRef}]`,
      objective: spec.objective,
      status: "PAUSED",
      buying_type: spec.buyingType ?? "AUCTION",
      special_ad_categories: spec.specialAdCategories,
      special_ad_category_country: spec.specialAdCategoryCountries?.length ? spec.specialAdCategoryCountries : undefined,
      daily_budget: spec.dailyBudgetMinor ? spec.dailyBudgetMinor.toString() : undefined,
      bid_strategy: spec.dailyBudgetMinor ? (spec.bidStrategy ?? "LOWEST_COST_WITHOUT_CAP") : undefined,
      // Required since 2025 for ABO campaigns: state explicitly that ad sets do not share budget.
      is_adset_budget_sharing_enabled: spec.dailyBudgetMinor ? undefined : false,
    });
  }

  async createAdSet(adAccountId: string, spec: AdSetSpec) {
    return this.client.post<{ id: string }>(`${adAccountId}/adsets`, {
      name: `${spec.name} [${spec.clientRef}]`,
      campaign_id: spec.campaignId,
      status: "PAUSED",
      daily_budget: spec.dailyBudgetMinor ? spec.dailyBudgetMinor.toString() : undefined,
      lifetime_budget: spec.lifetimeBudgetMinor ? spec.lifetimeBudgetMinor.toString() : undefined,
      billing_event: spec.billingEvent,
      optimization_goal: spec.optimizationGoal,
      promoted_object: spec.promotedObject,
      targeting: spec.targeting,
      start_time: spec.startTime,
      end_time: spec.endTime,
      bid_strategy: spec.dailyBudgetMinor || spec.lifetimeBudgetMinor ? "LOWEST_COST_WITHOUT_CAP" : undefined,
    });
  }

  async createCreative(adAccountId: string, spec: CreativeSpec) {
    const cta = { type: spec.ctaType, value: { link: spec.linkUrl } };
    let body: Record<string, unknown>;
    if (spec.sourceInstagramMediaId) {
      // an Instagram post as it is, from its own media id with the account it belongs to (UNVERIFIED body: see
      // docs/meta-capabilities.md). Never with a Facebook story, a video or an image: nothing is derived or uploaded
      if (spec.objectStoryId || spec.videoId || spec.imageHash) throw new MetaApiError("invalid", "An Instagram post is reused as it is: no Facebook post, video or image goes with it");
      if (!spec.instagramUserId) throw new MetaApiError("invalid", "An Instagram post needs the Instagram account it belongs to");
      requireMetaIds(spec.pageId, spec.instagramUserId, spec.sourceInstagramMediaId);
      body = { object_id: spec.pageId, instagram_user_id: spec.instagramUserId, source_instagram_media_id: spec.sourceInstagramMediaId, call_to_action: cta };
    } else if (spec.objectStoryId) {
      // reuse an existing post as-is: Meta keeps its id, copy and eligible engagement
      body = { object_story_id: spec.objectStoryId };
    } else if (spec.videoId) {
      body = {
        object_story_spec: {
          page_id: spec.pageId,
          instagram_user_id: spec.instagramUserId ?? undefined,
          video_data: {
            video_id: spec.videoId,
            image_hash: spec.imageHash ?? undefined,
            image_url: spec.imageHash ? undefined : (spec.thumbnailUrl ?? undefined),
            message: spec.primaryText,
            title: spec.headline,
            link_description: spec.description,
            call_to_action: cta,
          },
        },
      };
    } else if (spec.imageHash) {
      body = {
        object_story_spec: {
          page_id: spec.pageId,
          instagram_user_id: spec.instagramUserId ?? undefined,
          link_data: { image_hash: spec.imageHash, link: spec.linkUrl, message: spec.primaryText, name: spec.headline, description: spec.description || undefined, call_to_action: cta },
        },
      };
    } else throw new MetaApiError("invalid", "A creative needs a video, an image or an existing post");
    return this.client.post<{ id: string }>(`${adAccountId}/adcreatives`, { name: `${spec.name} [${spec.clientRef}]`, url_tags: spec.urlTags, ...body });
  }

  async uploadImage(adAccountId: string, input: { bytes: Buffer; name: string }) {
    const r = await this.client.post<{ images?: Record<string, { hash?: string; url?: string }> }>(`${adAccountId}/adimages`, { bytes: input.bytes.toString("base64"), name: input.name.slice(0, 100) });
    const first = Object.values(r.images ?? {})[0];
    if (!first?.hash) throw new MetaApiError("invalid", "Meta did not return an image hash");
    return { hash: first.hash, url: first.url ?? null };
  }

  async getCreative(adAccountId: string, creativeId: string): Promise<CreativeInfo> {
    const r = await this.client.get<Record<string, unknown>>(creativeId, { fields: CREATIVE_FIELDS, thumbnail_width: 480, thumbnail_height: 480 });
    return toCreativeInfo(adAccountId, r);
  }

  async createAd(adAccountId: string, spec: AdSpec) {
    return this.client.post<{ id: string }>(`${adAccountId}/ads`, {
      name: `${spec.name} [${spec.clientRef}]`,
      adset_id: spec.adsetId,
      creative: { creative_id: spec.creativeId },
      status: "PAUSED",
    });
  }

  async setStatus(_level: ObjectLevel, metaId: string, status: "ACTIVE" | "PAUSED") {
    await this.client.post(metaId, { status });
  }

  async setDailyBudget(_level: "campaign" | "adset", metaId: string, dailyBudgetMinor: bigint) {
    await this.client.post(metaId, { daily_budget: dailyBudgetMinor.toString() });
  }

  async setAdSetSchedule(adsetId: string, startTime: string | null, endTime: string | null) {
    const body: Record<string, string> = {};
    if (startTime) body.start_time = startTime;
    if (endTime) body.end_time = endTime;
    await this.client.post(adsetId, body);
  }

  // ----------------------------------------------------------------------------- creative library (read only)

  /** Paged list read that also asks Meta for the list's total (for "133/159" progress). If Meta refuses
   *  the summary on this edge, ask again without it and remember, so a missing total never stops an import. */
  private static noSummary = new Set<string>();
  private async getCounted(path: string, params: Record<string, string | number | undefined>): Promise<Paged<Record<string, unknown>>> {
    const edge = path.slice(path.lastIndexOf("/") + 1);
    if (!GraphAdapter.noSummary.has(edge)) {
      try {
        return await this.client.get<Paged<Record<string, unknown>>>(path, { ...params, summary: "total_count" });
      } catch (err) {
        if (!(err instanceof MetaApiError && err.errorClass === "invalid")) throw err;
        GraphAdapter.noSummary.add(edge);
      }
    }
    return this.client.get<Paged<Record<string, unknown>>>(path, params);
  }

  async listAdsHistory(adAccountId: string, cursor: string | null): Promise<HistoryPage<MetaObjectSnapshot>> {
    // The ads edge leaves out archived and deleted ads unless asked by status. Deleted ads are only
    // returned for a while after deletion; if Meta refuses the DELETED filter, ask again without it.
    const [mode, after] = decodeCursor(cursor, "all");
    const statuses = mode === "all" ? [...AD_HISTORY_STATUSES, "DELETED"] : AD_HISTORY_STATUSES;
    try {
      const r = await this.getCounted(`${adAccountId}/ads`, {
        // the ad set and campaign come in the same call, so archived parents get names and dates too
        fields: `${OBJECT_FIELDS.ad},adset{${OBJECT_FIELDS.adset}},campaign{${OBJECT_FIELDS.campaign}}`,
        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: statuses }]),
        limit: 200,
        after: after ?? undefined,
      });
      const next = nextAfter(r.paging);
      const parents = new Map<string, MetaObjectSnapshot>();
      for (const o of r.data) {
        const c = o.campaign as Record<string, unknown> | undefined;
        const s = o.adset as Record<string, unknown> | undefined;
        if (c?.id) parents.set(`c:${c.id}`, toSnapshot("campaign", adAccountId, c));
        if (s?.id) parents.set(`s:${s.id}`, toSnapshot("adset", adAccountId, s));
      }
      return { items: r.data.map((o) => toSnapshot("ad", adAccountId, o)), nextCursor: next ? encodeCursor(mode, next) : null, parents: [...parents.values()], total: totalOf(r) };
    } catch (err) {
      if (mode === "all" && !after && err instanceof MetaApiError && err.errorClass === "invalid" && !(err instanceof PagingFault)) {
        const page = await this.listAdsHistory(adAccountId, encodeCursor("nodeleted", null));
        return { ...page, note: "Meta did not return deleted ads for this account; archived, paused and completed ads are included." };
      }
      throw err;
    }
  }

  async listCreatives(adAccountId: string, cursor: string | null): Promise<HistoryPage<CreativeInfo>> {
    const r = await this.getCounted(`${adAccountId}/adcreatives`, {
      fields: CREATIVE_FIELDS,
      thumbnail_width: 480,
      thumbnail_height: 480,
      limit: 100,
      after: cursor ?? undefined,
    });
    return { items: r.data.map((c) => toCreativeInfo(adAccountId, c)), nextCursor: nextAfter(r.paging), total: totalOf(r) };
  }

  async listAdImages(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaImage>> {
    const r = await this.getCounted(`${adAccountId}/adimages`, {
      fields: "hash,name,url,width,height,original_width,original_height,created_time,status",
      limit: 200,
      after: cursor ?? undefined,
    });
    return {
      items: r.data.filter((i) => i.status !== "DELETED").map((i) => ({
        hash: String(i.hash),
        name: String(i.name ?? i.hash),
        url: (i.url as string | undefined) ?? null,
        width: num(i.width),
        height: num(i.height),
        originalWidth: num(i.original_width),
        originalHeight: num(i.original_height),
        createdTime: i.created_time ? new Date(String(i.created_time)) : null,
      })),
      nextCursor: nextAfter(r.paging),
      total: totalOf(r),
      read: r.data.length,
    };
  }

  async listAdVideos(adAccountId: string, cursor: string | null): Promise<HistoryPage<MediaVideo>> {
    const r = await this.getCounted(`${adAccountId}/advideos`, {
      fields: "id,title,picture,length,created_time",
      limit: 100,
      after: cursor ?? undefined,
    });
    return {
      items: r.data.map((v) => ({
        id: String(v.id),
        title: String(v.title ?? `Video ${v.id}`),
        thumbnailUrl: (v.picture as string | undefined) ?? null,
        durationMs: v.length !== undefined ? Math.round(Number(v.length) * 1000) : null,
        createdTime: v.created_time ? new Date(String(v.created_time)) : null,
      })),
      nextCursor: nextAfter(r.paging),
      total: totalOf(r),
      read: r.data.length,
    };
  }

  async listPagePosts(pageId: string, cursor: string | null): Promise<HistoryPage<PagePost>> {
    // Page posts are read with the Page's own token, fetched here and kept in memory for this call only.
    const tok = await this.client.get<{ access_token?: string }>(pageId, { fields: "access_token" });
    if (!tok.access_token) throw new MetaApiError("permission", "No Page access: the connected Meta user needs a role on this Page with pages_read_engagement");
    const pageClient = new GraphClient({ accessToken: tok.access_token, appSecret: env().META_APP_SECRET, hooks: this.hooks, fetchImpl: this.fetchImpl });
    // promotable_posts with include_inline=true also returns posts created inside ads (dark posts)
    const r = await pageClient.get<Paged<Record<string, unknown>>>(`${pageId}/promotable_posts`, {
      fields: POST_FIELDS,
      include_inline: "true",
      limit: 50,
      after: cursor ?? undefined,
    });
    return { items: r.data.map((p) => toPagePost(p, pageId)), nextCursor: nextAfter(r.paging) };
  }

  async getPost(pageId: string, postId: string): Promise<PagePost | PostGone> {
    // only Meta's refusal of the Page (no role on it, or the Page is gone for this user) makes the post inaccessible; a throttle,
    // an outage or an expired token stays the error it is, so the caller defers or reports it instead of calling the post gone.
    // Meta's own words go in `detail` (bounded; GraphClient messages never carry a token), never in an owner-facing reason
    let tok: { access_token?: string };
    try {
      tok = await this.client.get<{ access_token?: string }>(pageId, { fields: "access_token" });
    } catch (err) {
      if (err instanceof MetaApiError && (err.errorClass === "permission" || err.errorClass === "not_found")) {
        return { missing: "inaccessible", detail: `No Page access: the connected Meta user needs a role on this Page (Meta: ${err.message.slice(0, 200)})` };
      }
      throw err;
    }
    if (!tok.access_token) return { missing: "inaccessible", detail: "No Page access: the connected Meta user needs a role on this Page" };
    const pageClient = new GraphClient({ accessToken: tok.access_token, appSecret: env().META_APP_SECRET, hooks: this.hooks, fetchImpl: this.fetchImpl });
    try {
      return toPagePost(await pageClient.get<Record<string, unknown>>(postId, { fields: POST_FIELDS }), pageId);
    } catch (err) {
      if (err instanceof MetaApiError && err.errorClass === "not_found") return { missing: "deleted", detail: "Meta no longer returns this post (deleted, or removed by Meta)" };
      if (err instanceof MetaApiError && err.errorClass === "permission") return { missing: "inaccessible", detail: err.message };
      throw err;
    }
  }

  // ----------------------------------------------------------------------------- organic inventory (read only)

  /** A client holding the Page's own token, fetched here and kept in memory for this call only. */
  /** Page clients of this adapter: one adapter serves one job, so a Page's token is asked for once per job, held in memory only. */
  private pageClients = new Map<string, Promise<GraphClient>>();
  private pageClient(pageId: string): Promise<GraphClient> {
    let pc = this.pageClients.get(pageId);
    if (!pc) {
      pc = (async () => {
        const tok = await this.client.get<{ access_token?: string }>(pageId, { fields: "access_token" });
        if (!tok.access_token) throw new MetaApiError("permission", "No Page access: the connected Meta user needs a role on this Page with pages_read_engagement");
        return new GraphClient({ accessToken: tok.access_token, appSecret: env().META_APP_SECRET, hooks: this.hooks, fetchImpl: this.fetchImpl });
      })();
      this.pageClients.set(pageId, pc);
      pc.catch(() => this.pageClients.delete(pageId)); // a failed token read is never kept
    }
    return pc;
  }

  async listPublishedPosts(pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>> {
    requireMetaIds(pageId);
    const pc = await this.pageClient(pageId);
    const r = await pc.get<Paged<Record<string, unknown>>>(`${pageId}/published_posts`, { fields: PUBLISHED_POST_FIELDS, limit: 50, after: cursor ?? undefined });
    // the end of the listing is never inferred: a next page without a cursor is a fault, not the last page
    return { items: r.data.map((p) => toPublishedPost(p, pageId)), nextCursor: nextAfter(r.paging), read: r.data.length };
  }

  async listInstagramMedia(igUserId: string, pageId: string, cursor: string | null): Promise<HistoryPage<OrganicPost>> {
    requireMetaIds(igUserId, pageId);
    const pc = await this.pageClient(pageId);
    const r = await pc.get<Paged<Record<string, unknown>>>(`${igUserId}/media`, { fields: IG_MEDIA_FIELDS, limit: 50, after: cursor ?? undefined });
    // the end of the listing is never inferred: a next page without a cursor is a fault, not the last page
    return { items: r.data.map((m) => toIgMedia(m, igUserId)), nextCursor: nextAfter(r.paging), read: r.data.length };
  }

  async getInstagramMedia(igUserId: string, pageId: string, mediaId: string): Promise<OrganicPost | PostGone> {
    requireMetaIds(igUserId, pageId, mediaId);
    const pc = await this.pageClient(pageId);
    try {
      // the single read also asks for the media's owner as Meta reports it (UNVERIFIED that Meta returns it here)
      const m = await pc.get<Record<string, unknown>>(mediaId, { fields: IG_MEDIA_SINGLE_FIELDS });
      const owner = (m.owner as { id?: unknown } | undefined)?.id;
      return { ...toIgMedia(m, igUserId), metaOwnerId: typeof owner === "string" && owner !== "" ? owner.slice(0, 64) : typeof owner === "number" ? String(owner) : null };
    } catch (err) {
      // a missing permission stays an error (it is stored as the source's state, never as a gone post)
      if (err instanceof MetaApiError && err.errorClass === "not_found") return { missing: "deleted", detail: "Meta no longer returns this media (deleted, or removed by Meta)" };
      throw err;
    }
  }

  async getOrganicNumbers(platform: OrganicPlatform, ownerId: string, pageId: string, sourceId: string, format: OrganicFormat): Promise<OrganicNumbers> {
    requireMetaIds(ownerId, pageId, sourceId);
    const map = platform === "facebook" ? FB_POST_METRICS : IG_MEDIA_METRICS;
    // views exist only for videos; asking for a metric a media type lacks fails the whole call
    const wanted = askedFigures(platform, format);
    const pc = await this.pageClient(pageId);
    const r = await pc.get<{ data?: Array<{ name?: string; values?: Array<{ value?: unknown }>; total_value?: { value?: unknown } }> }>(`${sourceId}/insights`, {
      metric: wanted.map((k) => map[k]).join(","),
    });
    const byName = new Map((r.data ?? []).map((d) => [String(d.name), metricValue(d.values?.[0]?.value ?? d.total_value?.value)]));
    const out: OrganicNumbers = { sourceId, reach: null, views: null, engagements: null, saves: null, shares: null, clicks: null, unavailable: [] };
    for (const k of ORGANIC_FIGURES) {
      const v = wanted.includes(k) ? (byName.get(map[k]!) ?? null) : null;
      if (v === null) out.unavailable.push(k);
      else out[k] = v;
    }
    return out;
  }

  async listCustomAudiences(adAccountId: string, cursor: string | null): Promise<Page<CustomAudienceInfo>> {
    const r = await this.client.get<Paged<Record<string, unknown>>>(`${adAccountId}/customaudiences`, { fields: AUDIENCE_FIELDS, limit: 100, after: cursor ?? undefined });
    return { items: r.data.map(toAudience), nextCursor: nextAfter(r.paging) };
  }

  async getCustomAudience(audienceId: string): Promise<CustomAudienceInfo> {
    return toAudience(await this.client.get<Record<string, unknown>>(audienceId, { fields: AUDIENCE_FIELDS }));
  }

  async searchInterests(adAccountId: string, q: string): Promise<InterestResult[]> {
    const r = await this.client.get<{ data: Array<{ id: string; name: string; path?: string[]; audience_size_lower_bound?: number }> }>("search", { type: "adinterest", q: q.slice(0, 100), limit: 25 });
    return r.data.map((i) => ({ id: String(i.id), name: i.name, path: i.path ?? [], audienceSize: i.audience_size_lower_bound ?? null }));
  }

  async validateInterests(adAccountId: string, ids: string[]) {
    if (!ids.length) return [];
    const r = await this.client.get<{ data: Array<{ id: string; name: string; valid: boolean; audience_size?: number }> }>("search", { type: "adinterestvalid", interest_fbid_list: JSON.stringify(ids) });
    return r.data.map((i) => ({ id: String(i.id), name: i.name, valid: !!i.valid, audienceSize: i.audience_size ?? null }));
  }

  async createLookalike(adAccountId: string, spec: LookalikeSpec) {
    // from v27.0 lookalike_spec takes no country; the ad set's own location targeting applies
    const lookalike = { ratio: spec.ratio, ...(spec.startingRatio !== undefined ? { starting_ratio: spec.startingRatio } : {}) };
    return this.client.post<{ id: string }>(`${adAccountId}/customaudiences`, { name: `${spec.name} [${spec.clientRef}]`, subtype: "LOOKALIKE", origin_audience_id: spec.originAudienceId, lookalike_spec: JSON.stringify(lookalike) });
  }

  async createWebsiteAudience(adAccountId: string, spec: WebsiteAudienceSpec) {
    const rule = {
      inclusions: {
        operator: "or",
        rules: [{
          event_sources: [{ id: spec.pixelId, type: "pixel" }],
          retention_seconds: spec.retentionDays * 86_400,
          ...(spec.event ? { filter: { operator: "and", filters: [{ field: "event", operator: "eq", value: spec.event }] } } : {}),
        }],
      },
    };
    return this.client.post<{ id: string }>(`${adAccountId}/customaudiences`, { name: `${spec.name} [${spec.clientRef}]`, rule: JSON.stringify(rule), retention_days: spec.retentionDays, prefill: "true" });
  }

  async findAudienceByClientRef(adAccountId: string, clientRef: string): Promise<string | null> {
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await this.client.get<Paged<{ id: string; name?: string }>>(`${adAccountId}/customaudiences`, { fields: "id,name", limit: 200, after });
      const hit = r.data.find((o) => (o.name ?? "").includes(clientRef));
      if (hit) return hit.id;
      const more = nextAfter(r.paging); // a next page without a cursor is a fault, never the end
      if (more === null) return null;
      after = more;
    }
    return null;
  }

  async getTargetingSentence(adsetId: string): Promise<string[]> {
    const r = await this.client.get<{ data?: Array<{ content?: string; children?: string[] }> }>(`${adsetId}/targetingsentencelines`, {});
    return (r.data ?? []).map((l) => [l.content, ...(l.children ?? [])].filter(Boolean).join(" ")).filter(Boolean);
  }

  async deliveryEstimate(adAccountId: string, targeting: Record<string, unknown>, optimizationGoal: string, promotedObject: Record<string, string> | null): Promise<DeliveryEstimate | null> {
    const r = await this.client.get<{ data?: Array<{ estimate_ready?: boolean; estimate_mau?: number; estimate_dau?: number; estimate_mau_lower_bound?: number; estimate_mau_upper_bound?: number }> }>(`${adAccountId}/delivery_estimate`, {
      targeting_spec: JSON.stringify(targeting), optimization_goal: optimizationGoal, ...(promotedObject ? { promoted_object: JSON.stringify(promotedObject) } : {}),
    });
    const e = r.data?.[0];
    if (!e) return null;
    const n = (x: number | undefined) => (x === undefined || x < 0 ? null : x);
    return { ready: !!e.estimate_ready, mau: n(e.estimate_mau), dau: n(e.estimate_dau), lower: n(e.estimate_mau_lower_bound), upper: n(e.estimate_mau_upper_bound) };
  }

  async mediaSource(adAccountId: string, kind: "video" | "image", key: string): Promise<MediaSource | null> {
    if (kind === "video") {
      const v = await this.client.get<{ source?: string; length?: number; format?: Array<{ width?: number; height?: number }> }>(key, { fields: "source,length" }).catch((err) => {
        if (err instanceof MetaApiError && err.errorClass === "not_found") return null;
        throw err;
      });
      if (!v?.source) return null;
      return { url: v.source, quality: "rendition", mime: "video/mp4", durationMs: v.length !== undefined ? Math.round(v.length * 1000) : null };
    }
    const r = await this.client.get<Paged<{ hash: string; url?: string; width?: number; height?: number; original_width?: number; original_height?: number }>>(`${adAccountId}/adimages`, {
      fields: "hash,url,width,height,original_width,original_height",
      hashes: JSON.stringify([key]),
    });
    const img = r.data[0];
    if (!img?.url) return null;
    const original = !!img.original_width && img.width === img.original_width && img.height === img.original_height;
    return { url: img.url, quality: original ? "original" : "rendition", mime: "image/jpeg", width: img.width ?? null, height: img.height ?? null };
  }

  // ----------------------------------------------------------------------------- account activity log (read only)

  async listAccountActivity(adAccountId: string, cursor: string | null): Promise<Page<AccountActivity>> {
    if (!/^act_\d+$/.test(adAccountId)) throw new MetaApiError("invalid", "Refused an ad account id that is not act_ followed by a numeric Graph id");
    // the default window only: no time range and no limit are sent (Meta documents none for this edge)
    const r = await this.client.get<Paged<Record<string, unknown>>>(activityPath(adAccountId, cursor));
    // the end of the listing is never inferred: a next page without a cursor is a fault, not the last page
    return { items: (r.data ?? []).map(toActivity), nextCursor: nextAfter(r.paging) };
  }

  async getPreview(creativeId: string, adFormat: string) {
    const r = await this.client.get<{ data: Array<{ body: string }> }>(`${creativeId}/previews`, { ad_format: adFormat });
    return r.data[0] ? { html: r.data[0].body } : null;
  }
}

/**
 * The account activity log's fields, and nothing else (names SEEN in Meta's Node.js Business SDK, AdActivity). Who made an
 * edit (actor_id, actor_name) is never asked for; neither are object_name and application_name (untrusted names the
 * design does not need).
 */
export const ACTIVITY_FIELDS = ["event_time", "event_type", "object_id", "object_type", "application_id", "extra_data"] as const;

/**
 * `act_x/activities` with the field list, and `after` only when a cursor is given (an UNVERIFIED parameter: Meta's docs say
 * the edge has none). No since, until or limit.
 */
export function activityPath(adAccountId: string, cursor: string | null): string {
  return `${adAccountId}/activities?fields=${ACTIVITY_FIELDS.join(",")}${cursor !== null ? `&after=${encodeURIComponent(cursor)}` : ""}`;
}

/** Text Meta sent as a string or a number, bounded; null for anything else. */
const boundedText = (v: unknown, max: number): string | null =>
  typeof v === "string" && v !== "" ? v.slice(0, max) : typeof v === "number" && Number.isFinite(v) ? String(v).slice(0, max) : null;

function toActivity(a: Record<string, unknown>): AccountActivity {
  const t = when(a.event_time);
  const extra = typeof a.extra_data === "string" ? a.extra_data : a.extra_data !== undefined && a.extra_data !== null ? JSON.stringify(a.extra_data) : null;
  return {
    // an unparseable time is kept as Meta's own bounded text: the store dates it at the read, never drops it
    eventTime: t ? t.toISOString() : String(a.event_time ?? "").slice(0, 40),
    eventType: String(a.event_type ?? "").slice(0, 80),
    objectId: boundedText(a.object_id, 64),
    objectType: boundedText(a.object_type, 40),
    applicationId: boundedText(a.application_id, 64),
    extraData: extra === null ? null : extra.slice(0, 2000),
  };
}

type AdAcct = { id: string; name: string; currency: string; timezone_name: string; account_status: number; disable_reason?: number; business?: { id: string }; user_tasks?: string[] };

function adAccount(a: AdAcct, businessId: string | null, rel: DiscoveredAsset["relationship"]): DiscoveredAsset {
  return {
    kind: "ad_account",
    metaId: a.id,
    name: a.name,
    businessMetaId: businessId,
    relationship: rel,
    currency: a.currency,
    timezoneName: a.timezone_name,
    accountStatus: a.account_status,
    disableReason: a.disable_reason ?? null,
    tasks: a.user_tasks ?? [],
    canAdvertise: (a.user_tasks ?? []).includes("ADVERTISE") || (a.user_tasks ?? []).includes("MANAGE"),
  };
}

function page<T>(r: Paged<T>, map: (t: T) => DiscoveredAsset): Page<DiscoveredAsset> {
  return { items: r.data.map(map), nextCursor: nextAfter(r.paging) };
}

function encodeCursor(edge: string, after: string | null) {
  return `${edge}|${after ?? ""}`;
}
function decodeCursor(cursor: string | null, first: string): [string, string | null] {
  if (!cursor) return [first, null];
  const [edge, after] = cursor.split("|");
  return [edge, after || null];
}

function toSnapshot(level: ObjectLevel, accountId: string, o: Record<string, unknown>): MetaObjectSnapshot {
  const t = (o.targeting ?? {}) as Record<string, unknown>;
  const promoted = (o.promoted_object ?? {}) as Record<string, string>;
  return {
    level,
    metaId: String(o.id),
    accountMetaId: accountId,
    parentMetaId: (o.campaign_id as string | undefined) && level === "adset" ? String(o.campaign_id) : level === "ad" ? String(o.adset_id ?? "") || null : null,
    campaignMetaId: level === "campaign" ? String(o.id) : ((o.campaign_id as string | undefined) ?? null),
    name: String(o.name ?? ""),
    objective: (o.objective as string | undefined) ?? null,
    status: (o.status as string | undefined) ?? null,
    effectiveStatus: (o.effective_status as string | undefined) ?? null,
    dailyBudgetMinor: toBig(o.daily_budget ?? null),
    lifetimeBudgetMinor: toBig(o.lifetime_budget ?? null),
    budgetRemainingMinor: toBig(o.budget_remaining ?? null),
    spendCapMinor: toBig(o.spend_cap ?? null),
    bidStrategy: (o.bid_strategy as string | undefined) ?? null,
    optimizationGoal: (o.optimization_goal as string | undefined) ?? null,
    conversionEvent: promoted.custom_event_type ?? null,
    specialAdCategories: (o.special_ad_categories as string[] | undefined) ?? [],
    placements: { publisher_platforms: t.publisher_platforms, facebook_positions: t.facebook_positions, instagram_positions: t.instagram_positions },
    ...(level === "adset" ? { targeting: o.targeting ? t : null } : {}),
    startTime: o.start_time ? new Date(String(o.start_time)) : null,
    endTime: o.end_time || o.stop_time ? new Date(String(o.end_time ?? o.stop_time)) : null,
    reviewFeedback: (o.ad_review_feedback as Record<string, unknown> | undefined) ?? null,
    issuesInfo: (o.issues_info as unknown[] | undefined) ?? null,
    updatedTime: o.updated_time ? new Date(String(o.updated_time)) : null,
    ...(level === "ad"
      ? { creativeMetaId: ((o.creative as { id?: string } | undefined)?.id ?? null), createdTime: o.created_time ? new Date(String(o.created_time)) : null }
      : {}),
  };
}

const AD_HISTORY_STATUSES = ["ACTIVE", "PAUSED", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "ARCHIVED", "IN_PROCESS", "WITH_ISSUES"];

const POST_FIELDS = "id,message,created_time,full_picture,permalink_url,is_published,is_hidden,is_eligible_for_promotion,promotable_id,call_to_action,attachments{media_type,target{id}}";
const AUDIENCE_FIELDS = "id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status,lookalike_spec,retention_days,rule,customer_file_source,data_source";

// Organic inventory. Field names are from Meta's SDK field lists (attachments is the field expansion listPagePosts
// already uses); the insights metric names and the shape of boost_eligibility_info are NOT verified against v27.0
// (docs/meta-capabilities.md §9).
export const PUBLISHED_POST_FIELDS = "id,message,created_time,updated_time,permalink_url,full_picture,is_published,is_eligible_for_promotion,call_to_action,from,attachments{media_type,target{id}}";
export const IG_MEDIA_FIELDS = "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,username,children{id,media_type},boost_eligibility_info";
/** The single Instagram media read (10 PM): the listing fields and the media's owner as Meta reports it. */
export const IG_MEDIA_SINGLE_FIELDS = `${IG_MEDIA_FIELDS},owner{id}`;
export { FB_POST_METRICS, IG_MEDIA_METRICS };
/** Meta's object ids are digits, and a Page post id is "<page id>_<post id>". Anything else never reaches a Graph path. */
const META_ID = /^\d+(_\d+)?$/;
function requireMetaIds(...ids: string[]) {
  if (!ids.every((id) => typeof id === "string" && META_ID.test(id))) throw new MetaApiError("invalid", "Refused a Meta id that is not a numeric Graph id");
}

/** A whole count, or the sum of a breakdown (reactions by type); null when Meta gave nothing usable. */
export function metricValue(v: unknown): bigint | null {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    // an empty breakdown is a real zero (no reactions of any type)
    const parts = Object.values(v as Record<string, unknown>).map(metricValue);
    return parts.every((x) => x !== null) ? parts.reduce((a, b) => a! + b!, 0n) : null;
  }
  return null;
}

/** Media addresses Meta returns carry no token; refuse one that does rather than pass it on. */
const safeUrl = (u: unknown): string | null => (typeof u === "string" && u && !/access_token|appsecret_proof/i.test(u) ? u : null);
/** Meta's time, or null when there is none or it does not parse (one bad item never fails its whole page with an Invalid Date). */
const when = (t: unknown): Date | null => {
  if (t === undefined || t === null || t === "") return null;
  const d = new Date(typeof t === "number" ? t * 1000 : String(t));
  return Number.isNaN(d.getTime()) ? null : d;
};

function igFormat(t: unknown): OrganicFormat {
  return t === "VIDEO" ? "video" : t === "IMAGE" ? "image" : t === "CAROUSEL_ALBUM" ? "carousel" : "other";
}

function toPublishedPost(p: Record<string, unknown>, pageId: string): OrganicPost {
  const att = ((p.attachments as { data?: Array<{ media_type?: string; target?: { id?: string } }> } | undefined)?.data ?? [])[0];
  const format: OrganicFormat = attachmentFormat(att?.media_type);
  const cta = p.call_to_action as { type?: string; value?: { link?: string } } | undefined;
  const from = p.from as { id?: string; name?: string } | undefined;
  return {
    platform: "facebook", sourceId: String(p.id), ownerId: pageId, ownerName: from?.id === undefined || from.id === pageId ? (from?.name ?? null) : null,
    format, productType: null, caption: (p.message as string | undefined) ?? null, permalink: safeUrl(p.permalink_url), thumbnailUrl: safeUrl(p.full_picture),
    mediaRef: format === "video" || format === "image" ? (att?.target?.id ?? null) : null, children: [],
    publishedAt: when(p.created_time), updatedAt: when(p.updated_time), isPublished: (p.is_published as boolean | undefined) ?? null,
    ctaType: cta?.type ?? null, ctaLink: cta?.value?.link ?? null,
    eligibleForPromotion: (p.is_eligible_for_promotion as boolean | undefined) ?? null, ineligibleReason: null,
  };
}

function toIgMedia(m: Record<string, unknown>, igUserId: string): OrganicPost {
  const format = igFormat(m.media_type);
  const boost = m.boost_eligibility_info as { eligible_to_boost?: boolean; boost_ineligible_reason?: string } | undefined;
  const children = ((m.children as { data?: Array<{ id?: string; media_type?: string }> } | undefined)?.data ?? [])
    .filter((c) => c.id).map((c) => ({ id: String(c.id), format: (c.media_type === "VIDEO" ? "video" : "image") as "image" | "video" }));
  return {
    platform: "instagram", sourceId: String(m.id), ownerId: igUserId, ownerName: (m.username as string | undefined) ?? null,
    format, productType: (m.media_product_type as string | undefined) ?? null, caption: (m.caption as string | undefined) ?? null,
    permalink: safeUrl(m.permalink), thumbnailUrl: safeUrl(format === "video" ? m.thumbnail_url : (m.media_url ?? m.thumbnail_url)), mediaRef: null, children,
    publishedAt: when(m.timestamp), updatedAt: null, isPublished: true, ctaType: null, ctaLink: null,
    eligibleForPromotion: typeof boost?.eligible_to_boost === "boolean" ? boost.eligible_to_boost : null, ineligibleReason: boost?.boost_ineligible_reason ?? null,
  };
}

function toPagePost(p: Record<string, unknown>, pageId: string): PagePost {
  const att = ((p.attachments as { data?: Array<{ media_type?: string; target?: { id?: string } }> } | undefined)?.data ?? [])[0];
  const { mediaType, videoId } = postMedia(attachmentFormat(att?.media_type), att?.target?.id ?? null);
  const cta = p.call_to_action as { type?: string; value?: { link?: string } } | undefined;
  const created = p.created_time;
  return {
    id: String(p.id),
    pageMetaId: pageId,
    message: (p.message as string | undefined) ?? null,
    createdTime: when(created),
    pictureUrl: (p.full_picture as string | undefined) ?? null,
    mediaType,
    videoId,
    permalink: (p.permalink_url as string | undefined) ?? null,
    isPublished: (p.is_published as boolean | undefined) ?? null,
    isHidden: (p.is_hidden as boolean | undefined) ?? null,
    eligibleForPromotion: (p.is_eligible_for_promotion as boolean | undefined) ?? null,
    promotableId: (p.promotable_id as string | undefined) ?? null,
    ctaType: cta?.type ?? null,
    ctaLink: cta?.value?.link ?? null,
  };
}

function toAudience(a: Record<string, unknown>): CustomAudienceInfo {
  const st = (x: unknown) => (x && typeof x === "object" ? (x as { code?: number; description?: string }) : null);
  const n = (x: unknown) => (typeof x === "number" && x >= 0 ? x : null);
  const lal = (a.lookalike_spec ?? null) as { origin?: Array<{ id?: string }>; ratio?: number } | null;
  let rule: { inclusions?: { rules?: Array<{ event_sources?: Array<{ id?: string }>; filter?: { filters?: Array<{ field?: string; value?: string }> } }> } } | null = null;
  try { rule = typeof a.rule === "string" ? JSON.parse(a.rule) : ((a.rule as typeof rule) ?? null); } catch { rule = null; }
  const r0 = rule?.inclusions?.rules?.[0];
  return {
    id: String(a.id), name: String(a.name ?? a.id), subtype: String(a.subtype ?? "CUSTOM"),
    approxLower: n(a.approximate_count_lower_bound), approxUpper: n(a.approximate_count_upper_bound),
    deliveryStatus: st(a.delivery_status)?.code ?? null, operationStatus: st(a.operation_status)?.code ?? null, operationDetail: st(a.operation_status)?.description ?? null,
    originAudienceId: lal?.origin?.[0]?.id ?? null, ratio: lal?.ratio ?? null, retentionDays: n(a.retention_days),
    pixelId: r0?.event_sources?.[0]?.id ?? null, customerFile: !!a.customer_file_source || String(a.subtype) === "CUSTOM" && !r0,
    ruleEvent: r0?.filter?.filters?.find((f) => f.field === "event")?.value ?? null,
  };
}

const CREATIVE_FIELDS = [
  "id", "name", "status", "object_type", "body", "title", "call_to_action_type", "link_url", "image_hash", "video_id", "thumbnail_url",
  "object_story_id", "effective_object_story_id", "source_instagram_media_id", "instagram_user_id",
  "object_story_spec{link_data{message,name,description,link,image_hash,call_to_action,child_attachments{image_hash,video_id,link,name}},video_data{video_id,image_hash,message,title,call_to_action}}",
  "asset_feed_spec{images{hash},videos{video_id},bodies{text},titles{text},link_urls{website_url},call_to_action_types}",
].join(",");

const num = (v: unknown) => (v === undefined || v === null ? null : Number(v));

/** Read a creative's copy and media, whichever of Meta's creative shapes it uses. */
export function toCreativeInfo(accountId: string, c: Record<string, unknown>): CreativeInfo {
  const spec = (c.object_story_spec ?? {}) as { link_data?: Record<string, unknown>; video_data?: Record<string, unknown> };
  const link = spec.link_data ?? {};
  const video = spec.video_data ?? {};
  const feed = (c.asset_feed_spec ?? null) as { images?: Array<{ hash?: string }>; videos?: Array<{ video_id?: string }>; bodies?: Array<{ text?: string }>; titles?: Array<{ text?: string }>; link_urls?: Array<{ website_url?: string }>; call_to_action_types?: string[] } | null;
  const cards = (link.child_attachments as Array<{ image_hash?: string; video_id?: string }> | undefined) ?? [];
  const media: MediaKey[] = [];
  const add = (kind: "video" | "image", key: unknown) => {
    if (typeof key === "string" && key && !media.some((m) => m.kind === kind && m.key === key)) media.push({ kind, key });
  };
  for (const card of cards) card.video_id ? add("video", card.video_id) : add("image", card.image_hash);
  for (const v of feed?.videos ?? []) add("video", v.video_id);
  for (const i of feed?.images ?? []) add("image", i.hash);
  const videoId = (video.video_id as string | undefined) ?? (c.video_id as string | undefined) ?? null;
  const imageHash = (link.image_hash as string | undefined) ?? (c.image_hash as string | undefined) ?? null;
  if (!media.length) {
    if (videoId) add("video", videoId);
    else if (imageHash) add("image", imageHash);
  }
  const cta = ((video.call_to_action ?? link.call_to_action) as { type?: string } | undefined)?.type ?? (c.call_to_action_type as string | undefined) ?? feed?.call_to_action_types?.[0] ?? null;
  const ctaLink = ((video.call_to_action ?? link.call_to_action) as { value?: { link?: string } } | undefined)?.value?.link;
  return {
    metaId: String(c.id),
    accountMetaId: accountId,
    name: String(c.name ?? ""),
    status: (c.status as string | undefined) ?? null,
    objectType: (c.object_type as string | undefined) ?? null,
    primaryText: (video.message ?? link.message ?? c.body ?? feed?.bodies?.[0]?.text ?? null) as string | null,
    headline: (video.title ?? link.name ?? c.title ?? feed?.titles?.[0]?.text ?? null) as string | null,
    description: (link.description as string | undefined) ?? null,
    ctaType: cta,
    linkUrl: (ctaLink ?? link.link ?? c.link_url ?? feed?.link_urls?.[0]?.website_url ?? null) as string | null,
    objectStoryId: (c.object_story_id as string | undefined) ?? null,
    effectiveObjectStoryId: (c.effective_object_story_id as string | undefined) ?? null,
    sourceInstagramMediaId: (c.source_instagram_media_id as string | undefined) ?? null,
    videoId,
    imageHash,
    coverHash: (video.image_hash as string | undefined) ?? null,
    thumbnailUrl: (c.thumbnail_url as string | undefined) ?? null,
    media,
    isMultiAsset: media.length > 1,
  };
}

function actionCount(list: unknown, type?: string): bigint | null {
  if (!Array.isArray(list)) return null;
  const hit = type ? list.find((a) => a.action_type === type) : list[0];
  return hit ? BigInt(Math.round(Number(hit.value))) : 0n;
}

function toWindowReach(level: InsightRow["level"], row: Record<string, string>): WindowReach {
  const id = level === "account" ? `act_${row.account_id}` : row[`${level}_id`];
  return { objectMetaId: id, reach: toBig(row.reach ?? null), frequencyMilli: row.frequency ? BigInt(Math.round(Number(row.frequency) * 1000)) : null };
}

function toInsight(level: InsightRow["level"], r: Record<string, unknown>): InsightRow {
  const currency = String(r.account_currency ?? "");
  const actions: Record<string, number> = {};
  for (const a of (r.actions as Array<{ action_type: string; value: string }> | undefined) ?? []) actions[a.action_type] = Number(a.value);
  const values: Record<string, string> = {};
  for (const a of (r.action_values as Array<{ action_type: string; value: string }> | undefined) ?? []) {
    const m = currency ? parseDecimalToMinor(a.value, currency) : null;
    if (m !== null) values[a.action_type] = m.toString();
  }
  const unavailable: string[] = [];
  const pick = (k: string) => {
    if (r[k] === undefined) unavailable.push(k);
    return r[k];
  };
  const id = level === "account" ? `act_${r.account_id}` : String(r[`${level}_id`]);
  return {
    level,
    objectMetaId: id,
    date: String(r.date_start),
    currency,
    spendMinor: currency ? parseDecimalToMinor(pick("spend") as string, currency) : null,
    impressions: toBig(pick("impressions") ?? null),
    reach: toBig(pick("reach") ?? null),
    outboundClicks: actionCount(pick("outbound_clicks"), "outbound_click"),
    linkClicks: toBig(pick("inline_link_clicks") ?? null),
    clicks: toBig(r.clicks ?? null),
    landingPageViews: actions.landing_page_view !== undefined ? BigInt(actions.landing_page_view) : null,
    video3sPlays: actions.video_view !== undefined ? BigInt(actions.video_view) : null,
    videoThruplays: actionCount(r.video_thruplay_watched_actions, "video_view"),
    videoP25: actionCount(r.video_p25_watched_actions, "video_view"),
    videoP50: actionCount(r.video_p50_watched_actions, "video_view"),
    videoP75: actionCount(r.video_p75_watched_actions, "video_view"),
    videoP95: actionCount(r.video_p95_watched_actions, "video_view"),
    videoP100: actionCount(r.video_p100_watched_actions, "video_view"),
    actions,
    actionValuesMinor: values,
    unavailable,
  };
}
