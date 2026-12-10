"use server";

import { withSystem } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { createBatch } from "@/domain/schedule";
import { enqueue } from "@/jobs/queue";
import { createGoogleConnection, createMapping, verifyMappingAccess } from "@/drive/inbox";
import { field, runAction } from "@/server/action-runner";

// ---------------------------------------------------------------------------- Drive inbox

export async function connectGoogleAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u) => {
    const fixture = field(fd, "kind") === "fixture";
    const json = field(fd, "serviceAccountJson");
    if (!fixture && !json) throw new UserError("Paste the service account key JSON");
    const id = await withSystem((tx) => createGoogleConnection(tx, u.tenantId, fixture ? { kind: "fixture" } : { kind: "service_account", secret: json }, u.id));
    const [c] = await withSystem((tx) => tx<{ identity_email: string }[]>`select identity_email from google_connections where id = ${id}`);
    return `Connected as ${c.identity_email}. Share each inbox folder with this address as Viewer, then watch it below.`;
  });
}

export async function createMappingAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const r = await withSystem(async (tx) => {
      const [t] = await tx<{ offer_id: string; brand_id: string }[]>`select offer_id, brand_id from launch_templates where id = ${field(fd, "templateId")}`;
      if (!t || t.brand_id !== brandId) throw new UserError("Template not found");
      const id = await createMapping(tx, { tenantId: u.tenantId, brandId, offerId: t.offer_id, connectionId: field(fd, "connectionId"), templateId: field(fd, "templateId"), folderId: field(fd, "folderId") }, u.id);
      return verifyMappingAccess(tx, id, null);
    });
    return `Folder is being watched. ${r.detail}${r.corrective ? ` Next: ${r.corrective}` : ""}`;
  });
}

export async function verifyMappingAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    const r = await withSystem(async (tx) => {
      const [m] = await tx<{ brand_id: string }[]>`select brand_id from drive_mappings where id = ${field(fd, "mappingId")}`;
      if (!m || m.brand_id !== brandId) throw new UserError("Folder not found");
      const res = await verifyMappingAccess(tx, field(fd, "mappingId"), field(fd, "teammateFileId") || null);
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "drive.access_checked", target: field(fd, "mappingId"), detail: { ok: res.ok } });
      return res;
    });
    return `${r.ok ? "Access OK." : "Access problem."} ${r.detail}${r.corrective ? ` Fix: ${r.corrective}` : ""}`;
  });
}

export async function syncDriveAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (_u, brandId) => {
    await withSystem(async (tx) => {
      const [m] = await tx<{ brand_id: string }[]>`select brand_id from drive_mappings where id = ${field(fd, "mappingId")}`;
      if (!m || m.brand_id !== brandId) throw new UserError("Folder not found");
      await enqueue(tx, { kind: "drive_reconcile", lane: "drive", brandId, priority: 20, payload: { mappingId: field(fd, "mappingId") }, idempotencyKey: `drive_reconcile:${field(fd, "mappingId")}:manual:${Math.floor(Date.now() / 30_000)}` });
    });
    return "Checking the folder now. New files show up here in a minute or two.";
  });
}

export async function disableMappingAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withSystem(async (tx) => {
      const r = await tx`update drive_mappings set status = 'disabled' where id = ${field(fd, "mappingId")} and brand_id = ${brandId} returning id`;
      if (!r.length) throw new UserError("Folder not found");
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "drive.mapping_disabled", target: field(fd, "mappingId"), detail: {} });
    });
    return "Stopped watching that folder. Files already imported stay; nothing new is picked up.";
  });
}

/** Bulk select of existing Drive files: one batch per inbox folder (each folder has its own template). */
export async function batchFromDriveAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    const ids = fd.getAll("fileId").map(String).filter(Boolean);
    if (!ids.length) throw new UserError("Select at least one ready file");
    const batches = await withSystem(async (tx) => {
      const rows = await tx<{ mapping_id: string; template_id: string; video_id: string; version_id: string }[]>`
        select f.mapping_id, m.template_id, dv.video_id, dv.id as version_id from drive_files f join drive_mappings m on m.id = f.mapping_id
        join drive_file_versions dv on dv.id = f.current_version_id join videos v on v.id = dv.video_id
        where f.id = any(${ids}) and f.brand_id = ${brandId} and f.status = 'imported' and dv.status = 'imported' and v.status = 'ready'`;
      if (rows.length !== ids.length) throw new UserError("Some selected files are not ready (still importing, removed, or failed checks)");
      type R = (typeof rows)[number];
      const groups = new Map<string, R[]>();
      for (const r of rows) groups.set(r.mapping_id, [...(groups.get(r.mapping_id) ?? []), r]);
      const out: string[] = [];
      for (const g of groups.values()) {
        const b = await createBatch(tx, { brandId, templateId: g[0].template_id, videoIds: g.map((r) => r.video_id), source: "drive", requestedBy: `user:${u.id}`, driveVersionIds: Object.fromEntries(g.map((r) => [r.video_id, r.version_id])) });
        out.push(b.batchId);
      }
      return out;
    });
    return batches.length === 1 ? { redirect: `/b/${brandId}/campaigns/scheduled/${batches[0]}?msg=${encodeURIComponent("Batch created. Claude is reviewing the videos; previews appear here as each one is ready.")}` } : `${batches.length} batches created, one per inbox folder. Open them on the Schedule screen.`;
  });
}

