import { randomUUID } from "node:crypto";
import type { Db } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { draftVariants, deterministicScreening, type OfferRow, type VideoRow } from "@/agents/copywriter";
import { audit, raiseAlert, resolveAlert } from "@/domain/audit";
import { accountContext, preflight } from "@/domain/guards";
import { reserveBudget } from "@/domain/budget";
import { effectivePolicy } from "@/domain/policy";
import { activeAuthorization } from "@/cycle/authorization";
import { localDate } from "@/domain/slots";
import { presetDef, type Preset } from "@/domain/measurement";
import { createProposal, decideProposal, type ProposalRow } from "@/domain/proposals";
import { resolveLocal } from "@/domain/slots";
import { checkLocalPath, parseDriveLink } from "./sources";
import { newDailyMinor } from "./publish";

/**
 * Launch from folder, steps 2-4: review rows, batch settings, one approval.
 *
 * A folder batch is a schedule batch of kind 'folder'. Its settings are saved as a launch template
 * of kind 'batch' (versioned like every template), each file is a schedule item with its own copy
 * variant and cover, and the whole batch is approved once: one proposal covers exactly the rows,
 * copy, covers, settings and budget the person saw. Any later edit raises the batch version, and an
 * approval for an older version is void. Nothing here talks to Meta.
 */

export class LaunchError extends UserError {}

export const MAX_ADS_PER_ADSET = 50;
export const CTA_TYPES = ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "ORDER_NOW", "GET_OFFER", "BOOK_NOW", "CONTACT_US", "DOWNLOAD", "SUBSCRIBE", "APPLY_NOW", "WATCH_MORE"] as const;

export interface FolderBatchRow {
  id: string;
  brand_id: string;
  kind: string;
  purpose: "reuse_post" | "audience_test" | "discovery" | null;
  requested_by: string;
  source_asset_id: string | null;
  name: string | null;
  status: string;
  version: number;
  offer_id: string | null;
  template_id: string | null;
  template_version: number | null;
  proposal_id: string | null;
  launch_id: string | null;
  plan_id: string | null;
  target_cpa_minor: bigint | null;
  target_roas: string | null;
  scan: Record<string, unknown>;
  created_at: Date;
  approved_at: Date | null;
}

// ---------------------------------------------------------------------------- creation

export interface NewBatchInput {
  brandId: string;
  userId: string;
  offerId: string;
  name?: string | null;
  links: string[];
  paths: string[];
  remember: boolean;
  /** Uploads are added after the batch exists, so a batch may start with no link or folder. */
  allowEmpty?: boolean;
}

export async function createFolderBatch(db: Db, i: NewBatchInput): Promise<string> {
  const [offer] = await db<{ id: string; brand_id: string; name: string }[]>`select id, brand_id, name from offers where id = ${i.offerId}`;
  if (!offer || offer.brand_id !== i.brandId) throw new LaunchError("Choose the offer these ads are for");
  const links = i.links.map((s) => s.trim()).filter(Boolean);
  const paths = i.paths.map((s) => s.trim()).filter(Boolean);
  if (links.length + paths.length === 0 && !i.allowEmpty) throw new LaunchError("Paste at least one Google Drive link, enter a Drive for desktop folder, or upload files");
  if (links.length + paths.length > 20) throw new LaunchError("At most 20 links and folders per batch");
  const parsed = links.map((l, n) => {
    const r = parseDriveLink(l);
    if ("error" in r) throw new LaunchError(`Link ${n + 1}: ${r.error}`);
    return { input: l, id: r.id };
  });
  for (const [n, p] of paths.entries()) {
    const r = checkLocalPath(p);
    if ("error" in r) throw new LaunchError(`Folder ${n + 1}: ${r.error}`);
  }
  const today = new Date().toISOString().slice(0, 10);
  const [b] = await db<{ id: string }[]>`insert into schedule_batches (brand_id, kind, template_id, template_version, source, requested_by, idempotency_key, name, offer_id, status)
    values (${i.brandId}, 'folder', null, null, 'folder', ${`user:${i.userId}`}, ${`folder:${randomUUID()}`}, ${(i.name?.trim() || `${offer.name} · ${today}`).slice(0, 120)}, ${offer.id}, 'preparing') returning id`;
  for (const l of parsed) await db`insert into launch_sources (brand_id, batch_id, kind, input, drive_item_id, remember, created_by) values (${i.brandId}, ${b.id}, 'drive_link', ${l.input.slice(0, 500)}, ${l.id}, ${i.remember}, ${i.userId})`;
  for (const p of paths) await db`insert into launch_sources (brand_id, batch_id, kind, input, remember, created_by) values (${i.brandId}, ${b.id}, 'local_path', ${p.slice(0, 500)}, ${i.remember}, ${i.userId})`;
  if (parsed.length + paths.length > 0) await queueScan(db, i.brandId, b.id, "created");
  else await db`update schedule_batches set status = 'awaiting_approval' where id = ${b.id}`;
  await audit(db, { brandId: i.brandId, actor: `user:${i.userId}`, action: "launch.batch_created", target: b.id, detail: { links: parsed.length, folders: paths.length, remember: i.remember } });
  return b.id;
}

export async function queueScan(db: Db, brandId: string, batchId: string, reason: string) {
  await db`update schedule_batches set status = case when status in ('awaiting_approval','preparing') then 'preparing' else status end, updated_at = now() where id = ${batchId}`;
  await enqueue(db, { kind: "launch_scan", lane: "media", brandId, priority: 35, payload: { batchId }, idempotencyKey: `launch_scan:${batchId}:${reason}:${Date.now()}` });
}

export async function getFolderBatch(db: Db, batchId: string, brandId?: string): Promise<FolderBatchRow> {
  const [b] = await db<FolderBatchRow[]>`select * from schedule_batches where id = ${batchId} and kind in ('folder', 'reuse')`;
  if (!b || (brandId && b.brand_id !== brandId)) throw new LaunchError("Launch batch not found");
  return b;
}

// ---------------------------------------------------------------------------- rows

