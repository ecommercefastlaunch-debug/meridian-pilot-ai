/**
 * Demo/test only: the six owner acceptance cases on top of scripts/seed-cycle-demo.ts (Part 3, A7). Synthetic names, the
 * demo ad account and the simulated Meta adapter only; nothing here reaches a real ad account or spends money. Each case
 * leaves the state the owner's screens are checked against; the follow-up steps run the real code of the moment named
 * (the 10 PM cutoff, a later read-back, an order import sent again), never a shortcut that writes its result.
 */
import { sql, withSystem, type Tx } from "@/lib/db";
import { addDaysLocal } from "@/domain/slots";
import { getSettings, saveSettings } from "@/autopilot/settings";
import { assessIncrease, currentEconomics, saveEconomics, thresholds } from "@/autopilot/economics";
import { importCrmEvents, type CrmBatch } from "@/domain/crm";
import { raiseAlert } from "@/domain/audit";
import { manilaAt } from "@/cycle/clock";
import { amount } from "@/cycle/format";
import { publishPlans, submitPlan } from "@/cycle/plans";
import { revalidatePlans } from "@/cycle/revalidate";
import { runCutoff, META_UNCONFIRMED } from "@/cycle/cutoff";
import { reconcileUnknownWrites } from "@/cycle/unknown-writes";
import { adapterForConnection } from "@/meta";
import { refreshCandidates } from "@/autopilot/discovery";

export const CASES = ["hold500", "missing-profit", "refunded-duplicate", "instagram-late-permission", "veto", "unknown-receipt"] as const;
export type CaseName = (typeof CASES)[number];
export const STEPS = ["cutoff", "settle", "resend"] as const;
export type StepName = (typeof STEPS)[number];

const ACCOUNT = "act_demo_ph";
const PHP = (n: number) => BigInt(Math.round(n * 100));

/** The hold case's own ad set and campaign (synthetic), and its own archived offer (so the brand still has one offer on record). */
export const HOLD = { campaign: "case_hold_campaign", adset: "case_hold_adset", name: "Hold winner (DEMO)", offer: "Hold case offer (DEMO)" };
/** The Instagram case's post: a synthetic media id and a Meta-shaped picture address the browser test blocks (never fetched). */
export const IG = { owner: "demo_ig_rd", media: "case_ig_media_1", caption: "Three calm-morning habits (DEMO)", picture: "https://scontent.cdninstagram.com/v/t51.demo/case-ig.jpg?oe=1" };

export interface CaseContext { B: string; date: string; owner: { id: string; role: string }; offerId: string }
export interface CaseOut { [k: string]: unknown }

const at = (date: string, hhmm: string) => manilaAt(date, hhmm);

async function setClock(when: Date) {
  const ms = when.getTime() - Date.now();
  await sql()`insert into sim_clock (id, offset_ms) values (1, ${ms}) on conflict (id) do update set offset_ms = ${ms}`;
}

/**
 * A successful structure and insights sync of the demo account at `when` (what a refresh leaves). The mirror's objects are
 * stamped as seen by it too: an object a complete sync did not see would read as gone from Meta.
 */
async function stampSync(tx: Tx, B: string, when: Date) {
  for (const kind of ["structure", "insights"]) {
    await tx`insert into sync_state (brand_id, ad_account_meta_id, kind, last_success_at, last_attempt_at) values (${B}, ${ACCOUNT}, ${kind}, ${when}, ${when})
      on conflict (brand_id, ad_account_meta_id, kind) do update set last_success_at = excluded.last_success_at, last_attempt_at = excluded.last_attempt_at`;
  }
  await tx`update meta_objects set last_synced_at = ${when} where brand_id = ${B} and ad_account_meta_id = ${ACCOUNT} and last_synced_at < ${when}`;
}

/** One day of figures for an ad set and the account (the account row is the sum the readers take first). */
async function day(tx: Tx, B: string, adset: string, date: string, spend: bigint, purchases: number, fetchedAt: Date) {
  for (const [level, id] of [["adset", adset], ["account", ACCOUNT]] as const) {
    await tx`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
      values (${B}, ${ACCOUNT}, ${level}, ${id}, ${date}, 'PHP', ${spend}, 1000, 20, ${tx.json({ purchase: purchases } as never)}, ${tx.json({ purchase: purchases * 60_000 } as never)}, ${fetchedAt})
      on conflict (ad_account_meta_id, level, object_meta_id, date, attribution_setting) do update set brand_id = excluded.brand_id, spend_minor = excluded.spend_minor,
        actions = excluded.actions, action_values = excluded.action_values, fetched_at = excluded.fetched_at`;
  }
}