// ---------------------------------------------------------------------------- scheduling

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "Mon 19:00, Wed 19:00" → [{weekday:1,time:"19:00"}, ...] */
function parseSlots(text: string) {
  const out: Array<{ weekday: number; time: string }> = [];
  for (const part of text.split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^([a-z]{3})[a-z]*\s+(\d{1,2}):(\d{2})$/i.exec(part);
    const wd = m ? WEEKDAYS.indexOf(m[1].toLowerCase()) : -1;
    if (!m || wd < 0) throw new UserError(`Could not read the slot "${part}". Use the form "Mon 19:00, Wed 19:00".`);
    out.push({ weekday: wd, time: `${m[2].padStart(2, "0")}:${m[3]}` });
  }
  if (!out.length) throw new UserError("Add at least one test slot");
  return out;
}

export async function saveTemplateAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const { saveTemplate } = await import("@/domain/schedule");
    const { parseDecimalToMinor } = await import("@/lib/money");
    const currency = field(fd, "currency");
    const daily = parseDecimalToMinor(field(fd, "dailyBudget"), currency);
    if (daily === null) throw new UserError("Enter the test daily budget");
    const expires = field(fd, "expiresOn");
    const t = await withSystem((tx) =>
      saveTemplate(tx, brandId, {
        offerId: field(fd, "offerId"), name: field(fd, "name") || "Paid test template", adAccountId: field(fd, "adAccountId"), pageId: field(fd, "pageId"),
        destinationUrl: field(fd, "destinationUrl"), parentCampaignId: field(fd, "parentCampaignId") || null, countries: field(fd, "countries").split(/[,\s]+/).filter(Boolean).map((c) => c.toUpperCase()),
        testDailyBudgetMinor: daily, slotRules: parseSlots(field(fd, "slots")), durationHours: Number(field(fd, "durationHours")), reviewLeadHours: Number(field(fd, "reviewLeadHours")),
        maxSimultaneousTests: Number(field(fd, "maxTests")), missedSlotBehavior: field(fd, "missed") === "deliver_within_window" ? "deliver_within_window" : "hold",
        expiresAt: expires ? new Date(`${expires}T23:59:59Z`) : null,
      }, u.id, field(fd, "templateId") || undefined),
    );
    return `Template "${t.name}" saved (version ${t.version}). Batches prepared with an older version need approval again.`;
  });
}

export async function createBatchAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    const { createBatch } = await import("@/domain/schedule");
    const videoIds = fd.getAll("videoId").map(String).filter(Boolean);
    const when = field(fd, "when") || "next";
    const r = await withSystem((tx) => createBatch(tx, { brandId, templateId: field(fd, "templateId"), videoIds, source: "dashboard", requestedBy: `user:${u.id}`, when }));
    return { redirect: `/b/${brandId}/campaigns/scheduled/${r.batchId}?msg=${encodeURIComponent(r.created ? "Batch created. Claude is reviewing the videos; previews appear as each is ready." : "This batch already exists; showing it.")}` };
  });
}

export async function approveBatchAction(fd: FormData) {
  return runAction(fd, ["owner", "approver"], async (u, brandId) => {
    const { approveBatch } = await import("@/domain/schedule");
    const batchId = field(fd, "batchId");
    await withSystem(async (tx) => {
      const [b] = await tx<{ brand_id: string }[]>`select brand_id from schedule_batches where id = ${batchId}`;
      if (!b || b.brand_id !== brandId) throw new UserError("Batch not found");
      await approveBatch(tx, batchId, Number(field(fd, "version")), { id: u.id, role: u.roles[brandId] }, fd.getAll("exclude").map(String), field(fd, "note"));
    });
    return "Approved. Each test is re-checked (limits, tracking, Page, destination, source file) right before it is sent to Meta with its start and end time.";
  });
}

