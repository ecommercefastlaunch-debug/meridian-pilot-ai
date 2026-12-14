import { beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { approvedAudience, at, cycleBrand, cycleSeed } from "./cycle-helpers";
import { verdictWords, type IncreaseAssessment } from "@/autopilot/economics";
import { adsManagerUrl } from "@/ui/format";
import { OUTSIDE_EDIT } from "@/cycle/increases";
import { OBSERVED_LABEL } from "@/cycle/records";
import {
  campaignEvidence, campaignLines, EVIDENCE_HEADING, lineText, MEASURING, NO_INCREASE, NOT_MANAGED, SEE_EVIDENCE, SILENCE,
} from "@/ui/campaign-decisions";

/**
 * Campaigns (Part 3, B3; decision D19): one line under each managed campaign with its last increase and the stored result, and
 * the campaign page's evidence section with the last decision records of its ad sets. Read only. Demo data only: the local
 * test database, synthetic names and demo ids.
 */
const D = "2026-12-12";
const PHP = (n: number) => BigInt(n * 100);
let brand: string;
let acct: string;
let owner: { id: string; role: "owner" };
let seed: ReturnType<typeof cycleSeed>;

/** The PHP 500 hold as reviewIncreases stores it: PHP 1,000 more spend brought 2 more purchases, PHP 500 each, over the PHP 400 limit. */
const HOLD: IncreaseAssessment = {
  version: 1, verdict: "hold", failed: ["marginal_cpp"], extraSpendMinor: PHP(1000), extraPurchases: 2, marginalCpp: { spendMinor: PHP(1000), purchases: 2 },
  marginalCppDisplayMinor: PHP(500), pooledCppDisplayMinor: PHP(400), extraContributionMinor: null, explanation: "Hold: the extra purchases cost more than the limit",
};

async function raise(o: { status?: "held" | "expired" | "unresolved" | "passed" | "reversed"; assessment?: IncreaseAssessment; reason?: string } = {}) {
  const r = await seed.increase({
    adset: "adset61_a", previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-06", "22:05"), status: o.status ?? "held",
    baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 6 }, assessment: o.assessment,
  });
  // the economics version the increase was judged with is the offer's current one (PHP 600 per order, PHP 200 kept: limit PHP 400)
  await db()`update increase_records set economics_version = (select max(version) from offer_economics where offer_id = increase_records.offer_id),
    status_reason = coalesce(${o.reason ?? null}, status_reason) where id = ${r.recordId}`;
  return r;
}

/** Removes the seeded increase and its proposal, so the next case can seed it again. */
async function clear() {
  await db()`delete from increase_records where brand_id = ${brand}`;
  await db()`delete from proposals where brand_id = ${brand} and starts_with(idempotency_key, 'seed-increase:')`;
}

const lines = () => sys((tx) => campaignLines(tx, brand, [acct], at(D, "13:00")));

beforeEach(async () => {
  const w = await cycleBrand();
  brand = w.brand;
  acct = w.acct;
  owner = w.owner;
  seed = cycleSeed(brand, acct, w.ids, at(D, "06:00"));
  await seed.adset("adset61_a", "camp61_a", "Morning routine", PHP(1200));
  await seed.adset("adset61_b", "camp61_b", "Other line", PHP(500));
  await db()`insert into meta_objects (brand_id, ad_account_meta_id, level, meta_id, parent_meta_id, campaign_meta_id, name, status, effective_status, daily_budget_minor, is_budget_owner, management)
    values (${brand}, ${acct}, 'campaign', 'camp61_m', null, 'camp61_m', 'Imported campaign', 'ACTIVE', 'ACTIVE', ${PHP(800)}, true, 'monitor_only')`;
});

