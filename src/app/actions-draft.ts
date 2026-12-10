"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { withBrandScope, withSystem } from "@/lib/db";
import { log } from "@/lib/log";
import { audit } from "@/domain/audit";
import { presetDef, type Preset } from "@/domain/measurement";
import { accountLocalDate } from "@/domain/executor";
import { DRAFT_FIELDS, draftContext, mergeDraft, openDraft, resolveDraft, saveDraft, type DraftField } from "@/domain/drafts";
import { proposeLaunch } from "@/agents/strategist";
import { enqueue } from "@/jobs/queue";
import { laneForAccount } from "@/meta/lanes";
import { AuthError, requireRole, type SessionUser } from "@/server/auth";
import { currentUser } from "@/server/session";
import { loadBrand } from "@/ui/data";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const UUID = /^[0-9a-f-]{36}$/i;

async function who(fd: FormData): Promise<{ user: SessionUser; brandId: string }> {
  const brandId = s(fd, "brandId");
  if (!UUID.test(brandId)) throw new AuthError("Unknown brand", 404);
  const user = await currentUser();
  if (!user) redirect("/login");
  requireRole(user, brandId, ["owner", "operator"]);
  return { user, brandId };
}

const newPath = (brandId: string, draftId: string, step: number, extra = "") => `/b/${brandId}/campaigns/new?draft=${draftId}&step=${step}${extra}`;

/** Save the fields of one step, then go where the person asked: next, back, a given step, or stay. */
export async function saveDraftStepAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const fields = s(fd, "fields").split(",").filter((f): f is DraftField => (DRAFT_FIELDS as readonly string[]).includes(f));
  const submitted: Partial<Record<DraftField, string | string[]>> = {};
  for (const f of fields) submitted[f] = f === "variantIds" ? fd.getAll(f).map(String) : s(fd, f);
  const current = Number(s(fd, "step")) || 1;
  const intent = s(fd, "intent");
  const jump = intent.match(/^goto:([123])(?::([a-zA-Z]+))?$/);
  const focus = jump?.[2] && (DRAFT_FIELDS as readonly string[]).includes(jump[2]) ? jump[2] : null;
  const target = intent === "next" ? current + 1 : intent === "back" ? current - 1 : jump ? Number(jump[1]) : current;
  const id = await withBrandScope([brandId], async (tx) => {
    const prev = await openDraft(tx, brandId, user.id, s(fd, "draftId") || null);
    const live = prev && prev.status === "open" ? prev : null;
    return saveDraft(tx, brandId, user.id, live?.id ?? null, mergeDraft(live?.data ?? {}, submitted, fields), target);
  });
  revalidatePath(`/b/${brandId}/campaigns/new`);
  redirect(newPath(brandId, id, Math.min(3, Math.max(1, target)), intent === "save" ? "&msg=Draft+saved" : focus ? `&check=1#f-${focus}` : ""));
}

/** "Use in campaign" from the creative library: one click starts (or updates) the draft with that video's ready copy. */
export async function startDraftFromCreativeAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const videoId = s(fd, "videoId");
  if (!UUID.test(videoId)) throw new AuthError("Unknown creative", 404);
  const id = await withBrandScope([brandId], async (tx) => {
    const ready = await tx<{ id: string; offer_id: string | null }[]>`select x.id, v.offer_id from variants x join videos v on v.id = x.video_id
      where x.brand_id = ${brandId} and x.video_id = ${videoId} and v.status = 'ready' and x.internal_screening = 'passed' and x.meta_review <> 'rejected' order by x.label`;
    const draft = await openDraft(tx, brandId, user.id);
    const data = { ...(draft?.data ?? {}), variantIds: ready.map((r) => r.id) };
    if (!data.offerId && ready[0]?.offer_id) data.offerId = ready[0].offer_id;
    return saveDraft(tx, brandId, user.id, draft?.id ?? null, data, 2);
  });
  redirect(newPath(brandId, id, 2));
}

/** Start over: the open draft is discarded (kept for the audit trail, never shown again). */
export async function discardDraftAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  await withBrandScope([brandId], (tx) => tx`update campaign_drafts set status = 'discarded', updated_at = now() where id = ${s(fd, "draftId")} and brand_id = ${brandId} and created_by = ${user.id} and status = 'open'`);
  redirect(`/b/${brandId}/campaigns/new?fresh=1`);
}