/** Add a media row to the batch (once), with its copy and default cover. */
export async function prepareItem(tx: Db, batchId: string, videoId: string, note: string | null): Promise<string | null> {
  const b = await getFolderBatch(tx, batchId);
  const [existing] = await tx<{ id: string }[]>`select id from schedule_items where batch_id = ${batchId} and video_id = ${videoId}`;
  if (existing) return existing.id;
  const [v] = await tx<{ media_kind: string; storage_key: string; cover_candidates: Array<{ t_ms: number; key: string }>; status: string }[]>`select media_kind, storage_key, cover_candidates, status from videos where id = ${videoId}`;
  const t = b.template_id ? await tx<{ timezone: string; currency: string }[]>`select timezone, currency from launch_templates where id = ${b.template_id}` : [];
  const cover = v.media_kind === "image" ? { key: v.storage_key, kind: "image", ms: null } : v.cover_candidates[0] ? { key: v.cover_candidates[0].key, kind: "auto", ms: v.cover_candidates[0].t_ms } : { key: null, kind: null, ms: null };
  const [it] = await tx<{ id: string }[]>`insert into schedule_items (batch_id, brand_id, template_id, video_id, timezone, daily_budget_minor, currency, max_commitment_minor, status, status_reason, cover_key, cover_kind, cover_ms)
    values (${batchId}, ${b.brand_id}, ${b.template_id}, ${videoId}, ${t[0]?.timezone ?? "UTC"}, 0, ${t[0]?.currency ?? ""}, 0, 'draft', ${note ?? "Preparing"}, ${cover.key}, ${cover.kind}, ${cover.ms})
    returning id`;
  await tx`insert into schedule_events (item_id, brand_id, to_status, version, reason, actor) values (${it.id}, ${b.brand_id}, 'draft', 1, ${note ?? "Found in the folder"}, 'system:launch')`;
  if (v.media_kind === "video" && v.status === "ready" && !v.cover_candidates.length) {
    await enqueue(tx, { kind: "launch_covers", lane: "media", brandId: b.brand_id, priority: 35, payload: { itemId: it.id, videoId }, idempotencyKey: `launch_covers:${videoId}` });
  }
  await draftCopy(tx, it.id, b, videoId, "system:launch");
  if (note) await tx`update schedule_items set status_reason = ${note} where id = ${it.id} and status = 'draft'`;
  await refreshReadiness(tx, it.id, note);
  return it.id;
}

/** AI caption for one row. If the model is unavailable the row opens for manual copy; nothing canned is used in its place. */
async function draftCopy(tx: Db, itemId: string, b: FolderBatchRow, videoId: string, actor: string): Promise<void> {
  if (!b.offer_id) return;
  const [reuse] = await tx<{ id: string }[]>`select id from variants where video_id = ${videoId} and offer_id = ${b.offer_id} and superseded_by is null and internal_screening <> 'failed' order by created_at desc limit 1`;
  if (reuse) {
    await tx`update schedule_items set variant_id = ${reuse.id} where id = ${itemId}`;
    return;
  }
  const attempt = async (sp: Db) => draftVariants(sp, videoId, b.offer_id!, 1, actor === "system:launch" ? "agent:copywriter" : actor);
  try {
    const ids = await ("begin" in tx ? (tx as unknown as { begin: (f: (s: Db) => Promise<string[]>) => Promise<string[]> }).begin(attempt) : (tx as unknown as { savepoint: (f: (s: Db) => Promise<string[]>) => Promise<string[]> }).savepoint(attempt));
    if (ids[0]) await tx`update schedule_items set variant_id = ${ids[0]} where id = ${itemId}`;
  } catch (err) {
    const why = (err as Error).message.slice(0, 200);
    await tx`update schedule_items set status_reason = ${`AI copy is unavailable right now (${why}). Write the primary text and headline yourself; the row is ready once they are filled in.`} where id = ${itemId}`;
    await tx`update schedule_items set result = coalesce(result, '{}'::jsonb) || ${tx.json({ copy_error: why } as never)} where id = ${itemId}`;
  }
}

/** A row is ready when its media is processed, its copy passed (or needs a person's look) and it has a cover. */
export async function refreshReadiness(tx: Db, itemId: string, note: string | null = null): Promise<string> {
  const [r] = await tx<{ status: string; variant_id: string | null; cover_key: string | null; media_status: string | null; media_kind: string | null; screening: string | null; reason: string | null;
    source_post_id: string | null; source_ig_media_id: string | null; eligibility: { ok: boolean; reasons: string[]; live: unknown } | null; template_id: string | null }[]>`
    select i.status, i.variant_id, i.cover_key, v.status as media_status, v.media_kind, va.internal_screening as screening, i.status_reason as reason, i.source_post_id, i.source_ig_media_id, i.eligibility, i.template_id
    from schedule_items i left join videos v on v.id = i.video_id left join variants va on va.id = i.variant_id where i.id = ${itemId}`;
  if (!["draft", "review_pending"].includes(r.status)) return r.status;
  let missing: string | null = null;
  if (r.source_post_id || r.source_ig_media_id) {
    // an existing post (a Page post, or an Instagram post from its own media id): no copy or cover to write; it must pass
    // the eligibility check for these settings
    const what = r.source_ig_media_id ? "This Instagram post" : "This post";
    if (!r.template_id || !r.eligibility) missing = "Fill in the settings; the post is checked against them";
    else if (!r.eligibility.ok) missing = `${what} can't be used with these settings: ${r.eligibility.reasons.join(" ")}`;
    else if (!r.eligibility.live) missing = "Checking the post with Meta…";
    const to = missing ? "draft" : "review_pending";
    const reason = missing ?? (r.reason?.startsWith("Not sent:") ? r.reason : r.source_ig_media_id ? "Ready: the Instagram post is used as it is, from its own media id" : "Ready: the existing post is used as it is, with its likes and comments");
    if (to !== r.status || reason !== r.reason) await tx`update schedule_items set status = ${to}, status_reason = ${reason}, updated_at = now() where id = ${itemId}`;
    return to;
  }
  if (r.media_status !== "ready") missing = `The file is ${r.media_status ?? "missing"}`;
  else if (!r.variant_id) missing = r.reason?.startsWith("AI copy is unavailable") ? r.reason : "Write the primary text and headline";
  else if (r.screening === "failed") missing = "The copy failed the claims check: edit it";
  else if (!r.cover_key) missing = "Choose a cover frame";
  const to = missing ? "draft" : "review_pending";
  const reason = missing ?? (r.reason?.startsWith("Not sent:") ? r.reason : r.screening === "needs_review" ? "Ready: the claims check asks you to read the copy before approving" : note ? `Ready. ${note}` : "Ready for approval");
  if (to !== r.status || reason !== r.reason) await tx`update schedule_items set status = ${to}, status_reason = ${reason}, updated_at = now() where id = ${itemId}`;
  return to;
}

/** Job: frames for a reused older video, then the row's default cover and readiness. */
export async function fillCovers(tx: Db, itemId: string, covers: Array<{ t_ms: number; key: string }>): Promise<void> {
  if (!covers[0]) return;
  await tx`update schedule_items set cover_key = ${covers[0].key}, cover_kind = 'auto', cover_ms = ${covers[0].t_ms} where id = ${itemId} and cover_key is null`;
  await refreshReadiness(tx, itemId);
}

/** Any change after review voids the approval: the batch version moves and the person approves again. */
export async function bumpBatch(tx: Db, batchId: string, actor: string, reason: string) {
  const b = await getFolderBatch(tx, batchId);
  if (["scheduling", "scheduled", "partially_failed", "completed"].includes(b.status)) throw new LaunchError("This batch was already sent to Meta. Change the ads in Ads Manager, or start a new batch.");
  await tx`update schedule_batches set version = version + 1, status = case when status in ('approved','failed') then 'awaiting_approval' else status end, updated_at = now() where id = ${batchId}`;
  if (b.status === "approved" || b.proposal_id) {
    await tx`update schedule_items set status = 'review_pending', status_reason = 'Changed after approval: approve again', version = version + 1 where batch_id = ${batchId} and status = 'queued'`;
    if (b.proposal_id) await tx`update proposals set status = 'cancelled', status_reason = ${`Changed after approval: ${reason}`} where id = ${b.proposal_id} and status in ('pending','approved')`;
    await tx`update schedule_batches set proposal_id = null where id = ${batchId}`;
    await audit(tx, { brandId: b.brand_id, actor, action: "launch.approval_voided", target: batchId, detail: { reason } });
  }
}

