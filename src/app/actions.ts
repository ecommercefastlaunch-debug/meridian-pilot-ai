"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { parseDecimalToMinor } from "@/lib/money";
import { audit } from "@/domain/audit";
import { BrandError, createBrand } from "@/domain/brands";
import { assertRemovable, BrandAccountError, deleteBrandAccount, saveBrandAccount } from "@/domain/brand-accounts";
import { setTrackingStatus } from "@/domain/crm";
import { refreshMessage, requestRefresh } from "@/domain/refresh";
import { resumeAutomation, startEmergencyPause, stopAutomation } from "@/domain/emergency";
import { BRAND_AUTOPILOT_REFUSED, savePolicyVersion, type Action, type Mode } from "@/domain/policy";
import { decideAndQueue, manualAction, optInManagement, optOutManagement, reviewScreening } from "@/domain/workflow";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { brandKey, headObject, signedUploadUrl } from "@/media/storage";
import { AuthError, cookieOptions, login, logout, requireRole, SESSION_COOKIE, type Role, type SessionUser } from "@/server/auth";
import { disconnect, OAuthError } from "@/server/meta-oauth";
import { disconnectGoogle, GoogleOAuthError } from "@/server/google-oauth";
import { currentUser } from "@/server/session";

/**
 * Every mutation re-checks the session and the brand role on the server. Domain functions apply
 * their own rules on top (approval roles, spend limits, self-approval). Results come back to the
 * page as a short message in the URL; nothing sensitive is put there.
 */
const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
/** Adds the message to the query string, keeping any #section so the page returns to where the form was. */
const back = (path: string, kind: "msg" | "error", text: string) => {
  const [base, hash] = path.split("#", 2);
  return `${base}${base.includes("?") ? "&" : "?"}${kind}=${encodeURIComponent(text.slice(0, 300))}${hash ? `#${hash}` : ""}`;
};

async function run(fd: FormData, roles: Role[], fn: (u: SessionUser, brandId: string) => Promise<string>): Promise<never> {
  const brandId = s(fd, "brandId");
  const path = s(fd, "returnTo") || `/b/${brandId}`;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw new Error("Bad return path"); // same site only
  const user = await currentUser();
  if (!user) redirect("/login");
  let target: string;
  try {
    requireRole(user, brandId, roles);
    target = back(path, "msg", await fn(user, brandId));
  } catch (e) {
    // domain errors carry a plain-language reason; database and network errors are logged, not shown
    const shown = e instanceof Error && e.name !== "PostgresError" && !/ECONN|timeout/i.test(e.message);
    if (!shown || !(e instanceof AuthError || e instanceof OAuthError)) log.warn("action refused or failed", { error: e });
    target = back(path, "error", shown ? (e as Error).message : "That did not work. Nothing was changed.");
  }
  // the brand shell (stopped banner, decision counts) must reflect the change too
  if (/^[0-9a-f-]{36}$/i.test(brandId)) revalidatePath(`/b/${brandId}`, "layout");
  redirect(target);
}

// ---------------------------------------------------------------- session
export async function loginAction(fd: FormData) {
  const next = s(fd, "next");
  let target = next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
  try {
    const h = await headers();
    const { token, expires } = await login(s(fd, "email"), String(fd.get("password") ?? ""), h.get("x-forwarded-for") ?? "");
    (await cookies()).set(SESSION_COOKIE, token, cookieOptions(expires));
  } catch (e) {
    target = `/login?error=${encodeURIComponent(e instanceof AuthError ? e.message : "Sign-in failed")}${next ? `&next=${encodeURIComponent(next)}` : ""}`;
  }
  redirect(target);
}

export async function logoutAction() {
  const c = await cookies();
  await logout(c.get(SESSION_COOKIE)?.value);
  c.delete(SESSION_COOKIE);
  redirect("/login");
}