/**
 * Create paused: re-check the whole draft on the server, then hand it to the existing launch planner.
 * It creates the campaign, ad sets and ads paused, reads them back and runs the launch checks.
 * Activation stays a separate, explicit decision in Review.
 */
export async function createPausedFromDraftAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const draftId = s(fd, "draftId");
  let target: string;
  try {
    const ctx = await loadBrand(user, brandId);
    if (ctx.disconnected) throw new AuthError("Reconnect Meta before creating campaigns. Nothing was created.", 409);
    const preset = presetDef((ctx.brand.outcome_preset ?? "ecommerce") as Preset);
    const { draft, r } = await withBrandScope([brandId], async (tx) => {
      const draft = await openDraft(tx, brandId, user.id, draftId);
      if (!draft || draft.status !== "open") throw new AuthError("This draft was already submitted or discarded.", 409);
      const dc = await draftContext(tx, brandId, { leadForm: preset.optimizationGoal === "LEAD_GENERATION" });
      const acctTz = ctx.accounts.find((a) => a.metaId === draft.data.adAccountId)?.timezone ?? ctx.accounts[0]?.timezone ?? "UTC";
      return { draft, r: resolveDraft(draft.data, { ...dc, accounts: ctx.accounts, today: accountLocalDate(acctTz) }) };
    });
    const firstError = (Object.keys(r.errors) as DraftField[])[0];
    if (firstError) {
      redirect(newPath(brandId, draft.id, 3, `&error=${encodeURIComponent("Fix the highlighted fields first. Nothing was created.")}#f-${firstError}`));
    }
    const launch = await withSystem(async (tx) => {
      // claim the draft first so a double submit cannot plan two launches
      const [claimed] = await tx<{ id: string }[]>`update campaign_drafts set status = 'submitted', updated_at = now() where id = ${draft.id} and brand_id = ${brandId} and status = 'open' returning id`;
      if (!claimed) throw new AuthError("This draft was already submitted.", 409);
      const out = await proposeLaunch(tx, {
        brandId,
        offerId: r.offer!.id,
        variantIds: r.variants.map((v) => v.id),
        adAccountId: r.account!.metaId,
        destinationUrl: r.destination,
        dailyBudgetMinor: r.usesAllocation ? null : r.budgetMinor,
        durationDays: r.durationDays,
        campaignName: r.name,
        createdBy: `user:${user.id}`,
      });
      await tx`update campaign_drafts set launch_id = ${out.launchId} where id = ${draft.id}`;
      const [l] = await tx<{ status: string; missing_input: string | null; ad_account_meta_id: string | null }[]>`select status, missing_input, ad_account_meta_id from launches where id = ${out.launchId}`;
      if (l.status !== "needs_input" && l.ad_account_meta_id)
        await enqueue(tx, { kind: "prepare_launch", lane: laneForAccount(l.ad_account_meta_id), brandId, tenantId: user.tenantId, priority: 30, payload: { launchId: out.launchId, autoCreate: true }, idempotencyKey: `prepare_launch:${out.launchId}` });
      await audit(tx, { brandId, actor: `user:${user.id}`, action: "draft.submitted", target: draft.id, detail: { launch_id: out.launchId } });
      return l;
    });
    const text = launch.status === "needs_input" ? `Saved, but it needs: ${launch.missing_input}. Nothing was guessed and nothing was created.` : "Creating paused. Checks run, then everything is built paused and read back. Nothing spends until someone activates it.";
    target = `/b/${brandId}/campaigns?${launch.status === "needs_input" ? "error" : "msg"}=${encodeURIComponent(text)}`;
  } catch (e) {
    if (e && typeof e === "object" && "digest" in e && String((e as { digest: unknown }).digest).startsWith("NEXT_REDIRECT")) throw e;
    const shown = e instanceof AuthError;
    if (!shown) log.warn("create paused from draft failed", { error: e });
    target = newPath(brandId, draftId, 3, `&error=${encodeURIComponent(shown ? (e as Error).message : "That did not work. Nothing was created.")}`);
  }
  revalidatePath(`/b/${brandId}`, "layout");
  redirect(target);
}