/** A test the daily cycle prepared is reviewed on the Autopilot page and sent only by the 10 PM run (R17), never edited or approved here. */
export const CYCLE_BATCH_LOCKED = "This test belongs to tonight's plan; review it on the Autopilot page";
export function refuseCycleBatch(b: { requested_by: string | null }): void {
  if (b.requested_by === "agent:cycle") throw new LaunchError(CYCLE_BATCH_LOCKED);
}

async function itemForEdit(tx: Db, itemId: string, brandId: string) {
  const [it] = await tx<{ id: string; batch_id: string; brand_id: string; video_id: string; status: string; version: number; variant_id: string | null; requested_by: string | null }[]>`
    select i.id, i.batch_id, i.brand_id, i.video_id, i.status, i.version, i.variant_id, b.requested_by from schedule_items i join schedule_batches b on b.id = i.batch_id
    where i.id = ${itemId} and i.brand_id = ${brandId}`;
  if (!it) throw new LaunchError("Row not found");
  refuseCycleBatch(it);
  if (!["draft", "review_pending", "excluded", "queued", "missed", "failed"].includes(it.status)) throw new LaunchError(`This ad is ${it.status.replace(/_/g, " ")} and can no longer be edited here`);
  return it;
}

export interface CopyInput {
  primaryText: string;
  headline: string;
  description?: string;
  ctaType: string;
}

/** Save edited copy as a new variant (the old one is kept and marked superseded). */
export async function saveItemCopy(tx: Db, brandId: string, itemId: string, c: CopyInput, userId: string): Promise<void> {
  const it = await itemForEdit(tx, itemId, brandId);
  const primary = c.primaryText.trim();
  const headline = c.headline.trim();
  if (!primary || !headline) throw new LaunchError("Primary text and headline are both needed");
  if (primary.length > 2000 || headline.length > 255 || (c.description ?? "").length > 255) throw new LaunchError("Copy is too long (primary text 2,000, headline and description 255 characters)");
  if (!(CTA_TYPES as readonly string[]).includes(c.ctaType)) throw new LaunchError("Choose a call to action from the list");
  const b = await getFolderBatch(tx, it.batch_id);
  const [offer] = await tx<OfferRow[]>`select * from offers where id = ${b.offer_id}`;
  const [video] = await tx<VideoRow[]>`select * from videos where id = ${it.video_id}`;
  const prev = it.variant_id ? (await tx<{ primary_text: string; headline: string; description: string; cta_type: string; claim_ids: string[] }[]>`select primary_text, headline, description, cta_type, claim_ids from variants where id = ${it.variant_id}`)[0] : null;
  if (prev && prev.primary_text === primary && prev.headline === headline && prev.description === (c.description ?? "").trim() && prev.cta_type === c.ctaType) return;
  const evidence = await tx<{ kind: string }[]>`select kind from evidence where offer_id = ${offer.id} and approved_at is not null and (valid_until is null or valid_until > now())`;
  const v = { primary_text: primary, headline, description: (c.description ?? "").trim(), claim_ids: prev?.claim_ids ?? [] };
  const screening = deterministicScreening(offer, video, v, evidence.map((e) => e.kind));
  const [row] = await tx<{ id: string }[]>`insert into variants (brand_id, video_id, offer_id, label, primary_text, headline, description, cta_type, language, claim_ids, internal_screening, screening, created_by)
    values (${brandId}, ${it.video_id}, ${offer.id}, ${"Edited"}, ${primary}, ${headline}, ${v.description}, ${c.ctaType}, ${offer.language}, ${v.claim_ids}, ${screening.status}, ${tx.json(screening as never)}, ${`user:${userId}`}) returning id`;
  if (it.variant_id) await tx`update variants set superseded_by = ${row.id} where id = ${it.variant_id}`;
  await tx`update schedule_items set variant_id = ${row.id}, version = version + 1, updated_at = now() where id = ${itemId}`;
  await bumpBatch(tx, it.batch_id, `user:${userId}`, "copy edited");
  await refreshReadiness(tx, itemId);
  await audit(tx, { brandId, actor: `user:${userId}`, action: "launch.copy_edited", target: itemId, detail: { variant: row.id, screening: screening.status } });
}

/** Pick another of the six frames, or an uploaded image, as the video's cover. */
export async function chooseCover(tx: Db, brandId: string, itemId: string, choice: { ms: number } | { uploadKey: string }, userId: string): Promise<void> {
  const it = await itemForEdit(tx, itemId, brandId);
  const [v] = await tx<{ media_kind: string; cover_candidates: Array<{ t_ms: number; key: string }> }[]>`select media_kind, cover_candidates from videos where id = ${it.video_id}`;
  if (v.media_kind === "image") throw new LaunchError("An image ad uses the image itself; there is no separate cover");
  let key: string;
  let kind: "frame" | "upload";
  let ms: number | null = null;
  if ("ms" in choice) {
    const c = v.cover_candidates.find((x) => x.t_ms === choice.ms);
    if (!c) throw new LaunchError("That frame is not one of this video's cover frames");
    key = c.key;
    kind = "frame";
    ms = c.t_ms;
  } else {
    if (!choice.uploadKey.startsWith(`brands/${brandId}/covers/`)) throw new LaunchError("Upload the cover again");
    key = choice.uploadKey;
    kind = "upload";
  }
  await tx`update schedule_items set cover_key = ${key}, cover_kind = ${kind}, cover_ms = ${ms}, version = version + 1, updated_at = now() where id = ${itemId}`;
  await bumpBatch(tx, it.batch_id, `user:${userId}`, "cover changed");
  await refreshReadiness(tx, itemId);
  await audit(tx, { brandId, actor: `user:${userId}`, action: "launch.cover_changed", target: itemId, detail: { kind, ms } });
}

