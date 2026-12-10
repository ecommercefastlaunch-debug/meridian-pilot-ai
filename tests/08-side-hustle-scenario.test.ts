import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { approverApproves, editorDropsThreeHooks, paymentTrackingBreaks, setupSideHustle, timePassesAndAdsDeliver } from "@/demo/side-hustle";
import { TOOLS } from "@/agents/runtime/tools";
import { resetSimClock } from "@/lib/clock";
import type { ItemRow } from "@/domain/schedule";

/**
 * Acceptance: "AI Side Hustle Masterclass" demo brand, 1 Page, 1 PHP account in Asia/Manila.
 * Three hooks arrive through the Drive inbox; two approved test slots exist, so the third waits.
 * Everything runs on the simulated Drive, simulated Claude roles and simulated Meta (no spend).
 */
let ids: DemoIds;
let ctx: Awaited<ReturnType<typeof setupSideHustle>>;
let batchId: string;
let items: ItemRow[];

beforeAll(async () => {
  ids = await freshDemo({ withVideos: false });
  await resetSimClock(db());
  ctx = await setupSideHustle(ids);
  batchId = await editorDropsThreeHooks(ctx.connectionId, ctx.mappingId);
}, 180_000);

describe("AI Side Hustle Masterclass: Drive to scheduled tests", () => {
  it("imports three Drive videos into one batch", async () => {
    const files = await db()<{ status: string }[]>`select status from drive_files where brand_id = ${ids.brands.sidehustle}`;
    expect(files.map((f) => f.status)).toEqual(["imported", "imported", "imported"]);
    const its = await db()<{ id: string }[]>`select id from schedule_items where batch_id = ${batchId}`;
    expect(its).toHaveLength(3);
  });

  it("Claude's four roles ran and are labelled simulated, with persisted handoffs", async () => {
    const runs = await db()<{ role: string; status: string; provider: string; prompt_version: string }[]>`select role, status, provider, prompt_version from agent_runs where batch_id = ${batchId} order by created_at`;
    expect(new Set(runs.map((r) => r.role))).toEqual(new Set(["creative_analyst", "campaign_strategist", "policy_reviewer"]));
    expect(runs.every((r) => r.provider === "fixture" && r.status === "completed" && /@\d{4}-\d{2}-\d{2}/.test(r.prompt_version))).toBe(true);
    const h = await db()<{ n: number }[]>`select count(*)::int as n from agent_handoffs where brand_id = ${ids.brands.sidehustle}`;
    expect(h[0].n).toBeGreaterThan(0);
  });

  it("two tests take the two approved slots; the third waits for capacity", async () => {
    items = await db()<ItemRow[]>`select * from schedule_items where batch_id = ${batchId} order by slot_start nulls last`;
    const placed = items.filter((i) => i.status === "review_pending");
    expect(placed).toHaveLength(2);
    expect(items.filter((i) => i.status === "awaiting_capacity")).toHaveLength(1);
    for (const p of placed) {
      expect(p.timezone).toBe("Asia/Manila");
      expect(p.slot_end!.getTime() - p.slot_start!.getTime()).toBe(72 * 3_600_000);
      // 19:00 Manila = 11:00 UTC; maximum commitment = 1.75 x daily x account days touched
      expect(p.slot_start!.toISOString().slice(11, 16)).toBe("11:00");
      expect(p.max_commitment_minor).toBe(50_000n * 175n / 100n * 4n);
    }
    const [b] = await db()<{ status: string }[]>`select status from schedule_batches where id = ${batchId}`;
    expect(b.status).toBe("awaiting_approval"); // Approval Required mode: nothing is sent yet
  });

  it("after approval the schedule is confirmed in (simulated) Meta with native start and end times", async () => {
    items = await approverApproves(ids, batchId);
    const scheduled = items.filter((i) => i.status === "meta_scheduled");
    expect(scheduled).toHaveLength(2);
    for (const it of scheduled) {
      expect(it.adset_meta_id && it.ad_meta_id && it.campaign_meta_id).toBeTruthy();
      const [o] = await db()<{ start_time: Date; end_time: Date; status: string }[]>`select start_time, end_time, status from meta_objects where meta_id = ${it.adset_meta_id}`;
      expect(o.start_time.getTime()).toBe(it.slot_start!.getTime());
      expect(o.end_time.getTime()).toBe(it.slot_end!.getTime());
    }
    const res = await db()<{ n: number }[]>`select count(*)::int as n from budget_reservations where schedule_item_id = any(${scheduled.map((i) => i.id)})`;
    expect(res[0].n).toBe(2); // one reservation per schedule version, no duplicates
  });

  it("is not called delivering until Insights show impressions", async () => {
    await timePassesAndAdsDeliver(ids, 1); // before the start: still scheduled
    let now = await db()<{ status: string }[]>`select status from schedule_items where batch_id = ${batchId} and adset_meta_id is not null`;
    expect(now.every((i) => i.status === "meta_scheduled")).toBe(true);
    const first = items.filter((i) => i.slot_start).sort((a, b) => a.slot_start!.getTime() - b.slot_start!.getTime())[0];
    const hours = Math.ceil((first.slot_start!.getTime() - Date.now()) / 3_600_000) + 30;
    await timePassesAndAdsDeliver(ids, hours);
    now = await db()<{ status: string }[]>`select status from schedule_items where id = ${first.id}`;
    expect(now[0].status).toBe("delivering");
    const [ev] = await db()<{ first_delivery_at: Date | null; delivery_evidence: { fetched_at?: string; impressions?: number } }[]>`select first_delivery_at, delivery_evidence from schedule_items where id = ${first.id}`;
    expect(ev.first_delivery_at).not.toBeNull();
    expect(ev.delivery_evidence.fetched_at).toBeTruthy();
  });

  it("payment tracking failing keeps observations, blocks increases and alerts the owner", async () => {
    const [first] = await db()<{ adset_meta_id: string; ad_meta_id: string }[]>`select adset_meta_id, ad_meta_id from schedule_items where batch_id = ${batchId} and status = 'delivering' limit 1`;
    const status = await paymentTrackingBreaks(ids, first.ad_meta_id);
    expect(status).toBe("down");
    const alerts = await db()<{ severity: string; title: string }[]>`select severity, title from alerts where brand_id = ${ids.brands.sidehustle} and kind = 'tracking_down' and status = 'open'`;
    expect(alerts[0]?.severity).toBe("critical");
    // observations remain
    const ins = await db()<{ n: number }[]>`select count(*)::int as n from insights_daily where brand_id = ${ids.brands.sidehustle} and level = 'adset' and object_meta_id = ${first.adset_meta_id}`;
    expect(ins[0].n).toBeGreaterThan(0);
    // the Media Buyer's budget increase is refused by the deterministic service
    const r = await sys((tx) => TOOLS.request_budget_change.run({ tx, brandId: ids.brands.sidehustle, runId: "00000000-0000-4000-8000-000000000000" } as never, { adset_meta_id: first.adset_meta_id, new_daily_budget_minor: 80_000, reason: "Scale the winner" }));
    expect(r).toMatchObject({ accepted: false });
    expect(String((r as { reason: string }).reason)).toMatch(/blocked while tracking/);
  });
});
