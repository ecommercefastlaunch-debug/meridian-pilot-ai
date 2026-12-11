import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { queueNotion } from "@/autopilot/notion-outbox";
import { linkNotion, NotionHttpError, parseNotionPageId, syncNotion, type NotionApi } from "@/autopilot/notion-sync";
import { recordDecision } from "@/autopilot/decisions";
import { saveEconomics } from "@/autopilot/economics";

/** The Notion Brain copy. A recording fake stands in for Notion; nothing leaves this machine. */
class FakeNotion implements NotionApi {
  dbs: Array<{ parent: string; title: string }> = [];
  pages = new Map<string, { db: string; props: Record<string, unknown> }>();
  calls: string[] = [];
  failNext: NotionHttpError | null = null;
  private n = 0;
  private take() { const f = this.failNext; this.failNext = null; if (f) throw f; }
  async createDatabase(parent: string, title: string) { this.take(); this.calls.push(`db:${title}`); this.dbs.push({ parent, title }); return { id: `db-${++this.n}` }; }
  async createPage(dbId: string, props: Record<string, unknown>) { this.take(); this.calls.push("create"); const id = `page-${++this.n}`; this.pages.set(id, { db: dbId, props }); return { id }; }
  async updatePage(id: string, props: Record<string, unknown>) {
    this.take(); this.calls.push(`update:${id}`);
    if (!this.pages.has(id)) throw new NotionHttpError("Notion 404 object_not_found", 404, null);
    this.pages.set(id, { ...this.pages.get(id)!, props }); return { id };
  }
}
const titleOf = (p: { props: Record<string, unknown> }) => ((p.props.Name as { title: Array<{ text: { content: string } }> }).title[0].text.content);

let ids: DemoIds;
let brand: string;

beforeAll(async () => {
  ids = await freshDemo();
  brand = ids.brands.masterclass;
});

describe("Notion Brain", () => {
  it("reads a page id from a Notion link", () => {
    expect(parseNotionPageId("https://www.notion.so/rd/Ads-Pilot-Brain-0123456789abcdef0123456789abcdef?pvs=4")).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(parseNotionPageId("01234567-89ab-cdef-0123-456789abcdef")).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(parseNotionPageId("https://example.com/nothing")).toBeNull();
  });

  it("does nothing until a page is linked, and says so when the worker has no token", async () => {
    expect((await syncNotion(brand, new FakeNotion())).status).toBe("no_link");
    await sys((tx) => linkNotion(tx, brand, "0123456789abcdef0123456789abcdef", `user:${ids.users.owner}`));
    const r = await syncNotion(brand); // no fake and no NOTION_TOKEN in tests
    expect(r.status).toBe("not_configured");
    const [l] = await db()<{ status: string; last_error: string }[]>`select status, last_error from notion_links where brand_id = ${brand}`;
    expect(l.status).toBe("error");
    expect(l.last_error).toMatch(/NOTION_TOKEN is not set/);
  });

  it("creates the four databases once and copies each entry to one page; a replay updates that page", async () => {
    const fake = new FakeNotion();
    await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: 60000n, costsKnown: true, desiredContributionMinor: 20000n, source: "test" }, `user:${ids.users.owner}`));
    const d = await sys((tx) => recordDecision(tx, { brandId: brand, key: "notion-test-1", kind: "hold", rationale: "Extra PHP 1,000 brought 1 purchase", ruleRef: "test", source: "loop", status: "executed" }));
    await sys((tx) => queueNotion(tx, brand, "daily_summary", "summary:2026-12-11", { title: "Ads Pilot: 2026-12-11", date: "2026-12-11", status: "running", tests_running: 3, scaling: 1, tests_decided_today: 1, decisions_today: 2, testing_committed: "PHP 900.00", testing_budget: "PHP 1,000.00", scaling_committed: "PHP 360.00", scaling_budget: "PHP 3,500.00", reserve: "PHP 500.00" }));
    const r = await syncNotion(brand, fake);
    expect(r).toMatchObject({ status: "synced", written: 3, failed: 0 });
    expect(fake.dbs.map((x) => x.title).sort()).toEqual(["Ads Pilot: Daily summary", "Ads Pilot: Decisions", "Ads Pilot: Offer economics", "Ads Pilot: Research"]);
    expect(fake.dbs.every((x) => x.parent === "01234567-89ab-cdef-0123-456789abcdef")).toBe(true);
    expect(fake.pages.size).toBe(3);

    // the same decision gets its outcome: the same Notion page is updated, no new page, no new database
    const { recordOutcome } = await import("@/autopilot/decisions");
    await sys((tx) => recordOutcome(tx, brand, d.id, { incremental_cpp: "PHP 1,000.00" }, "contradicted"));
    const r2 = await syncNotion(brand, fake);
    expect(r2.written).toBe(1);
    expect(fake.dbs).toHaveLength(4);
    expect(fake.pages.size).toBe(3);
    expect(fake.calls.at(-1)).toMatch(/^update:/);
    const [link] = await db()<{ status: string }[]>`select status from notion_links where brand_id = ${brand}`;
    expect(link.status).toBe("connected");
  });

  it("a page deleted in Notion is written again; a rate limit stops the pass and retries later", async () => {
    const fake = new FakeNotion();
    // fresh fake knows none of the stored page ids: updates 404, so entries are re-created
    await sys((tx) => queueNotion(tx, brand, "daily_summary", "summary:2026-12-11", { title: "Ads Pilot: 2026-12-11 (again)", date: "2026-12-11", status: "running" }));
    const [{ databases }] = await db()<{ databases: Record<string, string> }[]>`select databases from notion_links where brand_id = ${brand}`;
    for (const [, id] of Object.entries(databases)) expect(id).toMatch(/^db-/);
    const r = await syncNotion(brand, fake);
    expect(r.written).toBe(1);
    expect([...fake.pages.values()].map(titleOf)).toContain("Ads Pilot: 2026-12-11 (again)");

    await sys((tx) => queueNotion(tx, brand, "daily_summary", "summary:2026-12-12", { title: "Ads Pilot: 2026-12-12", date: "2026-12-12", status: "running" }));
    fake.failNext = new NotionHttpError("Notion 429 rate_limited", 429, 30);
    const r2 = await syncNotion(brand, fake);
    expect(r2.failed).toBe(1);
    const [row] = await db()<{ status: string; attempts: number; wait: number }[]>`select status, attempts, extract(epoch from next_attempt_at - now())::int as wait from notion_outbox where brand_id = ${brand} and stable_key = 'summary:2026-12-12'`;
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row.wait).toBeGreaterThan(20);
  });

  it("linking a different page starts fresh databases there and copies everything again", async () => {
    await sys((tx) => linkNotion(tx, brand, "https://www.notion.so/fedcba9876543210fedcba9876543210", `user:${ids.users.owner}`));
    const [l] = await db()<{ databases: Record<string, string>; status: string }[]>`select databases, status from notion_links where brand_id = ${brand}`;
    expect(l.databases).toEqual({});
    const [{ pending }] = await db()<{ pending: number }[]>`select count(*) filter (where status = 'pending' and notion_page_id is null)::int as pending from notion_outbox where brand_id = ${brand}`;
    expect(pending).toBeGreaterThanOrEqual(4);
  });

  it("the outbox holds aggregates only: no email addresses or phone numbers", async () => {
    const rows = await db()<{ payload: unknown }[]>`select payload from notion_outbox where brand_id = ${brand}`;
    const all = JSON.stringify(rows);
    expect(all).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(all).not.toMatch(/\+?63\d{9,10}|09\d{9}/);
  });
});