/** The seven days before `date` on one managed ad set: PHP 500 and 2 purchases a day, fetched at 6 AM of `date`. */
async function week(tx: Tx, B: string, date: string) {
  for (let n = 7; n >= 1; n--) await day(tx, B, "demo_adset_0001", addDaysLocal(date, -n), PHP(500), 2, at(date, "06:00"));
}

/** A new economics version for the demo offer: real costs (PHP 1,997 an order, 3% payment fee), or targets only (costs unknown). */
async function economics(tx: Tx, ctx: CaseContext, costsKnown: boolean) {
  await saveEconomics(tx, ctx.B, ctx.offerId, {
    currency: "PHP", costsKnown, revenueMinor: 199_700n, refundBp: 300, cogsMinor: 0n, paymentFeeMinor: costsKnown ? 6_000n : null, fulfillmentMinor: 0n,
    desiredContributionMinor: costsKnown ? 50_000n : null, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "demo case seed",
  } as Parameters<typeof saveEconomics>[3], `user:${ctx.owner.id}`);
}

// ------------------------------------------------------------------------------------------ cases

/**
 * Runs inside the seed's transaction before the plan is made. Returns `plan: false` when the case makes its own plan (through
 * the noon routine), and anything the browser test needs to know (names, expected figures).
 */
export async function beforePlan(tx: Tx, name: CaseName, ctx: CaseContext): Promise<{ plan: boolean; out: CaseOut }> {
  const { B, date } = ctx;
  switch (name) {
    case "hold500": return { plan: false, out: await hold500(tx, ctx) };
    case "missing-profit": {
      await week(tx, B, date);
      await economics(tx, ctx, false);
      // no order records anywhere in the window
      await tx`delete from crm_events where brand_id = ${B} and occurred_at >= ${at(addDaysLocal(date, -8), "00:00")}`;
      return { plan: true, out: {} };
    }
    case "refunded-duplicate": {
      await week(tx, B, date);
      await economics(tx, ctx, true);
      await tx`insert into offer_costs (offer_id, brand_id, currency, payment_fee_bp, payment_fee_fixed_minor, variable_cost_minor, updated_by)
        values (${ctx.offerId}, ${B}, 'PHP', 300, 0, 0, ${ctx.owner.id})
        on conflict do nothing`;
      await tx`update offer_costs set payment_fee_bp = 300, payment_fee_fixed_minor = 0, variable_cost_minor = 0 where offer_id = ${ctx.offerId} and currency = 'PHP'`;
      const first = await importCrmEvents(tx, B, orders(date));
      const again = await importCrmEvents(tx, B, orders(date)); // the same import sent twice: every event is a duplicate
      return { plan: true, out: { first, again, ...expectedVerified(date) } };
    }
    case "instagram-late-permission": return { plan: true, out: await instagramSource(tx, ctx) };
    case "veto": {
      await week(tx, B, date);
      return { plan: true, out: {} };
    }
    case "unknown-receipt": {
      await week(tx, B, date);
      return { plan: true, out: {} };
    }
  }
}

/** Runs after the plan is in place (same transaction). */
export async function afterPlan(tx: Tx, name: CaseName, ctx: CaseContext, planId: string): Promise<CaseOut> {
  const { B, date } = ctx;
  if (name === "instagram-late-permission") {
    // noon planned the Instagram post's test; at 6 PM the Instagram account is no longer granted to the brand and the 6 PM
    // re-check (the refresh's own revalidation) takes the launch out of tonight's plan with its reason
    const action = await instagramLaunch(tx, ctx, planId);
    await tx`delete from asset_grants where brand_id = ${B} and kind = 'ig_account' and meta_id = ${IG.owner}`;
    // the 6 PM refresh: the candidates are read again (the post's account is no longer the brand's), then tonight's plan
    await refreshCandidates(tx, B);
    const r = await revalidatePlans(tx, B, at(date, "18:00"));
    return { igActionId: action, removed: r.removed, revalidationError: r.error };
  }
  if (name === "unknown-receipt") return unknownReceipt(tx, ctx, planId);
  return {};
}