// ---------------------------------------------------------------- decisions
export async function decideAction(fd: FormData) {
  return run(fd, ["owner", "approver"], async (u, brandId) => {
    const decision = s(fd, "decision") === "approve" ? "approve" : "reject";
    const r = await withSystem((tx) => decideAndQueue(tx, s(fd, "proposalId"), { id: u.id, role: u.roles[brandId] }, decision, s(fd, "inputHash"), s(fd, "note")));
    void r;
    return decision === "approve" ? "Approved. It runs once the executor re-checks limits and live state." : "Rejected. Nothing will change in Meta.";
  });
}

export async function manualChangeAction(fd: FormData) {
  return run(fd, ["owner", "operator"], async (u, brandId) => {
    const action = s(fd, "action") as Action;
    if (!["pause", "resume", "change_budget"].includes(action)) throw new AuthError("Unsupported action", 400);
    const params: Record<string, unknown> = {};
    if (action === "change_budget") {
      const minor = parseDecimalToMinor(s(fd, "newBudget"), s(fd, "currency"));
      if (minor === null || minor <= 0n) throw new AuthError("Enter the new daily budget", 400);
      params.new_daily_budget_minor = minor.toString();
    }
    const r = await withSystem((tx) =>
      manualAction(tx, { id: u.id, role: u.roles[brandId] }, brandId, action, { metaId: s(fd, "metaId"), level: s(fd, "level") as "campaign" | "adset" | "ad", adAccountId: s(fd, "adAccountId") }, params, s(fd, "note")),
    );
    return r.queued ? "Queued. The change is verified against Meta before it counts as done." : `Sent for approval: ${r.detail}`;
  });
}

export async function reviewScreeningAction(fd: FormData) {
  return run(fd, ["owner", "approver"], async (u, brandId) => {
    const decision = s(fd, "decision") === "passed" ? "passed" : "failed";
    await withSystem((tx) => reviewScreening(tx, s(fd, "variantId"), { id: u.id, role: u.roles[brandId] }, decision, s(fd, "note")));
    return decision === "passed" ? "Marked as reviewed. Meta's own review still happens after launch." : "Marked as not usable.";
  });
}

export async function acknowledgeAlertAction(fd: FormData) {
  return run(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    await withSystem(async (tx) => {
      await tx`update alerts set status = 'acknowledged' where id = ${s(fd, "alertId")} and brand_id = ${brandId} and status = 'open'`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "alert.acknowledged", target: s(fd, "alertId"), detail: {} });
    });
    return "Alert acknowledged. It reopens if the problem is detected again.";
  });
}

// ---------------------------------------------------------------- data refresh
/** "Refresh now". Limits live in requestRefresh; viewers cannot start one (it spends Meta calls). */
export async function refreshDataAction(fd: FormData) {
  return run(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    const ids = [...new Set(fd.getAll("adAccountId").map(String).filter((v) => /^act_[A-Za-z0-9_]{1,64}$/.test(v)))].slice(0, 20);
    const { result, names, tz } = await withSystem(async (tx) => {
      const result = await requestRefresh(tx, brandId, ids, u.id);
      const rows = await tx<{ meta_id: string; label: string | null; name: string | null; timezone_name: string | null }[]>`
        select ma.meta_id, ba.name as label, ma.name, ma.timezone_name from meta_assets ma
        left join brand_accounts ba on ba.ad_account_meta_id = ma.meta_id and ba.brand_id = ${brandId}
        where ma.kind = 'ad_account' and ma.meta_id = any(${ids})`;
      return { result, names: new Map(rows.map((r) => [r.meta_id, r.label ?? r.name ?? r.meta_id])), tz: rows.find((r) => r.timezone_name)?.timezone_name ?? "UTC" };
    });
    return refreshMessage(result, (id) => names.get(id) ?? id, (d) => d.toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: tz }));
  });
}

// ---------------------------------------------------------------- emergency controls
export async function stopAutomationAction(fd: FormData) {
  return run(fd, ["owner", "operator"], async (u, brandId) => {
    const r = await withSystem((tx) => stopAutomation(tx, brandId, u.id, s(fd, "reason") || "Stopped from the dashboard"));
    return `Automation stopped. ${r.cancelled} queued change(s) cancelled${r.inFlight ? `; ${r.inFlight} already sent to Meta will be verified` : ""}. Ads keep delivering as they are.`;
  });
}