const OWNER_LINES = () => sys((tx) => campaignLines(tx, brand, [acct], at(D, "13:00"), { viewer: { role: "owner", userId: owner.id } }));
const lineOf = async (campaign = "camp61_a") => (await OWNER_LINES()).get(campaign)!.text;
const MOVE = "Morning routine · Raised PHP 1,000/day → PHP 1,200/day on Dec 6";
const assessment = (o: Partial<IncreaseAssessment>): IncreaseAssessment => ({ ...HOLD, ...o });

describe("the campaign line", () => {
  it("a managed line reads the PHP 500 hold exactly", () => {
    expect(lineText({ budgetMinor: PHP(1200), previousMinor: PHP(1000), raisedOn: "2026-12-06", currency: "PHP", extraSpendMinor: PHP(1000), extraPurchases: 2,
      incrementalCppMinor: PHP(500), maxCppMinor: PHP(400), verdict: verdictWords("hold") }))
      .toBe("Raised PHP 1,000/day → PHP 1,200/day on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold · Observed before and after");
  });

  it("no extra purchases reads 'none'", () => {
    expect(lineText({ budgetMinor: PHP(900), previousMinor: PHP(600), raisedOn: "2026-12-07", currency: "PHP", extraSpendMinor: PHP(900), extraPurchases: 0,
      incrementalCppMinor: null, maxCppMinor: PHP(400), verdict: verdictWords("hold") }))
      .toBe("Raised PHP 600/day → PHP 900/day on Dec 7 · +PHP 900 spend, +0 purchases · cost per extra purchase: none (limit PHP 400) · Hold · Observed before and after");
  });

  it("missing figures drop their part, never 'null' or 0", () => {
    const t = lineText({ budgetMinor: PHP(1200), previousMinor: PHP(1000), raisedOn: "2026-12-06", currency: "PHP", extraSpendMinor: null, extraPurchases: null,
      incrementalCppMinor: null, maxCppMinor: null, verdict: MEASURING });
    expect(t).toBe("Raised PHP 1,000/day → PHP 1,200/day on Dec 6 · Still measuring");
    expect(t).not.toMatch(/null|undefined|PHP 0\b|Observed/);
  });

  it("a monitor-only campaign says it is not managed and has no evidence link", async () => {
    expect((await lines()).get("camp61_m")).toEqual({ text: "Not managed by Ads Pilot", managed: false, evidenceHref: null });
    expect([NOT_MANAGED, SEE_EVIDENCE, EVIDENCE_HEADING]).toEqual(["Not managed by Ads Pilot", "See evidence", "Evidence"]);
  });

  it("the evidence link opens the campaign page's evidence section", async () => {
    const l = (await lines()).get("camp61_a")!;
    expect(l).toMatchObject({ managed: true, evidenceHref: `/b/${brand}/campaigns/camp61_a#evidence` });
    // a managed campaign Ads Pilot has not raised yet says so, with no figure
    expect(l.text).toBe(NO_INCREASE);
    // the campaign page asks for its own campaign only
    expect([...(await sys((tx) => campaignLines(tx, brand, [acct], at(D, "13:00"), { campaignMetaId: "camp61_a" }))).keys()]).toEqual(["camp61_a"]);
  });

  it("figures come from the stored record, not from today's insights", async () => {
    await raise({ assessment: HOLD });
    const before = await lineOf();
    expect(before).toBe(`${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold · Observed before and after`);
    // change insights after the review: the line is what the record says
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) await seed.insight("adset61_a", d, PHP(9000), 40);
    expect(await lineOf()).toBe(before);
    // another campaign is untouched by this one's increase
    expect(await lineOf("camp61_b")).toBe(NO_INCREASE);
  });

  it("every stored state reads its own exact line, in Autopilot's words for the verdict", async () => {
    const cases: Array<[Parameters<typeof raise>[0], string]> = [
      [{ status: "passed", assessment: assessment({ verdict: "increase_allowed", failed: [], extraPurchases: 4, marginalCppDisplayMinor: PHP(250) }) },
        `${MOVE} · +PHP 1,000 spend, +4 purchases · cost per extra purchase PHP 250 (limit PHP 400) · Increase allowed · Observed before and after`],
      [{ status: "held", assessment: assessment({ verdict: "reverse" }) },
        `${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Reverse · Observed before and after`],
      [{ status: "held", assessment: assessment({ verdict: "no_further_increase" }) },
        `${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · No further increase · Observed before and after`],
      // purchases above 0 with no stored cost: the cost part is left out, never "none"; the verdict says why
      [{ status: "held", assessment: assessment({ verdict: "profit_unverified", extraSpendMinor: PHP(900), extraPurchases: 3, marginalCppDisplayMinor: null, marginalCpp: null }) },
        `${MOVE} · +PHP 900 spend, +3 purchases · Profit unverified · Observed before and after`],
    ];
    for (const [o, text] of cases) {
      await raise(o);
      expect(await lineOf()).toBe(text);
      await clear();
    }
    expect(verdictWords("increase_allowed")).toBe("Increase allowed");
  });

  it("after a reverse the line states the record's move and the budget now", async () => {
    const { recordId } = await raise({ status: "reversed", assessment: assessment({ verdict: "reverse" }) });
    await db()`update increase_records set resolved_at = ${at("2026-12-08", "22:03")} where id = ${recordId}`;
    await db()`update meta_objects set daily_budget_minor = ${PHP(1000)} where brand_id = ${brand} and meta_id = 'adset61_a'`;
    const text = await lineOf();
    expect(text).toBe(`${MOVE} · now PHP 1,000/day · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Set back to PHP 1,000/day on Dec 8 · Observed before and after`);
    // a reverse that ran never reads like Autopilot's "Reverse" (one only proposed)
    expect(text).not.toMatch(/\bReverse/);
  });

  it("a measured result checked by snapshots only says so after the observed label", async () => {
    const { recordId } = await raise({ assessment: HOLD });
    await db()`update increase_records set edits_checked = 'snapshots' where id = ${recordId}`;
    expect(await lineOf()).toBe(`${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold · Observed before and after · Edits checked by snapshots only`);
    // a result with no figure to show carries no edits label, even when one is stored
    await db()`update increase_records set status = 'unresolved', assessment = null where id = ${recordId}`;
    expect(await lineOf()).toBe(`${MOVE} · Still measuring`);
  });

  it("an increase with no figure to show says why, with no numbers", async () => {
    // still being measured
    await raise({ status: "unresolved" });
    expect(await lineOf()).toBe(`${MOVE} · Still measuring`);
    await clear();
    // expired review: its assessment may rest on unconfirmed days, so none of its figures are repeated
    await raise({ status: "expired", assessment: HOLD, reason: "The review horizon ended before these days were confirmed: 2026-12-08." });
    const expired = await lineOf();
    expect(expired).toBe(`${MOVE} · Not measured: The review horizon ended before these days were confirmed: 2026-12-08.`);
    await clear();
    // held because the budget was changed outside Ads Pilot: the record's move, then the amount someone set since
    await raise({ status: "held", reason: OUTSIDE_EDIT });
    await db()`update meta_objects set daily_budget_minor = ${PHP(1500)} where brand_id = ${brand} and meta_id = 'adset61_a'`;
    const outside = await lineOf();
    expect(outside).toBe(`${MOVE} · now PHP 1,500/day · Not measured: ${OUTSIDE_EDIT}`);
    for (const t of [expired, outside]) {
      expect(t).not.toMatch(/spend|purchase|Observed/);
      expect(t).not.toContain(OBSERVED_LABEL);
    }
  });

  it("a campaign with two ad sets names the ad set whose budget was raised", async () => {
    await seed.adset("adset61_c", "camp61_a", "Evening routine", PHP(700));
    await raise({ assessment: HOLD });
    const later = await seed.increase({ adset: "adset61_c", previous: PHP(500), next: PHP(700), effectiveAt: at("2026-12-08", "22:05"), status: "unresolved",
      baseline: { from: "2026-12-05", to: "2026-12-07", spend: PHP(1500), purchases: 3 } });
    expect(later.recordId).toBeTruthy();
    expect(await lineOf()).toBe("Evening routine · Raised PHP 500/day → PHP 700/day on Dec 8 · Still measuring");
  });

  it("only the owner sees the limit; a limit not stored with the increase says so", async () => {
    const r = await raise({ assessment: HOLD });
    for (const role of ["approver", "operator", "viewer"] as const) {
      const t = (await sys((tx) => campaignLines(tx, brand, [acct], at(D, "13:00"), { viewer: { role, userId: null } }))).get("camp61_a")!.text;
      expect(t).toBe(`${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 · Hold · Observed before and after`);
    }
    // no viewer given: the safe default, no limit
    expect((await lines()).get("camp61_a")!.text).not.toContain("limit");
    await db()`update increase_records set economics_version = null where id = ${r.recordId}`;
    expect(await lineOf()).toBe(`${MOVE} · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit not recorded) · Hold · Observed before and after`);
  });

  it("a second-audience ad set's line names its audience", async () => {
    await approvedAudience(brand, acct, { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance", targeting: { geo_locations: { countries: ["PH"] } } });
    const r = await raise({ assessment: HOLD });
    await db()`update increase_records set audience_ref = 'interest:interest' where id = ${r.recordId}`;
    expect(await lineOf()).toMatch(/^Morning routine · Audience: Interest: Personal finance · Raised PHP 1,000\/day → PHP 1,200\/day on Dec 6 · /);
  });
});

describe("the evidence section", () => {
  /** A decision record as the cycle stores it (records.ts writes these keys). */
  async function record(o: { key: string; kind: string; adset: string; campaign: string; rationale: string; status: string; statusReason?: string | null; evidence: Record<string, unknown>; at: Date }) {
    await db()`insert into autopilot_decisions (brand_id, key, kind, ad_account_meta_id, campaign_meta_id, adset_meta_id, rationale, evidence, currency, rule_ref, source, status, status_reason, created_at)
      values (${brand}, ${o.key}, ${o.kind}, ${acct}, ${o.campaign}, ${o.adset}, ${o.rationale}, ${db().json(o.evidence as never)}, 'PHP', 'cycle:test', 'loop', ${o.status}, ${o.statusReason ?? null}, ${o.at})`;
  }

  it("evidence lists the last decisions of the campaign's ad sets, holds included, never another campaign's", async () => {
    // a published plan with an increase that ran, approved by the owner in chat, and its receipt
    const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
      values (${brand}, ${acct}, '2026-12-06', 1, 'done', 'PHP', ${at("2026-12-06", "20:00")}, ${at("2026-12-06", "22:00")}, 'test') returning id`;
    const [a] = await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, spend_impact_minor, reason,
      review_status, exec_status, receipt) values (${p.id}, ${brand}, ${acct}, 'budget_increase', 'adset', 'adset61_a', 'camp61_a', 'adset61_a', ${PHP(200)}, 'Raise the daily budget by PHP 200',
      'approved', 'executed', ${db().json({ detail: "Meta confirmed the new daily budget", at: at("2026-12-06", "22:05").toISOString(), adset: "adset61_a" })}) returning id`;
    await db()`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at) values (${brand}, ${p.id}, ${a.id}, 1, ${owner.id}, 'approve', 'chat', ${at("2026-12-06", "20:30")})`;
    const [{ name: ownerName }] = await db()<{ name: string }[]>`select name from users where id = ${owner.id}`;
    await record({ key: `cycle:${a.id}`, kind: "increase", adset: "adset61_a", campaign: "camp61_a", rationale: "Raise the daily budget by PHP 200", status: "executed",
      evidence: { disposition: "ran", links: { actionId: a.id, planId: p.id, review: { choice: "approve", via: "chat", at: at("2026-12-06", "20:30").toISOString() } }, spendMinor: "300000", purchases: 6 },
      at: at("2026-12-06", "22:05") });
    // the noon hold on the same ad set, with its figures and failed checks
    await record({ key: `cycle-hold:${acct}:${D}:adset61_a`, kind: "hold", adset: "adset61_a", campaign: "camp61_a", rationale: "The extra purchases cost more than the limit", status: "held",
      evidence: { disposition: "held", links: {}, failedChecks: ["cost per extra purchase"], figures: { extraSpendMinor: "100000", extraPurchases: 2, incrementalCppMinor: "50000", maxCppMinor: "40000", verdict: "hold" } },
      at: at(D, "12:01") });
    // a pause removed at 6 PM, before the review closed: no choice was made, and it never says nobody disapproved it
    const [p2] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
      values (${brand}, ${acct}, ${D}, 1, 'published', 'PHP', ${at(D, "12:30")}, ${at(D, "22:00")}, 'test') returning id`;
    const [pause] = await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, reason, review_status, exec_status, invalid_reason)
      values (${p2.id}, ${brand}, ${acct}, 'pause', 'adset', 'adset61_a', 'camp61_a', 'adset61_a', 'Pause the ad set', 'invalidated', 'skipped', 'It recovered before the run') returning id`;
    await record({ key: `cycle-not:${pause.id}`, kind: "pause", adset: "adset61_a", campaign: "camp61_a", rationale: "Pause the ad set", status: "rejected",
      statusReason: "It recovered before the run", evidence: { disposition: "removed", links: { actionId: pause.id, planId: p2.id, review: { choice: "none", via: "silence", at: null } }, figures: { spendImpactMinor: "0" } }, at: at(D, "18:00") });
    // another campaign's hold, and a legacy (non-cycle) decision on this ad set: neither is listed
    await record({ key: `cycle-hold:${acct}:${D}:adset61_b`, kind: "hold", adset: "adset61_b", campaign: "camp61_b", rationale: "Other line held", status: "held", evidence: { disposition: "held" }, at: at(D, "12:02") });
    await record({ key: "legacy:61", kind: "no_action", adset: "adset61_a", campaign: "camp61_a", rationale: "Legacy loop note", status: "held", evidence: {}, at: at(D, "12:03") });

    const asOwner = { viewer: { role: "owner" as const, userId: owner.id } };
    const items = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", asOwner));
    expect(items.map((i) => i.status)).toEqual(["Removed before it ran: It recovered before the run", "Held", "Ran"]);
    const [removed, hold, ran] = items;
    expect(removed).toMatchObject({ when: "Dec 12, 6:00 PM", text: "Morning routine: Pause the ad set", figures: null, choice: null, receipt: null });
    expect(hold).toMatchObject({
      text: "Morning routine: The extra purchases cost more than the limit", failedChecks: "Checks not passed: cost per extra purchase",
      figures: "Extra spend PHP 1,000 · Extra purchases 2 · Cost per extra purchase PHP 500 · Cost per purchase limit PHP 400 · Hold · Observed before and after",
    });
    expect(ran).toMatchObject({
      when: "Dec 6, 10:05 PM", text: "Morning routine: Raise the daily budget by PHP 200", figures: "Spend PHP 3,000 · Purchases 6",
      choice: "You approved in chat, Dec 6, 8:30 PM", receipt: "Meta confirmed the new daily budget · sent Dec 6, 10:05 PM", adsManagerHref: adsManagerUrl(acct, "camp61_a"),
    });
    expect(removed.adsManagerHref).toBeNull();
    // no raw id in any text (the Ads Manager link is a link, built from the stored ids), and nothing from another campaign
    const all = JSON.stringify(items.map(({ adsManagerHref: _link, ...text }) => text));
    expect(all).not.toMatch(/adset61|camp61|Other line|Legacy|[0-9a-f]{8}-[0-9a-f]{4}-/);
    // the other campaign sees only its own
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_b", asOwner))).map((i) => i.text)).toEqual(["Other line: Other line held"]);
    // at most `limit`, newest first
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { ...asOwner, limit: 1 }))).map((i) => i.status)).toEqual([removed.status]);
    // a campaign that is not the brand's has no evidence
    expect(await sys((tx) => campaignEvidence(tx, brand, "camp61_missing", asOwner))).toEqual([]);

    // anyone but the owner sees only the change that ran, without the limit; the chooser named as on Autopilot's plans
    for (const role of ["approver", "operator", "viewer"] as const) {
      const theirs = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role, userId: null } }));
      expect(theirs.map((i) => i.status)).toEqual(["Ran"]);
      expect(theirs[0].choice).toBe(`${ownerName} approved in chat, Dec 6, 8:30 PM`);
      expect(JSON.stringify(theirs)).not.toMatch(/limit|Held|Removed|cost more than/);
    }
    // a hold's limit reaches no one but the owner
    await record({ key: `cycle:00000000-0000-4000-8000-00000000006a`, kind: "increase", adset: "adset61_a", campaign: "camp61_a", rationale: "Raise again", status: "executed",
      evidence: { disposition: "ran", links: {}, maxCppMinor: "40000", minRoas: 1.5, spendMinor: "100000" }, at: at(D, "22:05") });
    const [member] = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "approver", userId: null } }));
    expect(member.figures).toBe("Spend PHP 1,000");
    const [own] = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", asOwner));
    expect(own.figures).toBe("Spend PHP 1,000 · Cost per purchase limit PHP 400 · ROAS floor 1.50");
    expect(SILENCE).toBe("No one disapproved it before the review closed");
  });

  it("measured figures in the evidence carry how the edits were checked; any other stored text is not shown", async () => {
    await record({ key: `cycle-hold:${acct}:${D}:adset61_a`, kind: "hold", adset: "adset61_a", campaign: "camp61_a", rationale: "The extra purchases cost more than the limit", status: "held",
      evidence: { disposition: "held", links: {}, figures: { extraSpendMinor: "100000", extraPurchases: 2, incrementalCppMinor: "50000", verdict: "hold", editsChecked: "Edits checked by snapshots only" } },
      at: at(D, "12:01") });
    await record({ key: `cycle-hold:${acct}:${D}:adset61_a:2`, kind: "hold", adset: "adset61_a", campaign: "camp61_a", rationale: "Held again", status: "held",
      evidence: { disposition: "held", links: {}, figures: { extraSpendMinor: "100000", verdict: "hold", editsChecked: "<b>anything else</b>" } },
      at: at(D, "12:00") });
    const [snap, other] = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } }));
    expect(snap.figures).toBe("Extra spend PHP 1,000 · Extra purchases 2 · Cost per extra purchase PHP 500 · Hold · Observed before and after · Edits checked by snapshots only");
    expect(other.figures).toBe("Extra spend PHP 1,000 · Hold · Observed before and after");
  });

  it("a second-audience ad set's decisions name its audience, and nothing is written by reading", async () => {
    await approvedAudience(brand, acct, { key: "visitors", strategy: "retargeting", funnel: "retargeting", name: "Site visitors 30 days", targeting: { geo_locations: { countries: ["PH"] } } });
    const t = await seed.discoveryTest({ adset: "adset61_a", campaign: "camp61_a", state: "testing", daily: PHP(300), startedAt: at("2026-12-08", "22:30"), key: "t61-aud" });
    await db()`update discovery_tests set audience_ref = 'retargeting:visitors', funnel = 'retargeting' where id = ${t}`;
    await record({ key: `cycle-hold:${acct}:${D}:adset61_a`, kind: "hold", adset: "adset61_a", campaign: "camp61_a", rationale: "Not enough data yet", status: "held", evidence: { disposition: "held" }, at: at(D, "12:01") });
    const count = async () => (await db()<{ n: number }[]>`select (select count(*) from autopilot_decisions where brand_id = ${brand}) + (select count(*) from increase_records where brand_id = ${brand})
      + (select count(*) from plan_actions where brand_id = ${brand}) + (select count(*) from proposals where brand_id = ${brand}) as n`)[0].n;
    const before = await count();
    const [item] = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } }));
    await lines();
    expect(item.audience).toBe("Retargeting audience: Site visitors 30 days");
    expect(await count()).toBe(before);
  });

  it("a veto is worded by whose choice it was, and the choice is the one the record stored", async () => {
    const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by)
      values (${brand}, ${acct}, '2026-12-10', 1, 'done', 'PHP', ${at("2026-12-10", "20:00")}, ${at("2026-12-10", "22:00")}, 'test') returning id`;
    const action = async (kind: string) => (await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, campaign_meta_id, adset_meta_id, reason,
      review_status, exec_status, receipt) values (${p.id}, ${brand}, ${acct}, ${kind}, 'adset', 'adset61_a', 'camp61_a', 'adset61_a', 'Change', 'approved', 'executed', null) returning id`)[0];
    const vetoed = await action("pause");
    await db()`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at) values (${brand}, ${p.id}, ${vetoed.id}, 1, ${owner.id}, 'disapprove', 'app', ${at("2026-12-10", "20:40")})`;
    await record({ key: `cycle-not:${vetoed.id}`, kind: "pause", adset: "adset61_a", campaign: "camp61_a", rationale: "Pause the ad set", status: "rejected", statusReason: "Disapproved",
      evidence: { disposition: "vetoed", links: { actionId: vetoed.id, review: { choice: "disapprove", via: "app", at: at("2026-12-10", "20:40").toISOString() } } }, at: at("2026-12-10", "22:00") });
    const mine = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } }));
    expect(mine[0]).toMatchObject({ status: "Not run: you disapproved it", choice: "You disapproved in the app, Dec 10, 8:40 PM" });
    const other = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: "00000000-0000-4000-8000-0000000000ff" } }));
    expect(other[0].status).toBe("Not run: it was disapproved");
    // the record's stored choice (in the app, 8:40 PM) wins over a later event on the plan (in chat)
    await db()`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at) values (${brand}, ${p.id}, null, 1, ${owner.id}, 'approve', 'chat', ${at("2026-12-10", "21:00")})`;
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } })))[0].choice).toMatch(/disapproved in the app, Dec 10, 8:40 PM$/);
    // F17: who and "you" come from the event behind the stored choice, never the latest one: a later disapproval by another
    // person (after the stored one) leaves the owner's veto worded as the owner's
    const [{ id: other2 }] = await db()<{ id: string }[]>`select user_id as id from brand_memberships where brand_id = ${brand} and user_id <> ${owner.id} limit 1`;
    await db()`insert into plan_review_events (brand_id, plan_id, action_id, plan_version, user_id, choice, via, at) values (${brand}, ${p.id}, ${vetoed.id}, 1, ${other2}, 'disapprove', 'chat', ${at("2026-12-10", "21:10")})`;
    const after = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } }));
    expect(after[0]).toMatchObject({ status: "Not run: you disapproved it", choice: "You disapproved in the app, Dec 10, 8:40 PM" });
    const [{ name: otherName }] = await db()<{ name: string }[]>`select name from users where id = ${other2}`;
    const asOther = await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: other2 } }));
    expect(asOther[0].status).toBe("Not run: it was disapproved");
    expect(asOther[0].choice).not.toContain(otherName);
    expect(asOther[0].choice).not.toMatch(/^You/);
    // a change that ran with no choice recorded ran because nobody disapproved it
    const silent = await action("budget_increase");
    await record({ key: `cycle:${silent.id}`, kind: "increase", adset: "adset61_a", campaign: "camp61_a", rationale: "Raise", status: "executed",
      evidence: { disposition: "ran", links: { actionId: silent.id, review: { choice: "none", via: "silence", at: null } } }, at: at("2026-12-10", "22:10") });
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_a", { viewer: { role: "owner", userId: owner.id } })))[0].choice).toBe(SILENCE);
  });
});
