import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, setNow } from "./cycle-helpers";
import { queueNotion } from "@/autopilot/notion-outbox";
import { recordDecision } from "@/autopilot/decisions";
import { COLLECTIONS, linkNotion, NotionHttpError, syncNotion, type NotionApi } from "@/autopilot/notion-sync";
import { decisionEvidence, movesInputFor } from "@/cycle/evidence";
import { allowedMoves } from "@/cycle/moves";
import { publishMorningSummary } from "@/cycle/summary";
import { runDailyLearning } from "@/cycle/learning";
import type { DemoIds } from "@/demo/seed";

/**
 * Summaries, outcome revisits and the Notion Brain. Demo data and a recording fake for Notion: nothing here
 * reads or writes Meta, spends money or leaves the machine.
 */
const D = "2026-12-12";
const SCALE = "as_lr_scale";
const SCALE_CAMPAIGN = "c_lr_scale";
const PHP = (n: number) => BigInt(Math.round(n * 100));
const PROPS = {
  decisions: ["Outcome summary", "Account", "Campaign", "Ad set", "Post id", "Audience", "Hypothesis", "Baseline window", "Old settings", "New settings", "Budget change", "Expected outcome", "Outcome", "Label", "Next evaluation", "Skill version"],
  research: ["Tactic", "Status", "Source video", "Timestamp", "Conditions", "Evidence strength", "Linked experiments", "Skill version"],
  offer_economics: ["Effective date", "Data source"],
  daily_summary: ["Changed", "Cost", "Earned", "Needs evidence", "Next"],
};

let brand: string;
let acct: string;
let ids: DemoIds;
let scalingTest: string;
let seed: ReturnType<typeof cycleSeed>;

/** A recording fake of Notion that can fail the first n page writes. */
class FakeNotion implements NotionApi {
  pages = new Map<string, { db: string; props: Record<string, unknown> }>();
  creates: string[] = [];
  failCreates = 0;
  private n = 0;
  async createDatabase() { return { id: `db-${++this.n}` }; }
  async createPage(dbId: string, props: Record<string, unknown>) {
    if (this.failCreates > 0) { this.failCreates--; throw new NotionHttpError("Notion 503 service_unavailable", 503, null); }
    const id = `page-${++this.n}`;
    this.creates.push(id);
    this.pages.set(id, { db: dbId, props });
    return { id };
  }
  async updatePage(id: string, props: Record<string, unknown>) {
    if (!this.pages.has(id)) throw new NotionHttpError("Notion 404 object_not_found", 404, null);
    this.pages.set(id, { ...this.pages.get(id)!, props });
    return { id };
  }
}

const SELECT_OUTCOME = { select: {} };
const richText = (p: Record<string, unknown> | undefined, name: string) => ((p?.[name] as { rich_text?: Array<{ text: { content: string } }> } | undefined)?.rich_text ?? []).map((t) => t.text.content).join("");
const selectName = (p: Record<string, unknown> | undefined, name: string) => (p?.[name] as { select?: { name: string } | null } | undefined)?.select?.name ?? null;

/**
 * A cycle decision on the scaling ad set: raised PHP 1,000 -> PHP 1,200 at `changedAt`, looked at again after the 72 h lag. The
 * increase is on record (its proposal, the frozen baseline Dec 3-5: PHP 3,000 for 10 purchases), still being measured.
 */
async function increase(key: string, changedAt: Date, due: Date) {
  const { recordId, proposalId } = await seed.increase({ adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: changedAt, baseline: { from: "2026-12-03", to: "2026-12-05", spend: PHP(3000), purchases: 10 } });
  const d = await sys((tx) => recordDecision(tx, {
    brandId: brand, key, kind: "increase", adAccountId: acct, campaignMetaId: SCALE_CAMPAIGN, adsetMetaId: SCALE, testId: scalingTest, hypothesis: "The winner can take 20% more budget at the same cost per purchase",
    rationale: "Raise the winner from PHP 1,000.00 to PHP 1,200.00 a day", oldValue: { dailyBudgetMinor: String(PHP(1000)) }, newValue: { dailyBudgetMinor: String(PHP(1200)) }, budgetChangeMinor: PHP(200), currency: "PHP",
    expected: "Extra purchases at or below PHP 400.00 each", ruleRef: "cycle:budget_increase", status: "executed", proposalId, nextEvaluationAt: due,
  }));
  await db()`update autopilot_decisions set created_at = ${changedAt} where id = ${d.id}`;
  return Object.assign(d, { recordId, proposalId });
}

