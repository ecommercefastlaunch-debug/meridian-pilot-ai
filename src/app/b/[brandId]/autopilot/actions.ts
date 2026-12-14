"use server";

import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import type { Role, SessionUser } from "@/server/auth";
import { field, runAction } from "@/server/action-runner";
import { CYCLE_ACTIONS, enableCycle, pauseCycle, REVOKE_SPEND_NOTE, revokeCycleAuthorization, saveCycleAuthorization, type CycleAction } from "@/cycle/authorization";
import { manilaAt, manilaDate, slotFor } from "@/cycle/clock";
import { runApprovedNow } from "@/cycle/cutoff";
import { cancelAction as cancelPlanAction, editAction, publishPlans, reviewAction, reviewAll } from "@/cycle/plans";
import { refreshData } from "@/cycle/refresh";
import { beginRun, finishRun } from "@/cycle/runs";
import { promote } from "@/skills/versions";
import { clock, describeCutoff } from "@/ui/cycle/labels";

/**
 * Server actions of the Autopilot page. Each one loads the signed-in user live (runAction reads the session and the
 * brand role from the database), passes the user's current role on this brand to the cycle function, and shows
 * that function's own refusal. Who may review, edit or cancel is decided by the cycle functions, not here; the role
 * is never read from the form. Nothing here touches Meta except runApprovedNowAction, which runs the 10 PM cutoff's
 * own function, and refreshNowAction, which only reads.
 */

const GUIDANCE_ADMIN_ONLY = "Only a tenant admin who owns this brand can change the media-buyer guidance";
/** Saving an authorization writes a new account policy version; the cutoff skips any plan made under the old one (LIMITS_CHANGED). */
const LIMITS_CHANGED_NOTE = "Tonight's plan, if one was already made, is skipped at 10 PM because its limits changed; the next noon plan uses the new limits.";
const MEMBERS: Role[] = ["owner", "operator", "approver", "viewer"];
const who = (u: SessionUser, brandId: string) => ({ id: u.id, role: u.roles[brandId] as string });

function ownerOnly(u: SessionUser, brandId: string, what: string) {
  if (u.roles[brandId] !== "owner") throw new UserError(`Only the owner can ${what}`);
}

// ------------------------------------------------------------------------------------------ review

/** Approve or disapprove one action (the button says which). */
async function reviewOne(fd: FormData, c: "approve" | "disapprove") {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    const a = await withSystem(async (tx) => reviewAction(tx, brandId, who(u, brandId), field(fd, "actionId"), c, "app", await appNow(tx)));
    return a.reviewStatus === "approved" ? "Approved. It runs at the cutoff unless you change your mind before review closes." : "Disapproved. It will not run tonight.";
  });
}

export async function approveAction(fd: FormData) {
  return reviewOne(fd, "approve");
}

export async function disapproveAction(fd: FormData) {
  return reviewOne(fd, "disapprove");
}

async function reviewEvery(fd: FormData, c: "approve" | "disapprove") {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    const n = await withSystem(async (tx) => reviewAll(tx, brandId, who(u, brandId), field(fd, "planId"), c, "app", await appNow(tx)));
    return `${c === "approve" ? "Approved" : "Disapproved"} ${n} action${n === 1 ? "" : "s"}.`;
  });
}

export async function approveAll(fd: FormData) {
  return reviewEvery(fd, "approve");
}

export async function disapproveAll(fd: FormData) {
  return reviewEvery(fd, "disapprove");
}

/** A smaller daily budget, or a later start for a new test. Creates the next plan version; that action then needs approval. */
export async function editPlanAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    const actionId = field(fd, "actionId");
    const rawBudget = field(fd, "dailyBudget").replace(/,/g, "");
    const rawStart = field(fd, "startAt");
    const next = await withSystem(async (tx) => {
      const now = await appNow(tx);
      const change: { dailyBudgetMinor?: bigint; startAt?: Date | null } = {};
      if (rawBudget) {
        // the currency is the plan's own, read here, never taken from the form
        const [p] = await tx<{ currency: string | null }[]>`select p.currency from plan_actions a join daily_plans p on p.id = a.plan_id where a.id = ${actionId} and a.brand_id = ${brandId}`;
        if (!p?.currency) throw new UserError("That plan action was not found");
        const v = parseDecimalToMinor(rawBudget, p.currency);
        if (v === null) throw new UserError("Enter the daily budget as a number, like 480 or 480.50");
        change.dailyBudgetMinor = v;
      }
      if (rawStart) {
        const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(rawStart);
        if (!m) throw new UserError("Pick a start date and time");
        change.startAt = manilaAt(m[1], m[2]);
      }
      return editAction(tx, brandId, who(u, brandId), actionId, change, now, "app");
    });
    return `Saved as version ${next.version}. The changed action needs approval; your other choices carried over.`;
  });
}