/** A follow-up step, at its own time, through the real code of that moment. */
export async function step(name: CaseName, s: StepName, ctx: CaseContext): Promise<CaseOut> {
  const { B, date } = ctx;
  if (s === "cutoff") {
    const when = at(date, "22:00");
    await setClock(when);
    const report = await runCutoff(B, when, { caller: "test" });
    await setClock(at(date, "22:20"));
    return { cutoff: report };
  }
  if (s === "settle") {
    const when = at(addDaysLocal(date, 1), "00:00");
    await setClock(when);
    // the next refresh comes two hours later on the simulated clock, but Meta calls are counted on the real clock: a browser
    // run that just made this hour's 200 simulated calls for the account would defer the read-back. Demo database only: the
    // account's call history is cleared, as it would have aged out of the hour by then (the budget rule itself is unchanged)
    await withSystem((tx) => tx`delete from meta_calls where lane = ${`meta:${ACCOUNT}`}`);
    const r = await reconcileUnknownWrites(B, when, (id, p) => adapterForConnection(id, p));
    return { settle: r };
  }
  // "resend": the same order import arrives again
  const again = await withSystem((tx) => importCrmEvents(tx, B, orders(date)));
  return { again, ...expectedVerified(date) };
}

// ------------------------------------------------------------------------------------------ the PHP 500 hold

/**
 * "Hold winner (DEMO)" was raised PHP 1,000 -> PHP 1,200 a day at 10:00 six days before the case date. Before it (three days):
 * PHP 3,000 for 10 purchases; after it (three days): PHP 4,000 for 12. PHP 1,000 extra for 2 extra purchases is PHP 500 each,
 * over the PHP 400 limit of its own offer (PHP 600 an order, PHP 200 kept). The review stored that; the noon routine makes the
 * day's plan and records the hold from it.
 */