/** Purchases on the review days Dec 7-9 (spend stays PHP 1,334 + 1,333 + 1,333); PHP 600 attributed per purchase. */
async function reviewPurchases(perDay: [number, number, number]) {
  for (const [k, date] of ["2026-12-07", "2026-12-08", "2026-12-09"].entries()) {
    await db()`update insights_daily set actions = ${db().json({ purchase: perDay[k] })}, action_values = ${db().json({ purchase: perDay[k] * 60_000 })}
      where brand_id = ${brand} and object_meta_id = ${SCALE} and date = ${date}::date`;
  }
}

const decisionRow = async (id: string) => (await db()<{ outcome: Record<string, unknown> | null; outcome_label: string | null; next_evaluation_at: Date | null }[]>`
  select outcome, outcome_label, next_evaluation_at from autopilot_decisions where id = ${id}`)[0];
const outboxFor = (key: string) => db()<{ id: string; collection: string; stable_key: string; status: string; payload: Record<string, unknown> }[]>`
  select id, collection, stable_key, status, payload from notion_outbox where brand_id = ${brand} and stable_key = ${key}`;

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  await setNow(at(D, "08:00"));
  await db()`update cycle_settings set enabled_at = ${at("2026-12-01", "09:00")} where brand_id = ${brand}`;
  seed = cycleSeed(brand, acct, ids, at(D, "07:30"));
  // The scaling ad set. Before (Dec 3-5): PHP 3,000 for 10 purchases. After (Dec 7-9): PHP 4,000 for 11. 
  await seed.adset(SCALE, SCALE_CAMPAIGN, "Masterclass winner", PHP(1200));
  scalingTest = await seed.discoveryTest({ adset: SCALE, campaign: SCALE_CAMPAIGN, state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "lr:scale" });
  for (const [d, p] of [["2026-12-03", 4], ["2026-12-04", 3], ["2026-12-05", 3]] as const) await seed.insight(SCALE, d, PHP(1000), p);
  for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 3]] as const) await seed.insight(SCALE, d, PHP(s), p);
  // yesterday, as Meta reports it for the whole account: PHP 1,500 for 3 purchases
  await db()`delete from insights_daily where ad_account_meta_id = ${acct} and level = 'account' and date = '2026-12-11'`;
  await db()`insert into insights_daily (brand_id, ad_account_meta_id, level, object_meta_id, date, currency, spend_minor, impressions, link_clicks, actions, action_values, fetched_at)
    values (${brand}, ${acct}, 'account', ${acct}, '2026-12-11', 'PHP', ${PHP(1500)}, 5000, 100, ${db().json({ purchase: 3 })}, ${db().json({ purchase: 180_000 })}, ${at(D, "07:30")})`;
  for (const kind of ["structure", "insights"]) {
    await db()`insert into sync_state (brand_id, ad_account_meta_id, kind, last_success_at) values (${brand}, ${acct}, ${kind}, ${at(D, "07:30")})
      on conflict (brand_id, ad_account_meta_id, kind) do update set last_success_at = excluded.last_success_at`;
  }
}, 120_000);

