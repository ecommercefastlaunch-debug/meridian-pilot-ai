import type { Db } from "@/lib/db";
import { approvalSummary, getFolderBatch, type ApprovalSummary, type FolderBatchRow } from "./batch";
import type { ScanReport } from "./sources";
import { postSource, type Eligibility, type PostSource } from "@/reuse/post";

/** What the batch page shows. Read under the brand's row-level scope. */
export interface LaunchRowView {
  id: string;
  status: string;
  reason: string | null;
  version: number;
  videoId: string;
  name: string;
  kind: "video" | "image";
  mediaStatus: string;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  storageKey: string;
  thumbKey: string | null;
  coverKey: string | null;
  coverKind: string | null;
  coverMs: number | null;
  frames: Array<{ t_ms: number; key: string }>;
  copy: { variantId: string; primary: string; headline: string; description: string; cta: string; screening: string; label: string; edited: boolean } | null;
  result: { ad: string | null; creative: string | null; adset: string | null; ads_manager: string | null; error: string | null } | null;
  drivePath: string | null;
}

export interface LaunchView {
  batch: FolderBatchRow & { requested_by: string; approved_by: string | null };
  offer: { id: string; name: string; approved_urls: string[]; markets: string[]; special_ad_category: string } | null;
  sources: Array<{ id: string; kind: string; input: string; label: string | null; status: string; detail: string | null; remember: boolean }>;
  scan: Partial<ScanReport>;
  rows: LaunchRowView[];
  template: Record<string, unknown> | null;
  summary: ApprovalSummary;
  pendingJobs: number;
  /** reuse batches: the existing post and its rows (one, or one per audience) */
  post: PostSource | null;
  postRows: Array<{ id: string; status: string; reason: string | null; eligibility: Eligibility | null; result: LaunchRowView["result"] & { post?: string | null }; audienceRowId: string | null }>;
  audiences: AudienceView[];
  plan: { id: string; skill_version: string; skill_sha256: string; source: string; created_at: Date; approval_state: string; validation: Array<{ strategy: string | null; severity: string; message: string }>;
    plan: { omitted?: Array<{ strategy: string; reason: string }>; assumptions?: string[]; decision_rules?: string[]; flags?: string[]; isolation?: string; budget?: { max_exposure_minor: string; currency: string } } } | null;
  createdAudiences: Array<{ kind: string; meta_id: string | null; status: string; status_detail: string | null; spec: { name?: string } }>;
}

export interface AudienceView {
  id: string; key: string; strategy: string; funnel: string; included: boolean; name: string; status: string; status_reason: string | null; version: number;
  targeting: Record<string, unknown>; targeting_before: Record<string, unknown>; resolved: Array<{ kind: string; id: string; name: string; source: string }>; unresolved: string[];
  requires: Array<{ kind: string; name: string }>; estimate: { mau: number | null; dau: number | null; lower: number | null; upper: number | null } | null; reasoning: string; expansion: string;
  budget_minor: bigint | null; controls: { strict?: string[]; suggestions?: string[]; expansion?: string }; adset_meta_id: string | null; effective_targeting: Record<string, unknown> | null; readback: { lines: string[]; checked_at: string } | null; created_by: string;
}