async function hold500(tx: Tx, ctx: CaseContext): Promise<CaseOut> {
  const { B, date } = ctx;
  const fetched = at(date, "06:00");
  // its own offer, archived before the window so the brand still has one offer on record; its economics name the limit
  const [offer] = await tx<{ id: string }[]>`insert into offers (brand_id, name, offer_type, currency, archived_at)
    select ${B}, ${HOLD.offer}, offer_type, 'PHP', ${at(addDaysLocal(date, -40), "00:00")} from offers where id = ${ctx.offerId} returning id`;
  await saveEconomics(tx, B, offer.id, { currency: "PHP", costsKnown: true, revenueMinor: PHP(600), desiredContributionMinor: PHP(200), source: "demo case seed" } as Parameters<typeof saveEconomics>[3], `user:${ctx.owner.id}`);
  const econ = (await currentEconomics(tx, offer.id))!;
  for (const [level, id, name, budget, parent] of [["campaign", HOLD.campaign, `${HOLD.name} campaign`, null, null], ["adset", HOLD.adset, HOLD.name, PHP(1200), HOLD.campaign]] as const) {
    await tx`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner, management, last_synced_at)
      values (${B}, ${ACCOUNT}, ${level}, ${id}, ${parent}, ${HOLD.campaign}, ${name}, 'ACTIVE', 'ACTIVE', ${budget}, ${level === "adset"}, 'managed', ${at(date, "11:30")})
      on conflict do nothing`;
  }
  // a scaling test of the hold case's offer: the noon rules read scaling ad sets from their tests
  await tx`insert into discovery_tests (brand_id, offer_id, ad_account_meta_id, currency, source, source_ref, hypothesis, slot_reason, daily_budget_minor, max_spend_minor, max_days,
      campaign_meta_id, adset_meta_id, state, started_at, idempotency_key, created_by)
    values (${B}, ${offer.id}, ${ACCOUNT}, 'PHP', 'drive', 'case_hold_video', 'A Drive creative can sell the offer at or below the limit (DEMO)', 'test', ${PHP(1200)}, ${PHP(1200)}, 5,
      ${HOLD.campaign}, ${HOLD.adset}, 'scaling', ${at(addDaysLocal(date, -20), "10:00")}, ${`case-hold500:${date}`}, 'test')`;
  const days: Array<[number, number, number]> = [[-9, 1000, 4], [-8, 1000, 3], [-7, 1000, 3], [-6, 1100, 3], [-5, 1334, 4], [-4, 1333, 4], [-3, 1333, 4], [-2, 1200, 3], [-1, 1200, 3]];
  for (const [n, spend, p] of days) await day(tx, B, HOLD.adset, addDaysLocal(date, n), PHP(spend), p, fetched);
  const th = thresholds(econ, "PHP");
  const assessment = assessIncrease({
    baseline: { days: 3, spendMinor: PHP(3000), purchases: 10, valueMinor: PHP(6000), matured: true, covered: true },
    after: { days: 3, spendMinor: PHP(4000), purchases: 12, valueMinor: PHP(7200), matured: true, covered: true }, thresholds: th, currency: "PHP", minPurchases: 1, allowReverse: false,
  });
  if (assessment.verdict !== "hold") throw new Error(`the hold case did not assess as a hold: ${assessment.verdict}`);
  const changedAt = at(addDaysLocal(date, -6), "10:00");
  const key = `case-hold500:${date}`;
  const [p] = await tx<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, executed_at, result)
    values (${B}, 'change_budget', 'adset', ${HOLD.adset}, ${tx.json({ new_daily_budget_minor: PHP(1200).toString(), ad_account_id: ACCOUNT } as never)}, 'Raise the winner (DEMO)', 'cycle:budget_increase',
      'agent:cycle', ${`h-${key}`}, ${key}, 'executed', ${changedAt}, ${tx.json({ status: "ACTIVE", daily_budget_minor: PHP(1200).toString() } as never)})
    returning id`;
  const j = (v: unknown) => tx.json(JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x))) as never);
  await tx`insert into increase_records (brand_id, ad_account_meta_id, budget_owner_meta_id, proposal_id, kind, previous_budget_minor, new_budget_minor, currency, effective_at,
      account_timezone, offer_id, economics_version, attribution_basis, baseline_from, baseline_to, baseline_days, baseline_spend_minor, baseline_purchases, baseline_value_minor,
      review_from, review_to, review_due_at, horizon_ends_at, status, status_reason, assessment, resolved_at)
    values (${B}, ${ACCOUNT}, ${HOLD.adset}, ${p.id}, 'increase', ${PHP(1000)}, ${PHP(1200)}, 'PHP', ${changedAt}, 'Asia/Manila', ${offer.id}, ${econ.version},
      'event=purchase;revenue=collected;lag_hours=72', ${addDaysLocal(date, -9)}, ${addDaysLocal(date, -7)}, 3, ${PHP(3000)}, 10, ${PHP(6000)},
      ${addDaysLocal(date, -5)}, ${addDaysLocal(date, -3)}, ${at(addDaysLocal(date, -1), "00:00")}, ${at(addDaysLocal(date, 8), "00:00")}, 'held', ${assessment.explanation ?? null}, ${j(assessment)},
      ${at(addDaysLocal(date, -1), "00:00")})`;
  // the noon routine, at noon: the plan of the day (nothing chosen) and its records, the hold among them
  await stampSync(tx, B, at(date, "11:30"));
  await setClock(at(date, "12:00"));
  const s = await getSettings(tx, B);
  if (!s.accountIds.includes(ACCOUNT)) await saveSettings(tx, B, { accountIds: [ACCOUNT] }, `user:${ctx.owner.id}`);
  await submitPlan(tx, B, { account: ACCOUNT, summary: "Hold the winner whose last raise did not pay (DEMO).", actions: [] }, at(date, "12:00"), "test");
  await setClock(at(date, "20:00"));
  await publishPlans(tx, B, at(date, "20:00"), "test");
  const [hold] = await tx<{ key: string; status_reason: string | null }[]>`select key, status_reason from autopilot_decisions where brand_id = ${B} and key = ${`cycle-hold:${ACCOUNT}:${date}:${HOLD.adset}`}`;
  if (!hold) {
    const seen = await tx<{ key: string; status_reason: string | null }[]>`select key, status_reason from autopilot_decisions where brand_id = ${B} and key like ${`cycle-%:${ACCOUNT}:${date}:%`}`;
    throw new Error(`the noon routine did not record the hold of the case; it recorded: ${JSON.stringify(seen)}`);
  }
  return { subject: HOLD.name, holdKey: hold.key, reason: hold.status_reason, raisedOn: addDaysLocal(date, -6) };
}

// ------------------------------------------------------------------------------------------ a refunded order, sent twice

/** Five orders of PHP 1,997 on two final days of the window, one of them refunded (the same import every time). */
function orders(date: string): CrmBatch {
  const d1 = addDaysLocal(date, -6);
  const d2 = addDaysLocal(date, -5);
  const ev = (id: string, type: "purchase" | "refund", d: string, hhmm: string) => ({
    external_id: id, event_type: type, occurred_at: at(d, hhmm).toISOString(), value: "1997.00", currency: "PHP", ad_id: null, adset_id: "demo_adset_0001", campaign_id: null,
  });
  return {
    source: "demo-case-shop",
    events: [ev(`case-${date}-o1`, "purchase", d1, "10:00"), ev(`case-${date}-o2`, "purchase", d1, "14:00"), ev(`case-${date}-o3`, "purchase", d2, "09:00"),
      ev(`case-${date}-o4`, "purchase", d2, "13:00"), ev(`case-${date}-o5`, "purchase", d2, "18:00"), ev(`case-${date}-o3`, "refund", d2, "20:00")],
  };
}

/**
 * The verified figure the owner should see, worked out by hand (not by the reader) for each number of final days the window can
 * have (the reader decides which days are final): 5 orders x PHP 1,997 - 1 refund of PHP 1,997 - 3% payment fees on the order
 * revenue - PHP 500 a day of ad spend over the final days. Both order days are among the first three days of the window.
 */
function expectedVerified(date: string) {
  const revenue = 5n * PHP(1997);
  const refunds = PHP(1997);
  const fees = (revenue * 300n) / 10_000n;
  const byFinalDays: Record<string, string> = {};
  for (let n = 3; n <= 7; n++) byFinalDays[n] = amount(revenue - refunds - fees - BigInt(n) * PHP(500), "PHP");
  return { verifiedByFinalDays: byFinalDays, windowFrom: addDaysLocal(date, -7) };
}

// ------------------------------------------------------------------------------------------ Instagram, lost after noon

const igKey = (ctx: CaseContext) => `instagram:${IG.media}:${ctx.offerId}`;

async function instagramSource(tx: Tx, ctx: CaseContext): Promise<CaseOut> {
  const { B, date } = ctx;
  await week(tx, B, date);
  // the grant may be missing after an earlier run of this case: the brand had the Instagram account at noon
  await tx`insert into asset_grants (brand_id, asset_id, kind, meta_id)
    select ${B}, a.id, 'ig_account', a.meta_id from meta_assets a where a.meta_id = ${IG.owner}
    and not exists (select 1 from asset_grants g where g.kind = 'ig_account' and g.meta_id = ${IG.owner})`;
  const [src] = await tx<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id, access, completeness)
    values (${B}, 'instagram', ${IG.owner}, 'ok', 'complete') on conflict (brand_id, platform, owner_meta_id) do update set access = 'ok' returning id`;
  await tx`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, caption, thumbnail_url, permalink, published_at, eligible, fingerprint, first_seen_at, last_seen_at)
    values (${B}, ${src.id}, 'instagram', ${IG.owner}, ${IG.media}, 'image', ${IG.caption}, ${IG.picture}, null, ${at(addDaysLocal(date, -2), "09:00")}, true, 'case-ig-fp', ${at(date, "00:00")}, ${at(date, "00:00")})
    on conflict (brand_id, platform, owner_meta_id, source_id) do update set thumbnail_url = excluded.thumbnail_url, caption = excluded.caption`;
  await tx`update autopilot_settings set creative_sources = array_append(creative_sources, 'instagram') where brand_id = ${B} and not ('instagram' = any(creative_sources))`;
  await tx`insert into discovery_candidates (brand_id, key, source, post_id, offer_id, hook, rank, reasons, status, organic)
    values (${B}, ${igKey(ctx)}, 'instagram', ${IG.media}, ${ctx.offerId}, ${IG.caption}, 95, ${tx.json(["Existing Instagram post"] as never)}, 'eligible',
      ${tx.json({ signal: null, standing: { route: "explore", reason: "No organic numbers yet" } } as never)})
    on conflict (brand_id, key) do update set status = 'eligible', blocked_reason = null`;
  return { igName: IG.caption, igPicture: IG.picture };
}

