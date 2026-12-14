import { withSystem, type Db } from "@/lib/db";
import { clockOf } from "@/lib/clock";
import { jsonSafe } from "@/lib/json";
import { formatMoney } from "@/lib/money";
import { MetaApiError } from "@/meta/errors";
import { LaneDeferred } from "@/meta/lanes";
import { adsManagerUrl, type MetaAdapter, type MetaObjectSnapshot, type ObjectLevel } from "@/meta/types";
import { signedReadUrl } from "@/media/storage";
import { audit, raiseAlert, resolveAlert } from "./audit";
import { reserveBudget, settleReservation } from "./budget";
import { accountContext, preflight } from "./guards";
import { applySnapshot } from "./objects";
import { authorize, effectivePolicy, type Actor } from "./policy";
import { currentInputHash, hasValidApproval, type ProposalRow } from "./proposals";
import { accountLocalDate, actorKey, type AdapterFactory, type ExecOutcome } from "./executor";
import { adapterForConnection } from "@/meta";

/**
 * Video -> verified paused campaign -> (authorised) activation.
 *
 * Every Meta object is created PAUSED. IDs are persisted after each step (launch_steps), and every
 * object carries a deterministic client reference in its name so that a step interrupted by a
 * crash or timeout is reconciled against Meta (findByClientRef) instead of being created again.
 */

export interface LaunchPlan {
  objective: string; // OUTCOME_SALES | OUTCOME_LEADS
  optimization_goal: string; // OFFSITE_CONVERSIONS | LEAD_GENERATION
  custom_event_type: string; // PURCHASE | COMPLETE_REGISTRATION | LEAD
  countries: string[];
  age_min: number;
  age_max: number;
  placements: "advantage" | { publisher_platforms: string[] };
  special_ad_categories: string[];
  start_time?: string | null;
  end_time?: string | null;
  campaign_name: string;
  adset_name_prefix: string;
  url_tags: string;
  hypothesis: string;
}

export interface LaunchRow {
  id: string;
  brand_id: string;
  experiment_id: string | null;
  offer_id: string;
  ad_account_meta_id: string | null;
  page_meta_id: string | null;
  ig_meta_id: string | null;
  dataset_meta_id: string | null;
  conversion_event: string | null;
  destination_url: string | null;
  daily_budget_minor: bigint | null;
  currency: string | null;
  plan: Partial<LaunchPlan>;
  variant_ids: string[];
  status: string;
  missing_input: string | null;
  check_results: CheckResult[];
  idempotency_key: string;
  parent_campaign_meta_id?: string | null;
  schedule_item_id?: string | null;
}

export interface CheckResult {
  key: string;
  ok: boolean;
  detail: string;
}

const defaultFactory: AdapterFactory = (id, p) => adapterForConnection(id, p);

export function clientRef(launchId: string, key: string): string {
  return `L${launchId.replace(/-/g, "").slice(0, 10)}:${key.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}`;
}

// ------------------------------------------------------------------------------------------ prepare

/** The single most important missing input, phrased as one actionable request. Never guessed. */
export function firstMissingInput(l: LaunchRow): string | null {
  if (!l.ad_account_meta_id) return "Choose which ad account this launch should run in.";
  if (!l.page_meta_id) return "Choose the Facebook Page the ads should run as.";
  if (!l.destination_url) return "Choose the landing page URL (from the offer's approved URLs).";
  if (!l.conversion_event) return "Choose the conversion event to optimise for.";
  if (!l.dataset_meta_id && l.plan.optimization_goal !== "LEAD_GENERATION") return "Choose the dataset (pixel) that records the conversion event.";
  if (!l.daily_budget_minor || l.daily_budget_minor <= 0n) return "Set the daily test budget for this launch.";
  if (!l.variant_ids.length && !((l.plan as { ads?: Array<{ kind: string }> }).ads ?? []).some((a) => a.kind === "post" || a.kind === "instagram")) return "Add at least one ad variant (video + approved copy).";
  if (!l.plan.countries?.length) return "Choose the market (country) to target.";
  return null;
}