export async function resumeAutomationAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    await withSystem((tx) => resumeAutomation(tx, brandId, u.id));
    return "Automation resumed. Nothing that was paused is turned back on automatically.";
  });
}

export async function emergencyPauseAction(fd: FormData) {
  return run(fd, ["owner", "operator"], async (u, brandId) => {
    if (s(fd, "confirm") !== "PAUSE") throw new AuthError('Type PAUSE to confirm', 400);
    const runId = await withSystem(async (tx) => {
      const id = await startEmergencyPause(tx, brandId, u.id);
      await enqueue(tx, { kind: "emergency_pause", lane: `emergency:${brandId}`, brandId, isWrite: true, priority: 0, payload: { runId: id }, idempotencyKey: `emergency:${id}` });
      return id;
    });
    return `Pausing managed delivery (run ${runId.slice(0, 8)}). Each campaign is confirmed against Meta; check the Autopilot page for any that could not be paused.`;
  });
}

// ---------------------------------------------------------------- autopilot settings
const bigOrNull = (fd: FormData, k: string, cur: string) => (s(fd, k) === "" ? null : parseDecimalToMinor(s(fd, k), cur));
const intOrNull = (fd: FormData, k: string) => (s(fd, k) === "" ? null : Number.parseInt(s(fd, k), 10));
const pctBp = (fd: FormData, k: string) => (s(fd, k) === "" ? null : Math.round(Number.parseFloat(s(fd, k)) * 100));
const list = (fd: FormData, k: string) => s(fd, k).split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

export async function savePolicyAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const cur = s(fd, "currency").toUpperCase();
    const mode = s(fd, "mode") as Mode;
    // brand-wide Autopilot is retired: the daily cycle runs under each account's authorization (I1)
    if (mode === "autopilot") throw new AuthError(BRAND_AUTOPILOT_REFUSED, 400);
    if (!["observe", "approval"].includes(mode)) throw new AuthError("Choose a mode", 400);
    const v = await withSystem((tx) =>
      savePolicyVersion(tx, brandId, "brand", null, {
        mode,
        autopilotActions: [],
        currency: cur || null,
        targetCostMinor: bigOrNull(fd, "targetCost", cur),
        dailyEnvelopeMinor: bigOrNull(fd, "dailyEnvelope", cur),
        maxIncreaseMinor: bigOrNull(fd, "maxIncrease", cur),
        maxIncreasePctBp: pctBp(fd, "maxIncreasePct"),
        experimentAllocationMinor: bigOrNull(fd, "experimentAllocation", cur),
        reserveMinor: bigOrNull(fd, "reserve", cur) ?? 0n,
        cooldownHours: intOrNull(fd, "cooldownHours") ?? 24,
        minSpendMinor: bigOrNull(fd, "minSpend", cur),
        minConversions: intOrNull(fd, "minConversions"),
        attributionMaturityHours: intOrNull(fd, "maturityHours") ?? 72,
        maxDataAgeMinutes: intOrNull(fd, "maxDataAge") ?? 120,
        allowedPageIds: list(fd, "allowedPages"),
        allowedDestinations: list(fd, "allowedDestinations"),
        expiresAt: s(fd, "expiresAt") ? new Date(`${s(fd, "expiresAt")}T23:59:59+08:00`) : null,
        notes: s(fd, "notes"),
      }, u.id),
    );
    return `Saved as version ${v.version}. Approvals given under earlier limits no longer apply.`;
  });
}

export async function optInAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const r = await withSystem((tx) => optInManagement(tx, brandId, s(fd, "campaignId"), { id: u.id, role: u.roles[brandId] }));
    return `Campaign is now managed (${r.objects} objects). Changes still follow the brand mode and limits.`;
  });
}

export async function optOutAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    await withSystem((tx) => optOutManagement(tx, brandId, s(fd, "campaignId"), u.id));
    return "Campaign is monitor-only again. Automation will not touch it.";
  });
}

