"use server";

import { withSystem } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import { appNow } from "@/lib/clock";
import { field, runAction } from "@/server/action-runner";
import { saveEconomics } from "@/autopilot/economics";
import { getSettings, liftTestSuppression, pauseAutopilot, resumeAutopilot, saveSettings, SettingsError, startAutopilot, stopManagedDelivery, suppressTests, type SettingsPatch } from "@/autopilot/settings";
import { startTests, DiscoveryError } from "@/autopilot/discovery";
import { formatMoney } from "@/lib/money";
import { linkNotion, unlinkNotion } from "@/autopilot/notion-sync";
import { addStudyLinks, describeAdd, retryStudy } from "@/study/study";

/**
 * Autopilot controls. Spending authority (budgets, accounts, offers, test limits) is the owner's alone;
 * saving a change to it while Autopilot runs pauses Autopilot until the owner starts it again.
 */

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SettingsError || e instanceof DiscoveryError) throw new UserError(e.message);
    throw e;
  }
};

function money(fd: FormData, k: string, currency: string, label: string, required = false): bigint | null {
  const raw = field(fd, k);
  if (!raw) {
    if (required) throw new UserError(`${label} is required`);
    return null;
  }
  const v = parseDecimalToMinor(raw.replace(/,/g, ""), currency);
  if (v === null || v < 0n) throw new UserError(`${label}: enter an amount like 300 or 300.50`);
  return v;
}

function int(fd: FormData, k: string, label: string, min: number, max: number): number {
  const v = Number(field(fd, k));
  if (!Number.isInteger(v) || v < min || v > max) throw new UserError(`${label} must be a whole number from ${min} to ${max}`);
  return v;
}

const list = (fd: FormData, k: string) => fd.getAll(k).map((v) => String(v).trim()).filter(Boolean);

export async function saveAutopilotSettingsAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const currency = field(fd, "currency").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Choose the budget currency");
    const markets = field(fd, "markets").toUpperCase().split(/[\s,]+/).filter(Boolean);
    if (markets.some((m) => !/^[A-Z]{2}$/.test(m))) throw new UserError("Markets are two-letter country codes, like PH or PH, SG");
    const stop = field(fd, "stopAt");
    const patch: SettingsPatch = {
      accountIds: list(fd, "accountIds"), offerIds: list(fd, "offerIds"), creativeSources: list(fd, "creativeSources"), currency, markets,
      dailyBudgetMinor: money(fd, "dailyBudget", currency, "Total daily budget", true), reserveMinor: money(fd, "reserve", currency, "Reserve") ?? 0n,
      testAllocationMinor: money(fd, "testAllocation", currency, "Testing budget"), testDailyMinor: money(fd, "testDaily", currency, "Daily budget per test"),
      testMaxSpendMinor: money(fd, "testMaxSpend", currency, "Most one test may spend"), testMaxDays: int(fd, "testMaxDays", "Days per test", 2, 30),
      minPurchases: int(fd, "minPurchases", "Purchases needed to scale", 1, 50), conversionLagHours: int(fd, "lagHours", "Hours to wait for late purchases", 0, 168),
      scaleStepPct: int(fd, "scaleStep", "Increase per step", 5, 50), scaleCooldownHours: int(fd, "cooldown", "Hours between increases", 24, 168),
      allowReverse: field(fd, "allowReverse") === "on", stopAt: stop ? new Date(`${stop}T23:59:00`) : null,
    };
    const s = await withSystem((tx) => wrap(async () => {
      const before = await getSettings(tx, brandId);
      const after = await saveSettings(tx, brandId, patch, `user:${u.id}`);
      return { before, after };
    }));
    if (s.before.status === "running" && s.after.status === "paused") return "Saved. These are spending limits, so Autopilot is paused until you start it again with them.";
    return "Autopilot settings saved.";
  });
}

