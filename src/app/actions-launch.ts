"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { withSystem } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import { AuthError, requireRole, type SessionUser } from "@/server/auth";
import { currentUser } from "@/server/session";
import { brandKey, putObject } from "@/media/storage";
import { probeImage } from "@/media/process";
import {
  approveFolderBatch, chooseCover, createFolderBatch, getFolderBatch, queueScan, redraftCopy, saveFolderSettings, saveItemCopy, setExcluded, type FolderSettings,
} from "@/launch/batch";
import { createReuseBatch } from "@/reuse/post";
import { editAudience, regenerateAudiences, removeAudience, setAudienceIncluded } from "@/audience/edit";
import { recordLearning } from "@/audience/learn";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const UUID = /^[0-9a-f-]{36}$/i;
type Role = "owner" | "operator" | "approver";

async function who(fd: FormData, roles: Role[] = ["owner", "operator"]): Promise<{ user: SessionUser; brandId: string; role: string }> {
  const brandId = s(fd, "brandId");
  if (!UUID.test(brandId)) throw new AuthError("Unknown brand", 404);
  const user = await currentUser();
  if (!user) redirect("/login");
  const role = requireRole(user, brandId, roles);
  return { user, brandId, role };
}

function to(path: string, msg: { msg?: string; error?: string; hash?: string }): never {
  const u = new URL(path, "http://x");
  if (msg.msg) u.searchParams.set("msg", msg.msg);
  if (msg.error) u.searchParams.set("error", msg.error);
  revalidatePath(u.pathname);
  redirect(`${u.pathname}${u.search}${msg.hash ? `#${msg.hash}` : ""}`);
}

/** Run a change; a refusal the person can fix comes back as a message on the same page. */
async function attempt<T>(fn: () => Promise<T>, back: string, hash?: string): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError || (e as Error).name === "DriveError") to(back, { error: (e as Error).message, hash });
    throw e;
  }
}

const batchPage = (brandId: string, batchId: string) => `/b/${brandId}/creatives/launch/${batchId}`;

/** "Find files": links, Drive for desktop folders. Creates a batch and reads the files; nothing is sent to Meta. */
export async function createLaunchAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const lines = (k: string) => s(fd, k).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const back = `/b/${brandId}/creatives/launch`;
  const uploadsOnly = s(fd, "mode") === "upload";
  const id = await attempt(() => withSystem((tx) => createFolderBatch(tx, {
    brandId, userId: user.id, offerId: s(fd, "offerId"), name: s(fd, "name") || null, links: lines("links"), paths: lines("paths"), remember: s(fd, "remember") === "on", allowEmpty: uploadsOnly,
  })), back);
  to(batchPage(brandId, id), { msg: uploadsOnly ? "Batch created. Add files below; they go to your Google Drive first." : "Reading the files. Rows appear as each one is ready." });
}

export async function rescanAction(fd: FormData) {
  const { brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  await attempt(() => withSystem(async (tx) => {
    const b = await getFolderBatch(tx, batchId, brandId);
    if (!["preparing", "awaiting_approval"].includes(b.status)) throw new UserError("This batch was already approved");
    await queueScan(tx, brandId, batchId, "manual");
  }), batchPage(brandId, batchId));
  to(batchPage(brandId, batchId), { msg: "Reading the folders again. New files are added as drafts; nothing already here changes." });
}

export async function saveCopyAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const itemId = s(fd, "itemId");
  await attempt(() => withSystem((tx) => saveItemCopy(tx, brandId, itemId, { primaryText: s(fd, "primaryText"), headline: s(fd, "headline"), description: s(fd, "description"), ctaType: s(fd, "ctaType") }, user.id)), batchPage(brandId, batchId), `row-${itemId}`);
  to(batchPage(brandId, batchId), { msg: "Copy saved.", hash: `row-${itemId}` });
}

export async function redraftAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const itemId = s(fd, "itemId");
  await attempt(() => withSystem((tx) => redraftCopy(tx, brandId, itemId, user.id)), batchPage(brandId, batchId), `row-${itemId}`);
  to(batchPage(brandId, batchId), { msg: "Asked for new copy.", hash: `row-${itemId}` });
}

export async function coverFrameAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const itemId = s(fd, "itemId");
  await attempt(() => withSystem((tx) => chooseCover(tx, brandId, itemId, { ms: Number(s(fd, "ms")) }, user.id)), batchPage(brandId, batchId), `row-${itemId}`);
  to(batchPage(brandId, batchId), { msg: "Cover changed.", hash: `row-${itemId}` });
}

