import { env } from "@/lib/env";
import { parseDecimalToMinor, toBig } from "@/lib/money";
import { MetaApiError } from "./errors";
import { GraphClient, type GraphClientHooks } from "./graph-client";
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

type Paged<T> = { data: T[]; paging?: { cursors?: { after?: string }; next?: string } };

const OBJECT_FIELDS: Record<ObjectLevel, string> = {
  campaign:
    "id,name,objective,status,effective_status,daily_budget,lifetime_budget,budget_remaining,spend_cap,bid_strategy,special_ad_categories,start_time,stop_time,updated_time,issues_info",
  adset:
    "id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,budget_remaining,bid_strategy,optimization_goal,promoted_object,targeting{publisher_platforms,facebook_positions,instagram_positions,geo_locations},start_time,end_time,updated_time,issues_info",
  ad: "id,name,adset_id,campaign_id,status,effective_status,creative{id},ad_review_feedback,issues_info,updated_time",
  creative: "id,name,status,object_story_spec,effective_object_story_id,thumbnail_url",
};

const INSIGHT_FIELDS = [
  "spend",
  "impressions",
  "reach",
  "outbound_clicks",
  "inline_link_clicks",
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

/**
 * Real Marketing API adapter. Every write sets status PAUSED at creation; activation is a separate,
 * authorised call made only by the execution service.
 */
export class GraphAdapter implements MetaAdapter {
  readonly kind = "graph" as const;
  private client: GraphClient;
  constructor(
    private readonly accessToken: string,
    hooks?: GraphClientHooks,
    fetchImpl?: typeof fetch,
  ) {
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
        const next = r.paging?.next && r.paging.cursors?.after ? encodeCursor(edge, r.paging.cursors.after) : edge === "owned_ad_accounts" ? encodeCursor("client_ad_accounts", null) : null;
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
        const next = r.paging?.next && r.paging.cursors?.after ? encodeCursor(edge, r.paging.cursors.after) : edge === "owned_pages" ? encodeCursor("client_pages", null) : null;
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
      if (!r.paging?.next) break;
      after = r.paging.cursors?.after;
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
    return { items: r.data.map((o) => toSnapshot(level, adAccountId, o)), nextCursor: r.paging?.next ? (r.paging.cursors?.after ?? null) : null };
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
      if (!r.paging?.next) return null;
      after = r.paging.cursors?.after;
    }
    return null;
  }

  async getInsightsDaily(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<InsightRow[]> {
    // Heavy reports use async insights: POST creates a report run, then poll and page results.
    const run = await this.client.post<{ report_run_id: string }>(`${adAccountId}/insights`, {
      level,
      fields: `${INSIGHT_FIELDS},${level === "account" ? "account_id" : `${level}_id`}`,
      time_range: { since, until },
      time_increment: 1,
      action_report_time: "impression",
      // Each ad set's own attribution setting; 7d_view / 28d_view windows were removed on 2026-01-12.
      use_unified_attribution_setting: true,
    });
    const rows = await this.collectAsync<Record<string, unknown>>(run.report_run_id);
    return rows.map((r) => toInsight(level, r));
  }

  async getWindowReach(adAccountId: string, level: InsightRow["level"], since: string, until: string): Promise<WindowReach[]> {
    // Reach is deduplicated by Meta only within one query: request the exact window and level, no time_increment.
    const out: WindowReach[] = [];
    let after: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await this.client.get<Paged<Record<string, string>>>(`${adAccountId}/insights`, {
        level,
        fields: `reach,frequency,${level === "account" ? "account_id" : `${level}_id`}`,
        time_range: JSON.stringify({ since, until }),
        limit: 500,
        after,
      });
      for (const row of r.data) {
        const id = level === "account" ? `act_${row.account_id}` : row[`${level}_id`];
        out.push({ objectMetaId: id, reach: toBig(row.reach ?? null), frequencyMilli: row.frequency ? BigInt(Math.round(Number(row.frequency) * 1000)) : null });
      }
      if (!r.paging?.next) break;
      after = r.paging.cursors?.after;
    }
    return out;
  }

  private async collectAsync<T>(reportRunId: string): Promise<T[]> {
    // Poll gently: wait first (reports rarely finish within seconds), then back off to every 20 s.
    // 45 polls take about 13 minutes, inside the worker's 15-minute job lease.
    const POLLS = 45;
    for (let i = 0; i < POLLS; i++) {
      await new Promise((r) => setTimeout(r, Math.min(20_000, 4_000 + i * 1_000)));
      const s = await this.client.get<{ async_status: string; async_percent_completion: number }>(reportRunId, { fields: "async_status,async_percent_completion" });
      if (s.async_status === "Job Completed") break;
      if (s.async_status === "Job Failed" || s.async_status === "Job Skipped") throw new MetaApiError("transient", `Async insights ${s.async_status}`);
      if (i === POLLS - 1) throw new MetaApiError("transient", "Async insights did not complete in time");
    }
    const rows: T[] = [];
    let after: string | undefined;
    for (let i = 0; i < 200; i++) {
      const r = await this.client.get<Paged<T>>(`${reportRunId}/insights`, { limit: 500, after });
      rows.push(...r.data);
      if (!r.paging?.next) break;
      after = r.paging.cursors?.after;
    }
    return rows;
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
      billing_event: spec.billingEvent,
      optimization_goal: spec.optimizationGoal,
      promoted_object: spec.promotedObject,
      targeting: spec.targeting,
      start_time: spec.startTime,
      end_time: spec.endTime,
      bid_strategy: spec.dailyBudgetMinor ? "LOWEST_COST_WITHOUT_CAP" : undefined,
    });
  }

  async createCreative(adAccountId: string, spec: CreativeSpec) {
    return this.client.post<{ id: string }>(`${adAccountId}/adcreatives`, {
      name: `${spec.name} [${spec.clientRef}]`,
      url_tags: spec.urlTags,
      object_story_spec: {
        page_id: spec.pageId,
        instagram_user_id: spec.instagramUserId ?? undefined,
        video_data: {
          video_id: spec.videoId,
          image_url: spec.thumbnailUrl ?? undefined,
          message: spec.primaryText,
          title: spec.headline,
          link_description: spec.description,
          call_to_action: { type: spec.ctaType, value: { link: spec.linkUrl } },
        },
      },
    });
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

  async getPreview(creativeId: string, adFormat: string) {
    const r = await this.client.get<{ data: Array<{ body: string }> }>(`${creativeId}/previews`, { ad_format: adFormat });
    return r.data[0] ? { html: r.data[0].body } : null;
  }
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
  return { items: r.data.map(map), nextCursor: r.paging?.next ? (r.paging.cursors?.after ?? null) : null };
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
    startTime: o.start_time ? new Date(String(o.start_time)) : null,
    endTime: o.end_time || o.stop_time ? new Date(String(o.end_time ?? o.stop_time)) : null,
    reviewFeedback: (o.ad_review_feedback as Record<string, unknown> | undefined) ?? null,
    issuesInfo: (o.issues_info as unknown[] | undefined) ?? null,
    updatedTime: o.updated_time ? new Date(String(o.updated_time)) : null,
  };
}

function actionCount(list: unknown, type?: string): bigint | null {
  if (!Array.isArray(list)) return null;
  const hit = type ? list.find((a) => a.action_type === type) : list[0];
  return hit ? BigInt(Math.round(Number(hit.value))) : 0n;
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