export async function markTrackingAction(fd: FormData) {
  return run(fd, ["owner", "operator"], async (u, brandId) => {
    const status = s(fd, "status") === "down" ? "down" : "healthy";
    await withSystem((tx) => setTrackingStatus(tx, brandId, s(fd, "signal"), status, u.id, s(fd, "note")));
    return status === "down" ? "Marked down. Spend increases are blocked until it is healthy again." : "Marked healthy.";
  });
}

// ---------------------------------------------------------------- brand setup
export async function saveBrandSetupAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const preset = s(fd, "preset");
    if (!["ecommerce", "leadgen", "paid_training"].includes(preset)) throw new AuthError("Choose a measurement preset", 400);
    const days = (k: string, min: number) => Math.max(min, intOrNull(fd, k) ?? min);
    await withSystem(async (tx) => {
      await tx`update brands set outcome_preset = ${preset}, language = ${s(fd, "language") === "taglish" ? "taglish" : "en"},
        insights_retention_days = ${days("insightsDays", 90)}, video_retention_days = ${days("videoDays", 30)}, crm_retention_days = ${days("crmDays", 30)}
        where id = ${brandId}`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "brand.settings_saved", target: brandId, detail: { preset } });
    });
    return "Brand settings saved.";
  });
}

/**
 * Create or edit one of a brand's named accounts: one Business Manager, ad account, Facebook Page and
 * pixel. The brand's grants follow; a new ad account is checked with Meta before anything can be created in it.
 */
export async function saveBrandAccountAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const id = s(fd, "accountId") || null;
    const bm = s(fd, "businessId");
    const r = await withSystem((tx) => saveBrandAccount(tx, {
      tenantId: u.tenantId, brandId, userId: u.id, id, name: s(fd, "name"),
      businessMetaId: bm === "_none" ? null : bm || null,
      adAccountAssetId: s(fd, "adAccountId"), pageAssetId: s(fd, "pageId"), datasetAssetId: s(fd, "pixelId") || null,
    }));
    return r.created ? "Account added. Its ad account is checked with Meta, then its reports start syncing." : "Account saved.";
  });
}

export async function deleteBrandAccountAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const name = await withSystem((tx) => deleteBrandAccount(tx, brandId, u.id, s(fd, "accountId")));
    return `${name} deleted. Its past reports stay; its ad account is no longer synced.`;
  });
}

/**
 * Take an asset that is in no account away from a brand. Its reports and history stay; syncing for a
 * removed ad account stops. Refused while something in progress still uses it.
 */
export async function removeAssetAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    return withSystem(async (tx) => {
      const [g] = await tx<{ id: string; kind: string; meta_id: string }[]>`select id, kind, meta_id from asset_grants where id = ${s(fd, "grantId")} and brand_id = ${brandId}`;
      if (!g) throw new AuthError("Not found for this brand", 404);
      const [acct] = await tx<{ name: string }[]>`select name from brand_accounts where brand_id = ${brandId}
        and ${g.meta_id} in (ad_account_meta_id, page_meta_id, coalesce(dataset_meta_id, '')) limit 1`;
      if (acct) throw new BrandAccountError(`${acct.name} uses this. Edit or delete that account instead.`);
      await assertRemovable(tx, brandId, g.kind, g.meta_id);
      await tx`delete from asset_grants where id = ${g.id}`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "asset.removed", target: g.meta_id, detail: { kind: g.kind } });
      const what = g.kind === "ad_account" ? "Ad account" : g.kind === "page" ? "Facebook Page" : g.kind === "dataset" ? "Pixel" : g.kind === "business" ? "Business Manager" : "Asset";
      return `${what} removed from this brand.${g.kind === "ad_account" ? " Its past reports stay; it is no longer synced." : ""}`;
    });
  });
}

