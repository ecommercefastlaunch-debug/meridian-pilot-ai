import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sys } from "./helpers";
import { at, cycleBrand, cycleSeed, setNow, stampSync } from "./cycle-helpers";
import type { DemoIds } from "@/demo/seed";
import { withBrandScope } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";
import { setAgentProvider } from "@/agents/llm";
import { ask } from "@/autopilot/chat";
import { recordDecision } from "@/autopilot/decisions";
import { decisionEvidence } from "@/cycle/evidence";
import { readDaySheet, writeDaySheet, OBSERVED_LABEL } from "@/cycle/records";
import { NEEDS_ORDERS, VERIFIED_LABEL, estLabel, ownerNumbers, verifiedProfit } from "@/cycle/numbers";
import { CYCLE_TOOLS } from "@/mcp/cycle-tools";
import { HOME_BUTTON, LAST_CHANGE_LABEL, ROOM_LEFT_LABEL, homeBlocks, homeButton, lastChangeText } from "@/ui/home-data";
import { autopilotTop, heldToday, loadCycle, metaPicture } from "@/ui/autopilot-data";
import { HELD_TODAY, HOLD_GROUP, REVIEW_PLAN, countdown, tonightStrip, verdictLine } from "@/ui/cycle/labels";
import { thumbImgAttrs } from "@/ui/thumb-img";

/**
 * Home and Autopilot answer first (D18, D21), proven through their data loaders on synthetic data and a fake clock: the strip
 * reads the day sheet, "Held today" the stored hold records, Home's blocks the owner-numbers reader. Display only: nothing here
 * changes a plan, a decision or Meta.
 */
const PHP = (n: number) => BigInt(Math.round(n * 100));
const D = "2026-12-12";
const A = "demo_ha_a"; // the winner: the masterclass (PHP 600 before ads)
const IG_MEDIA = "demo_ig_a5_media";
const IG_PICTURE = "https://scontent-a5.cdninstagram.com/v/demo-a5.jpg?oe=1";

let brand: string;
let acct: string;
let ids: DemoIds;
let seed: ReturnType<typeof cycleSeed>;

beforeAll(async () => {
  ({ brand, acct, ids } = await cycleBrand());
  await setNow(at("2026-12-10", "09:00"));
  seed = cycleSeed(brand, acct, ids, at("2026-12-10", "07:00"));
  await seed.adset(A, "demo_ha_ca", "Home answer winner", PHP(1200));
  await seed.discoveryTest({ adset: A, campaign: "demo_ha_ca", state: "scaling", daily: PHP(1000), startedAt: at("2026-11-25", "10:00"), key: "ha:winner" });
  await stampSync(brand, acct, at("2026-12-10", "07:00"));
}, 120_000);

beforeEach(async () => {
  await db()`delete from insights_daily where brand_id = ${brand}`;
  await db()`delete from daily_plans where brand_id = ${brand}`;
  await db()`delete from cycle_summaries where brand_id = ${brand}`;
  await db()`delete from cycle_runs where brand_id = ${brand}`;
  await db()`delete from autopilot_decisions where brand_id = ${brand} and starts_with(key, 'cycle')`;
});

/** A published plan for D with three actions (+PHP 600/day in all), review closing at 10 PM. */
async function plan(o: { status?: string; actions?: Array<{ kind: string; impact: bigint; exec?: string; extra?: Record<string, unknown> }> } = {}): Promise<{ planId: string; actionIds: string[] }> {
  const [p] = await db()<{ id: string }[]>`insert into daily_plans (brand_id, ad_account_meta_id, cycle_date, version, status, currency, published_at, review_closes_at, submitted_by, summary)
    values (${brand}, ${acct}, ${D}::date, 1, ${o.status ?? "published"}, 'PHP', ${at(D, "20:00")}, ${at(D, "22:00")}, 'test', 'Tonight') returning id`;
  const actions = o.actions ?? [
    { kind: "budget_increase", impact: PHP(300) }, { kind: "budget_increase", impact: PHP(200) }, { kind: "launch_test", impact: PHP(100) },
  ];
  const actionIds: string[] = [];
  for (const [i, a] of actions.entries()) {
    const x = a.extra ?? {};
    const [r] = await db()<{ id: string }[]>`insert into plan_actions (plan_id, brand_id, ad_account_meta_id, kind, level, meta_id, idempotency_key, spend_impact_minor, exec_status,
        source_type, candidate_key, post_id, proposed)
      values (${p.id}, ${brand}, ${acct}, ${a.kind}, ${a.kind === "launch_test" ? null : "adset"}, ${a.kind === "launch_test" ? null : `demo_ha_t${i}`}, ${`plan:ha:${p.id}:${i}`},
        ${a.impact}, ${a.exec ?? "not_dispatched"}, ${(x.sourceType as string) ?? null}, ${(x.candidateKey as string) ?? null}, ${(x.postId as string) ?? null},
        ${db().json({ dailyBudgetMinor: String(a.impact), name: "Demo creative" } as never)}) returning id`;
    actionIds.push(r.id);
  }
  return { planId: p.id, actionIds };
}

