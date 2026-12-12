import type { Db } from "@/lib/db";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { audit } from "@/domain/audit";
import { bumpBatch, getFolderBatch, LaunchError, refreshReadiness, refuseCycleBatch } from "@/launch/batch";

/**
 * Edits to proposed audiences. Every edit raises the audience's version and the batch version, so an
 * earlier approval no longer covers it. Targeting can only be narrowed to what was verified (removing
 * interests or audiences); anything new comes from a fresh proposal, never from typed ids.
 */

async function audienceForEdit(tx: Db, brandId: string, audienceId: string) {
  const [a] = await tx<{ id: string; batch_id: string; status: string; included: boolean; funnel: string; targeting: Record<string, unknown>; resolved: Array<{ kind: string; id: string; name: string }> }[]>`
    select id, batch_id, status, included, funnel, targeting, resolved from launch_audiences where id = ${audienceId} and brand_id = ${brandId}`;
  if (!a) throw new LaunchError("Audience not found");
  if (!["proposed", "failed"].includes(a.status)) throw new LaunchError(`This audience is ${a.status.replace(/_/g, " ")} and can no longer be changed here`);
  const b = await getFolderBatch(tx, a.batch_id, brandId);
  refuseCycleBatch(b);
  return { a, b };
}

async function touch(tx: Db, audienceId: string, batchId: string, actor: string, why: string) {
  await tx`update launch_audiences set version = version + 1, updated_at = now() where id = ${audienceId}`;
  await tx`update schedule_items set version = version + 1, updated_at = now() where audience_row_id = ${audienceId}`;
  await bumpBatch(tx, batchId, actor, why);
}

export async function setAudienceIncluded(tx: Db, brandId: string, audienceId: string, included: boolean, userId: string) {
  const { a } = await audienceForEdit(tx, brandId, audienceId);
  if (a.included === included) return;
  await tx`update launch_audiences set included = ${included} where id = ${audienceId}`;
  const items = await tx<{ id: string }[]>`select id from schedule_items where audience_row_id = ${audienceId}`;
  for (const it of items) {
    if (included) {
      await tx`update schedule_items set status = 'draft', status_reason = null where id = ${it.id} and status = 'excluded'`;
      await refreshReadiness(tx, it.id);
    } else await tx`update schedule_items set status = 'excluded', status_reason = 'Left out of this test' where id = ${it.id} and status in ('draft','review_pending','queued')`;
  }
  await touch(tx, audienceId, a.batch_id, `user:${userId}`, included ? "audience added" : "audience left out");
  await audit(tx, { brandId, actor: `user:${userId}`, action: included ? "audience.included" : "audience.excluded", target: audienceId, detail: {} });
}

export async function editAudience(tx: Db, brandId: string, audienceId: string, e: { name: string; budgetMinor: bigint; dropIds: string[] }, userId: string) {
  const { a, b } = await audienceForEdit(tx, brandId, audienceId);
  const name = e.name.trim();
  if (!name || name.length > 80) throw new LaunchError("Give the ad set a name of up to 80 characters");
  if (e.budgetMinor <= 0n) throw new LaunchError("Enter the daily budget for this ad set");
  const t = structuredClone(a.targeting);
  const drop = new Set(e.dropIds);
  const keep = (list: unknown) => (Array.isArray(list) ? list.filter((x: { id: string }) => !drop.has(x.id)) : list);
  if (t.custom_audiences) t.custom_audiences = keep(t.custom_audiences);
  if (t.excluded_custom_audiences) t.excluded_custom_audiences = keep(t.excluded_custom_audiences);
  if (Array.isArray(t.flexible_spec)) t.flexible_spec = (t.flexible_spec as Array<{ interests?: Array<{ id: string }> }>).map((f) => ({ ...f, interests: (f.interests ?? []).filter((i) => !drop.has(i.id)) })).filter((f) => f.interests.length);
  for (const k of ["custom_audiences", "excluded_custom_audiences", "flexible_spec"]) if (Array.isArray(t[k]) && !(t[k] as unknown[]).length) delete t[k];
  const resolved = a.resolved.filter((r) => !drop.has(r.id));
  const [tpl] = b.template_id ? await tx<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from launch_templates where id = ${b.template_id}` : [];
  const days = tpl ? Math.ceil((tpl.end_at.getTime() - tpl.start_at.getTime()) / 86_400_000) : 1;
  await tx`update launch_audiences set name = ${name}, budget_minor = ${e.budgetMinor}, targeting = ${tx.json(t as never)}, resolved = ${tx.json(resolved as never)}, estimate = null where id = ${audienceId}`;
  await tx`update schedule_items set daily_budget_minor = ${e.budgetMinor}, max_commitment_minor = ${e.budgetMinor * BigInt(days)} where audience_row_id = ${audienceId}`;
  await touch(tx, audienceId, a.batch_id, `user:${userId}`, "audience edited");
  await audit(tx, { brandId, actor: `user:${userId}`, action: "audience.edited", target: audienceId, detail: { name, budget: e.budgetMinor.toString(), dropped: e.dropIds } });
}

export async function removeAudience(tx: Db, brandId: string, audienceId: string, userId: string) {
  const { a } = await audienceForEdit(tx, brandId, audienceId);
  await tx`update launch_audiences set status = 'removed', included = false, updated_at = now() where id = ${audienceId}`;
  await tx`delete from schedule_items where audience_row_id = ${audienceId} and status in ('draft','review_pending','excluded','queued')`;
  await bumpBatch(tx, a.batch_id, `user:${userId}`, "audience removed");
  await audit(tx, { brandId, actor: `user:${userId}`, action: "audience.removed", target: audienceId, detail: {} });
}

export async function regenerateAudiences(tx: Db, brandId: string, batchId: string, userId: string) {
  const b = await getFolderBatch(tx, batchId, brandId);
  if (b.purpose !== "audience_test") throw new LaunchError("Only audience tests have proposals");
  if (!b.template_id) throw new LaunchError("Save the settings first");
  if (!["awaiting_approval", "failed"].includes(b.status)) throw new LaunchError(`The test is ${b.status.replace(/_/g, " ")}; proposals can no longer change`);
  const [t] = await tx<{ ad_account_meta_id: string }[]>`select ad_account_meta_id from launch_templates where id = ${b.template_id}`;
  await enqueue(tx, { kind: "audience_propose", lane: laneForAccount(t.ad_account_meta_id), brandId, priority: 45, payload: { batchId, fresh: true }, idempotencyKey: `audience_propose:${batchId}:r${Date.now()}` });
  await audit(tx, { brandId, actor: `user:${userId}`, action: "audience.regenerate", target: batchId, detail: {} });
}