/** A cover image of your own (JPG or PNG, up to 8 MB, at least 600 px). Kept in Ads Pilot's storage, never made public. */
export async function coverUploadAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const itemId = s(fd, "itemId");
  const back = batchPage(brandId, batchId);
  const file = fd.get("cover");
  if (!(file instanceof File) || file.size === 0) to(back, { error: "Choose an image file for the cover", hash: `row-${itemId}` });
  if (file.size > 8 * 1024 * 1024) to(back, { error: "Cover images can be up to 8 MB", hash: `row-${itemId}` });
  if (!["image/jpeg", "image/png"].includes(file.type)) to(back, { error: "Use a JPG or PNG image for the cover", hash: `row-${itemId}` });
  const bytes = Buffer.from(await file.arrayBuffer());
  const probe = await probeImage(bytes).catch(() => null);
  if (!probe) to(back, { error: "That file could not be read as an image", hash: `row-${itemId}` });
  if (Math.min(probe.width, probe.height) < 600) to(back, { error: `The cover is ${probe.width}×${probe.height}; use at least 600 px on the short side`, hash: `row-${itemId}` });
  const key = brandKey(brandId, "covers", `upload-${itemId}-${Date.now()}.${file.type === "image/png" ? "png" : "jpg"}`);
  await putObject(key, bytes, file.type);
  await attempt(() => withSystem((tx) => chooseCover(tx, brandId, itemId, { uploadKey: key }, user.id)), back, `row-${itemId}`);
  to(back, { msg: "Your cover image is set.", hash: `row-${itemId}` });
}

export async function excludeAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const itemId = s(fd, "itemId");
  const out = s(fd, "excluded") === "1";
  await attempt(() => withSystem((tx) => setExcluded(tx, brandId, itemId, out, user.id)), batchPage(brandId, batchId), `row-${itemId}`);
  to(batchPage(brandId, batchId), { msg: out ? "Left out of this launch." : "Included again.", hash: `row-${itemId}` });
}

export async function saveSettingsAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const back = batchPage(brandId, batchId);
  const [acct] = await withSystem((tx) => tx<{ currency: string | null }[]>`select ma.currency from asset_grants ag join meta_assets ma on ma.id = ag.asset_id where ag.brand_id = ${brandId} and ag.kind = 'ad_account' and ag.meta_id = ${s(fd, "adAccountId")}`);
  if (!acct?.currency) to(back, { error: "Choose an ad account mapped to this brand (its currency must be known)", hash: "settings" });
  const currency = acct.currency;
  const budget = attemptSync(() => {
    const v = parseDecimalToMinor(s(fd, "budget").replace(/,/g, ""), currency);
    if (v === null) throw new Error("empty");
    return v;
  }, back, "Enter the budget as an amount, for example 500 or 1250.50");
  const placements = fd.getAll("placements").map(String);
  const settings: FolderSettings = {
    adAccountId: s(fd, "adAccountId"), pageId: s(fd, "pageId"), igId: s(fd, "igId") || null, destinationUrl: s(fd, "destinationUrl"),
    countries: s(fd, "countries").split(/[\s,]+/).filter(Boolean), ageMin: Number(s(fd, "ageMin") || 18), ageMax: Number(s(fd, "ageMax") || 65),
    placements: s(fd, "placementMode") === "manual" ? placements : "advantage", budgetBasis: s(fd, "budgetBasis") === "lifetime" ? "lifetime" : "daily", budgetMinor: budget,
    startDate: s(fd, "startDate"), startTime: s(fd, "startTime"), endDate: s(fd, "endDate"), endTime: s(fd, "endTime"),
    campaignMode: (["new", "existing_campaign", "existing_adset"].includes(s(fd, "campaignMode")) ? s(fd, "campaignMode") : "new") as FolderSettings["campaignMode"],
    campaignId: s(fd, "campaignId") || null, adsetId: s(fd, "adsetId") || null, namingPattern: s(fd, "namingPattern") || null,
    targetCpaMinor: s(fd, "targetCpa") ? attemptSync(() => {
      const v = parseDecimalToMinor(s(fd, "targetCpa").replace(/,/g, ""), currency);
      if (v === null || v <= 0n) throw new Error("bad");
      return v;
    }, back, "Enter the target cost per result as an amount, or leave it empty") : null,
    targetRoas: s(fd, "targetRoas") ? attemptSync(() => {
      const v = Number(s(fd, "targetRoas"));
      if (!Number.isFinite(v) || v <= 0 || v > 100) throw new Error("bad");
      return v;
    }, back, "Enter the target ROAS as a number such as 2.5, or leave it empty") : null,
  };
  await attempt(() => withSystem((tx) => saveFolderSettings(tx, brandId, batchId, settings, user.id)), back, "settings");
  to(back, { msg: "Settings saved. Review the rows, then approve.", hash: "approve" });
}