export async function launchView(tx: Db, brandId: string, batchId: string): Promise<LaunchView> {
  const batch = (await getFolderBatch(tx, batchId, brandId)) as LaunchView["batch"];
  const [offer] = batch.offer_id ? await tx<NonNullable<LaunchView["offer"]>[]>`select id, name, approved_urls, markets, special_ad_category from offers where id = ${batch.offer_id}` : [];
  const sources = await tx<LaunchView["sources"]>`select id, kind, input, label, status, detail, remember from launch_sources where batch_id = ${batchId} order by created_at`;
  const raw = await tx<{
    id: string; status: string; status_reason: string | null; version: number; video_id: string; original_filename: string; media_kind: "video" | "image"; media_status: string;
    duration_ms: number | null; width: number | null; height: number | null; storage_key: string; thumbnail_key: string | null; cover_key: string | null; cover_kind: string | null;
    cover_ms: number | null; cover_candidates: Array<{ t_ms: number; key: string }>; result: LaunchRowView["result"]; drive_path: string | null;
    variant_id: string | null; primary_text: string | null; headline: string | null; description: string | null; cta_type: string | null; internal_screening: string | null; label: string | null; created_by: string | null;
  }[]>`
    select i.id, i.status, i.status_reason, i.version, i.video_id, v.original_filename, v.media_kind, v.status as media_status, v.duration_ms, v.width, v.height, v.storage_key,
      v.thumbnail_key, i.cover_key, i.cover_kind, i.cover_ms, v.cover_candidates, i.result, v.drive_path,
      va.id as variant_id, va.primary_text, va.headline, va.description, va.cta_type, va.internal_screening, va.label, va.created_by
    from schedule_items i join videos v on v.id = i.video_id left join variants va on va.id = i.variant_id
    where i.batch_id = ${batchId} order by (i.status = 'excluded'), v.original_filename`;
  const rows: LaunchRowView[] = raw.map((r) => ({
    id: r.id, status: r.status, reason: r.status_reason, version: r.version, videoId: r.video_id, name: r.original_filename, kind: r.media_kind, mediaStatus: r.media_status,
    durationMs: r.duration_ms, width: r.width, height: r.height, storageKey: r.storage_key, thumbKey: r.thumbnail_key, coverKey: r.cover_key, coverKind: r.cover_kind, coverMs: r.cover_ms,
    frames: r.cover_candidates ?? [], result: r.result, drivePath: r.drive_path,
    copy: r.variant_id ? { variantId: r.variant_id, primary: r.primary_text ?? "", headline: r.headline ?? "", description: r.description ?? "", cta: r.cta_type ?? "LEARN_MORE", screening: r.internal_screening ?? "", label: r.label ?? "", edited: !!r.created_by?.startsWith("user:") } : null,
  }));
  const [template] = batch.template_id ? await tx<Record<string, unknown>[]>`select * from launch_templates where id = ${batch.template_id}` : [];
  const summary = await approvalSummary(tx, batchId);
  const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where kind in ('launch_scan','launch_import','launch_batch_execute','reuse_check','audience_propose') and status in ('queued','running') and payload->>'batchId' = ${batchId}`;
  const post = batch.source_asset_id ? await postSource(tx, brandId, batch.source_asset_id) : null;
  const postRows = (await tx<{ id: string; status: string; status_reason: string | null; eligibility: Eligibility | null; result: LaunchView["postRows"][number]["result"]; audience_row_id: string | null }[]>`
    select id, status, status_reason, eligibility, result, audience_row_id from schedule_items where batch_id = ${batchId} and (source_post_id is not null or source_ig_media_id is not null) order by created_at`)
    .map((r) => ({ id: r.id, status: r.status, reason: r.status_reason, eligibility: r.eligibility, result: r.result, audienceRowId: r.audience_row_id }));
  const audiences = await tx<AudienceView[]>`select * from launch_audiences where batch_id = ${batchId} and status <> 'removed' order by (funnel = 'retargeting'), created_at`;
  const [plan] = batch.plan_id ? await tx<NonNullable<LaunchView["plan"]>[]>`select id, skill_version, skill_sha256, source, created_at, approval_state, validation, plan from media_plans where id = ${batch.plan_id}` : [];
  const createdAudiences = await tx<LaunchView["createdAudiences"]>`select ca.kind, ca.meta_id, ca.status, ca.status_detail, ca.spec from created_audiences ca
    join launches l on l.proposal_id = ca.proposal_id where l.id = ${batch.launch_id ?? "00000000-0000-0000-0000-000000000000"}`.catch(() => []);
  return { batch, offer: offer ?? null, sources, scan: batch.scan as Partial<ScanReport>, rows, template: template ?? null, summary, pendingJobs: n, post, postRows, audiences, plan: plan ?? null, createdAudiences };
}

export async function recentBatches(tx: Db, brandId: string) {
  return tx<{ id: string; name: string | null; status: string; created_at: Date; requested_by: string; items: number; ready: number; scheduled: number }[]>`
    select b.id, b.name, b.status, b.created_at, b.requested_by,
      (select count(*)::int from schedule_items i where i.batch_id = b.id and i.status <> 'excluded') as items,
      (select count(*)::int from schedule_items i where i.batch_id = b.id and i.status = 'review_pending') as ready,
      (select count(*)::int from schedule_items i where i.batch_id = b.id and i.status in ('meta_scheduled','paused_draft_verified','eligible','delivering')) as scheduled
    from schedule_batches b where b.brand_id = ${brandId} and b.kind in ('folder', 'reuse') and b.status <> 'cancelled' order by b.created_at desc limit 20`;
}

/** Choices for the settings form: only what is mapped to this brand. */
export async function settingsChoices(tx: Db, brandId: string) {
  const pages = await tx<{ meta_id: string; name: string | null }[]>`select ag.meta_id, ma.name from asset_grants ag left join meta_assets ma on ma.id = ag.asset_id where ag.brand_id = ${brandId} and ag.kind = 'page' order by ma.name`;
  const igs = await tx<{ meta_id: string; name: string | null }[]>`select ag.meta_id, ma.name from asset_grants ag left join meta_assets ma on ma.id = ag.asset_id where ag.brand_id = ${brandId} and ag.kind in ('instagram','ig_account') order by ma.name`.catch(() => []);
  const named = await tx<{ name: string; ad_account_meta_id: string; page_meta_id: string }[]>`select name, ad_account_meta_id, page_meta_id from brand_accounts where brand_id = ${brandId} order by name`;
  const campaigns = await tx<{ meta_id: string; name: string | null; ad_account_meta_id: string; cbo: boolean; status: string | null }[]>`
    select meta_id, name, ad_account_meta_id, (daily_budget_minor is not null or lifetime_budget_minor is not null) as cbo, effective_status as status from meta_objects
    where brand_id = ${brandId} and level = 'campaign' and coalesce(effective_status,'') not in ('DELETED','ARCHIVED') order by created_at desc limit 200`;
  const adsets = await tx<{ meta_id: string; name: string | null; ad_account_meta_id: string; campaign_meta_id: string | null; status: string | null }[]>`
    select meta_id, name, ad_account_meta_id, campaign_meta_id, effective_status as status from meta_objects
    where brand_id = ${brandId} and level = 'adset' and coalesce(effective_status,'') not in ('DELETED','ARCHIVED') order by created_at desc limit 300`;
  return { pages, igs, named, campaigns, adsets };
}