// ---------------------------------------------------------------- videos and launches
export async function requestUploadAction(input: { brandId: string; offerId: string | null; filename: string; size: number; mime: string }): Promise<{ videoId: string; url: string } | { error: string }> {
  const user = await currentUser();
  if (!user) return { error: "Signed out" };
  try {
    requireRole(user, input.brandId, ["owner", "operator"]);
    if (!["video/mp4", "video/quicktime"].includes(input.mime)) return { error: "Upload an MP4 or MOV file" };
    if (input.size <= 0 || input.size > env().MAX_VIDEO_BYTES) return { error: "File is empty or larger than the allowed size" };
    return await withSystem(async (tx) => {
      const [v] = await tx<{ id: string }[]>`insert into videos (brand_id, offer_id, storage_key, original_filename, declared_size_bytes, mime, created_by)
        values (${input.brandId}, ${input.offerId || null}, 'pending', ${input.filename.slice(0, 200)}, ${input.size}, ${input.mime}, ${user.id}) returning id`;
      const key = brandKey(input.brandId, "videos", `${v.id}.${input.mime === "video/quicktime" ? "mov" : "mp4"}`);
      await tx`update videos set storage_key = ${key} where id = ${v.id}`;
      return { videoId: v.id, url: await signedUploadUrl(key, input.mime) };
    });
  } catch (e) {
    return { error: e instanceof AuthError ? e.message : "Could not start the upload" };
  }
}

export async function completeUploadAction(input: { brandId: string; videoId: string }): Promise<{ ok: true } | { error: string }> {
  const user = await currentUser();
  if (!user) return { error: "Signed out" };
  try {
    requireRole(user, input.brandId, ["owner", "operator"]);
    return await withSystem(async (tx) => {
      const [v] = await tx<{ storage_key: string; offer_id: string | null; declared_size_bytes: bigint }[]>`select storage_key, offer_id, declared_size_bytes from videos where id = ${input.videoId} and brand_id = ${input.brandId} and status = 'awaiting_upload'`;
      if (!v) return { error: "Upload not found" };
      const h = await headObject(v.storage_key);
      if (!h || BigInt(h.size) !== v.declared_size_bytes) return { error: "The file did not arrive completely. Upload it again." };
      await tx`update videos set status = 'uploaded', size_bytes = ${h.size} where id = ${input.videoId}`;
      await enqueue(tx, { kind: "process_video", lane: "media", brandId: input.brandId, tenantId: user.tenantId, priority: 50, payload: { videoId: input.videoId, offerId: v.offer_id, variantCount: 2 }, idempotencyKey: `process:${input.videoId}` });
      await audit(tx, { brandId: input.brandId, actor: `user:${user.id}`, action: "video.uploaded", target: input.videoId, detail: {} });
      return { ok: true as const };
    });
  } catch (e) {
    return { error: e instanceof AuthError ? e.message : "Could not finish the upload" };
  }
}

// ---------------------------------------------------------------- connections (tenant level)
export async function disconnectAction(fd: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login");
  let target = "/connections?msg=Disconnected.+The+token+and+the+data+obtained+with+it+were+deleted.";
  try {
    await disconnect(s(fd, "connectionId"), user);
  } catch (e) {
    target = `/connections?error=${encodeURIComponent(e instanceof OAuthError ? e.message : "Could not disconnect")}`;
  }
  redirect(target);
}

export async function disconnectGoogleAction(fd: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login");
  let target = "/connections?msg=Google+Drive+disconnected.+Files+already+in+your+Drive+stay+there.";
  try {
    if (!(user.isTenantAdmin || Object.values(user.roles).includes("owner"))) throw new GoogleOAuthError("Only owners can disconnect Google Drive");
    await disconnectGoogle(s(fd, "connectionId"), user);
  } catch (e) {
    target = `/connections?error=${encodeURIComponent(e instanceof GoogleOAuthError ? e.message : "Could not disconnect Google Drive")}`;
  }
  redirect(target);
}

