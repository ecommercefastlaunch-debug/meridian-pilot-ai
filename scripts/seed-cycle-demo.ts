/**
 * Demo/test only: a published daily-cycle plan for the RD Masterclass demo brand, so the Autopilot page can be
 * seen and tested. Simulated Meta only; nothing here reaches a real ad account or spends money.
 *
 *   npx tsx scripts/seed-cycle-demo.ts                  plan with 3 actions, review open (demo clock at 8:45 PM Manila)
 *   npx tsx scripts/seed-cycle-demo.ts --after-cutoff   the same plan after the 10 PM cutoff, with receipts (10:20 PM)
 *   npx tsx scripts/seed-cycle-demo.ts --done           the cutoff finished: two actions ran at 10:01 PM, the test was skipped
 *   npx tsx scripts/seed-cycle-demo.ts --nothing-sent   the cutoff finished and sent nothing (everything disapproved)
 *   npx tsx scripts/seed-cycle-demo.ts --restore-clock=<ms>   put the demo clock offset back
 *   npx tsx scripts/seed-cycle-demo.ts --case <name>    one of the owner's acceptance cases (scripts/seed-cycle-cases.ts):
 *       hold500, missing-profit, refunded-duplicate, instagram-late-permission, veto, unknown-receipt
 *   npx tsx scripts/seed-cycle-demo.ts --case <name> --step <cutoff|settle|resend> --date <cycleDate>
 *       the case's next moment through the real code: the 10 PM run, the later read-back, the order import sent again
 *
 * Each run uses the next cycle date that has no plan yet (a published plan never changes), and moves the demo
 * clock (sim_clock) to that evening. It prints one JSON line: brandId, cycleDate, planId, previousOffsetMs (and "case" with
 * what the case seeded, for --case).
 * It refuses unless APP_ENV=demo or DATABASE_URL is a test database, and refuses if any live Meta connection exists.
 */
import { randomUUID } from "node:crypto";
import { closeDb, sql, withSystem, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { DEMO_USERS } from "@/demo/seed";
import { addDaysLocal } from "@/domain/slots";
import { getSettings, saveSettings } from "@/autopilot/settings";
import { currentEconomics, saveEconomics } from "@/autopilot/economics";
import { activeAuthorization, enableCycle, saveCycleAuthorization } from "@/cycle/authorization";
import { manilaAt, manilaDate } from "@/cycle/clock";
import { publishMorningSummary } from "@/cycle/summary";
import { promotedSkill, seedSkillFromRepo } from "@/skills/versions";
import { BROAD_AUDIENCE, candidateVersion, hypothesisFor, refreshCandidates, type Candidate } from "@/autopilot/discovery";
import { calendarFrom, calendarSentence, earliestStart, START_REASON } from "@/cycle/calendar";
import { launchMoveId } from "@/cycle/moves";
import { currentPlans } from "@/cycle/plans";
import { afterPlan, beforePlan, CASES, step, STEPS, type CaseName, type StepName } from "./seed-cycle-cases";

const ACCOUNT = "act_demo_ph";
const args = process.argv.slice(2);
const valueOf = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] ?? null : args.find((a) => a.startsWith(`${flag}=`))?.split("=")[1] ?? null; };
const caseName = valueOf("--case") as CaseName | null;
const stepName = valueOf("--step") as StepName | null;
const stepDate = valueOf("--date");
if (caseName && !CASES.includes(caseName)) throw new Error(`--case must be one of ${CASES.join(", ")}`);
if (stepName && (!STEPS.includes(stepName) || !caseName || !stepDate)) throw new Error(`--step needs --case, --date and one of ${STEPS.join(", ")}`);
// an unknown receipt is a plan the 10 PM run finished
const nothingSent = args.includes("--nothing-sent");
const done = args.includes("--done") || nothingSent || caseName === "unknown-receipt";
const afterCutoff = args.includes("--after-cutoff") || done;
const restore = args.find((a) => a.startsWith("--restore-clock="));

function guard() {
  const url = process.env.DATABASE_URL ?? "";
  const testDb = /_(test|e2e)(\?|$)/.test(url) || (!!process.env.TEST_DATABASE_URL && url === process.env.TEST_DATABASE_URL);
  if (env().APP_ENV !== "demo" && !testDb) throw new Error("seed-cycle-demo runs only with APP_ENV=demo or on a test database");
}

async function setOffset(ms: number) {
  if (ms === 0) await sql()`delete from sim_clock`;
  else await sql()`insert into sim_clock (id, offset_ms) values (1, ${ms}) on conflict (id) do update set offset_ms = ${ms}`;
}