async function itemOfBrand(itemId: string, brandId: string) {
  const [it] = await withSystem((tx) => tx<{ brand_id: string; batch_id: string }[]>`select brand_id, batch_id from schedule_items where id = ${itemId}`);
  if (!it || it.brand_id !== brandId) throw new UserError("Scheduled test not found");
  return it;
}

export async function rescheduleItemAction(fd: FormData) {
  return runAction(fd, ["owner", "approver", "operator"], async (u, brandId) => {
    const { amendItem } = await import("@/domain/schedule");
    await itemOfBrand(field(fd, "itemId"), brandId);
    await withSystem((tx) => amendItem(tx, field(fd, "itemId"), { slotStart: field(fd, "slotStart") }, { id: u.id, role: u.roles[brandId] }));
    return "Moved. The change needs approval again; the previous approval and any queued send were cancelled.";
  });
}

export async function cancelItemAction(fd: FormData) {
  return runAction(fd, ["owner", "approver", "operator"], async (u, brandId) => {
    const { cancelItem } = await import("@/domain/schedule");
    await itemOfBrand(field(fd, "itemId"), brandId);
    const r = await withSystem((tx) => cancelItem(tx, field(fd, "itemId"), { id: u.id, role: u.roles[brandId] }, field(fd, "reason") || "Cancelled from the dashboard"));
    return r.needsMetaWrite ? "Cancelling. The ad set and ad are being paused in Meta; the status updates once Meta confirms." : "Cancelled. Nothing had been sent to Meta.";
  });
}

export async function cancelBatchAction(fd: FormData) {
  return runAction(fd, ["owner", "approver", "operator"], async (u, brandId) => {
    const { cancelBatch } = await import("@/domain/schedule");
    const batchId = field(fd, "batchId");
    const [b] = await withSystem((tx) => tx<{ brand_id: string }[]>`select brand_id from schedule_batches where id = ${batchId}`);
    if (!b || b.brand_id !== brandId) throw new UserError("Batch not found");
    const n = await withSystem((tx) => cancelBatch(tx, batchId, { id: u.id, role: u.roles[brandId] }, field(fd, "reason") || "Batch cancelled from the dashboard"));
    return `${n} test(s) cancelled. Anything already in Meta is paused and checked.`;
  });
}

export async function regenerateHeadlineAction(fd: FormData) {
  return runAction(fd, ["owner", "approver", "operator"], async (u, brandId) => {
    const { regenerateHeadline } = await import("@/agents/pipeline");
    await itemOfBrand(field(fd, "itemId"), brandId);
    const r = await regenerateHeadline(field(fd, "itemId"), { id: u.id, role: u.roles[brandId] }, field(fd, "hint"));
    return `New headline: "${r.headline}". The item needs approval again.`;
  });
}

export async function saveStandingAuthorizationAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const { getTemplate } = await import("@/domain/schedule");
    const { parseDecimalToMinor } = await import("@/lib/money");
    const msg = await withSystem(async (tx) => {
      const t = await getTemplate(tx, field(fd, "templateId"));
      if (t.brand_id !== brandId) throw new UserError("Template not found");
      const max = parseDecimalToMinor(field(fd, "maxDaily"), t.currency);
      if (max === null || max <= 0n) throw new UserError("Enter the maximum daily budget per test");
      const perWeek = Number(field(fd, "perWeek"));
      const days = Number(field(fd, "days"));
      if (!(perWeek >= 1 && perWeek <= 20)) throw new UserError("Tests per week must be 1 to 20");
      if (!(days >= 1 && days <= 90)) throw new UserError("Authorization lasts 1 to 90 days");
      await tx`update standing_authorizations set revoked_at = now() where template_id = ${t.id} and revoked_at is null`;
      await tx`insert into standing_authorizations (brand_id, template_id, template_version, max_daily_minor, max_items_per_week, currency, expires_at, created_by)
        values (${brandId}, ${t.id}, ${t.version}, ${max}, ${perWeek}, ${t.currency}, now() + ${`${days} days`}::interval, ${u.id})`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "schedule.standing_authorization", target: t.id, detail: { max_daily_minor: max.toString(), per_week: perWeek, days, template_version: t.version } });
      return `Standing authorization saved for template version ${t.version}. It only applies while the brand is in Autopilot with "Schedule paid test" switched on, and never to items the Policy Reviewer flags.`;
    });
    return msg;
  });
}

export async function revokeStandingAuthorizationAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withSystem(async (tx) => {
      await tx`update standing_authorizations set revoked_at = now() where id = ${field(fd, "authId")} and brand_id = ${brandId} and revoked_at is null`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "schedule.standing_authorization_revoked", target: field(fd, "authId"), detail: {} });
    });
    return "Standing authorization revoked. New batches need a person's approval.";
  });
}