/** Stops an action that has not been sent yet (before or after the cutoff). */
export async function cancelAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    await withSystem(async (tx) => cancelPlanAction(tx, brandId, who(u, brandId), field(fd, "actionId"), await appNow(tx)));
    return "Cancelled. It will not be sent to Meta.";
  });
}

// ------------------------------------------------------------------------------------------ running

/** "Run approved actions now": the cutoff's own function, under the same rules and keys, once review has closed. Owner only. */
export async function runApprovedNowAction(fd: FormData) {
  const startedAtMs = Date.now(); // the cutoff's time limit counts from the request's start
  return runAction(fd, MEMBERS, async (u, brandId) => {
    const now = await withSystem((tx) => appNow(tx));
    const statuses = () => withSystem((tx) => tx<{ id: string; exec_status: string }[]>`
      select a.id, a.exec_status from plan_actions a join daily_plans p on p.id = a.plan_id where p.brand_id = ${brandId} and p.cycle_date = ${manilaDate(now)}::date`);
    const before = new Map((await statuses()).map((a) => [a.id, a.exec_status]));
    try {
      return describeCutoff(await runApprovedNow(brandId, who(u, brandId), now, undefined, startedAtMs));
    } catch (e) {
      if (e instanceof UserError) throw e; // a refusal, before anything was sent
      // some actions may already have gone to Meta: never claim nothing changed
      const moved = (await statuses()).some((a) => before.get(a.id) !== a.exec_status);
      if (moved) throw new UserError("The run stopped partway. Check each action's receipt below.");
      throw e;
    }
  });
}

/** Reads every ad account again from Meta (read-only), like Duet's refresh. Owner only. */
export async function refreshNowAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    ownerOnly(u, brandId, "refresh the data by hand");
    const now = await withSystem((tx) => appNow(tx));
    // this six-hour slot already finished: refreshData would only hand back that stored result, so say so plainly
    const s = slotFor("refresh", now);
    if ("slot" in s) {
      const [done] = await withSystem((tx) => tx<{ finished_at: Date | null }[]>`
        select finished_at from cycle_runs where brand_id = ${brandId} and routine = 'refresh' and slot = ${s.slot} and status in ('done', 'refused') and finished_at is not null`);
      if (done?.finished_at) return `Already refreshed at ${clock(done.finished_at)}. The next refresh is at ${clock(new Date(s.slot.getTime() + 6 * 3_600_000))}.`;
    }
    const r = await refreshData(brandId, now, { caller: "owner_manual" });
    const done = r.accounts.filter((a) => a.status === "done").length;
    const problems = r.accounts.filter((a) => a.status !== "done").map((a) => `${a.id}: ${a.error ?? a.status}`);
    return `Refreshed ${done} of ${r.accounts.length} ad account${r.accounts.length === 1 ? "" : "s"}${problems.length ? `. Not finished: ${problems.join("; ")}` : ""}${r.flagged.length ? `. ${r.flagged.length} plan action(s) changed on Meta and will not run` : ""}.`;
  });
}

/** Publishes today's drafts for review, like Duet's 8 PM call. Outside its window the reason is shown, not an error. Owner only. */
export async function publishNowAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    ownerOnly(u, brandId, "publish the plan by hand");
    return withSystem(async (tx) => {
      const now = await appNow(tx);
      const s = slotFor("publish", now);
      if ("refused" in s) return s.refused;
      const begun = await beginRun(tx, brandId, "publish", s.slot, "owner_manual");
      const plans = await publishPlans(tx, brandId, now, "owner_manual");
      if (!begun.finished) await finishRun(tx, begun.run.id, "done", { plans: plans.map((p) => p.id), caller: "owner_manual" });
      if (!plans.length) return "Nothing new to publish.";
      return `Published for review until ${clock(plans[0].reviewClosesAt!)}.`;
    });
  });
}

// ------------------------------------------------------------------------------------------ on, off and authority

export async function enableCycleAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    await withSystem((tx) => enableCycle(tx, brandId, who(u, brandId)));
    return "The daily cycle is on. It changed no ads and no limits; tonight's plan runs only on accounts with a standing authorization.";
  });
}

export async function pauseCycleAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    await withSystem((tx) => pauseCycle(tx, brandId, u.id, "Paused from the Autopilot page"));
    return "The daily cycle is paused. Nothing runs at 10 PM until it is turned on again; ads keep running as they are.";
  });
}

function amountOf(fd: FormData, k: string, currency: string, label: string, required: boolean): bigint | null {
  const raw = field(fd, k).replace(/,/g, "");
  if (!raw) {
    if (required) throw new UserError(`${label} is required`);
    return null;
  }
  const v = parseDecimalToMinor(raw, currency);
  if (v === null || v < 0n) throw new UserError(`${label}: enter an amount like 300 or 300.50`);
  return v;
}

/**
 * The owner's standing authorization for one ad account. Every amount is typed by the owner; the currency is the
 * account's own, read here. saveCycleAuthorization's refusals are shown as they are.
 */
