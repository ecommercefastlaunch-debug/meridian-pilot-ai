"use server";

import { withSystem } from "@/lib/db";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import { appNow } from "@/lib/clock";
import { audit } from "@/domain/audit";
import { dryRunHistory, evaluateRules, saveRule } from "@/domain/rules";
import { field, runAction } from "@/server/action-runner";

function conditionFrom(fd: FormData) {
  const items = [];
  for (let k = 0; k < 3; k++) {
    const metric = field(fd, `metric${k}`);
    if (!metric) continue;
    const value = Number(field(fd, `value${k}`));
    if (!Number.isFinite(value)) throw new UserError(`Condition ${k + 1} needs a number`);
    items.push({ metric, cmp: field(fd, `cmp${k}`), value, window_days: Number(field(fd, `window${k}`) || 7) });
  }
  if (!items.length) throw new UserError("Add at least one condition");
  return { op: field(fd, "op") === "or" ? "or" : "and", items };
}

export async function saveRuleAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const type = field(fd, "actionType");
    const pct = Number(field(fd, "pct"));
    const r = await withSystem((tx) =>
      saveRule(tx, brandId, {
        id: field(fd, "ruleId") || undefined, name: field(fd, "name") || "Rule", condition: conditionFrom(fd), action: type === "pause" ? { type } : { type, pct },
        scope: { ad_account_ids: fd.getAll("account").map(String).filter(Boolean), level: "adset", event: field(fd, "event") || "purchase" },
        priority: Number(field(fd, "priority") || 100), cooldownHours: Number(field(fd, "cooldown") || 24), enabled: field(fd, "enabled") === "on",
      }, u.id),
    );
    return `Rule saved (version ${r.version}${r.enabled ? ", on" : ", off"}). Run a dry run to see how it would have behaved.`;
  });
}

export async function dryRunRuleAction(fd: FormData) {
  return runAction(fd, ["owner", "operator", "approver"], async (u, brandId) => {
    const days = Math.min(30, Math.max(1, Number(field(fd, "days") || 14)));
    const r = await withSystem(async (tx) => {
      const today = (await appNow(tx)).toISOString().slice(0, 10);
      return dryRunHistory(tx, brandId, field(fd, "ruleId"), days, today, `user:${u.id}`);
    });
    const hits = r.reduce((a, d) => a + d.matched, 0);
    return `Dry run over ${days} days: matched ${hits} time(s) on ${r.filter((d) => d.matched).length} day(s). Nothing was changed.`;
  });
}

export async function runRulesNowAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const r = await withSystem(async (tx) => {
      const today = (await appNow(tx)).toISOString().slice(0, 10);
      return evaluateRules(tx, brandId, today, { dryRun: false, actor: `user:${u.id}` });
    });
    const applied = r.filter((e) => e.applied).length;
    return `Rules evaluated: ${r.filter((e) => e.matched).length} matched, ${applied} sent as proposals (each still goes through your approval settings and limits).`;
  });
}

export async function saveOfferCostsAction(fd: FormData) {
  return runAction(fd, ["owner"], async (u, brandId) => {
    const currency = field(fd, "currency");
    const fixed = field(fd, "feeFixed") ? parseDecimalToMinor(field(fd, "feeFixed"), currency) : null;
    const variable = field(fd, "variable") ? parseDecimalToMinor(field(fd, "variable"), currency) : null;
    const feePct = field(fd, "feePct") ? Number(field(fd, "feePct")) : null;
    if (feePct !== null && !(feePct >= 0 && feePct <= 30)) throw new UserError("Payment fee must be 0% to 30%");
    await withSystem(async (tx) => {
      const [o] = await tx<{ brand_id: string }[]>`select brand_id from offers where id = ${field(fd, "offerId")}`;
      if (!o || o.brand_id !== brandId) throw new UserError("Offer not found");
      await tx`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor, updated_by)
        values (${field(fd, "offerId")}, ${brandId}, ${currency}, ${feePct === null ? null : Math.round(feePct * 100)}, ${fixed}, ${variable}, ${u.id})
        on conflict (offer_id) do update set currency = excluded.currency, payment_fee_bp = excluded.payment_fee_bp, payment_fee_fixed_minor = excluded.payment_fee_fixed_minor,
          variable_cost_minor = excluded.variable_cost_minor, updated_by = excluded.updated_by, updated_at = now()`;
      await audit(tx, { brandId, actor: `user:${u.id}`, action: "offer.costs_saved", target: field(fd, "offerId"), detail: { currency } });
    });
    return "Costs saved. Contribution is shown once payment tracking is healthy.";
  });
}

export async function addResearchAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (u, brandId) => {
    const url = field(fd, "url");
    let host: string;
    try {
      host = new URL(url).host;
    } catch {
      throw new UserError("Paste the full Ad Library link");
    }
    if (!/(^|\.)facebook\.com$/.test(host)) throw new UserError("Use a link from the Meta Ad Library (facebook.com/ads/library)");
    const libraryId = new URL(url).searchParams.get("id");
    await withSystem(async (tx) => {
      const exp = field(fd, "experimentId") || null;
      if (exp) {
        const [e] = await tx<{ brand_id: string }[]>`select brand_id from experiments where id = ${exp}`;
        if (!e || e.brand_id !== brandId) throw new UserError("Experiment not found");
      }
      await tx`insert into research_refs (brand_id, url, library_id, advertiser, seen_on, tags, hook_note, offer_note, observation, experiment_id, hypothesis, created_by)
        values (${brandId}, ${url}, ${libraryId}, ${field(fd, "advertiser") || null}, ${field(fd, "seenOn") || null}, ${field(fd, "tags").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)},
          ${field(fd, "hookNote")}, ${field(fd, "offerNote")}, ${field(fd, "observation")}, ${exp}, ${field(fd, "hypothesis") || null}, ${u.id})`;
    });
    return "Reference saved. It is a note for your team; nothing is copied from the ad.";
  });
}

export async function deleteResearchAction(fd: FormData) {
  return runAction(fd, ["owner", "operator"], async (_u, brandId) => {
    await withSystem((tx) => tx`delete from research_refs where id = ${field(fd, "refId")} and brand_id = ${brandId}`);
    return "Reference removed.";
  });
}