export async function saveEconomicsAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const offerId = field(fd, "offerId");
    const currency = field(fd, "currency").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Choose the currency");
    const costsKnown = field(fd, "costsKnown") === "on";
    const refundPct = field(fd, "refundPct") ? Number(field(fd, "refundPct")) : 0;
    if (!(refundPct >= 0 && refundPct <= 100)) throw new UserError("Refunds and returns must be 0 to 100%");
    const roas = field(fd, "targetRoas") ? Number(field(fd, "targetRoas")) : null;
    if (roas !== null && !(roas > 0 && roas < 100)) throw new UserError("Target ROAS must be a number like 2.5");
    const e = await withSystem((tx) => saveEconomics(tx, brandId, offerId, {
      currency, costsKnown, revenueMinor: money(fd, "revenue", currency, "Price the customer pays", true)!, refundBp: Math.round(refundPct * 100),
      cogsMinor: money(fd, "cogs", currency, "Product cost") ?? 0n, paymentFeeMinor: money(fd, "fees", currency, "Payment fees") ?? 0n, fulfillmentMinor: money(fd, "fulfillment", currency, "Shipping and fulfilment") ?? 0n,
      desiredContributionMinor: money(fd, "desired", currency, "Profit you want per order") ?? 0n, targetCppMinor: money(fd, "targetCpp", currency, "Target cost per purchase"), targetRoas: roas,
      revenueBasis: "collected", source: "owner, Autopilot page",
    }, `user:${u.id}`));
    return `Saved version ${e.version} of this offer's numbers.`;
  });
}

export async function startAutopilotAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const r = await withSystem((tx) => wrap(() => startAutopilot(tx, brandId, { id: u.id, role: u.roles[brandId] })));
    return `Autopilot is running under policy version ${r.policy.version}: ${r.summary[1]}. ${r.summary[2]}.`;
  });
}

export async function pauseAutopilotAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    await withSystem((tx) => pauseAutopilot(tx, brandId, u.id, field(fd, "reason") || "Paused from the Autopilot page"));
    return "Autopilot is paused. Queued changes were cancelled; ads keep running exactly as they are.";
  });
}

export async function resumeAutopilotAction(fd: FormData) {
  return runAction(fd, ["owner", "approver"], async (u, brandId) => {
    await withSystem((tx) => wrap(() => resumeAutopilot(tx, brandId, { id: u.id, role: u.roles[brandId] })));
    return "Autopilot is running again under the same limits.";
  });
}

export async function stopManagedDeliveryAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    if (field(fd, "confirm") !== "STOP") throw new UserError('Type STOP to confirm pausing every managed campaign');
    await withSystem((tx) => stopManagedDelivery(tx, brandId, u.id));
    return "Stopping: Autopilot is off and each managed campaign is being paused and read back. See Automation and limits for the result.";
  });
}

export async function startTestsAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    const count = int(fd, "count", "Number of tests", 1, 20);
    const r = await withSystem((tx) => wrap(() => startTests(tx, brandId, { count, key: `page:${field(fd, "nonce") || crypto.randomUUID()}`, actor: `user:${u.id}` })));
    const cur = r.slots.currency;
    const parts = [`${r.started.length} test(s) launching`, r.queued.length ? `${r.queued.length} queued` : "", `${formatMoney(r.slots.committedMinor, cur)} of ${formatMoney(r.slots.allocationMinor, cur)} testing budget committed`];
    return `${parts.filter(Boolean).join(", ")}.${r.constraint ? ` ${r.constraint}` : ""}`;
  });
}

export async function suppressTestsAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    const until = field(fd, "until");
    if (!until) {
      await withSystem((tx) => liftTestSuppression(tx, brandId, `user:${u.id}`));
      return "Testing resumes at the next check.";
    }
    const d = new Date(until);
    const now = await withSystem((tx) => appNow(tx));
    if (Number.isNaN(d.getTime()) || d <= now) throw new UserError("Choose a time in the future");
    await withSystem((tx) => suppressTests(tx, brandId, d, field(fd, "reason") || "Stopped from the Autopilot page", `user:${u.id}`));
    return "Testing is stopped until then. Running tests are paused at the next check; scaling winners keep running.";
  });
}

export async function linkNotionAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    try {
      await withSystem((tx) => linkNotion(tx, brandId, field(fd, "page"), `user:${u.id}`));
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    return "Notion page saved. The worker creates the Ads Pilot databases there on its next pass (within 15 minutes).";
  });
}

export async function unlinkNotionAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withSystem((tx) => unlinkNotion(tx, brandId, `user:${u.id}`));
    return "Ads Pilot stopped copying to Notion. Pages already there stay in your Notion.";
  });
}

export async function addStudyLinksAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    const r = await withSystem((tx) => addStudyLinks(tx, brandId, field(fd, "links"), u.id));
    if (!r.added.length && !r.already.length && !r.refused.length) throw new UserError("Paste one or more YouTube video links");
    return describeAdd(r);
  });
}

export async function retryStudyAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (_u, brandId) => {
    const ok = await withSystem((tx) => retryStudy(tx, brandId, field(fd, "videoId")));
    return ok ? "The Mac worker will open it again." : "That video is not waiting for a retry.";
  });
}