beforeEach(async () => {
  await db()`delete from autopilot_decisions where brand_id = ${brand} and key like 'cycle:%'`;
  await db()`delete from increase_records where brand_id = ${brand}`;
  await db()`delete from proposals where brand_id = ${brand} and idempotency_key like 'seed-increase:%'`;
  await db()`delete from notion_outbox where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
});

describe("the Notion Brain schemas", () => {
  it("has the property names the brief lists for the four collections", () => {
    for (const [collection, names] of Object.entries(PROPS)) {
      const schema = COLLECTIONS[collection as keyof typeof COLLECTIONS].schema;
      for (const n of names) expect(Object.keys(schema), `${collection}: ${n}`).toContain(n);
    }
    // R19: the existing Outcome stays a select; the narrative lives in its own property
    expect(COLLECTIONS.decisions.schema.Outcome).toEqual(SELECT_OUTCOME);
    expect(COLLECTIONS.decisions.schema["Outcome summary"]).toEqual({ rich_text: {} });
  });
});

describe("databases made by an earlier version", () => {
  it("only gain properties: the patch holds additions, never a changed or renamed existing one", async () => {
    await sys((tx) => linkNotion(tx, brand, "0123456789abcdef0123456789abcdef", `user:${ids.users.owner}`));
    await syncNotion(brand, new FakeNotion()); // creates the four databases
    const patches: Array<Record<string, unknown>> = [];
    class Upgrading extends FakeNotion {
      async updateDatabase(id: string, properties: Record<string, unknown>) { patches.push(properties); return { id }; }
    }
    const fake = new Upgrading();
    await syncNotion(brand, fake);
    expect(patches).toHaveLength(4);
    const existing = ["Name", "Key", "Kind", "Status", "Outcome", "Why", "Budget change", "Evidence", "Result", "Next check", "Source", "Created", "Date", "Version", "Price", "Link", "Lesson", "Tactics", "Effective"];
    for (const p of patches) for (const n of existing) expect(Object.keys(p), n).not.toContain(n);
    expect(patches.some((p) => "Outcome summary" in p && "Label" in p)).toBe(true);
    await syncNotion(brand, fake);
    expect(patches).toHaveLength(4);
  });

  it("an upgrade that fails is recorded and never blocks the outbox", async () => {
    await sys((tx) => linkNotion(tx, brand, "fedcba9876543210fedcba9876543210", `user:${ids.users.owner}`));
    await sys((tx) => queueNotion(tx, brand, "daily_summary", "summary:upgrade-fails", { title: "Ads Pilot: upgrade fails", date: D, status: "running" }));
    class Broken extends FakeNotion {
      private k = 0;
      async createDatabase() { return { id: `zz-${++this.k}` }; }
      async updateDatabase(): Promise<{ id: string }> { throw new NotionHttpError("Notion 400 validation_error", 400, null); }
    }
    const fake = new Broken();
    await syncNotion(brand, fake); // creates databases with ids zz-n
    await db()`update notion_outbox set status = 'pending', next_attempt_at = now() where brand_id = ${brand}`;
    const r = await syncNotion(brand, fake); // existing databases: the upgrade throws
    expect(r.status).toBe("synced");
    expect(r.written).toBeGreaterThan(0);
    const [{ pending }] = await db()<{ pending: number }[]>`select count(*)::int as pending from notion_outbox where brand_id = ${brand} and status <> 'done'`;
    expect(pending).toBe(0);
    const [l] = await db()<{ status: string; last_error: string | null }[]>`select status, last_error from notion_links where brand_id = ${brand}`;
    expect(l.status).toBe("connected");
    expect(l.last_error).toMatch(/validation_error/);
  });
});

describe("daily learning", () => {
  it("the acceptance case is logged to Notion as a hold and revisited after late purchases", async () => {
    const d = await increase("cycle:accept", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
    const [queued] = await outboxFor(`decision:${d.id}`);
    expect(queued).toMatchObject({ collection: "decisions", status: "pending" });
    expect(queued.payload.outcome_label).toBe("pending");

    // after the 72 h lag, with the late purchases of Dec 7-9 now counted
    await setNow(at(D, "23:00"));
    const r = await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    expect(r).toMatchObject({ revisited: 1, researchQueued: 0 });
    expect(r.summary).toMatch(/1 decision/);

    const row = await decisionRow(d.id);
    expect(row.outcome_label).toBe("contradicted"); // +PHP 1,000.00 for +1 purchase against a PHP 400.00 limit: hold
    expect(row.next_evaluation_at).toBeNull();
    expect(row.outcome).toMatchObject({ kind: "observational", verdict: "hold" });
    expect(String(row.outcome!.uncertainty)).toMatch(/other changes|observational/i);
    expect(row.outcome).toMatchObject({
      before: { spend: "PHP 3,000.00", purchases: 10, cpp: "PHP 300.00", revenue: "PHP 6,000.00", roas: 2 },
      after: { spend: "PHP 4,000.00", purchases: 11, cpp: "PHP 363.63", revenue: "PHP 6,600.00", roas: 1.65 },
    });
    expect((row.outcome!.after as Record<string, unknown>).contribution).toBe("PHP 2,600.00"); // contribution, never "profit"
    expect(JSON.stringify(row.outcome)).not.toMatch(/profit/i);

    // the same Notion entry, updated by the same stable key
    const rows = await outboxFor(`decision:${d.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].payload.outcome_label).toBe("contradicted");

    const fake = new FakeNotion();
    await sys((tx) => linkNotion(tx, brand, "0123456789abcdef0123456789abcdef", `user:${ids.users.owner}`));
    await syncNotion(brand, fake);
    const page = [...fake.pages.values()].find((p) => richText(p.props, "Key") === `decision:${d.id}`);
    expect(selectName(page?.props, "Label")).toBe("contradicted");
    expect(richText(page?.props, "Ad set")).toBe(SCALE);
    expect(selectName(page?.props, "Outcome")).toBe("contradicted");
    expect(richText(page?.props, "Outcome summary")).toMatch(/PHP 1,000\.00/);

    // a repeated call for the same slot does not revisit again
    const again = await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    expect(again).toEqual(r);
  });

  it("a revisit still inside the conversion lag is queued again for the next night and gets no label", async () => {
    // changed Dec 11; by Dec 12 23:00 only matured through Dec 9, so there is no after window yet
    const d = await increase("cycle:early", at("2026-12-11", "10:00"), at(D, "10:00"));
    const now = at(D, "23:00");
    await setNow(now);
    const r = await runDailyLearning(brand, now, { caller: "test" });
    expect(r.revisited).toBe(0);
    const row = await decisionRow(d.id);
    expect(row.outcome_label).toBe("pending");
    expect(row.next_evaluation_at!.getTime()).toBe(now.getTime() + 24 * 3_600_000);
    expect(row.outcome).toMatchObject({ kind: "observational" });
    expect((await outboxFor(`decision:${d.id}`))[0].payload.outcome_label).toBe("pending");
  });

  it("a revisit queued again is due at the next night's 11 PM slot, however late in the minute either call lands", async () => {
    // Duet's 11 PM call lands a few seconds after the minute; the next night's call may land a little earlier in it
    const d = await increase("cycle:jitter", at("2026-12-11", "10:00"), at(D, "10:00"));
    const late = new Date(at(D, "23:00").getTime() + 5_000);
    await setNow(late);
    await runDailyLearning(brand, late, { caller: "test" });
    expect((await decisionRow(d.id)).next_evaluation_at).toEqual(at("2026-12-13", "23:00"));
    await db()`delete from cycle_runs where brand_id = ${brand}`;
    const early = new Date(at("2026-12-13", "23:00").getTime() + 1_000);
    await setNow(early);
    await runDailyLearning(brand, early, { caller: "test" });
    // looked at again that night (still inside the lag: evaluated, and queued for the night after)
    const row = await decisionRow(d.id);
    expect(row.outcome).toMatchObject({ evaluated_for: early.toISOString() });
    expect(row.next_evaluation_at).toEqual(at("2026-12-14", "23:00"));
  });

  it("a decision not yet due is left alone, and the run is stored as the learning routine", async () => {
    const d = await increase("cycle:later", at("2026-12-11", "10:00"), at("2026-12-13", "10:00"));
    await setNow(at(D, "23:00"));
    const r = await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    expect(r.revisited).toBe(0);
    expect((await decisionRow(d.id)).outcome).toBeNull();
    const [run] = await db()<{ routine: string; status: string }[]>`select routine, status from cycle_runs where brand_id = ${brand}`;
    expect(run).toEqual({ routine: "learning", status: "done" });
  });

  it("queues the day's summary under the day key, without customer-level data", async () => {
    await increase("cycle:day", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
    await setNow(at(D, "23:00"));
    await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    const [s] = await outboxFor(`day:${D}`);
    expect(s).toMatchObject({ collection: "daily_summary", status: "pending" });
    for (const k of ["changed", "cost", "earned", "needs_evidence", "next"]) expect(s.payload, k).toHaveProperty(k);
    expect(JSON.stringify(s.payload)).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it("a Notion outage retries without duplicates", async () => {
    await increase("cycle:outage", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
    await setNow(at(D, "23:00"));
    const fake = new FakeNotion();
    fake.failCreates = 2;
    // the run itself never waits on Notion: it only queues
    await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    await sys((tx) => publishMorningSummary(tx, brand, at(D, "08:00")));
    expect(fake.creates).toHaveLength(0);
    await sys((tx) => linkNotion(tx, brand, "0123456789abcdef0123456789abcdef", `user:${ids.users.owner}`));

    const attempts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await db()`update notion_outbox set next_attempt_at = now() where brand_id = ${brand} and status = 'pending'`;
      attempts.push((await syncNotion(brand, fake)).failed);
    }
    expect(attempts[0]).toBeGreaterThan(0);
    const [{ keys }] = await db()<{ keys: number }[]>`select count(distinct stable_key)::int as keys from notion_outbox where brand_id = ${brand}`;
    const [{ pending }] = await db()<{ pending: number }[]>`select count(*)::int as pending from notion_outbox where brand_id = ${brand} and status <> 'done'`;
    expect(pending).toBe(0);
    expect(keys).toBeGreaterThanOrEqual(3); // the decision, the morning summary and the day summary
    expect(fake.pages.size).toBe(keys); // one page per stable key
    const stored = [...fake.pages.values()].map((p) => richText(p.props, "Key"));
    expect(new Set(stored).size).toBe(stored.length);
  });

  it("I9: an increase held without a measurement (its budget was changed afterwards) is labelled inconclusive, not contradicted", async () => {
    const d = await increase("cycle:outside-edit", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
    // the budget is no longer what the increase set: the review holds it with no assessment
    await db()`update meta_objects set daily_budget_minor = ${PHP(1500)} where meta_id = ${SCALE}`;
    try {
      await setNow(at(D, "23:00"));
      await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
      const [rec] = await db()<{ status: string; assessment: unknown }[]>`select status, assessment from increase_records where id = ${d.recordId}`;
      expect(rec).toEqual({ status: "held", assessment: null });
      const row = await decisionRow(d.id);
      expect(row.outcome_label).toBe("inconclusive");
      expect(row.outcome).toMatchObject({ increase_status: "held", verdict: null });
    } finally {
      await db()`update meta_objects set daily_budget_minor = ${PHP(1200)} where meta_id = ${SCALE}`;
    }
  });

  it("planner and learning give the same verdict for PHP 4,000 and 12 purchases", async () => {
    // the same change as the acceptance case, but Dec 9 brings 4 purchases: after Dec 7-9 is PHP 4,000 for 12 (before Dec 3-5: PHP 3,000 for 10).
    // +PHP 1,000 for +2 purchases: PHP 500.00 per extra purchase, above the PHP 400.00 limit, yet it still earns contribution
    await reviewPurchases([4, 4, 4]);
    try {
      // learning reviews the increase record first, then labels the decision from it
      const d = await increase("cycle:agree", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
      await setNow(at(D, "23:00"));
      await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
      const row = await decisionRow(d.id);
      expect(row.outcome).toMatchObject({ before: { purchases: 10 }, after: { spend: "PHP 4,000.00", purchases: 12 }, verdict: "hold", incremental_cpp: "PHP 500.00" });
      expect(row.outcome_label).toBe("contradicted");

      // the planner, on the same record: the same hold, with the same stored verdict
      const planner = allowedMoves(await sys((tx) => movesInputFor(tx, brand, acct, at(D, "23:00"))));
      const hold = planner.holds.find((h) => h.subject === "Masterclass winner");
      expect(hold?.reason).toMatch(/marginal cost per purchase PHP 500\.00 against a PHP 400\.00 limit/);
      expect(hold).toMatchObject({ category: "economics", metrics: { verdict: "hold", increaseRecordId: d.recordId } });
      expect(planner.moves.filter((m) => m.metaId === SCALE && m.kind === "budget_increase")).toEqual([]);
    } finally {
      await reviewPurchases([4, 4, 3]);
    }
  });

  it.each([[15, "increase_allowed", "supported", "passed"], [12, "hold", "contradicted", "held"], [11, "hold", "contradicted", "held"], [10, "no_further_increase", "contradicted", "held"]] as const)(
    "after PHP 4,000 and %i purchases, planner, learning and the morning summary all say %s", async (purchases, verdict, label, status) => {
      const third = Math.floor(purchases / 3);
      await reviewPurchases([third + (purchases % 3 > 0 ? 1 : 0), third + (purchases % 3 > 1 ? 1 : 0), third]);
      try {
        const d = await increase(`cycle:each:${purchases}`, at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
        await setNow(at(D, "23:05"));
        await runDailyLearning(brand, at(D, "23:05"), { caller: "test" });
        expect((await decisionRow(d.id)).outcome).toMatchObject({ verdict, assessment_version: 1 });
        expect((await decisionRow(d.id)).outcome_label).toBe(label);
        const e = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-13", "12:00")));
        const seen = [...e.allowedMoves.map((m) => m.metrics), ...e.holds.map((h) => h.metrics ?? {})].find((x) => x.increaseRecordId === d.recordId) as { verdict: string };
        expect(seen.verdict).toBe(verdict);
        const m = await sys((tx) => publishMorningSummary(tx, brand, at("2026-12-13", "08:00")));
        expect(m.increases[0]).toMatchObject({ status, verdict });
        if (purchases <= 10) expect(m.increases[0].marginalCpp).toBeNull();
      } finally {
        await reviewPurchases([4, 4, 3]);
      }
    });

  it("a later plan sees the earlier lesson", async () => {
    await increase("cycle:lesson", at("2026-12-06", "10:00"), at("2026-12-09", "10:00"));
    await setNow(at(D, "23:00"));
    await runDailyLearning(brand, at(D, "23:00"), { caller: "test" });
    const ev = await sys((tx) => decisionEvidence(tx, brand, acct, at("2026-12-13", "12:00")));
    const lesson = ev.priorLessons.find((l) => l.lesson.includes("Raise the winner"));
    expect(lesson).toBeTruthy();
    expect(lesson!.outcome).toBe("contradicted");
    expect(lesson!.lesson).toMatch(/extra PHP 1,000\.00/i);
  });
});

describe("the morning summary", () => {
  it("reports a missing plan, yesterday's numbers per account and the data age", async () => {
    const now = at(D, "08:00");
    await setNow(now);
    const s = await sys((tx) => publishMorningSummary(tx, brand, now));
    expect(s.exceptions).toContain("No plan was made yesterday");
    expect(s.date).toBe(D);
    expect(s.coverage).toEqual([expect.objectContaining({ accountId: acct, synced: true, dataAgeMinutes: 30 })]);
    expect(s.yesterday).toEqual([expect.objectContaining({
      accountId: acct, date: "2026-12-11", spend: "PHP 1,500.00", spendMinor: String(PHP(1500)), purchases: 3, cpp: "PHP 500.00", revenue: "PHP 1,800.00", roas: 1.2, contribution: "PHP 300.00",
    })]);
    expect(s.missedSlots.length).toBeGreaterThan(0);
    expect(s.exceptions.some((e) => /^Missed /.test(e))).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/profit/i);
    expect(() => JSON.stringify(s)).not.toThrow();

    const [row] = await db()<{ kind: string; body: Record<string, unknown> }[]>`select kind, body from cycle_summaries where brand_id = ${brand} and cycle_date = ${D}`;
    expect(row.kind).toBe("morning");
    expect(row.body.exceptions).toContain("No plan was made yesterday");
    const [n] = await outboxFor(`morning:${D}`);
    expect(n).toMatchObject({ collection: "daily_summary", status: "pending" });

    // publishing again replaces the same summary and the same Notion entry
    await sys((tx) => publishMorningSummary(tx, brand, now));
    expect(await outboxFor(`morning:${D}`)).toHaveLength(1);
    const [{ n: count }] = await db()<{ n: number }[]>`select count(*)::int as n from cycle_summaries where brand_id = ${brand} and kind = 'morning'`;
    expect(count).toBe(1);
  });

  it("lists last night's receipts and does not call the plan missing when there was one", async () => {
    const [plan] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, currency, published_at)
      values (${brand}, ${acct}, '2026-12-11', 1, 'done', 'Raise the winner', 'PHP', ${at("2026-12-11", "20:00")}) returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, adset_meta_id, exec_status, reason, receipt)
      values (${plan.id}, ${brand}, ${acct}, 'budget_increase', ${SCALE}, ${SCALE}, 'executed', 'Raise the winner', ${db().json({ outcome: "executed", proposal_id: "p1" })}),
             (${plan.id}, ${brand}, ${acct}, 'pause', 'as_other', 'as_other', 'skipped', 'Pause the loser', null)`;
    const now = at(D, "08:00");
    const s = await sys((tx) => publishMorningSummary(tx, brand, now));
    expect(s.exceptions).not.toContain("No plan was made yesterday");
    expect(s.receipts).toEqual([
      expect.objectContaining({ planId: plan.id, account: acct, result: "Ran", actions: expect.arrayContaining([
        expect.objectContaining({ kind: "budget increase", status: "Ran" }), expect.objectContaining({ kind: "pause", status: "Skipped" }),
      ]) }),
    ]);
  });
  it("never says nothing was sent when a change is unconfirmed, and an expired plan that ran some says how many (R30)", async () => {
    const [done] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, currency, published_at)
      values (${brand}, ${acct}, '2026-12-11', 1, 'done', 'Pause the loser', 'PHP', ${at("2026-12-11", "20:00")}) returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, adset_meta_id, exec_status, reason, skip_reason)
      values (${done.id}, ${brand}, ${acct}, 'pause', 'as_one', 'as_one', 'ambiguous', 'Pause the loser', 'Outcome unknown: timeout'),
             (${done.id}, ${brand}, ${acct}, 'pause', 'as_two', 'as_two', 'skipped', 'Pause another', 'You disapproved this')`;
    const [exp] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, currency, published_at)
      values (${brand}, 'act_second', '2026-12-11', 1, 'expired', 'Two pauses', 'PHP', ${at("2026-12-11", "20:00")}) returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, adset_meta_id, exec_status, reason, skip_reason)
      values (${exp.id}, ${brand}, 'act_second', 'pause', 'as_three', 'as_three', 'executed', 'Pause', null),
             (${exp.id}, ${brand}, 'act_second', 'pause', 'as_four', 'as_four', 'expired', 'Pause', 'Not run by the cutoff')`;
    const s = await sys((tx) => publishMorningSummary(tx, brand, at(D, "08:00")));
    expect(s.receipts.find((r) => r.planId === done.id)!.result).toBe("Finished, not confirmed");
    expect(JSON.stringify(s)).not.toMatch(/nothing (was )?sent/i);
    expect(s.exceptions).toContain("Last night's plan for act_second: 1 ran, 1 expired without running");
    expect(s.exceptions).not.toContain("Last night's plan for act_second expired without running");
  });

  it("an expired increase shows no verdict figures, only its reason", async () => {
    // the wording reviewIncreases stores: the unconfirmed days, never the figures of an assessment made on them
    const reason = "The review horizon ended before these days were confirmed: 2026-12-06.";
    const a = { version: 1, verdict: "increase_allowed" as const, failed: [], extraSpendMinor: PHP(1000), extraPurchases: 5, marginalCpp: { spendMinor: PHP(1000), purchases: 5 },
      marginalCppDisplayMinor: PHP(200), pooledCppDisplayMinor: PHP(267), extraContributionMinor: PHP(2000), explanation: reason };
    await seed.increase({ adset: SCALE, previous: PHP(1000), next: PHP(1200), effectiveAt: at("2026-12-04", "10:00"), status: "expired", baseline: { from: "2026-12-01", to: "2026-12-03", spend: PHP(3000), purchases: 10 }, assessment: a });
    const s = await sys((tx) => publishMorningSummary(tx, brand, at(D, "08:00")));
    expect(s.increases).toEqual([expect.objectContaining({ adsetMetaId: SCALE, name: "Masterclass winner", status: "expired", verdict: null, marginalCpp: null, extraContribution: null, reason })]);
    expect(s.increases[0].text).toContain(reason);
    expect(s.text).toContain(reason);
    // nothing from the unconfirmed assessment (PHP 200 marginal, PHP 2,000 contribution) reaches the owner
    expect(s.increases[0].reason).not.toMatch(/PHP \d/);
    expect(JSON.stringify(s.increases)).not.toMatch(/PHP 200\.00|PHP 2,000\.00/);
  });

  it("calls a finished plan that sent nothing \"Finished, nothing sent\", not \"Ran\" (R30)", async () => {
    const [plan] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, summary, currency, published_at)
      values (${brand}, ${acct}, '2026-12-11', 1, 'done', 'Pause the loser', 'PHP', ${at("2026-12-11", "20:00")}) returning id`;
    await db()`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, meta_id, adset_meta_id, exec_status, reason, skip_reason)
      values (${plan.id}, ${brand}, ${acct}, 'pause', 'as_other', 'as_other', 'skipped', 'Pause the loser', 'You disapproved this')`;
    const s = await sys((tx) => publishMorningSummary(tx, brand, at(D, "08:00")));
    expect(s.receipts).toEqual([expect.objectContaining({ planId: plan.id, result: "Finished, nothing sent" })]);
  });
});