async function main() {
  guard();
  const live = await sql()`select 1 from meta_connections where adapter <> 'demo' limit 1`;
  if (live.length) throw new Error("A live Meta connection exists in this database; refusing to seed demo plans here");
  if (restore) {
    const ms = Number(restore.split("=")[1]);
    if (!Number.isFinite(ms)) throw new Error("--restore-clock needs a number of milliseconds");
    await setOffset(ms);
    console.log(JSON.stringify({ restoredOffsetMs: ms }));
    return;
  }

  const [brand] = await sql()<{ id: string }[]>`select id from brands where slug = 'masterclass' and is_demo`;
  if (!brand) throw new Error("No demo brand: run the demo workflow first (npm run demo:workflow)");
  const B = brand.id;
  const users = Object.fromEntries(await Promise.all(Object.entries(DEMO_USERS).map(async ([role, email]) => {
    const [u] = await sql()<{ id: string }[]>`select id from users where email = ${email}`;
    return [role, u?.id] as const;
  }))) as Record<keyof typeof DEMO_USERS, string>;
  const owner = { id: users.owner, role: "owner" };
  const offerOf = async () => (await sql()<{ id: string }[]>`select id from offers where brand_id = ${B} and archived_at is null order by created_at limit 1`)[0].id;

  if (caseName && stepName) {
    const out = await step(caseName, stepName, { B, date: stepDate!, owner, offerId: await offerOf() });
    console.log(JSON.stringify({ brandId: B, cycleDate: stepDate, case: caseName, step: stepName, ...out }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    return;
  }

  // the demo clock: a fresh cycle date after both real and simulated today, at 8:45 PM (or 10:20 PM) Manila
  const [clk] = await sql()<{ offset_ms: bigint }[]>`select offset_ms from sim_clock where id = 1`;
  const previousOffsetMs = Number(clk?.offset_ms ?? 0);
  let date = addDaysLocal(manilaDate(new Date(Date.now() + Math.max(0, previousOffsetMs))), 1);
  for (;;) {
    const [taken] = await sql()`select 1 from daily_plans where brand_id = ${B} and cycle_date = ${date}::date limit 1`;
    if (!taken) break;
    date = addDaysLocal(date, 1);
  }
  const now = manilaAt(date, afterCutoff ? "22:20" : "20:45");
  await setOffset(now.getTime() - Date.now());
  const at = (hhmm: string, d = date) => manilaAt(d, hhmm);

  const out = await withSystem(async (tx) => {
    // the owner's saved limits and offer numbers (demo values), the promoted skill and a standing authorization
    const offer = (await tx<{ id: string }[]>`select id from offers where brand_id = ${B} order by created_at limit 1`)[0];
    const s = await getSettings(tx, B);
    if (s.version === 0) {
      await saveSettings(tx, B, {
        accountIds: [ACCOUNT], offerIds: [offer.id], currency: "PHP", markets: ["PH"], dailyBudgetMinor: 500_000n, reserveMinor: 50_000n,
        testAllocationMinor: 100_000n, testDailyMinor: 30_000n, testMaxSpendMinor: 150_000n,
      }, `user:${owner.id}`);
    }
    if (!(await currentEconomics(tx, offer.id))) {
      await saveEconomics(tx, B, offer.id, {
        currency: "PHP", costsKnown: true, revenueMinor: 199_700n, refundBp: 300, cogsMinor: 0n, paymentFeeMinor: 6_000n, fulfillmentMinor: 0n,
        desiredContributionMinor: 50_000n, targetCppMinor: null, targetRoas: null, revenueBasis: "collected", source: "demo seed",
      }, `user:${owner.id}`);
    }
    await seedSkillFromRepo(tx);
    let auth = await activeAuthorization(tx, B, ACCOUNT, now);
    if (!auth) {
      await saveCycleAuthorization(tx, B, {
        adAccountId: ACCOUNT, actions: ["pause", "resume", "budget_decrease", "budget_increase", "launch_test", "schedule_test"], campaignIds: null,
        dailyBudgetMinor: 500_000n, currency: "PHP", testDailyMinor: 30_000n, reserveMinor: 10_000n, stopCppMinor: null, stopCppDays: null, stopRoasBp: null, lifetimeEnvelopeMinor: null,
        expiresAt: at("23:59", addDaysLocal(date, 30)),
      }, owner);
      auth = (await activeAuthorization(tx, B, ACCOUNT, now))!;
    }
    await enableCycle(tx, B, owner);
    // enabled since last evening, and Duet called every slot since except the noon refresh (shown as missed)
    await tx`update cycle_settings set enabled_at = ${at("20:00", addDaysLocal(date, -1))} where brand_id = ${B}`;
    const yesterday = addDaysLocal(date, -1);
    const runs: Array<[string, Date]> = [
      ["publish", at("20:00", yesterday)], ["cutoff", at("22:00", yesterday)], ["learning", at("23:00", yesterday)], ["refresh", at("00:00")], ["refresh", at("06:00")],
      ["morning_summary", at("08:00")], ["plan", at("12:00")], ["refresh", at("18:00")], ["publish", at("20:00")],
    ];
    for (const [routine, slot] of runs) {
      await tx`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at, result)
        values (${B}, ${routine}, ${slot}, 'duet', 'done', ${new Date(slot.getTime() + 120_000)}, ${new Date(slot.getTime() + 180_000)}, ${tx.json({ seeded: true } as never)})
        on conflict (brand_id, routine, slot) do nothing`;
    }
    await tx`insert into research_runs (brand_id, manila_date, mode, target) values (${B}, ${date}::date, 'daily', 10) on conflict do nothing`;
    await publishMorningSummary(tx, B, at("08:05"));

    const ctx = { B, date, owner, offerId: offer.id };
    const pre = caseName ? await beforePlan(tx, caseName, ctx) : { plan: true, out: {} };
    const planId = pre.plan
      ? await seedPlan(tx, B, date, auth.id, auth.policy_version_id, auth.expires_at ? new Date(auth.expires_at) : null, users)
      : (await currentPlans(tx, B, date)).find((p) => p.adAccountMetaId === ACCOUNT)!.id;
    const post = caseName ? await afterPlan(tx, caseName, ctx, planId) : {};
    return { planId, seeded: caseName ? { ...pre.out, ...post } : null };
  });
  // a case may have moved the clock through its day: it ends where the plain seed ends
  await setOffset(now.getTime() - Date.now());
  console.log(JSON.stringify({ brandId: B, cycleDate: date, planId: out.planId, previousOffsetMs, now: now.toISOString(), ...(caseName ? { case: caseName, seeded: out.seeded } : {}) },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

interface MetaRow { meta_id: string; state_hash: string | null; status: string | null; daily_budget_minor: bigint | null }

async function seedPlan(tx: Tx, B: string, date: string, authId: string, policyVersionId: string | null, authExpiresAt: Date | null, users: Record<string, string>): Promise<string> {
  const at = (hhmm: string) => manilaAt(date, hhmm);
  const objects = new Map((await tx<MetaRow[]>`select meta_id, state_hash, status, daily_budget_minor from meta_objects where brand_id = ${B} and meta_id in ('lib_adset_main', 'demo_adset_legacy')`)
    .map((o) => [o.meta_id, o]));
  const main = objects.get("lib_adset_main");
  const legacy = objects.get("demo_adset_legacy");
  if (!main || !legacy) throw new Error("The demo library objects are missing: run scripts/demo-library.ts first");
  const [ana] = await tx<{ id: string; name: string }[]>`select id, name from library_assets where brand_id = ${B} and name = 'Testimonial-Ana.mp4' limit 1`;
  // the launch tests one exact Drive candidate: Testimonial-Ana's when it has one, else the best-ranked offered Drive candidate
  await refreshCandidates(tx, B);
  let cand: { c: Candidate; version: string } | null = null;
  for (const c of await tx<Candidate[]>`select id, key, source, asset_id, video_id, variant_id, post_id, offer_id, hook, rank::float as rank, reasons, status, blocked_reason
    from discovery_candidates where brand_id = ${B} and source = 'drive' and status = 'eligible' order by (asset_id = ${ana?.id ?? null}) desc nulls last, rank desc, key`) {
    const version = await candidateVersion(tx, B, c);
    if (version) { cand = { c, version }; break; }
  }
  const [asset] = cand?.c.asset_id ? await tx<{ id: string; name: string }[]>`select id, name from library_assets where id = ${cand.c.asset_id}` : ana ? [ana] : [];
  // with no usable Drive candidate in this demo database the action is stored as one made before candidate keys (launch_test:<asset>)
  const launchKey = cand ? { key: cand.c.key, sourceType: "drive", sourceRef: cand.c.video_id ?? cand.c.asset_id, version: cand.version, offerId: cand.c.offer_id } : null;
  const skill = await promotedSkill(tx);
  // the launch's calendar, as the noon plan sets it: the earliest slot after tonight's run, to its last day, at most its cap
  const st = await getSettings(tx, B);
  const cal = calendarFrom(earliestStart(date), { dailyMinor: 30_000n, testMaxDays: st.testMaxDays, maxSpendCapMinor: st.currency === "PHP" ? st.testMaxSpendMinor : null, authorizationExpiresAt: authExpiresAt, conversionLagHours: st.conversionLagHours });
  if ("blocked" in cal) throw new Error(cal.blocked);
  const [offerRow] = await tx<{ name: string }[]>`select name from offers where id = ${cand?.c.offer_id ?? st.offerIds[0] ?? null}`;
  const hypothesis = hypothesisFor({ source: "drive", name: asset?.name ?? null, hook: cand?.c.hook ?? null, offerName: offerRow?.name ?? "the offer", audienceName: BROAD_AUDIENCE.name });
  const calendar = { startAt: cal.startAt.toISOString(), endAt: cal.endAt.toISOString(), nextCheckAt: cal.nextCheckAt.toISOString(), maxCommitmentMinor: cal.maxCommitmentMinor.toString(), hypothesis, audienceRef: BROAD_AUDIENCE.ref };
  const mainBudget = main.daily_budget_minor ?? 60_000n;
  const raised = (mainBudget * 120n) / 100n;
  const legacyBudget = legacy.daily_budget_minor ?? 50_000n;
  const pre = (o: MetaRow) => ({ level: "adset", metaId: o.meta_id, stateHash: o.state_hash, status: o.status, dailyBudgetMinor: o.daily_budget_minor?.toString() ?? null, dataAgeLimitMinutes: 180 });

  const ids = { raise: randomUUID(), pause: randomUUID(), test: randomUUID() };
  const actions = [
    {
      id: ids.raise, kind: "budget_increase", level: "adset", metaId: "lib_adset_main", campaign: "lib_campaign_evergreen", adset: "lib_adset_main", assetId: null,
      previous: { dailyBudgetMinor: mainBudget.toString() }, proposed: { dailyBudgetMinor: raised.toString() }, impact: raised - mainBudget, priority: 3,
      reason: "Broad PH (DEMO) made 9 purchases at PHP 410 each over the last 7 days, under the PHP 650 cost per purchase limit. Raise its daily budget by 20%.",
      // the shape moves.ts gives a scaling increase: the stored verdict of the last increase's review and its figures (DEMO)
      evidence: { rule: "increase", increaseKind: "increase", verdict: "increase_allowed", assessmentVersion: 1, failed: [], extraSpendMinor: "90000", extraPurchases: 3, incrementalCppMinor: "30000",
        incrementalContributionMinor: "105000", spendMinor: "369000", purchases: 9, cppMinor: "41000", maxCppMinor: "65000", minRoas: 1.6 },
      preconditions: pre(main),
    },
    {
      id: ids.pause, kind: "pause", level: "adset", metaId: "demo_adset_legacy", campaign: "demo_campaign_legacy", adset: "demo_adset_legacy", assetId: null,
      previous: { status: "ACTIVE", dailyBudgetMinor: legacyBudget.toString() }, proposed: { status: "PAUSED" }, impact: -legacyBudget, priority: 0,
      reason: "Retargeting 30d (DEMO) spent PHP 2,100 over the last 7 days for 1 purchase, above the PHP 650 cost per purchase limit.",
      evidence: { rule: "scaling_loss", spendMinor: "210000", purchases: 1, cppMinor: "210000", maxCppMinor: "65000" },
      preconditions: pre(legacy),
    },
    {
      id: ids.test, kind: "launch_test", level: null, metaId: null, campaign: null, adset: null, assetId: asset?.id ?? null,
      previous: {}, impact: 30_000n, priority: 4,
      proposed: { dailyBudgetMinor: "30000", assetId: asset?.id ?? null, postId: null, name: asset?.name ?? "Testimonial-Ana.mp4",
        ...(launchKey ? { candidateKey: launchKey.key, sourceType: launchKey.sourceType, sourceRef: launchKey.sourceRef, assetVersion: launchKey.version, offerId: launchKey.offerId } : {}), ...calendar },
      reason: `Test ${asset?.name ?? "Testimonial-Ana.mp4"} at PHP 300 a day: one PHP 300 slot is free in the PHP 1,000 testing budget. ${calendarSentence({ ...cal, dailyMinor: 30_000n }, "PHP")}`,
      evidence: { rule: "test_slots", rank: 1, allocationMinor: "100000", committedMinor: "60000", days: cal.days, startReason: START_REASON },
      preconditions: {},
    },
  ];
  const projected = actions.reduce((s, a) => s + a.impact, 0n);
  const [plan] = await tx<{ id: string }[]>`
    insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, projected_spend_minor, currency, published_at, review_closes_at,
      policy_version_id, authorization_id, submitted_by)
    values (${B}, ${ACCOUNT}, ${date}::date, 1, ${done ? "done" : afterCutoff ? "executing" : "published"},
      'Raise the broad ad set that keeps buying under the limit, pause the retargeting ad set that does not, and test one new creative.',
      ${projected}, 'PHP', ${at("20:00")}, ${at("22:00")}, ${policyVersionId}, ${authId}, 'duet')
    returning id`;

  for (const a of actions) {
    const ran = afterCutoff && !nothingSent && a.kind !== "launch_test";
    const receipt = ran
      ? { proposal_id: null, outcome: "executed", meta_id: a.metaId, level: a.level, at: at("22:01").toISOString(),
          detail: a.kind === "pause" ? "Paused on Meta and read back (simulated)" : `Daily budget set and read back from Meta (simulated)` }
      : null;
    const key = a.kind === "launch_test" ? launchKey : null;
    const provenance = { moveId: key ? launchMoveId(key.key) : `${a.kind}:${a.metaId ?? a.assetId}`, reason: a.reason, metrics: a.evidence, moveProposed: a.proposed, skillVersion: skill.versionLabel, submittedBy: "duet", note: null,
      ...(a.kind === "launch_test" ? { candidate: { key: key?.key ?? null, assetId: a.assetId, postId: null } } : {}) };
    await tx`
      insert into plan_actions (id, plan_id, brand_id, ad_account_meta_id, move_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, asset_id,
        candidate_key, source_type, source_ref, asset_version, start_at, end_at, max_commitment_minor, next_check_at, hypothesis, audience_ref, previous, proposed,
        spend_impact_minor, priority, reason, evidence, preconditions, provenance, requested_at, expires_at, review_status, exec_status, skip_reason, receipt, idempotency_key)
      values (${a.id}, ${plan.id}, ${B}, ${ACCOUNT}, ${provenance.moveId}, ${a.kind}, ${a.level}, ${a.metaId}, ${a.campaign}, ${a.adset}, ${a.assetId},
        ${key?.key ?? null}, ${key?.sourceType ?? null}, ${key?.sourceRef ?? null}, ${key?.version ?? null},
        ${a.kind === "launch_test" ? cal.startAt : null}, ${a.kind === "launch_test" ? cal.endAt : null}, ${a.kind === "launch_test" ? cal.maxCommitmentMinor : null},
        ${a.kind === "launch_test" ? cal.nextCheckAt : null}, ${a.kind === "launch_test" ? hypothesis : null}, ${a.kind === "launch_test" ? BROAD_AUDIENCE.ref : null},
        ${tx.json(a.previous as never)}, ${tx.json(a.proposed as never)}, ${a.impact}, ${a.priority}, ${a.reason}, ${tx.json(a.evidence as never)}, ${tx.json(a.preconditions as never)},
        ${tx.json(provenance as never)}, ${at("22:00")}, ${new Date(manilaAt(addDaysLocal(date, 1), "00:00").getTime() - 1000)},
        ${nothingSent ? "disapproved" : afterCutoff && a.kind === "budget_increase" ? "approved" : "pending"},
        ${!afterCutoff ? "not_dispatched" : ran ? "executed" : done ? "skipped" : "deferred"},
        ${nothingSent ? "You disapproved it." : done && !ran ? "This creative is not ready to test" : afterCutoff && !ran ? "Meta asked us to slow down. It is tried again before 11:59 PM." : null},
        ${receipt ? tx.json(receipt as never) : null}, ${`plan:${a.id}:v1`})`;
  }
  if (afterCutoff) {
    await tx`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at)
      values (${B}, ${plan.id}, ${ids.raise}, 1, ${users.owner}, ${nothingSent ? "disapprove" : "approve"}, 'app', ${at("20:31")})`;
    await tx`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at, result)
      values (${B}, 'cutoff', ${at("22:00")}, 'duet', ${done ? "done" : "partial"}, ${at("22:00")}, ${done ? at("22:03") : null}, ${tx.json({ seeded: true } as never)})
      on conflict (brand_id, routine, slot) do nothing`;
  }
  return plan.id;
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