export async function setExcluded(tx: Db, brandId: string, itemId: string, excluded: boolean, userId: string): Promise<void> {
  const it = await itemForEdit(tx, itemId, brandId);
  if (excluded && it.status === "excluded") return;
  if (!excluded && it.status !== "excluded") return;
  await tx`update schedule_items set status = ${excluded ? "excluded" : "draft"}, status_reason = ${excluded ? "Left out by you" : "Included again"}, version = version + 1, updated_at = now() where id = ${itemId}`;
  await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, actor) values (${itemId}, ${brandId}, ${it.status}, ${excluded ? "excluded" : "draft"}, ${it.version + 1}, ${excluded ? "Excluded" : "Included again"}, ${`user:${userId}`})`;
  await bumpBatch(tx, it.batch_id, `user:${userId}`, excluded ? "row excluded" : "row included");
  if (!excluded) await refreshReadiness(tx, itemId);
}

/** Ask the copywriter again for one row (needs the AI to be available). */
export async function redraftCopy(tx: Db, brandId: string, itemId: string, userId: string): Promise<void> {
  const it = await itemForEdit(tx, itemId, brandId);
  const b = await getFolderBatch(tx, it.batch_id);
  if (it.variant_id) await tx`update variants set superseded_by = variants.id where id = ${it.variant_id} and superseded_by is null`;
  await tx`update schedule_items set variant_id = null, version = version + 1 where id = ${itemId}`;
  await draftCopy(tx, itemId, b, it.video_id, `user:${userId}`);
  await bumpBatch(tx, it.batch_id, `user:${userId}`, "copy redrafted");
  await refreshReadiness(tx, itemId);
}

// ---------------------------------------------------------------------------- settings

export interface FolderSettings {
  adAccountId: string;
  pageId: string;
  igId?: string | null;
  destinationUrl: string;
  countries: string[];
  ageMin: number;
  ageMax: number;
  placements: "advantage" | string[];
  budgetBasis: "daily" | "lifetime";
  budgetMinor: bigint;
  /** Account-local date and time, "YYYY-MM-DD" + "HH:MM". */
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  campaignMode: "new" | "existing_campaign" | "existing_adset";
  campaignId?: string | null;
  adsetId?: string | null;
  namingPattern?: string | null;
  /** audience tests: optional goal, used to size the test (never to raise spend) */
  targetCpaMinor?: bigint | null;
  targetRoas?: number | null;
}

function toInstant(date: string, time: string, tz: string, label: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new LaunchError(`Enter the ${label} date and time`);
  const r = resolveLocal(date, time, tz);
  if (r.kind === "nonexistent") throw new LaunchError(`${date} ${time} does not exist in ${tz} (the clocks skip it). Choose another ${label} time.`);
  return r.kind === "exact" ? r.utc : r.earlier;
}

/** Save the batch settings as a versioned launch template of kind 'batch'. Every value is checked against mapped, verified assets. */
/** opts.system: Autopilot or the daily cycle saving the settings of its own test (never a person's edit). */
export async function saveFolderSettings(tx: Db, brandId: string, batchId: string, s: FolderSettings, userId: string, opts: { system?: boolean } = {}): Promise<{ templateId: string; version: number }> {
  const b = await getFolderBatch(tx, batchId, brandId);
  if (!opts.system) refuseCycleBatch(b);
  if (!b.offer_id) throw new LaunchError("Choose the offer first");
  const [offer] = await tx<{ id: string; name: string; approved_urls: string[]; markets: string[]; dataset_meta_id: string | null; conversion_event: string | null; special_ad_category: string }[]>`
    select id, name, approved_urls, markets, dataset_meta_id, conversion_event, special_ad_category from offers where id = ${b.offer_id}`;
  const ctx = await accountContext(tx, brandId, s.adAccountId);
  if (!ctx) throw new LaunchError("That ad account is not mapped to this brand");
  if (!ctx.currency || !ctx.timezone) throw new LaunchError("The account's currency or time zone is unknown: sync the account first");
  const page = await tx`select 1 from asset_grants where brand_id = ${brandId} and kind = 'page' and meta_id = ${s.pageId}`;
  if (!page.length) throw new LaunchError("That Page is not mapped to this brand");
  if (!offer.approved_urls.includes(s.destinationUrl)) throw new LaunchError("The landing page must be one of the offer's approved links");
  if (!/^https:\/\//.test(s.destinationUrl)) throw new LaunchError("The landing page must start with https://");
  const [br] = await tx<{ outcome_preset: Preset | null }[]>`select outcome_preset from brands where id = ${brandId}`;
  const preset = presetDef(br?.outcome_preset ?? "ecommerce");
  if (preset.optimizationGoal !== "LEAD_GENERATION" && !offer.dataset_meta_id) throw new LaunchError("The offer has no pixel (dataset) for its conversion event. Add it to the offer first.");
  const countries = s.countries.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (!countries.length) throw new LaunchError("Choose at least one country to target");
  const special = offer.special_ad_category !== "NONE";
  if (offer.special_ad_category === "REVIEW_REQUIRED") throw new LaunchError("This offer's special ad category needs a person's review before any launch");
  const ageMin = special ? 18 : s.ageMin;
  const ageMax = special ? 65 : s.ageMax;
  if (ageMin < 18 || ageMax > 65 || ageMin > ageMax) throw new LaunchError("Age range must be within 18-65");
  if (s.budgetMinor <= 0n) throw new LaunchError("Enter the budget");
  const tz = ctx.timezone;
  const start = toInstant(s.startDate, s.startTime, tz, "start");
  const end = toInstant(s.endDate, s.endTime, tz, "end");
  const now = await appNow(tx);
  if (start.getTime() < now.getTime() + 15 * 60_000) throw new LaunchError("Start at least 15 minutes from now, so Meta has time to review the ads");
  if (end.getTime() - start.getTime() < 24 * 3_600_000) throw new LaunchError("Run for at least 24 hours");
  if (end.getTime() - start.getTime() > 90 * 86_400_000) throw new LaunchError("Run for at most 90 days in one batch");
  const days = Math.ceil((end.getTime() - start.getTime()) / 86_400_000);

  let parentCampaign: string | null = null;
  let existingAdset: string | null = null;
  if (s.campaignMode === "existing_campaign") {
    const [c] = await tx<{ meta_id: string; daily_budget_minor: bigint | null; lifetime_budget_minor: bigint | null; effective_status: string | null }[]>`
      select meta_id, daily_budget_minor, lifetime_budget_minor, effective_status from meta_objects where brand_id = ${brandId} and level = 'campaign' and meta_id = ${s.campaignId ?? ""} and ad_account_meta_id = ${s.adAccountId}`;
    if (!c) throw new LaunchError("Choose a campaign from this ad account");
    if (c.daily_budget_minor !== null || c.lifetime_budget_minor !== null) throw new LaunchError("That campaign sets its own budget (campaign budget), so a new ad set cannot have this budget. Pick one of its ad sets instead, or a campaign without a campaign budget.");
    parentCampaign = c.meta_id;
  } else if (s.campaignMode === "existing_adset") {
    if (b.purpose === "audience_test") throw new LaunchError("An audience test needs its own ad set per audience: choose a new campaign or an existing campaign, not an existing ad set");
    const [a] = await tx<{ meta_id: string; campaign_meta_id: string | null; ad_account_meta_id: string }[]>`
      select meta_id, campaign_meta_id, ad_account_meta_id from meta_objects where brand_id = ${brandId} and level = 'adset' and meta_id = ${s.adsetId ?? ""} and ad_account_meta_id = ${s.adAccountId}`;
    if (!a) throw new LaunchError("Choose an ad set from this ad account");
    existingAdset = a.meta_id;
    parentCampaign = a.campaign_meta_id;
  }
  const placements = s.placements === "advantage" ? "advantage" : { publisher_platforms: s.placements.filter((p) => ["facebook", "instagram", "audience_network", "messenger"].includes(p)) };
  if (placements !== "advantage" && placements.publisher_platforms.length === 0) throw new LaunchError("Choose at least one placement, or Advantage+ placements");
  const daily = s.budgetBasis === "daily" ? s.budgetMinor : (s.budgetMinor + BigInt(days) - 1n) / BigInt(days);
  const lifetime = s.budgetBasis === "lifetime" ? s.budgetMinor : null;
  const naming = (s.namingPattern?.trim() || "{offer} · {batch} · {date}").slice(0, 120);
  const values = {
    name: `Launch: ${b.name ?? batchId}`.slice(0, 120), objective: preset.objective, optimization_goal: preset.optimizationGoal, custom_event_type: preset.metaOptimizationEvent,
    conversion_event: offer.conversion_event ?? preset.metaOptimizationEvent, dataset: preset.optimizationGoal === "LEAD_GENERATION" ? null : offer.dataset_meta_id,
  };
  const duration = Math.round((end.getTime() - start.getTime()) / 3_600_000);
  let templateId = b.template_id;
  let version = 1;
  if (templateId) {
    const [t] = await tx<{ version: number }[]>`update launch_templates set version = version + 1, offer_id = ${offer.id}, name = ${values.name}, objective = ${values.objective}, optimization_goal = ${values.optimization_goal},
        custom_event_type = ${values.custom_event_type}, conversion_event = ${values.conversion_event}, ad_account_meta_id = ${s.adAccountId}, page_meta_id = ${s.pageId}, ig_meta_id = ${s.igId ?? null},
        dataset_meta_id = ${values.dataset}, destination_url = ${s.destinationUrl}, parent_campaign_meta_id = ${parentCampaign}, existing_adset_meta_id = ${existingAdset}, placements = ${tx.json(placements as never)},
        countries = ${countries}, age_min = ${ageMin}, age_max = ${ageMax}, naming_pattern = ${naming}, test_daily_budget_minor = ${daily}, budget_basis = ${s.budgetBasis}, lifetime_budget_minor = ${lifetime},
        currency = ${ctx.currency}, timezone = ${tz}, start_at = ${start}, end_at = ${end}, duration_hours = ${duration}, updated_at = now()
      where id = ${templateId} and kind = 'batch' returning version`;
    version = t.version;
  } else {
    const [t] = await tx<{ id: string; version: number }[]>`insert into launch_templates (brand_id, offer_id, name, kind, objective, optimization_goal, custom_event_type, conversion_event, ad_account_meta_id, page_meta_id,
        ig_meta_id, dataset_meta_id, destination_url, parent_campaign_meta_id, existing_adset_meta_id, placements, countries, age_min, age_max, naming_pattern, test_daily_budget_minor, budget_basis,
        lifetime_budget_minor, currency, timezone, slot_rules, duration_hours, review_lead_hours, max_simultaneous_tests, missed_slot_behavior, start_at, end_at, created_by)
      values (${brandId}, ${offer.id}, ${values.name}, 'batch', ${values.objective}, ${values.optimization_goal}, ${values.custom_event_type}, ${values.conversion_event}, ${s.adAccountId}, ${s.pageId},
        ${s.igId ?? null}, ${values.dataset}, ${s.destinationUrl}, ${parentCampaign}, ${existingAdset}, ${tx.json(placements as never)}, ${countries}, ${ageMin}, ${ageMax}, ${naming}, ${daily}, ${s.budgetBasis},
        ${lifetime}, ${ctx.currency}, ${tz}, ${tx.json([] as never)}, ${duration}, 0, 1, 'hold', ${start}, ${end}, ${userId}) returning id, version`;
    templateId = t.id;
    version = t.version;
  }
  const commitment = existingAdset ? 0n : (lifetime ?? daily * BigInt(days));
  await tx`update schedule_batches set template_id = ${templateId}, template_version = ${version}, updated_at = now() where id = ${batchId}`;
  // joining an existing ad set adds no budget of its own, so those rows count nothing against limits
  await tx`update schedule_items set template_id = ${templateId}, timezone = ${tz}, currency = ${ctx.currency}, daily_budget_minor = ${existingAdset ? 0n : daily}, max_commitment_minor = ${commitment},
      slot_start = ${start}, slot_end = ${end} where batch_id = ${batchId} and audience_row_id is null`;
  // audience test rows carry their own ad set budget
  await tx`update schedule_items i set template_id = ${templateId}, timezone = ${tz}, currency = ${ctx.currency}, slot_start = ${start}, slot_end = ${end},
      daily_budget_minor = coalesce(a.budget_minor, ${daily}), max_commitment_minor = coalesce(a.budget_minor, ${daily}) * ${days}
    from launch_audiences a where a.id = i.audience_row_id and i.batch_id = ${batchId}`;
  await bumpBatch(tx, batchId, `user:${userId}`, "settings changed");
  if (b.kind === "reuse") {
    if (s.budgetBasis === "lifetime" && b.purpose === "audience_test") throw new LaunchError("Audience tests use a daily budget per ad set, so each audience gets the same spend each day");
    await tx`update schedule_batches set target_cpa_minor = ${s.targetCpaMinor ?? null}, target_roas = ${s.targetRoas ?? null} where id = ${batchId}`;
    // the post is checked against these settings now (mapping) and live with Meta by a job; an audience test also gets fresh proposals
    const { recheckPosts } = await import("@/reuse/post");
    await recheckPosts(tx, brandId, batchId, null);
    await enqueue(tx, { kind: "reuse_check", lane: laneForAccount(s.adAccountId), brandId, priority: 40, payload: { batchId }, idempotencyKey: `reuse_check:${batchId}:${version}` });
    if (b.purpose === "audience_test") await enqueue(tx, { kind: "audience_propose", lane: laneForAccount(s.adAccountId), brandId, priority: 45, payload: { batchId }, idempotencyKey: `audience_propose:${batchId}:t${version}` });
  }
  await audit(tx, { brandId, actor: `user:${userId}`, action: "launch.settings_saved", target: batchId, detail: { template: templateId, version, account: s.adAccountId, basis: s.budgetBasis, budget: formatMoney(s.budgetMinor, ctx.currency), mode: s.campaignMode } });
  return { templateId: templateId!, version };
}

// ---------------------------------------------------------------------------- approval

export interface ApprovalSummary {
  ready: Array<{ id: string; version: number; variant_id: string | null; video_id: string | null; cover_key: string | null; audience_row_id: string | null; daily_budget_minor: bigint }>;
  audiences: Array<{ id: string; version: number; name: string; budget_minor: bigint | null }>;
  notReady: number;
  excluded: number;
  blockers: string[];
  maxCommitmentMinor: bigint;
  currency: string | null;
  start: Date | null;
  end: Date | null;
  timezone: string | null;
}

export async function approvalSummary(tx: Db, batchId: string): Promise<ApprovalSummary> {
  const b = await getFolderBatch(tx, batchId);
  const items = await tx<{ id: string; version: number; status: string; variant_id: string | null; video_id: string | null; cover_key: string | null; source_post_id: string | null; source_ig_media_id: string | null; audience_row_id: string | null; daily_budget_minor: bigint }[]>`
    select id, version, status, variant_id, video_id, cover_key, source_post_id, source_ig_media_id, audience_row_id, daily_budget_minor from schedule_items where batch_id = ${batchId} order by created_at`;
  const ready = items.filter((i) => i.status === "review_pending" && (i.variant_id || i.source_post_id || i.source_ig_media_id)).map((i) => ({ id: i.id, version: i.version, variant_id: i.variant_id, video_id: i.video_id, cover_key: i.cover_key, audience_row_id: i.audience_row_id, daily_budget_minor: BigInt(i.daily_budget_minor) }));
  const audiences = await tx<{ id: string; version: number; name: string; budget_minor: bigint | null; included: boolean; unresolved: unknown[]; status: string }[]>`
    select id, version, name, budget_minor, included, unresolved, status from launch_audiences where batch_id = ${batchId} and status <> 'removed' order by created_at`;
  const blockers: string[] = [];
  const t = b.template_id ? (await tx<{ start_at: Date; end_at: Date; timezone: string; currency: string; existing_adset_meta_id: string | null; budget_basis: string; lifetime_budget_minor: bigint | null; test_daily_budget_minor: bigint }[]>`select * from launch_templates where id = ${b.template_id}`)[0] : null;
  if (b.status === "preparing") blockers.push("Files are still being read and prepared");
  if (!t) blockers.push("Fill in the batch settings: account, Page, landing page, audience, budget and dates");
  if (!ready.length) blockers.push("No row is ready yet");
  if (ready.filter((r) => !r.audience_row_id).length > MAX_ADS_PER_ADSET) blockers.push(`Meta allows ${MAX_ADS_PER_ADSET} ads in one ad set; leave some rows out`);
  if (b.purpose === "audience_test") {
    const inc = audiences.filter((a) => a.included);
    if (!inc.length) blockers.push("Choose at least one audience to test");
    for (const a of inc) if ((a.unresolved ?? []).length) blockers.push(`"${a.name}" still has unresolved targeting: edit or remove it`);
  }
  if (!["awaiting_approval"].includes(b.status) && b.status !== "preparing") blockers.push(`The batch is ${b.status.replace(/_/g, " ")}`);
  const now = await appNow(tx);
  if (t && t.start_at.getTime() < now.getTime() + 15 * 60_000) blockers.push("The start time is too close or has passed. Choose a new start time.");
  const days = t ? Math.ceil((t.end_at.getTime() - t.start_at.getTime()) / 86_400_000) : 0;
  const dailyNew = t ? newDailyMinor({ test_daily_budget_minor: BigInt(t.test_daily_budget_minor), existing_adset_meta_id: t.existing_adset_meta_id }, ready) : 0n;
  const commitment = !t || t.existing_adset_meta_id ? 0n : ready.some((r) => r.audience_row_id) ? dailyNew * BigInt(days) : (t.lifetime_budget_minor ?? t.test_daily_budget_minor * BigInt(days));
  if (t && b.template_id) {
    // the same live checks the send step makes (fresh data, connection, automation not stopped), shown now
    const [acct] = await tx<{ ad_account_meta_id: string }[]>`select ad_account_meta_id from launch_templates where id = ${b.template_id}`;
    const ctx = await accountContext(tx, b.brand_id, acct.ad_account_meta_id);
    if (ctx) {
      const reasons = await preflight(tx, { ctx, action: "schedule_delivery", actor: { kind: "agent", id: "scheduler" }, policy: await effectivePolicy(tx, b.brand_id, acct.ad_account_meta_id), target: null, now });
      for (const r of reasons) blockers.push(`${r}. Refresh the account data or fix this first; the send step checks it again.`);
    }
  }
  if (t && !t.existing_adset_meta_id && b.template_id) {
    const limit = await budgetDryRun(tx, b.brand_id, b.template_id, ready.length ? dailyNew : null);
    if (limit) blockers.push(`Budget limits: ${limit}. Lower the budget, shorten the overlap with other running tests, or raise the limit in Settings.`);
  }
  return { ready, audiences: audiences.filter((a) => a.included), notReady: items.filter((i) => i.status === "draft").length, excluded: items.filter((i) => i.status === "excluded").length, blockers, maxCommitmentMinor: commitment, currency: t?.currency ?? null, start: t?.start_at ?? null, end: t?.end_at ?? null, timezone: t?.timezone ?? null };
}

/**
 * The same reservation check the send step makes, run inside a savepoint that is always rolled back,
 * so the person sees a budget limit before approving instead of after. The send step checks again.
 */
async function budgetDryRun(tx: Db, brandId: string, templateId: string, dailyOverride: bigint | null = null): Promise<string | null> {
  const [t] = await tx<{ ad_account_meta_id: string; currency: string; timezone: string; start_at: Date; end_at: Date; budget_basis: string; test_daily_budget_minor: bigint; lifetime_budget_minor: bigint | null }[]>`select * from launch_templates where id = ${templateId}`;
  const ctx = await accountContext(tx, brandId, t.ad_account_meta_id);
  if (!ctx) return "the ad account is no longer mapped";
  const policy = await effectivePolicy(tx, brandId, t.ad_account_meta_id);
  const days = Math.max(1, Math.ceil((t.end_at.getTime() - t.start_at.getTime()) / 86_400_000));
  class Rollback extends Error {
    constructor(readonly reason: string | null) { super("rollback"); }
  }
  const body = async (sp: Db) => {
    const r = await reserveBudget(sp as unknown as Parameters<typeof reserveBudget>[0], {
      tenantId: ctx.tenantId, brandId, proposalId: "00000000-0000-0000-0000-000000000000", adAccountId: t.ad_account_meta_id, budgetOwnerMetaId: null, currency: t.currency,
      dailyDeltaMinor: t.budget_basis === "lifetime" ? (t.lifetime_budget_minor! + BigInt(days) - 1n) / BigInt(days) : (dailyOverride ?? t.test_daily_budget_minor),
      accountDate: localDate(t.timezone, t.start_at), policy, isExperiment: true, window: { start: t.start_at, end: t.end_at },
    }).catch((e: Error & { code?: string }) => (e.code === "23503" ? { ok: true as const } : { ok: false as const, reason: e.message })); // 23503: the final insert needs a real proposal, so every check passed
    throw new Rollback(r.ok ? null : r.reason);
  };
  try {
    await ("begin" in tx ? (tx as unknown as { begin: (f: (s: Db) => Promise<void>) => Promise<void> }).begin(body) : (tx as unknown as { savepoint: (f: (s: Db) => Promise<void>) => Promise<void> }).savepoint(body));
  } catch (e) {
    if (e instanceof Rollback) return e.reason;
    throw e;
  }
  return null;
}

/**
 * "Approve and schedule N ads": one approval for the batch version the person saw. Rows that are not
 * ready stay drafts and are not part of it. A watched folder never reaches this point by itself.
 */
export async function approveFolderBatch(tx: Db, brandId: string, batchId: string, seenVersion: number, user: { id: string; role: string }, note = ""): Promise<{ proposalId: string; ads: number }> {
  if (!["owner", "approver"].includes(user.role)) throw new LaunchError("Only owners and approvers can approve paid delivery");
  return approveFolderBatchAs(tx, brandId, batchId, seenVersion, { kind: "user", user }, note);
}

/**
 * Autopilot discovery tests only: the owner's Autopilot policy stands in for the click, for a batch
 * Autopilot itself prepared. Copy the claims check flagged for a person's reading is never approved
 * this way. The send step checks the policy again before anything reaches Meta.
 */
export async function approveDiscoveryBatch(tx: Db, brandId: string, batchId: string, seenVersion: number, policyVersionKey: string): Promise<{ proposalId: string; ads: number }> {
  return approveFolderBatchAs(tx, brandId, batchId, seenVersion, { kind: "autopilot", policyVersionKey }, "Autopilot discovery test");
}

/**
 * The daily cycle's 10 PM run (Ruling R1): the owner's standing authorization for the account stands in for
 * the click, recorded as an approval by the owner who gave it, bound to this exact proposal. Only for a
 * discovery batch the cycle itself prepared; copy the claims check flagged for a person is never approved.
 */
export interface StandingApproval {
  authorizationId: string;
  adAccountId: string;
  /** The owner who saved the authorization (cycle_authorizations.approved_by). */
  approvedBy: string;
  /** "Standing authorization <id>, plan v<n>, review closed <time>". */
  note: string;
  /** "cycle:<plan action id>". */
  ruleRef: string;
}

/**
 * Never queues a worker job (Ruling R17): the cutoff that approves the batch is its only sender, and sends it
 * itself right after this transaction commits.
 */
export async function approveStandingBatch(tx: Db, brandId: string, batchId: string, seenVersion: number, standing: StandingApproval): Promise<{ proposalId: string; ads: number }> {
  return approveFolderBatchAs(tx, brandId, batchId, seenVersion, { kind: "standing", standing }, standing.note, { enqueue: false });
}
/** Why the daily cycle does not approve copy the claims check sent to a person (also revalidation's reason for such a launch). */
export const CLAIMS_REVIEW_CYCLE = "The claims check asked a person to read this copy; the daily cycle does not approve it";
export const STANDING_OTHER_ACCOUNT = "This test is not in the account the standing authorization covers";
export const STANDING_AUTH_ENDED = "This account's standing authorization changed or ended";

/** The approver must still be the brand's owner when the standing authorization is used. */
export async function requireStandingOwner(tx: Db, brandId: string, userId: string): Promise<void> {
  const [m] = await tx<{ role: string }[]>`select role from brand_memberships where brand_id = ${brandId} and user_id = ${userId}`;
  if (m?.role !== "owner") throw new LaunchError(STANDING_OWNER_GONE);
}
export const STANDING_OWNER_GONE = "The owner who gave the standing authorization is no longer the owner";

type Approver = { kind: "user"; user: { id: string; role: string } } | { kind: "autopilot"; policyVersionKey: string } | { kind: "standing"; standing: StandingApproval };

/** opts.enqueue false: the caller sends the batch itself; no launch_batch_execute job is queued. */
async function approveFolderBatchAs(tx: Db, brandId: string, batchId: string, seenVersion: number, who: Approver, note: string, opts: { enqueue: boolean } = { enqueue: true }): Promise<{ proposalId: string; ads: number }> {
  const [locked] = await tx<FolderBatchRow[]>`select * from schedule_batches where id = ${batchId} and brand_id = ${brandId} and kind in ('folder', 'reuse') for update`;
  if (!locked) throw new LaunchError("Launch batch not found");
  if (who.kind === "user") refuseCycleBatch(locked);
  if (locked.version !== seenVersion) throw new LaunchError("This batch changed after you opened it. Review it again before approving.");
  if (who.kind === "autopilot" && (locked.purpose !== "discovery" || locked.requested_by !== "agent:autopilot")) throw new LaunchError("Autopilot can only approve its own discovery tests");
  if (who.kind === "standing") {
    if (locked.purpose !== "discovery" || locked.requested_by !== "agent:cycle") throw new LaunchError("The daily cycle can only approve its own tests");
    await requireStandingOwner(tx, brandId, who.standing.approvedBy);
    // the authorization covers one account, and only while it is the account's active one
    const [tmpl] = await tx<{ ad_account_meta_id: string }[]>`select ad_account_meta_id from launch_templates where id = ${locked.template_id}`;
    if (tmpl?.ad_account_meta_id !== who.standing.adAccountId) throw new LaunchError(STANDING_OTHER_ACCOUNT);
    const auth = await activeAuthorization(tx, brandId, who.standing.adAccountId, await appNow(tx));
    if (!auth || auth.id !== who.standing.authorizationId || auth.approved_by !== who.standing.approvedBy) throw new LaunchError(STANDING_AUTH_ENDED);
  }
  const sum = await approvalSummary(tx, batchId);
  if (sum.blockers.length) throw new LaunchError(sum.blockers.join(". "));
  if (who.kind !== "user") {
    const flagged = await tx`select 1 from schedule_items i join variants v on v.id = i.variant_id where i.batch_id = ${batchId} and v.internal_screening = 'needs_review'`;
    if (flagged.length) throw new LaunchError(who.kind === "standing" ? CLAIMS_REVIEW_CYCLE : "The claims check asked a person to read this copy; Autopilot does not approve it");
  }
  const actor = who.kind === "user" ? `user:${who.user.id}` : who.kind === "standing" ? "agent:cycle" : "agent:autopilot";
  const [t] = await tx<{ id: string; version: number; ad_account_meta_id: string; currency: string; timezone: string; start_at: Date; end_at: Date; budget_basis: string; test_daily_budget_minor: bigint; lifetime_budget_minor: bigint | null; existing_adset_meta_id: string | null; parent_campaign_meta_id: string | null }[]>`
    select * from launch_templates where id = ${locked.template_id}`;
  const audSets = sum.audiences.filter((a) => sum.ready.some((r) => r.audience_row_id === a.id));
  const budgetText = audSets.length
    ? `${audSets.length === 1 ? "1 new ad set, for one audience" : `${audSets.length} new ad sets, one per audience`}: ${audSets.map((a) => `${a.name} ${formatMoney(a.budget_minor ?? t.test_daily_budget_minor, t.currency)}/day`).join("; ")}. ${audSets.length === 1 ? "The ad set owns" : "Each ad set owns"} its own budget.`
    : t.existing_adset_meta_id
    ? `No new budget: the ads join existing ad set ${t.existing_adset_meta_id} and share its budget, which is not changed.`
    : t.budget_basis === "lifetime"
      ? `${formatMoney(t.lifetime_budget_minor!, t.currency)} lifetime budget on one new ad set, shared by ${sum.ready.length} ads.`
      : `${formatMoney(t.test_daily_budget_minor, t.currency)}/day on one new ad set, shared by ${sum.ready.length} ads (Meta decides how much each ad gets).`;
  const { proposal } = await createProposal(tx, {
    brandId,
    action: "schedule_delivery",
    adAccountId: t.ad_account_meta_id,
    params: {
      schedule_batch_id: batchId, batch_version: locked.version, template_id: t.id, template_version: t.version,
      items: sum.ready.map((r) => ({ id: r.id, version: r.version, variant: r.variant_id, cover: r.cover_key, audience: r.audience_row_id })),
      audiences: audSets.map((a) => ({ id: a.id, version: a.version })),
      start: t.start_at.toISOString(), end: t.end_at.toISOString(), timezone: t.timezone, budget_basis: t.budget_basis,
      budget_minor: (t.lifetime_budget_minor ?? t.test_daily_budget_minor).toString(), existing_adset: t.existing_adset_meta_id, parent_campaign: t.parent_campaign_meta_id,
    },
    rationale: `Launch ${sum.ready.length} ads from "${locked.name}". ${budgetText} Runs ${t.start_at.toISOString()} to ${t.end_at.toISOString()} (${t.timezone}). Maximum new spend ${formatMoney(sum.maxCommitmentMinor, t.currency)}.`,
    evidence: { schedule_batch_id: batchId },
    dataWindow: {},
    spendAtRiskMinor: sum.maxCommitmentMinor,
    currency: t.currency,
    ruleRef: who.kind === "user" ? "launch.folder_batch" : who.kind === "standing" ? who.standing.ruleRef : "autopilot.discovery_test",
    proposedBy: who.kind === "user" ? "system:launch" : who.kind === "standing" ? "agent:cycle" : "agent:autopilot",
  });
  if (who.kind === "user") {
    // a person who approves copy the claims check flagged takes that decision on record
    for (const r of sum.ready) {
      if (r.variant_id) await tx`update variants set internal_screening = 'passed', screening = screening || ${tx.json({ reviewed_by: who.user.id, reviewed_at: new Date().toISOString() } as never)} where id = ${r.variant_id} and internal_screening = 'needs_review'`;
    }
    const ttl = Math.max(24, Math.ceil((t.start_at.getTime() - Date.now()) / 3_600_000) + 24);
    await decideProposal(tx, proposal.id, who.user, "approve", (proposal as ProposalRow).input_hash, note, ttl);
  } else if (who.kind === "standing") {
    // R1: an approval by the owner who gave the standing authorization, bound to this exact proposal version
    const ttl = Math.max(24, Math.ceil((t.start_at.getTime() - Date.now()) / 3_600_000) + 24);
    if (proposal.status !== "pending") throw new LaunchError(`This launch was already ${proposal.status}`);
    await decideProposal(tx, proposal.id, { id: who.standing.approvedBy, role: "owner" }, "approve", (proposal as ProposalRow).input_hash, note, ttl);
  } else {
    await tx`update proposals set status = 'approved', decided_at = now(), status_reason = ${`Covered by the owner's Autopilot policy ${who.policyVersionKey}`} where id = ${proposal.id} and status = 'pending'`;
  }
  for (const r of sum.ready) {
    await tx`update schedule_items set status = 'queued', status_reason = 'Approved: waiting to be sent to Meta', proposal_id = ${proposal.id}, updated_at = now() where id = ${r.id}`;
    await tx`insert into schedule_events (item_id, brand_id, from_status, to_status, version, reason, actor) values (${r.id}, ${brandId}, 'review_pending', 'queued', ${r.version}, 'Approved', ${actor})`;
  }
  await tx`update schedule_batches set status = 'approved', proposal_id = ${proposal.id}, approved_by = ${who.kind === "user" ? who.user.id : who.kind === "standing" ? who.standing.approvedBy : null}, approved_at = now(), approval_note = ${note}, updated_at = now() where id = ${batchId}`;
  if (opts.enqueue) await enqueue(tx, { kind: "launch_batch_execute", lane: laneForAccount(t.ad_account_meta_id), brandId, isWrite: true, priority: 45, payload: { batchId, version: locked.version }, idempotencyKey: `launch_exec:${batchId}:v${locked.version}`, maxAttempts: 8 });
  await resolveAlert(tx, brandId, `launch_review:${batchId}`);
  await audit(tx, { brandId, actor, action: "launch.batch_approved", target: batchId, proposalId: proposal.id, detail: { ads: sum.ready.length, version: locked.version, max: formatMoney(sum.maxCommitmentMinor, t.currency), by: who.kind } });
  return { proposalId: proposal.id, ads: sum.ready.length };
}

/** Remembered folders: rescanned on a schedule; new files only ever become drafts in a new batch. */
export async function rescanRemembered(tx: Db, brandId: string): Promise<number> {
  const sources = await tx<{ id: string; batch_id: string | null; kind: string; input: string; drive_item_id: string | null; created_by: string | null; offer_id: string | null }[]>`
    select s.id, s.batch_id, s.kind, s.input, s.drive_item_id, s.created_by, b.offer_id from launch_sources s left join schedule_batches b on b.id = s.batch_id
    where s.brand_id = ${brandId} and s.remember and s.status <> 'stopped'`;
  let n = 0;
  for (const s of sources) {
    if (!s.offer_id) continue;
    const today = new Date().toISOString().slice(0, 10);
    const [b] = await tx<{ id: string }[]>`insert into schedule_batches (brand_id, kind, source, requested_by, idempotency_key, name, offer_id, status)
      values (${brandId}, 'folder', 'folder', 'system:watched_folder', ${`watch:${s.id}:${today}`}, ${`New files · ${today}`}, ${s.offer_id}, 'preparing')
      on conflict (idempotency_key) do nothing returning id`;
    if (!b) continue;
    await tx`insert into launch_sources (brand_id, batch_id, kind, input, drive_item_id, remember, created_by) values (${brandId}, ${b.id}, ${s.kind}, ${s.input}, ${s.drive_item_id}, false, ${s.created_by})`;
    await queueScan(tx, brandId, b.id, "watched");
    n++;
  }
  return n;
}

/** After a scan of a watched folder: keep only rows that are new (never imported before), and tell the owner. */
export async function settleWatchedBatch(tx: Db, batchId: string): Promise<void> {
  const b = await getFolderBatch(tx, batchId);
  const items = await tx<{ id: string }[]>`select id from schedule_items where batch_id = ${batchId}`;
  if (!items.length) {
    await tx`update schedule_batches set status = 'cancelled', updated_at = now() where id = ${batchId}`;
    return;
  }
  await raiseAlert(tx, { brandId: b.brand_id, severity: "info", kind: "launch_review", title: "New files in a remembered folder", body: `${items.length} new draft(s) are waiting in "${b.name}". Nothing runs until you review and approve them.`, dedupeKey: `launch_review:${batchId}`, link: `/b/${b.brand_id}/creatives/launch/${batchId}` });
}