/** A noon hold record as recordNoon stores it (key, category, subject, cleaned reason, amount). */
async function hold(target: string, category: string, subject: string, reason: string, amount: bigint | null) {
  await sys((tx) => recordDecision(tx, {
    brandId: brand, key: `cycle-hold:${acct}:${D}:${target}`, kind: "hold", adAccountId: acct, adsetMetaId: target, rationale: reason, statusReason: reason, status: "held",
    budgetChangeMinor: amount, currency: "PHP", ruleRef: "cycle:noon", source: "loop", createdAt: at(D, "12:00"),
    evidence: { disposition: "held", links: {}, expected: null, target, subject, category, failedChecks: [], figures: { amountMinor: amount?.toString() ?? null, category } },
  }, { notion: false }));
}

describe("the strip at the top of Autopilot", () => {
  it("the strip reads tonight's amount, the veto time and what is held", () => {
    const now = at(D, "20:48");
    expect(tonightStrip({ deltaMinor: PHP(600), actions: 3, vetoUntil: at(D, "22:00"), heldMinor: PHP(450) }, "PHP", now))
      .toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min) · PHP 450/day held");
    expect(tonightStrip({ deltaMinor: PHP(200), actions: 1, vetoUntil: null, heldMinor: 0n }, "PHP", now)).toBe("Tonight: +PHP 200/day in 1 action");
    expect(countdown(at(D, "22:00"), at(D, "21:48"))).toBe("12 min");
    expect(countdown(at(D, "22:00"), at(D, "22:30"))).toBe("0 min");
    expect(REVIEW_PLAN).toBe("Review plan");
  });

  it("the strip's amount, count, deadline and held spend equal the day sheet", async () => {
    await plan();
    await hold(A, "economics", "Home answer winner", "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", PHP(450));
    const now = at(D, "20:48");
    await setNow(now);
    const sheet = await sys((tx) => writeDaySheet(tx, brand, D, now));
    const top = await withBrandScope([brand], (tx) => autopilotTop(tx, brand, now, true));
    const s = sheet.accounts.find((a) => a.accountId === acct)!;
    const line = top.lines.find((l) => l.accountId === acct)!;
    expect(line.tonight).toEqual({ deltaMinor: BigInt(s.tonightDeltaMinor), actions: s.tonightActions, vetoUntil: new Date(s.vetoUntil!), heldMinor: BigInt(s.heldMinor) });
    expect(line.tonight).toEqual({ deltaMinor: PHP(600), actions: 3, vetoUntil: at(D, "22:00"), heldMinor: PHP(450) });
    expect(line.text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min) · PHP 450/day held");
    // the same figures the owner-numbers reader gives Home and the chat
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, { from: "2026-12-09", to: "2026-12-11" }, now));
    expect(n.tonight).toEqual(line.tonight);
    expect(top.source).toBe("Meta, synced Dec 10, 7:00 AM");
    // a member who is not the owner is not shown what is held (held today is the owner's)
    const member = await withBrandScope([brand], (tx) => autopilotTop(tx, brand, now, false));
    expect(member.lines[0].text).toBe("Tonight: +PHP 600/day in 3 actions · you can veto until 10:00 PM (1 h 12 min)");
    // once review has closed the veto part is gone; after the 10 PM run the strip says what ran, from the stored records
    await setNow(at(D, "22:30"));
    expect((await withBrandScope([brand], (tx) => autopilotTop(tx, brand, at(D, "22:01"), true))).lines[0].text).toBe("Tonight: +PHP 600/day in 3 actions · PHP 450/day held");
  });

  it("after the 10 PM run the strip says what ran, from the stored records", async () => {
    const { actionIds } = await plan({ status: "done", actions: [
      { kind: "budget_increase", impact: PHP(300), exec: "executed" }, { kind: "budget_increase", impact: PHP(200), exec: "skipped" },
    ] });
    await db()`update plan_actions set receipt = ${db().json({ at: at(D, "22:02").toISOString() } as never)} where id = ${actionIds[0]}`;
    await db()`insert into cycle_runs (brand_id, routine, slot, caller, status, started_at, finished_at) values (${brand}, 'cutoff', ${at(D, "22:00")}, 'test', 'done', ${at(D, "22:00")}, ${at(D, "22:03")})`;
    for (const [k, status] of [[`cycle:${actionIds[0]}`, "executed"], [`cycle-not:${actionIds[1]}`, "rejected"]] as const) {
      await sys((tx) => recordDecision(tx, { brandId: brand, key: k, kind: "increase", adAccountId: acct, rationale: "Raise", status, currency: "PHP", ruleRef: "cycle:budget_increase", createdAt: at(D, "22:02") }, { notion: false }));
    }
    const now = at(D, "22:10");
    await setNow(now);
    await sys((tx) => writeDaySheet(tx, brand, D, now));
    const top = await withBrandScope([brand], (tx) => autopilotTop(tx, brand, now, true));
    expect(top.lines[0].text).toBe("Ran at 10:02 PM · 1 change ran · 1 did not run");
  });

  it("before noon there is no day sheet and the strip says no plan yet", async () => {
    const top = await withBrandScope([brand], (tx) => autopilotTop(tx, brand, at(D, "09:00"), true));
    expect(top.lines.map((l) => l.text)).toEqual(["Tonight: no plan yet"]);
  });
});