function attemptSync<T>(fn: () => T, back: string, message: string): T {
  try {
    return fn();
  } catch {
    to(back, { error: message, hash: "settings" });
  }
}

/** "Approve and schedule N ads": the one approval. Only owners and approvers. */
export async function approveLaunchAction(fd: FormData) {
  const { user, brandId, role } = await who(fd, ["owner", "approver"]);
  const batchId = s(fd, "batchId");
  const back = batchPage(brandId, batchId);
  if (s(fd, "confirm") !== "on") to(back, { error: "Tick the box to confirm the budget and schedule", hash: "approve" });
  const r = await attempt(() => withSystem((tx) => approveFolderBatch(tx, brandId, batchId, Number(s(fd, "version")), { id: user.id, role }, s(fd, "note"))), back, "approve");
  to(back, { msg: `Approved ${r.ads} ad${r.ads === 1 ? "" : "s"}. They are being created paused on Meta and read back before anything is scheduled.` });
}

// ---------------------------------------------------------------------------- existing posts and audience tests

/** "Use existing post" / "Test new audience" from Creative detail: a draft batch for that post. Nothing is sent. */
export async function createReuseAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const purpose = s(fd, "purpose") === "audience_test" ? "audience_test" : "reuse_post";
  const back = s(fd, "back").startsWith(`/b/${brandId}/`) ? s(fd, "back") : `/b/${brandId}/creatives`;
  const id = await attempt(() => withSystem((tx) => createReuseBatch(tx, { brandId, userId: user.id, offerId: s(fd, "offerId"), assetId: s(fd, "assetId"), purpose })), back);
  to(batchPage(brandId, id), { msg: purpose === "audience_test" ? "Check the settings and save them; audiences are then proposed from your ad account and Meta's Targeting Search." : "Check the settings and save them; the post is then checked with Meta.", hash: "settings" });
}

export async function audienceIncludeAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const id = s(fd, "audienceId");
  const on = s(fd, "include") === "1";
  await attempt(() => withSystem((tx) => setAudienceIncluded(tx, brandId, id, on, user.id)), batchPage(brandId, batchId), `aud-${id}`);
  to(batchPage(brandId, batchId), { msg: on ? "Added to the test." : "Left out of the test.", hash: `aud-${id}` });
}

export async function audienceEditAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  const id = s(fd, "audienceId");
  const back = batchPage(brandId, batchId);
  const currency = s(fd, "currency");
  const budget = attemptSync(() => {
    const v = parseDecimalToMinor(s(fd, "budget").replace(/,/g, ""), currency);
    if (v === null) throw new Error("empty");
    return v;
  }, back, "Enter the ad set's daily budget as an amount");
  const keep = new Set(fd.getAll("keep").map(String));
  const all = fd.getAll("ids").map(String);
  await attempt(() => withSystem((tx) => editAudience(tx, brandId, id, { name: s(fd, "name"), budgetMinor: budget, dropIds: all.filter((x) => !keep.has(x)) }, user.id)), back, `aud-${id}`);
  to(back, { msg: "Audience saved. Approve again to include the change.", hash: `aud-${id}` });
}

export async function audienceRemoveAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  await attempt(() => withSystem((tx) => removeAudience(tx, brandId, s(fd, "audienceId"), user.id)), batchPage(brandId, batchId), "audiences");
  to(batchPage(brandId, batchId), { msg: "Audience removed from the proposal.", hash: "audiences" });
}

export async function audienceRegenerateAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const batchId = s(fd, "batchId");
  await attempt(() => withSystem((tx) => regenerateAudiences(tx, brandId, batchId, user.id)), batchPage(brandId, batchId), "audiences");
  to(batchPage(brandId, batchId), { msg: "Proposing again from fresh data. Your earlier edits to these proposals are replaced.", hash: "audiences" });
}

/** "Save what this test showed": a new, versioned learning for the brand. */
export async function saveLearningAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const back = s(fd, "back").startsWith(`/b/${brandId}/`) ? s(fd, "back") : `/b/${brandId}/campaigns`;
  const accounts = (await withSystem((tx) => tx<{ meta_id: string }[]>`select meta_id from asset_grants where brand_id = ${brandId} and kind = 'ad_account'`)).map((a) => a.meta_id);
  const r = await attempt(() => withSystem((tx) => recordLearning(tx, brandId, s(fd, "batchId"), user.id, accounts)), back, "audience-test");
  to(back, { msg: `Saved as learning ${r.version}. The next audience proposals for this brand see it.`, hash: "audience-test" });
}