/** Tonight's launch of the Instagram post, as noon stores it (its candidate key, post id and calendar). */
async function instagramLaunch(tx: Tx, ctx: CaseContext, planId: string): Promise<string> {
  const { B, date } = ctx;
  const start = at(addDaysLocal(date, 0), "22:30");
  const end = at(addDaysLocal(date, 5), "22:30");
  const [a] = await tx<{ id: string }[]>`
    insert into plan_actions (plan_id, brand_id, ad_account_meta_id, move_id, kind, candidate_key, source_type, source_ref, post_id, asset_version, start_at, end_at, max_commitment_minor,
      next_check_at, hypothesis, audience_ref, previous, proposed, spend_impact_minor, priority, reason, evidence, preconditions, provenance, requested_at, expires_at, review_status, exec_status, idempotency_key)
    values (${planId}, ${B}, ${ACCOUNT}, ${`launch_test:${igKey(ctx)}`}, 'launch_test', ${igKey(ctx)}, 'instagram', ${IG.media}, ${IG.media}, 'instagram:case-ig-fp', ${start}, ${end}, ${PHP(1500)},
      ${at(addDaysLocal(date, 3), "22:30")}, ${`Does "${IG.caption}" sell the offer to a broad audience?`}, 'broad', ${tx.json({} as never)},
      ${tx.json({ dailyBudgetMinor: "30000", postId: IG.media, name: IG.caption, candidateKey: igKey(ctx), sourceType: "instagram", sourceRef: IG.media } as never)},
      ${PHP(300)}, 5, ${`Test the Instagram post "${IG.caption}" at PHP 300 a day.`}, ${tx.json({ rule: "test_slots", rank: 2 } as never)}, ${tx.json({} as never)},
      ${tx.json({ moveId: `launch_test:${igKey(ctx)}`, submittedBy: "duet", candidate: { key: igKey(ctx), assetId: null, postId: IG.media } } as never)},
      ${at(date, "22:00")}, ${new Date(at(addDaysLocal(date, 1), "00:00").getTime() - 1000)}, 'pending', 'not_dispatched', ${`plan:case-ig:${planId}`})
    returning id`;
  return a.id;
}