describe("held today", () => {
  it("held today is grouped in plain words", async () => {
    await plan();
    await hold(A, "economics", "Home answer winner", "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", PHP(500));
    await hold("demo_ha_new", "evidence", "Fresh test", "Not enough matured days yet.", null);
    const holds = await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, D));
    expect(holds).toEqual([
      { category: "economics", subject: "Home answer winner", reason: "The extra spend cost PHP 500.00 a purchase, above the PHP 400.00 limit.", amountMinor: PHP(500) },
      { category: "evidence", subject: "Fresh test", reason: "Not enough matured days yet.", amountMinor: null },
    ]);
    expect(HOLD_GROUP).toEqual({ economics: "Does not pass the profit rule", evidence: "Not enough data yet", capacity: "No room", authority: "Not allowed" });
    expect(HELD_TODAY).toBe("Held today");
    // another day's holds and other records are not today's
    expect(await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, "2026-12-11"))).toEqual([]);
  });

  it("a long stored subject or reason is clipped, and stays text", async () => {
    await hold(A, "capacity", `<b>${"x".repeat(300)}</b>`, "y".repeat(900), PHP(100));
    const [h] = await withBrandScope([brand], (tx) => heldToday(tx, brand, acct, D));
    expect(h.subject.length).toBeLessThanOrEqual(120);
    expect(h.reason.length).toBeLessThanOrEqual(300);
  });
});