export async function saveAuthorizationAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    ownerOnly(u, brandId, "grant spending authority"); // the same refusal saveCycleAuthorization gives, before any form field is read
    const adAccountId = field(fd, "adAccountId");
    const r = await withSystem(async (tx) => {
      const [acct] = await tx<{ currency: string | null }[]>`
        select ma.currency from asset_grants g join meta_assets ma on ma.id = g.asset_id where g.brand_id = ${brandId} and g.kind = 'ad_account' and g.meta_id = ${adAccountId}`;
      if (!acct) throw new UserError("That ad account is not connected to this brand");
      if (!acct.currency) throw new UserError("Sync this ad account first, so its currency is known");
      const currency = acct.currency;
      const actions = fd.getAll("actions").map(String).filter((a): a is CycleAction => (CYCLE_ACTIONS as readonly string[]).includes(a));
      const campaignIds = fd.getAll("campaignIds").map(String).filter(Boolean);
      const days = field(fd, "stopCppDays");
      const roas = field(fd, "stopRoas");
      const roasNum = roas ? Number(roas) : null;
      if (roasNum !== null && !(roasNum > 0 && roasNum < 100)) throw new UserError("Stop below ROAS must be a number like 1.5");
      const daysNum = days ? Number(days) : null;
      if (daysNum !== null && !(Number.isInteger(daysNum) && daysNum >= 1 && daysNum <= 30)) throw new UserError("Days above the cost per purchase must be a whole number from 1 to 30");
      if (daysNum !== null && !field(fd, "stopCpp")) throw new UserError("Set the cost per purchase to stop above, or leave the number of days empty");
      const until = field(fd, "expiresOn");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new UserError("Choose the last day this authorization lasts");
      const expiresAt = new Date(manilaAt(until, "24:00").getTime() - 1000);
      if (expiresAt <= (await appNow(tx))) throw new UserError("Choose a last day in the future");
      return saveCycleAuthorization(tx, brandId, {
        adAccountId, actions, campaignIds: campaignIds.length ? campaignIds : null, currency,
        dailyBudgetMinor: amountOf(fd, "dailyBudget", currency, "Daily budget", true)!, testDailyMinor: amountOf(fd, "testDaily", currency, "Daily amount per test", true)!,
        reserveMinor: amountOf(fd, "reserve", currency, "Reserve", true)!,
        stopCppMinor: amountOf(fd, "stopCpp", currency, "Stop above cost per purchase", false), stopCppDays: daysNum, stopRoasBp: roasNum === null ? null : Math.round(roasNum * 10_000),
        // empty: no total limit was authorized (the daily limits still apply)
        lifetimeEnvelopeMinor: amountOf(fd, "cashCeiling", currency, "Most it may spend in total from today until the last day", false),
        expiresAt,
      }, who(u, brandId));
    });
    // the cutoff skips a plan made under the previous policy version (LIMITS_CHANGED), drafts included
    return `Standing authorization saved (policy version ${r.policyVersionId.slice(0, 8)}). ${LIMITS_CHANGED_NOTE}`;
  });
}

/**
 * "End this authorization": the account's standing authorization ends now (revokeCycleAuthorization, which checks the owner
 * role itself). Never calls Meta: tests already scheduled there start on their own, and the alert names them. Typing END is
 * the confirm step, as Stop managed delivery asks for STOP.
 */
export async function revokeAuthorizationAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    ownerOnly(u, brandId, "revoke spending authority"); // the same refusal revokeCycleAuthorization gives, before any form field is read
    if (field(fd, "confirm") !== "END") throw new UserError("Type END to confirm ending this authorization");
    const adAccountId = field(fd, "adAccountId");
    const r = await withSystem(async (tx) => revokeCycleAuthorization(tx, brandId, adAccountId, who(u, brandId), await appNow(tx)));
    if (!r.authorizationId) return "This account has no active authorization, so nothing changed.";
    const n = r.stillScheduled.length;
    // the page's notice shows at most 300 characters: the spend note (which names Stop managed delivery) is kept whole
    return `Authorization ended. Nothing new is sent on this account${n ? `; ${n} test(s) already on Meta still start on their own (see the alert)` : ""}. ${REVOKE_SPEND_NOTE} To authorize again, use Authorize this account.`;
  });
}

/**
 * Promotes a proposed media-buyer guidance version that the gate left for the owner. The guidance is shared by every
 * brand, so only the workspace admin (users.is_tenant_admin, read live with the session) may change it, and promote()
 * still checks the owner role on this brand.
 */
export async function promoteSkillAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    if (!u.isTenantAdmin) throw new UserError(GUIDANCE_ADMIN_ONLY);
    const v = await withSystem(async (tx) => {
      try {
        return await promote(tx, field(fd, "versionId"), who(u, brandId));
      } catch (e) {
        throw new UserError((e as Error).message);
      }
    });
    return `Media-buyer guidance ${v.versionLabel} is now in use from the next noon plan.`;
  });
}