// ---------------------------------------------------------------- offers (brand setup)
export async function saveOfferAction(fd: FormData) {
  return run(fd, ["owner"], async (u, brandId) => {
    const type = s(fd, "offerType");
    if (!["product", "lead_magnet", "course", "service", "event"].includes(type)) throw new AuthError("Choose an offer type", 400);
    const name = s(fd, "name");
    if (!name) throw new AuthError("Give the offer a name", 400);
    const currency = s(fd, "currency").toUpperCase() || null;
    // one claim per line, "id: text"; ids are what copy drafts cite
    const claims = s(fd, "claims").split("\n").map((l) => l.trim()).filter(Boolean).map((l, i) => {
      const m = l.match(/^([a-z0-9_-]{2,40})\s*:\s*(.+)$/i);
      return m ? { id: m[1], text: m[2].trim(), evidence_ids: [] } : { id: `c${i + 1}`, text: l, evidence_ids: [] };
    });
    const urls = list(fd, "approvedUrls");
    for (const url of urls) if (!/^https:\/\/[^\s]+$/.test(url)) throw new AuthError(`Landing pages must be full https:// URLs: ${url}`, 400);
    const description = s(fd, "description");
    const markets = list(fd, "markets").map((m) => m.toUpperCase());
    const { classifySpecialCategory } = await import("@/domain/compliance");
    const cat = classifySpecialCategory({ name, description, offer_type: type, markets });
    const vals = {
      name, description, type, markets, urls, currency,
      language: s(fd, "language") === "taglish" ? "taglish" : "en",
      price: s(fd, "price") && currency ? parseDecimalToMinor(s(fd, "price"), currency) : null,
      forbidden: list(fd, "forbidden"),
      page: s(fd, "pageId") || null, ig: s(fd, "igId") || null, event: s(fd, "conversionEvent") || null, dataset: s(fd, "datasetId") || null,
    };
    await withSystem(async (tx) => {
      const id = s(fd, "offerId");
      if (id) {
        await tx`update offers set name = ${vals.name}, description = ${vals.description}, offer_type = ${vals.type}, markets = ${vals.markets}, approved_urls = ${vals.urls},
          language = ${vals.language}, price_minor = ${vals.price}, currency = ${vals.currency}, approved_claims = ${tx.json(claims as never)}, forbidden_phrases = ${vals.forbidden},
          special_ad_category = ${cat.category}, category_rationale = ${cat.rationale}, default_page_meta_id = ${vals.page}, default_ig_meta_id = ${vals.ig},
          conversion_event = ${vals.event}, dataset_meta_id = ${vals.dataset} where id = ${id} and brand_id = ${brandId}`;
      } else {
        await tx`insert into offers (brand_id, name, description, offer_type, markets, approved_urls, language, price_minor, currency, approved_claims, forbidden_phrases,
          special_ad_category, category_rationale, default_page_meta_id, default_ig_meta_id, conversion_event, dataset_meta_id)
          values (${brandId}, ${vals.name}, ${vals.description}, ${vals.type}, ${vals.markets}, ${vals.urls}, ${vals.language}, ${vals.price}, ${vals.currency}, ${tx.json(claims as never)},
          ${vals.forbidden}, ${cat.category}, ${cat.rationale}, ${vals.page}, ${vals.ig}, ${vals.event}, ${vals.dataset})`;
      }
      await audit(tx, { brandId, actor: `user:${u.id}`, action: id ? "offer.updated" : "offer.created", target: id || vals.name, detail: { claims: claims.length, special_ad_category: cat.category } });
    });
    return cat.category === "NONE" ? "Offer saved." : `Offer saved. It looks like a special ad category (${cat.category}): ${cat.rationale}`;
  });
}

// ---------------------------------------------------------------- brands
/** Account admins add brands. The new brand starts in Observe mode with no ad account and no limits. */
export async function createBrandAction(fd: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login");
  let target: string;
  try {
    if (!user.isTenantAdmin) throw new AuthError("Only the account admin can add brands", 403);
    const id = await withSystem((tx) => createBrand(tx, user.tenantId, s(fd, "name"), user.id));
    target = `/b/${id}/settings/brand?msg=${encodeURIComponent("Brand added in Observe mode. Map its ad account and Page next.")}`;
  } catch (e) {
    const shown = e instanceof AuthError || e instanceof BrandError;
    if (!shown) log.warn("create brand failed", { error: e });
    target = `/connections?error=${encodeURIComponent(shown ? (e as Error).message : "That did not work. Nothing was changed.")}`;
  }
  redirect(target);
}