describe("the action card", () => {
  it("the card's verdict line says it was observed before and after", () => {
    expect(verdictLine("Hold: no further increase")).toBe("Hold: no further increase · Observed before and after");
    expect(verdictLine("Hold")).toBe(`Hold · ${OBSERVED_LABEL}`);
  });

  it("the action card's thumbnail is sent with no referrer", () => {
    expect(thumbImgAttrs("https://scontent.example.test/ig/abc.jpg?oe=1")).toEqual({ src: "https://scontent.example.test/ig/abc.jpg?oe=1", referrerPolicy: "no-referrer", alt: "" });
  });

  it("only an https address on Meta's picture hosts is used", () => {
    expect(metaPicture(IG_PICTURE)).toBe(IG_PICTURE);
    expect(metaPicture("https://scontent.xx.fbcdn.net/v/a.jpg")).toBe("https://scontent.xx.fbcdn.net/v/a.jpg");
    for (const bad of ["http://scontent.cdninstagram.com/a.jpg", "https://evil.example/cdninstagram.com/a.jpg", "https://cdninstagram.com.evil.example/a.jpg", "fixture://thumb/1", "javascript:alert(1)", "", null])
      expect(metaPicture(bad)).toBeNull();
  });

  describe("an Instagram launch", () => {
    afterEach(() => setAgentProvider(null));

    it("an Instagram launch card gets Meta's picture address, and nothing is signed for it", async () => {
      const [src] = await db()<{ id: string }[]>`insert into organic_sources (brand_id, platform, owner_meta_id) values (${brand}, 'instagram', 'demo_ig_a5_owner')
        on conflict (brand_id, platform, owner_meta_id) do update set access = 'ok' returning id`;
      await db()`insert into organic_posts (brand_id, source_row_id, platform, owner_meta_id, source_id, format, caption, thumbnail_url, fingerprint, first_seen_at, last_seen_at)
        values (${brand}, ${src.id}, 'instagram', 'demo_ig_a5_owner', ${IG_MEDIA}, 'image', 'A demo post', ${IG_PICTURE}, 'fp-a5', ${at(D, "06:00")}, ${at(D, "06:00")})
        on conflict (brand_id, platform, owner_meta_id, source_id) do update set thumbnail_url = excluded.thumbnail_url`;
      await plan({ actions: [{ kind: "launch_test", impact: PHP(300), extra: { sourceType: "instagram", candidateKey: `instagram:${IG_MEDIA}:${ids.offers.masterclass}`, postId: IG_MEDIA } }] });
      const now = at(D, "20:30");
      await setNow(now);
      const c = await withBrandScope([brand], (tx) => loadCycle(tx, brand, now));
      const a = c.plans[0].actions[0];
      expect(a.thumb).toEqual({ kind: "meta", src: IG_PICTURE });

      // a picture address on any other host is not used
      await db()`update organic_posts set thumbnail_url = 'https://pictures.example/a5.jpg' where brand_id = ${brand} and source_id = ${IG_MEDIA}`;
      expect((await withBrandScope([brand], (tx) => loadCycle(tx, brand, now))).plans[0].actions[0].thumb).toBeNull();
      await db()`update organic_posts set thumbnail_url = ${IG_PICTURE} where brand_id = ${brand} and source_id = ${IG_MEDIA}`;

      // the address goes nowhere else: not the connector's reply, the planner's evidence or the chat's facts
      const status = await CYCLE_TOOLS.cycle_status.run({ brandId: brand, brand: "Demo", now } as never, {});
      const evidence = await sys((tx) => decisionEvidence(tx, brand, acct, at(D, "12:30")));
      process.env.CHAT_PROVIDER = "api";
      resetEnvCache();
      let facts = "";
      setAgentProvider({ name: "anthropic", run: async <T,>(req: { facts?: unknown; untrusted?: unknown }) => { facts = JSON.stringify(req); return { reply: "ok", question: null, actions: [] } as T; } });
      await ask(brand, { id: ids.users.owner, role: "owner" }, { threadId: null, clientId: "ha-client-0001-xxxxxxxx", text: "What is in tonight's plan?", selection: null });
      expect(facts.length).toBeGreaterThan(0);
      for (const out of [JSON.stringify(status, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), JSON.stringify(evidence, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), facts]) {
        expect(out).not.toContain(IG_PICTURE);
        expect(out).not.toMatch(/cdninstagram|fbcdn/);
      }
    });
  });
});

