"use server";

import { withSystem } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import type { Role, SessionUser } from "@/server/auth";
import { field, runAction } from "@/server/action-runner";
import { CYCLE_ACTIONS, enableCycle, pauseCycle, saveCycleAuthorization, type CycleAction } from "@/cycle/authorization";
import { manilaAt, slotFor } from "@/cycle/clock";
import { runApprovedNow, type CutoffReport } from "@/cycle/cutoff";
import { cancelAction as cancelPlanAction, editAction, publishPlans, reviewAction, reviewAll } from "@/cycle/plans";
import { refreshData } from "@/cycle/refresh";
import { beginRun, finishRun } from "@/cycle/runs";
import { promote } from "@/skills/versions";
import { clock } from "@/ui/cycle/labels";

/**
 * Server actions of the Autopilot page. Each one loads the signed-in user live (runAction reads the session and the
 * brand role from the database), passes the user's current role on this brand to the cycle function, and shows
 * that function's own refusal. Who may review, edit or cancel is decided by the cycle functions, not here; the role
 * is never read from the form. Nothing here touches Meta except runApprovedNowAction, which runs the 10 PM cutoff's
 * own function, and refreshNowAction, which only reads.
 */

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

/** What a cutoff run did, from its report: sent, skipped and failed, with the reasons. */
function describeCutoff(r: CutoffReport): string {
  const all = r.plans.flatMap((p) => p.actions);
  const count = (s: string[]) => all.filter((a) => s.includes(a.exec_status));
  const reasons = (xs: typeof all) => [...new Set(xs.map((a) => a.reason).filter((x): x is string => !!x))].join("; ");
  const sent = count(["executed", "dispatched"]).length;
  const skipped = count(["skipped", "cancelled", "expired"]);
  const failed = count(["failed", "ambiguous"]);
  const waiting = count(["not_dispatched", "deferred"]);
  const parts = [`${sent} sent`];
  parts.push(`${skipped.length} skipped${skipped.length ? ` (${reasons(skipped) || "no reason given"})` : ""}`);
  parts.push(`${failed.length} failed${failed.length ? ` (${reasons(failed) || "no reason given"})` : ""}`);
  if (waiting.length) parts.push(`${waiting.length} waiting to retry before 11:59 PM${reasons(waiting) ? ` (${reasons(waiting)})` : ""}`);
  return `Tonight's plan: ${parts.join(", ")}.`;
}

/** "Run approved actions now": the cutoff's own function, under the same rules and keys, once review has closed. Owner only. */
export async function runApprovedNowAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    const now = await withSystem((tx) => appNow(tx));
    const report = await runApprovedNow(brandId, who(u, brandId), now);
    return describeCutoff(report);
  });
}

/** Reads every ad account again from Meta (read-only), like Duet's refresh. Owner only. */
export async function refreshNowAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
    ownerOnly(u, brandId, "refresh the data by hand");
    const now = await withSystem((tx) => appNow(tx));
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
      const until = field(fd, "expiresOn");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new UserError("Choose the last day this authorization lasts");
      const expiresAt = new Date(manilaAt(until, "24:00").getTime() - 1000);
      if (expiresAt <= (await appNow(tx))) throw new UserError("Choose a last day in the future");
      return saveCycleAuthorization(tx, brandId, {
        adAccountId, actions, campaignIds: campaignIds.length ? campaignIds : null, currency,
        dailyBudgetMinor: amountOf(fd, "dailyBudget", currency, "Daily budget", true)!, testDailyMinor: amountOf(fd, "testDaily", currency, "Daily amount per test", true)!,
        stopCppMinor: amountOf(fd, "stopCpp", currency, "Stop above cost per purchase", false), stopCppDays: daysNum, stopRoasBp: roasNum === null ? null : Math.round(roasNum * 10_000),
        expiresAt,
      }, who(u, brandId));
    });
    return `Standing authorization saved (policy version ${r.policyVersionId.slice(0, 8)}). Plans already published keep the limits they were made with.`;
  });
}

/** Promotes a proposed media-buyer guidance version that the gate left for the owner. */
export async function promoteSkillAction(fd: FormData) {
  return runAction(fd, MEMBERS, async (u, brandId) => {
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