export async function prepareLaunch(launchId: string, factory: AdapterFactory = defaultFactory): Promise<{ status: string; checks: CheckResult[]; missing: string | null }> {
  const loaded = await withSystem(async (tx) => {
    const [l] = await tx<LaunchRow[]>`select * from launches where id = ${launchId}`;
    return l;
  });
  if (!loaded) throw new Error("Launch not found");
  const l = loaded;
  const missing = firstMissingInput(l);
  if (missing) {
    await withSystem(async (tx) => {
      await tx`update launches set status = 'needs_input', missing_input = ${missing}, updated_at = now() where id = ${l.id}`;
      await raiseAlert(tx, { brandId: l.brand_id, severity: "warning", kind: "missing_input", title: "A launch needs one input", body: missing, dedupeKey: `missing:${l.id}`, link: `/launch/${l.id}`, suggestedAction: missing });
    });
    return { status: "needs_input", checks: [], missing };
  }

  const checks: CheckResult[] = [];
  const add = (key: string, ok: boolean, detail: string) => checks.push({ key, ok, detail });

  const ctxData = await withSystem(async (tx) => {
    const ctx = await accountContext(tx, l.brand_id, l.ad_account_meta_id!);
    const policy = await effectivePolicy(tx, l.brand_id, l.ad_account_meta_id);
    const [offer] = await tx<{ id: string; approved_urls: string[]; special_ad_category: string; markets: string[]; currency: string | null }[]>`select * from offers where id = ${l.offer_id}`;
    const variants = await tx<{ id: string; internal_screening: string; video_id: string; label: string }[]>`select id, internal_screening, video_id, label from variants where id = any(${l.variant_ids}) and brand_id = ${l.brand_id}`;
    const videos = await tx<{ id: string; status: string; original_filename: string }[]>`select id, status, original_filename from videos where id = any(${variants.map((v) => v.video_id)})`;
    const tracking = await tx<{ signal: string; status: string }[]>`select signal, status from tracking_health where brand_id = ${l.brand_id}`;
    const pageGrant = await tx`select 1 from asset_grants where brand_id = ${l.brand_id} and kind = 'page' and meta_id = ${l.page_meta_id}`;
    return { ctx, policy, offer, variants, videos, tracking, pageGrant: pageGrant.length > 0 };
  });
  const { ctx, policy, offer, variants, videos, tracking } = ctxData;

  add("account_mapping", !!ctx && ctx.grantStatus === "verified", ctx ? `Ad account mapped (${ctx.grantStatus})` : "Ad account is not mapped to this brand");
  add("connection", ctx?.connectionStatus === "active", `Meta connection ${ctx?.connectionStatus ?? "missing"}`);
  add("currency", !!ctx?.currency && (!policy.brand?.currency || policy.brand.currency === ctx.currency) && l.currency === ctx?.currency, `Account currency ${ctx?.currency ?? "unknown"}, policy ${policy.brand?.currency ?? "none"}, launch ${l.currency ?? "none"}`);
  add("page_mapping", ctxData.pageGrant, ctxData.pageGrant ? "Page is mapped to this brand" : "Page is not mapped to this brand");

  const allowedOffers = policy.brand?.allowed_offer_ids ?? [];
  add("policy_offer", allowedOffers.length === 0 || allowedOffers.includes(l.offer_id), allowedOffers.length === 0 ? "No offer restriction" : "Offer allowed by policy");
  const allowedPages = policy.brand?.allowed_page_ids ?? [];
  add("policy_identity", allowedPages.length === 0 || allowedPages.includes(l.page_meta_id!), allowedPages.length === 0 ? "No identity restriction" : allowedPages.includes(l.page_meta_id!) ? "Page allowed by policy" : "Page not in the policy's allowed identities");

  const dest = l.destination_url!;
  const approved = offer?.approved_urls ?? [];
  const policyDest = policy.brand?.allowed_destinations ?? [];
  add("destination", /^https:\/\//.test(dest) && approved.includes(dest) && (policyDest.length === 0 || policyDest.includes(dest)), approved.includes(dest) ? `Destination ${dest} is an approved URL` : `Destination ${dest} is not in the offer's approved URLs`);

  const sac = offer?.special_ad_category ?? "NONE";
  add("special_ad_category", sac !== "REVIEW_REQUIRED" && (sac === "NONE" ? (l.plan.special_ad_categories ?? []).length === 0 : (l.plan.special_ad_categories ?? []).includes(sac)), sac === "REVIEW_REQUIRED" ? "Offer classification needs human review before launch" : `Special ad category: ${sac}`);

  const down = tracking.filter((t) => t.status === "down" || t.status === "degraded");
  add("tracking", down.length === 0, down.length ? `Tracking problem: ${down.map((t) => `${t.signal} ${t.status}`).join(", ")}` : "Tracking healthy");
  add("screening", variants.length === l.variant_ids.length && variants.every((v) => v.internal_screening === "passed"), variants.filter((v) => v.internal_screening !== "passed").map((v) => `${v.label}: ${v.internal_screening}`).join("; ") || "All variants passed internal screening");
  const postAds = ((l.plan as { ads?: Array<{ kind: string }> }).ads ?? []).filter((a) => a.kind === "post" || a.kind === "instagram").length;
  add("media", (videos.length > 0 || postAds > 0) && videos.every((v) => v.status === "ready"), videos.filter((v) => v.status !== "ready").map((v) => `${v.original_filename}: ${v.status}`).join("; ") || "All videos processed");

  if (ctx && ctx.connectionStatus === "active") {
    try {
      const adapter = await factory(ctx.connectionId, "read");
      const id = await adapter.verifyIdentity(l.ad_account_meta_id!, l.page_meta_id!, l.ig_meta_id);
      add("identity", id.ok, id.detail);
      if (l.dataset_meta_id) {
        const ds = await adapter.verifyDataset(l.ad_account_meta_id!, l.dataset_meta_id);
        add("dataset", ds.ok, ds.detail);
      }
      const acct = await adapter.getAccount(l.ad_account_meta_id!);
      add("account_status", acct.accountStatus === 1, acct.accountStatus === 1 ? "Ad account active" : `Ad account status ${acct.accountStatus}`);
    } catch (err) {
      // rate limits and outages are "try again later", not a failed check
      if (err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"))) throw err;
      add("meta_checks", false, `Could not verify with Meta: ${(err as Error).message}`);
    }
  }

  const ok = checks.every((c) => c.ok);
  await withSystem(async (tx) => {
    await tx`update launches set status = ${ok ? "ready" : "blocked"}, missing_input = null, check_results = ${tx.json(checks as never)}, updated_at = now() where id = ${l.id}`;
    await resolveAlert(tx, l.brand_id, `missing:${l.id}`);
    await audit(tx, { brandId: l.brand_id, actor: "system:launch", action: "launch.checked", target: l.id, detail: { ok, failed: checks.filter((c) => !c.ok).map((c) => c.key) } });
  });
  return { status: ok ? "ready" : "blocked", checks, missing: null };
}

// ------------------------------------------------------------------------------------------ create paused

interface StepRow {
  step_key: string;
  status: string;
  meta_id: string | null;
  client_ref: string;
}

export async function runStep(
  launch: LaunchRow,
  adapter: MetaAdapter,
  key: string,
  level: ObjectLevel | "video",
  create: (ref: string) => Promise<string>,
): Promise<string> {
  const ref = clientRef(launch.id, key);
  const account = launch.ad_account_meta_id!;
  const existing = await withSystem(async (tx) => {
    await tx`insert into launch_steps (launch_id, brand_id, step_key, client_ref) values (${launch.id}, ${launch.brand_id}, ${key}, ${ref}) on conflict (launch_id, step_key) do nothing`;
    const [s] = await tx<StepRow[]>`select step_key, status, meta_id, client_ref from launch_steps where launch_id = ${launch.id} and step_key = ${key}`;
    await tx`update launches set updated_at = now() where id = ${launch.id}`; // lease heartbeat
    return s;
  });
  if (existing.status === "done" && existing.meta_id) return existing.meta_id;
  if (existing.status === "in_flight" || existing.status === "ambiguous") {
    // A previous attempt may have created the object: reconcile before creating anything.
    const found = await adapter.findByClientRef(account, level, ref);
    if (found) {
      await markStep(launch.id, key, "done", found);
      return found;
    }
  }
  await withSystem((tx) => tx`update launch_steps set status = 'in_flight', attempts = attempts + 1, updated_at = now() where launch_id = ${launch.id} and step_key = ${key}`);
  let id: string;
  try {
    id = await create(ref);
  } catch (err) {
    if (err instanceof MetaApiError && err.errorClass === "ambiguous") {
      const found = await adapter.findByClientRef(account, level, ref).catch(() => null);
      if (found) {
        await markStep(launch.id, key, "done", found);
        return found;
      }
      await markStep(launch.id, key, "ambiguous", null, err.message);
      throw err;
    }
    await markStep(launch.id, key, "failed", null, (err as Error).message);
    throw err;
  }
  await markStep(launch.id, key, "done", id);
  return id;
}

export async function markStep(launchId: string, key: string, status: string, metaId: string | null, error?: string) {
  await withSystem((tx) => tx`update launch_steps set status = ${status}, meta_id = coalesce(${metaId}, meta_id), error = ${error ?? null}, updated_at = now()
    where launch_id = ${launchId} and step_key = ${key}`);
}

export class VideoNotReadyError extends Error {}

/**
 * Create campaign, ad sets, creatives and ads, all PAUSED, then read them back.
 * Safe to run again after any failure: completed steps are skipped and in-flight steps reconciled.
 */
export async function createPausedLaunch(launchId: string, factory: AdapterFactory = defaultFactory): Promise<{ status: string; created: Record<string, string> }> {
  // lease: only one runner at a time; a stale lease (10 min without heartbeat) can be taken over
  const claimed = await withSystem(async (tx) => {
    const rows = await tx<LaunchRow[]>`update launches set status = 'creating', updated_at = now()
      where id = ${launchId} and (status = 'ready' or (status = 'creating' and updated_at < now() - interval '10 minutes')) returning *`;
    return rows[0] ?? null;
  });
  if (!claimed) {
    const [cur] = await withSystem((tx) => tx<{ status: string }[]>`select status from launches where id = ${launchId}`);
    return { status: cur?.status ?? "missing", created: {} };
  }
  const l = claimed;
  const plan = l.plan as LaunchPlan;
  const ctx = await withSystem((tx) => accountContext(tx, l.brand_id, l.ad_account_meta_id!));
  if (!ctx) throw new Error("Ad account not mapped");
  const adapter = await factory(ctx.connectionId, "write");
  const account = l.ad_account_meta_id!;
  const created: Record<string, string> = {};

  try {
    const variants = await withSystem((tx) => tx<{ id: string; label: string; video_id: string; primary_text: string; headline: string; description: string; cta_type: string }[]>`
      select id, label, video_id, primary_text, headline, description, cta_type from variants where id = any(${l.variant_ids}) and brand_id = ${l.brand_id} order by created_at`);
    // Equal ad-set budgets per variant reduce allocation bias versus several ads in one ad set.
    const perVariant = l.daily_budget_minor! / BigInt(Math.max(1, variants.length));

    let campaignId: string;
    if (l.parent_campaign_meta_id) {
      // an existing campaign holds the isolated test ad set; it is never edited (budget, status, schedule)
      const parent = await adapter.getObject("campaign", l.parent_campaign_meta_id);
      if (parent.dailyBudgetMinor !== null || parent.lifetimeBudgetMinor !== null)
        throw new MetaApiError("invalid", "The chosen parent campaign has its own campaign budget (Advantage+ campaign budget). Scheduled tests need their own ad set budget: pick a campaign without a campaign budget, or leave the parent empty.");
      if (parent.status === "PAUSED") throw new MetaApiError("invalid", "The chosen parent campaign is paused by a person. It is not switched on automatically: turn it on yourself or leave the parent empty.");
      if (parent.endTime && plan.end_time && parent.endTime < new Date(plan.end_time)) throw new MetaApiError("invalid", "The parent campaign stops before this test would end; its stop time would cut the test short.");
      campaignId = parent.metaId;
    } else {
      created.campaign = await runStep(l, adapter, "campaign", "campaign", (ref) =>
        adapter
          .createCampaign(account, { name: plan.campaign_name, objective: plan.objective, specialAdCategories: plan.special_ad_categories, specialAdCategoryCountries: plan.special_ad_categories.length ? plan.countries : undefined, dailyBudgetMinor: null, clientRef: ref })
          .then((r) => r.id),
      );
      campaignId = created.campaign;
    }

    for (const v of variants) {
      // upload each video once per ad account
      const videoMetaId = await ensureVideo(adapter, l, v.video_id);
      created[`video:${v.video_id}`] = videoMetaId;

      created[`adset:${v.id}`] = await runStep(l, adapter, `adset:${v.id}`, "adset", (ref) =>
        adapter
          .createAdSet(account, {
            name: `${plan.adset_name_prefix} · ${v.label}`,
            campaignId,
            dailyBudgetMinor: perVariant,
            optimizationGoal: plan.optimization_goal,
            billingEvent: "IMPRESSIONS",
            promotedObject: plan.optimization_goal === "LEAD_GENERATION" ? { page_id: l.page_meta_id! } : { pixel_id: l.dataset_meta_id!, custom_event_type: plan.custom_event_type },
            targeting: buildTargeting(plan),
            startTime: plan.start_time ?? undefined,
            endTime: plan.end_time ?? undefined,
            clientRef: ref,
          })
          .then((r) => r.id),
      );
      const thumb = await withSystem((tx) => tx<{ thumbnail_key: string | null }[]>`select thumbnail_key from videos where id = ${v.video_id}`);
      created[`creative:${v.id}`] = await runStep(l, adapter, `creative:${v.id}`, "creative", async (ref) => {
        const thumbnailUrl = thumb[0]?.thumbnail_key && adapter.kind === "graph" ? await signedReadUrl(thumb[0].thumbnail_key, 3600) : null;
        return adapter
          .createCreative(account, { name: `${plan.campaign_name} · ${v.label}`, pageId: l.page_meta_id!, instagramUserId: l.ig_meta_id, videoId: videoMetaId, thumbnailUrl, primaryText: v.primary_text, headline: v.headline, description: v.description, ctaType: v.cta_type, linkUrl: l.destination_url!, urlTags: plan.url_tags, clientRef: ref })
          .then((r) => r.id);
      });
      created[`ad:${v.id}`] = await runStep(l, adapter, `ad:${v.id}`, "ad", (ref) =>
        adapter.createAd(account, { name: `${plan.campaign_name} · ${v.label}`, adsetId: created[`adset:${v.id}`], creativeId: created[`creative:${v.id}`], clientRef: ref }).then((r) => r.id),
      );
    }

    // read back effective settings and register objects as managed
    const problems: string[] = [];
    const brandPolicy = await withSystem((tx) => tx<{ id: string }[]>`select id from policies where brand_id = ${l.brand_id} and scope = 'brand'`);
    for (const [key, metaId] of Object.entries(created)) {
      if (key.startsWith("video:") || key.startsWith("creative:")) continue;
      const level = key === "campaign" ? "campaign" : (key.split(":")[0] as ObjectLevel);
      const snap = await adapter.getObject(level, metaId);
      if (snap.status !== "PAUSED") problems.push(`${key} is ${snap.status}, expected PAUSED`);
      if (level === "adset" && snap.dailyBudgetMinor?.toString() !== perVariant.toString()) problems.push(`${key} budget ${snap.dailyBudgetMinor} != ${perVariant}`);
      if (level === "adset" && plan.start_time && snap.startTime?.getTime() !== new Date(plan.start_time).getTime()) problems.push(`${key} start time ${snap.startTime?.toISOString() ?? "none"} != ${plan.start_time}`);
      if (level === "adset" && plan.end_time && snap.endTime?.getTime() !== new Date(plan.end_time).getTime()) problems.push(`${key} end time ${snap.endTime?.toISOString() ?? "none"} != ${plan.end_time}`);
      if (level === "campaign" && plan.special_ad_categories.some((c) => !(snap.specialAdCategories ?? []).includes(c))) problems.push(`campaign special ad categories not applied`);
      await withSystem(async (tx) => {
        await applySnapshot(tx, l.brand_id, snap, { kind: "own_write", proposalId: null });
        await tx`update meta_objects set management = 'managed', managed_by_policy_id = ${brandPolicy[0]?.id ?? null}, pause_reason = 'policy' where meta_id = ${metaId}`;
        if (brandPolicy[0] && snap.dailyBudgetMinor !== null) {
          await tx`insert into budget_owners (meta_object_id, brand_id, policy_id) select id, ${l.brand_id}, ${brandPolicy[0].id} from meta_objects where meta_id = ${metaId} on conflict do nothing`;
        }
      });
    }
    const status = problems.length ? "blocked" : "created_paused";
    await withSystem(async (tx) => {
      await tx`update launches set status = ${status}, check_results = check_results || ${tx.json(problems.map((p) => ({ key: "readback", ok: false, detail: p })) as never)}, updated_at = now() where id = ${l.id}`;
      await audit(tx, { brandId: l.brand_id, actor: "system:launch", action: "launch.created_paused", target: l.id, detail: { created, problems } });
      if (problems.length) await raiseAlert(tx, { brandId: l.brand_id, severity: "critical", kind: "readback_mismatch", title: "Launch read-back mismatch", body: problems.join("; "), dedupeKey: `launch-readback:${l.id}`, link: `/launch/${l.id}` });
    });
    return { status, created };
  } catch (err) {
    const ambiguous = err instanceof MetaApiError && err.errorClass === "ambiguous";
    const retryable = (err instanceof MetaApiError && err.retryable) || err instanceof VideoNotReadyError || err instanceof LaneDeferred;
    await withSystem(async (tx) => {
      // keep 'creating' with an expired lease for retryable errors so the next attempt resumes
      if (retryable) await tx`update launches set updated_at = now() - interval '11 minutes' where id = ${l.id}`;
      else await tx`update launches set status = ${ambiguous ? "blocked" : "failed"}, updated_at = now() where id = ${l.id}`;
      if (!retryable) {
        await raiseAlert(tx, {
          brandId: l.brand_id,
          severity: "critical",
          kind: ambiguous ? "ambiguous_write" : "launch_failed",
          title: ambiguous ? "Launch step outcome unknown" : "Launch failed",
          body: `${(err as Error).message}. Created so far: ${Object.keys(created).join(", ") || "nothing"}. ${ambiguous ? "Replay is blocked until the step is confirmed in Ads Manager." : "Fix the cause and retry; completed steps will be reused, not duplicated."}`,
          dedupeKey: `launch-fail:${l.id}`,
          link: `/launch/${l.id}`,
          adAccountMetaId: account,
        });
      }
    });
    throw err;
  }
}

export function buildTargeting(plan: LaunchPlan): Record<string, unknown> {
  const special = plan.special_ad_categories.length > 0;
  const t: Record<string, unknown> = {
    geo_locations: { countries: plan.countries },
    // special ad categories: fixed age range, no detailed targeting (Meta's rules)
    age_min: special ? 18 : plan.age_min,
    age_max: special ? 65 : plan.age_max,
    // v26+: must be explicit for special categories; v27: opt out of device expansion by default
    targeting_automation: { advantage_audience: 0, individual_setting: { device: 0 } },
  };
  if (plan.placements !== "advantage") t.publisher_platforms = plan.placements.publisher_platforms;
  return t;
}

export async function ensureVideo(adapter: MetaAdapter, l: LaunchRow, videoId: string): Promise<string> {
  const account = l.ad_account_meta_id!;
  const [row] = await withSystem((tx) => tx<{ meta_video_id: string | null; status: string }[]>`
    insert into meta_video_uploads (brand_id, video_id, ad_account_meta_id) values (${l.brand_id}, ${videoId}, ${account})
    on conflict (video_id, ad_account_meta_id) do update set updated_at = now() returning meta_video_id, status`);
  let metaVideoId = row.meta_video_id;
  if (!metaVideoId) {
    const [v] = await withSystem((tx) => tx<{ storage_key: string; original_filename: string; size_bytes: bigint | null }[]>`select storage_key, original_filename, size_bytes from videos where id = ${videoId}`);
    metaVideoId = await runStep(l, adapter, `video:${videoId}`, "video", async (ref) => {
      const fileUrl = adapter.kind === "graph" ? await signedReadUrl(v.storage_key, 6 * 3600) : undefined;
      const r = await adapter.uploadVideo(account, { name: v.original_filename, fileUrl, sizeBytes: Number(v.size_bytes ?? 0), clientRef: ref });
      return r.videoId;
    });
    await withSystem((tx) => tx`update meta_video_uploads set meta_video_id = ${metaVideoId}, status = 'processing', updated_at = now() where video_id = ${videoId} and ad_account_meta_id = ${account}`);
  }
  if (row.status === "ready") return metaVideoId;
  // wait for Meta processing (bounded); requeue the job if still processing
  for (let i = 0; i < 6; i++) {
    const s = await adapter.getVideoStatus(metaVideoId);
    if (s.status === "ready") {
      await withSystem((tx) => tx`update meta_video_uploads set status = 'ready', updated_at = now() where video_id = ${videoId} and ad_account_meta_id = ${account}`);
      return metaVideoId;
    }
    if (s.status === "error") {
      await withSystem((tx) => tx`update meta_video_uploads set status = 'error', error = ${s.detail ?? "processing error"}, updated_at = now() where video_id = ${videoId} and ad_account_meta_id = ${account}`);
      throw new MetaApiError("invalid", `Meta could not process the video: ${s.detail ?? "unknown error"}`);
    }
    await new Promise((r) => setTimeout(r, process.env.NODE_ENV === "test" ? 10 : 5_000));
  }
  throw new VideoNotReadyError("Meta is still processing the video; the launch will resume automatically");
}

// ------------------------------------------------------------------------------------------ activation

/**
 * Activate a verified paused launch. Requires a 'launch_test' proposal that the current policy
 * authorises (Autopilot with launch_test selected, or a person's approval of this exact version).
 * Ads and ad sets are switched on first and the campaign last, so nothing spends until the whole
 * group is ready; any failure pauses the campaign again.
 */
export async function activateLaunch(proposalId: string, actor: Actor, factory: AdapterFactory = defaultFactory): Promise<ExecOutcome> {
  const prep = await withSystem(async (tx) => {
    const [p] = await tx<ProposalRow[]>`select * from proposals where id = ${proposalId} for update`;
    if (!p || !p.launch_id) return { done: { status: "failed", detail: "Not a launch proposal" } as ExecOutcome };
    if (!["pending", "approved"].includes(p.status)) return { done: { status: "failed", detail: `Proposal is ${p.status}` } as ExecOutcome };
    const [l] = await tx<LaunchRow[]>`select * from launches where id = ${p.launch_id} for update`;
    if (l.status !== "created_paused") return { done: await finishP(tx, p, "blocked", `Launch is ${l.status}; only a verified paused launch can be activated`) };
    const ctx = await accountContext(tx, l.brand_id, l.ad_account_meta_id!);
    const now = await clockOf(tx); // one clock for the whole validation
    const policy = await effectivePolicy(tx, l.brand_id, l.ad_account_meta_id, null, now);
    // an approval covers one exact proposal version: if the policy changed since, it no longer applies
    const current = await currentInputHash(tx, p, l.ad_account_meta_id);
    if (current.hash !== p.input_hash) {
      await tx`update proposals set status = 'expired', status_reason = 'Inputs changed since the proposal was made (policy version). Approvals do not carry over.' where id = ${p.id}`;
      await audit(tx, { brandId: p.brand_id, actor: "system:launch", action: "execution.expired", target: p.launch_id, proposalId: p.id });
      return { done: { status: "expired", detail: "Inputs changed since the proposal was made" } as ExecOutcome };
    }
    const approved = p.status === "approved" && (await hasValidApproval(tx, p, now));
    const auth = authorize(policy, "launch_test", actor, approved);
    if (auth.decision === "blocked") return { done: await finishP(tx, p, "blocked", auth.reason) };
    if (auth.decision === "needs_approval") return { done: { status: "needs_approval", detail: auth.reason } as ExecOutcome };
    const reasons = await preflight(tx, { ctx, action: "launch_test", actor, policy, target: null, now });
    if (reasons.length) return { done: await finishP(tx, p, "blocked", reasons.join("; ")) };
    const r = await reserveBudget(tx, {
      tenantId: ctx!.tenantId,
      brandId: l.brand_id,
      proposalId: p.id,
      adAccountId: l.ad_account_meta_id!,
      budgetOwnerMetaId: null,
      currency: l.currency!,
      dailyDeltaMinor: l.daily_budget_minor!,
      accountDate: accountLocalDate(ctx!.timezone, now),
      policy,
      isExperiment: !!l.experiment_id,
    }, now);
    if (!r.ok) return { done: await finishP(tx, p, "blocked", r.reason) };
    await tx`update proposals set status = 'executing' where id = ${p.id}`;
    await tx`update launches set status = 'activating', updated_at = now() where id = ${l.id}`;
    const steps = await tx<{ step_key: string; meta_id: string }[]>`select step_key, meta_id from launch_steps where launch_id = ${l.id} and status = 'done'`;
    return { p, l, ctx: ctx!, steps, auth: auth.reason };
  });
  if ("done" in prep && prep.done) return prep.done;
  const { p, l, ctx, steps } = prep;
  const adapter = await factory(ctx.connectionId, "write");
  const campaignId = steps.find((s) => s.step_key === "campaign")!.meta_id;
  const ordered = [...steps.filter((s) => s.step_key.startsWith("ad:")), ...steps.filter((s) => s.step_key.startsWith("adset:"))];
  let touched = false;
  try {
    for (const s of ordered) {
      await adapter.setStatus(s.step_key.startsWith("ad:") ? "ad" : "adset", s.meta_id, "ACTIVE");
      touched = true; // set only after Meta accepted a change
    }
    await adapter.setStatus("campaign", campaignId, "ACTIVE");
    const snaps: MetaObjectSnapshot[] = [];
    for (const s of [...ordered, { step_key: "campaign", meta_id: campaignId }]) {
      const level = s.step_key === "campaign" ? "campaign" : s.step_key.startsWith("ad:") ? "ad" : "adset";
      snaps.push(await adapter.getObject(level, s.meta_id));
    }
    const notActive = snaps.filter((s) => s.status !== "ACTIVE");
    await withSystem(async (tx) => {
      for (const s of snaps) {
        await applySnapshot(tx, l.brand_id, s, { kind: "own_write", proposalId: p.id });
        await tx`update meta_objects set pause_reason = null where meta_id = ${s.metaId} and pause_reason = 'policy'`;
      }
    });
    if (notActive.length) throw new Error(`Not active after activation: ${notActive.map((s) => s.metaId).join(", ")}`);
    return await withSystem(async (tx) => {
      await settleReservation(tx, p.id, "committed");
      const at = await clockOf(tx);
      await tx`update proposals set status = 'executed', executed_at = ${at}, result = ${tx.json(jsonSafe({ campaign: campaignId, objects: snaps.map((s) => ({ id: s.metaId, status: s.effectiveStatus })) }) as never)} where id = ${p.id}`;
      await tx`update launches set status = 'active', updated_at = now() where id = ${l.id}`;
      if (l.experiment_id) await tx`update experiments set status = 'running', started_at = ${at}, ends_at = ${at}::timestamptz + (duration_days || ' days')::interval where id = ${l.experiment_id}`;
      await audit(tx, { brandId: l.brand_id, actor: actorKey(actor), action: "execution.launch_activated", target: campaignId, proposalId: p.id, detail: { daily_budget: formatMoney(l.daily_budget_minor, l.currency) } });
      return { status: "executed", detail: "Launch activated; Meta review may still be pending" } as ExecOutcome;
    });
  } catch (err) {
    const rateLimited = err instanceof LaneDeferred || (err instanceof MetaApiError && (err.errorClass === "throttled" || err.errorClass === "transient"));
    if (rateLimited && ordered.length > 0 && !touched) {
      // nothing was sent yet: release and retry later from a clean state
      return withSystem(async (tx) => {
        await settleReservation(tx, p.id, "released");
        await tx`update launches set status = 'created_paused', updated_at = now() where id = ${l.id}`;
        await tx`update proposals set status = ${(await hasValidApproval(tx, p)) ? "approved" : "pending"}, status_reason = ${(err as Error).message} where id = ${p.id}`;
        return { status: "retry", detail: (err as Error).message, error: err as Error } as ExecOutcome;
      });
    }
    // safety: switch the campaign back off and report exactly what state each object is in
    let pausedBack = false;
    try {
      await adapter.setStatus("campaign", campaignId, "PAUSED");
      pausedBack = true;
    } catch {
      pausedBack = false;
    }
    return withSystem(async (tx) => {
      await settleReservation(tx, p.id, pausedBack ? "released" : "committed");
      await tx`update launches set status = ${pausedBack ? "created_paused" : "blocked"}, updated_at = now() where id = ${l.id}`;
      await raiseAlert(tx, {
        brandId: l.brand_id,
        severity: "critical",
        kind: "activation_failed",
        title: "Launch activation failed",
        body: `${(err as Error).message}. ${pausedBack ? "The campaign was paused again." : "The campaign could NOT be confirmed paused: check Ads Manager now."}`,
        dedupeKey: `activation:${l.id}`,
        adAccountMetaId: l.ad_account_meta_id,
        targetMetaId: campaignId,
        link: adsManagerUrl(l.ad_account_meta_id!, "campaign", campaignId),
      });
      return finishP(tx, p, "failed", (err as Error).message);
    });
  }
}

async function finishP(db: Db, p: ProposalRow, status: "blocked" | "failed", reason: string): Promise<ExecOutcome> {
  await db`update proposals set status = ${status}, status_reason = ${reason} where id = ${p.id}`;
  await audit(db, { brandId: p.brand_id, actor: "system:launch", action: `execution.${status}`, target: p.launch_id, proposalId: p.id, detail: { reason } });
  return status === "blocked" ? { status, detail: reason, reasons: [reason] } : { status, detail: reason };
}