describe("Home", () => {
  it("the Home button follows the day", () => {
    expect(homeButton(null, at(D, "13:00")).label).toBe("See today's plan");
    expect(homeButton({ status: "published", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: null }, at(D, "20:05")).label).toBe("Review today's plan");
    expect(homeButton({ status: "done", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: at(D, "22:03") }, at(D, "22:10")).label).toBe("See what ran");
    // a plan made at noon and not yet published: see it
    expect(homeButton({ status: "draft", reviewClosesAt: null, cutoffFinishedAt: null }, at(D, "15:00"), brand)).toEqual({ label: HOME_BUTTON.see, href: `/b/${brand}/autopilot#plan` });
    // review closed, the run not finished yet
    expect(homeButton({ status: "executing", reviewClosesAt: at(D, "22:00"), cutoffFinishedAt: null }, at(D, "22:01")).label).toBe(HOME_BUTTON.see);
  });

  it("Home blocks use the owner numbers and show estimate and verified profit apart", async () => {
    for (const [d, s, p] of [["2026-12-07", 1334, 4], ["2026-12-08", 1333, 4], ["2026-12-09", 1333, 4]] as const) await seed.insight(A, d, PHP(s), p);
    const now = at("2026-12-10", "09:00");
    await setNow(now);
    const { blocks, verified } = await sys((tx) => homeBlocks(tx, brand, [acct], now));
    expect(blocks[0].numbers.est).toEqual({ kind: "estimate", minor: PHP(3200), basis: "verified" });
    expect(verified).toEqual([expect.objectContaining({ currency: "PHP", needs: "Needs your order records", covered: null, label: VERIFIED_LABEL })]);
    expect(NEEDS_ORDERS).toBe("Needs your order records");
    // Home's verified line is the reader's own for the same window (the same covered dates on every surface)
    expect(verified).toEqual(await sys((tx) => verifiedProfit(tx, brand, blocks[0].numbers.window, now)));
    // the estimate is for the whole selected window and says so
    expect(blocks[0].numbers.window).toEqual({ from: "2026-12-03", to: "2026-12-09" });
    expect(estLabel(blocks[0].numbers.window)).toBe("Est. profit after ads, Dec 3 to Dec 9");
    // every cell is the reader's own figure for the same window
    const n = await sys((tx) => ownerNumbers(tx, brand, acct, blocks[0].numbers.window, now));
    expect(blocks[0].numbers).toEqual(n);
    expect(blocks[0]).toMatchObject({ accountName: expect.any(String), button: { label: HOME_BUTTON.see, href: `/b/${brand}/autopilot#plan` } });
    expect(blocks[0].accountName).not.toBe(acct);
    expect(n).toMatchObject({ spendMinor: PHP(4000), purchases: 12, cppMinor: 33333n, roas: 1.8 });
    // the brand's role sees the same; another brand's scope sees nothing of it
    const scoped = await withBrandScope([brand], (tx) => homeBlocks(tx, brand, [acct], now));
    expect(scoped.blocks[0].numbers).toEqual(n);
    await expect(withBrandScope([ids.brands.shop], (tx) => homeBlocks(tx, brand, [acct], now))).rejects.toThrow();
  });

  it("an explicit window is used as given, and the button follows today's plan", async () => {
    await seed.insight(A, "2026-12-11", PHP(500), 1);
    await plan();
    const now = at(D, "20:05");
    await setNow(now);
    const { blocks } = await sys((tx) => homeBlocks(tx, brand, [acct], now, { from: "2026-12-11", to: "2026-12-11" }));
    expect(blocks[0].numbers).toMatchObject({ window: { from: "2026-12-11", to: "2026-12-11" }, spendMinor: PHP(500), purchases: 1 });
    expect(blocks[0].button.label).toBe(HOME_BUTTON.review);
  });

  it("labels say the last change and the room left in plain words", () => {
    expect([LAST_CHANGE_LABEL, ROOM_LEFT_LABEL]).toEqual(["Last change", "Room left today"]);
    expect(lastChangeText({ at: at("2026-12-06", "22:05"), by: "Ads Pilot", text: "PHP 1,200/day" })).toBe("PHP 1,200/day by Ads Pilot, Dec 6");
    expect(lastChangeText({ at: at("2026-12-08", "15:00"), by: "You", text: "Paused" })).toBe("Paused by you, Dec 8");
    expect(lastChangeText(null)).toBe("No change yet");
  });
});