// ------------------------------------------------------------------------------------------ an answer lost at 10 PM

/**
 * The 10 PM run sent the raise of "Broad PH (DEMO)" and Meta's answer was lost: the change did apply on the simulated Meta, the
 * proposal is `ambiguous`, its card reads "Not confirmed" and the unconfirmed-change alert is open. Exactly what the executor
 * leaves after a write that timed out after it applied (src/domain/executor.ts); the read-back that settles it is `step settle`.
 */
async function unknownReceipt(tx: Tx, ctx: CaseContext, planId: string): Promise<CaseOut> {
  const { B, date } = ctx;
  const [a] = await tx<{ id: string; meta_id: string; proposed: { dailyBudgetMinor: string } }[]>`select id, meta_id, proposed from plan_actions where plan_id = ${planId} and kind = 'budget_increase'`;
  const key = `case-unknown:${a.id}`;
  const [p] = await tx<{ id: string }[]>`
    insert into proposals (brand_id, action, target_level, target_meta_id, params, rationale, rule_ref, proposed_by, input_hash, idempotency_key, status, status_reason)
    values (${B}, 'change_budget', 'adset', ${a.meta_id}, ${tx.json({ new_daily_budget_minor: a.proposed.dailyBudgetMinor, ad_account_id: ACCOUNT } as never)}, 'Raise the broad ad set (DEMO)',
      'cycle:budget_increase', 'agent:cycle', ${`h-${key}`}, ${key}, 'ambiguous', 'Write timed out; outcome unknown')
    returning id`;
  await tx`update plan_actions set proposal_id = ${p.id}, review_status = 'approved', exec_status = 'ambiguous', skip_reason = ${META_UNCONFIRMED},
      receipt = ${tx.json({ proposal_id: p.id, outcome: "ambiguous", meta_id: a.meta_id, level: "adset", at: at(date, "22:01").toISOString(), detail: "Write timed out; outcome unknown" } as never)}
    where id = ${a.id}`;
  // the change did reach the simulated Meta
  await tx`update demo_meta_state set data = jsonb_set(data, '{daily_budget}', to_jsonb(${a.proposed.dailyBudgetMinor}::text)) where kind = 'adset' and meta_id = ${a.meta_id}`;
  const [o] = await tx<{ name: string }[]>`select name from meta_objects where meta_id = ${a.meta_id}`;
  await raiseAlert(tx, {
    brandId: B, severity: "critical", kind: "ambiguous_write", title: `Unconfirmed change on ${o?.name ?? a.meta_id}`,
    body: "Write timed out and the outcome could not be confirmed. Replay is blocked until a person checks Ads Manager.", dedupeKey: `ambiguous:${p.id}`,
    adAccountMetaId: ACCOUNT, targetMetaId: a.meta_id, evidence: { proposal_id: p.id, action: "change_budget" },
  });
  return { actionId: a.id, proposalId: p.id, target: a.meta_id };
}
