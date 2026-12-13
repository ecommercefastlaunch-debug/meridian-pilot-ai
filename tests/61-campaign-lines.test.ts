import { beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { approvedAudience, at, cycleBrand, cycleSeed } from "./cycle-helpers";
import type { IncreaseAssessment } from "@/autopilot/economics";
import { OUTSIDE_EDIT } from "@/cycle/increases";
import { OBSERVED_LABEL } from "@/cycle/records";
import {
  campaignEvidence, campaignLines, EVIDENCE_HEADING, lineText, NO_INCREASE, NOT_MANAGED, SEE_EVIDENCE, VERDICT,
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

describe("the campaign line", () => {
  it("a managed line reads the PHP 500 hold exactly", () => {
    expect(lineText({ budgetMinor: PHP(1200), previousMinor: PHP(1000), raisedOn: "2026-12-06", currency: "PHP", extraSpendMinor: PHP(1000), extraPurchases: 2,
      incrementalCppMinor: PHP(500), maxCppMinor: PHP(400), verdict: "Hold: no further increase" }))
      .toBe("PHP 1,200/day · raised from PHP 1,000 on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold: no further increase · Observed before and after");
  });

  it("no extra purchases reads 'none'", () => {
    expect(lineText({ budgetMinor: PHP(900), previousMinor: PHP(600), raisedOn: "2026-12-07", currency: "PHP", extraSpendMinor: PHP(900), extraPurchases: 0,
      incrementalCppMinor: null, maxCppMinor: PHP(400), verdict: "Hold: no further increase" }))
      .toBe("PHP 900/day · raised from PHP 600 on Dec 7 · +PHP 900 spend, +0 purchases · cost per extra purchase: none (limit PHP 400) · Hold: no further increase · Observed before and after");
  });

  it("missing figures drop their part, never 'null' or 0", () => {
    const t = lineText({ budgetMinor: PHP(1200), previousMinor: PHP(1000), raisedOn: "2026-12-06", currency: "PHP", extraSpendMinor: null, extraPurchases: null,
      incrementalCppMinor: null, maxCppMinor: null, verdict: VERDICT.measuring });
    expect(t).toBe("PHP 1,200/day · raised from PHP 1,000 on Dec 6 · Still measuring");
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
  });

  it("figures come from the stored record, not from today's insights", async () => {
    await raise({ assessment: HOLD });
    const before = (await lines()).get("camp61_a")!.text;
    expect(before).toBe("PHP 1,200/day · raised from PHP 1,000 on Dec 6 · +PHP 1,000 spend, +2 purchases · cost per extra purchase PHP 500 (limit PHP 400) · Hold: no further increase · Observed before and after");
    // change insights after the review: the line is what the record says
    for (const d of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) await seed.insight("adset61_a", d, PHP(9000), 40);
    expect((await lines()).get("camp61_a")!.text).toBe(before);
    // another campaign is untouched by this one's increase
    expect((await lines()).get("camp61_b")!.text).toBe(NO_INCREASE);
  });

  it("an increase with no figure to show says why, with no numbers", async () => {
    // still being measured
    await raise({ status: "unresolved" });
    expect((await lines()).get("camp61_a")!.text).toBe("PHP 1,200/day · raised from PHP 1,000 on Dec 6 · Still measuring");
    await clear();
    // expired review: its assessment may rest on unconfirmed days, so none of its figures are repeated
    await raise({ status: "expired", assessment: HOLD, reason: "The review horizon ended before these days were confirmed: 2026-12-08." });
    const expired = (await lines()).get("camp61_a")!.text;
    expect(expired).toBe("PHP 1,200/day · raised from PHP 1,000 on Dec 6 · Not measured: The review horizon ended before these days were confirmed: 2026-12-08.");
    await clear();
    // held because the budget was changed outside Ads Pilot
    await raise({ status: "held", reason: OUTSIDE_EDIT });
    const outside = (await lines()).get("camp61_a")!.text;
    expect(outside).toBe(`PHP 1,200/day · raised from PHP 1,000 on Dec 6 · Not measured: ${OUTSIDE_EDIT}`);
    for (const t of [expired, outside]) {
      expect(t).not.toMatch(/spend|purchase|Observed/);
      expect(t).not.toContain(OBSERVED_LABEL);
    }
  });

  it("a second-audience ad set's line names its audience", async () => {
    await approvedAudience(brand, acct, { key: "interest", strategy: "interest", funnel: "prospecting", name: "Interest: Personal finance", targeting: { geo_locations: { countries: ["PH"] } } });
    const r = await raise({ assessment: HOLD });
    await db()`update increase_records set audience_ref = 'interest:interest' where id = ${r.recordId}`;
    expect((await lines()).get("camp61_a")!.text).toMatch(/^Audience: Interest: Personal finance · PHP 1,200\/day · raised from PHP 1,000 on Dec 6 · /);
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
    // a pause removed at 6 PM before it ran
    await record({ key: "cycle-not:00000000-0000-4000-8000-000000000061", kind: "pause", adset: "adset61_a", campaign: "camp61_a", rationale: "Pause the ad set", status: "rejected",
      statusReason: "It recovered before the run", evidence: { disposition: "removed", links: {}, figures: { spendImpactMinor: "0" } }, at: at(D, "18:00") });
    // another campaign's hold, and a legacy (non-cycle) decision on this ad set: neither is listed
    await record({ key: `cycle-hold:${acct}:${D}:adset61_b`, kind: "hold", adset: "adset61_b", campaign: "camp61_b", rationale: "Other line held", status: "held", evidence: { disposition: "held" }, at: at(D, "12:02") });
    await record({ key: "legacy:61", kind: "no_action", adset: "adset61_a", campaign: "camp61_a", rationale: "Legacy loop note", status: "held", evidence: {}, at: at(D, "12:03") });

    const items = await sys((tx) => campaignEvidence(tx, brand, "camp61_a"));
    expect(items.map((i) => i.status)).toEqual(["Removed before it ran: It recovered before the run", "Held", "Ran"]);
    const [removed, hold, ran] = items;
    expect(removed).toMatchObject({ when: "Dec 12, 6:00 PM", text: "Morning routine: Pause the ad set", figures: null, choice: null, receipt: null });
    expect(hold).toMatchObject({
      text: "Morning routine: The extra purchases cost more than the limit", failedChecks: "Checks not passed: cost per extra purchase",
      figures: "Extra spend PHP 1,000 · Extra purchases 2 · Cost per extra purchase PHP 500 · Cost per purchase limit PHP 400 · Hold: no further increase · Observed before and after",
    });
    expect(ran).toMatchObject({
      when: "Dec 6, 10:05 PM", text: "Morning routine: Raise the daily budget by PHP 200", figures: "Spend PHP 3,000 · Purchases 6",
      choice: `${ownerName} approved in chat, Dec 6, 8:30 PM`, receipt: "Meta confirmed the new daily budget · sent Dec 6, 10:05 PM",
    });
    // no raw id and nothing from another campaign
    const all = JSON.stringify(items);
    expect(all).not.toMatch(/adset61|camp61|Other line|Legacy|[0-9a-f]{8}-[0-9a-f]{4}-/);
    // the other campaign sees only its own
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_b"))).map((i) => i.text)).toEqual(["Other line: Other line held"]);
    // at most `limit`, newest first
    expect((await sys((tx) => campaignEvidence(tx, brand, "camp61_a", 1))).map((i) => i.status)).toEqual([removed.status]);
    // a campaign that is not the brand's has no evidence
    expect(await sys((tx) => campaignEvidence(tx, brand, "camp61_missing"))).toEqual([]);
  });

  it("a second-audience ad set's decisions name its audience, and nothing is written by reading", async () => {
    await approvedAudience(brand, acct, { key: "visitors", strategy: "retargeting", funnel: "retargeting", name: "Site visitors 30 days", targeting: { geo_locations: { countries: ["PH"] } } });
    const t = await seed.discoveryTest({ adset: "adset61_a", campaign: "camp61_a", state: "testing", daily: PHP(300), startedAt: at("2026-12-08", "22:30"), key: "t61-aud" });
    await db()`update discovery_tests set audience_ref = 'retargeting:visitors', funnel = 'retargeting' where id = ${t}`;
    await record({ key: `cycle-hold:${acct}:${D}:adset61_a`, kind: "hold", adset: "adset61_a", campaign: "camp61_a", rationale: "Not enough data yet", status: "held", evidence: { disposition: "held" }, at: at(D, "12:01") });
    const count = async () => (await db()<{ n: number }[]>`select (select count(*) from autopilot_decisions where brand_id = ${brand}) + (select count(*) from increase_records where brand_id = ${brand})
      + (select count(*) from plan_actions where brand_id = ${brand}) + (select count(*) from proposals where brand_id = ${brand}) as n`)[0].n;
    const before = await count();
    const [item] = await sys((tx) => campaignEvidence(tx, brand, "camp61_a"));
    await lines();
    expect(item.audience).toBe("Retargeting audience: Site visitors 30 days");
    expect(await count()).toBe(before);
  });
});
