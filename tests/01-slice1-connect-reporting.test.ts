import { describe, expect, it, beforeAll } from "vitest";
import { db, freshDemo } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { brandMetrics } from "@/domain/measurement";

let ids: DemoIds;
beforeAll(async () => {
  ids = await freshDemo();
});

describe("slice 1: read-only connect, discovery, mapping and reporting", () => {
  it("discovers every demo asset through paginated jobs", async () => {
    const assets = await db()<{ kind: string; n: bigint }[]>`select kind, count(*)::bigint as n from meta_assets group by kind order by kind`;
    const byKind = Object.fromEntries(assets.map((a) => [a.kind, Number(a.n)]));
    expect(byKind.ad_account).toBe(4); // incl. the AI Side Hustle demo account
    expect(byKind.page).toBe(4);
    expect(byKind.ig_account).toBe(1);
    expect(byKind.dataset).toBeGreaterThanOrEqual(1);
    const client = await db()<{ relationship: string }[]>`select relationship from meta_assets where meta_id = 'act_demo_client'`;
    expect(client[0].relationship).toBe("client");
  });

  it("verifies brand mappings before use", async () => {
    const g = await db()<{ meta_id: string; verification_status: string }[]>`select meta_id, verification_status from asset_grants where kind = 'ad_account' order by meta_id`;
    expect(g.every((x) => x.verification_status === "verified")).toBe(true);
  });

  it("imports existing campaigns as monitor-only", async () => {
    const legacy = await db()<{ management: string; level: string }[]>`select management, level from meta_objects where name like '%Legacy%' or meta_id like 'demo_campaign_legacy%'`;
    expect(legacy.length).toBeGreaterThan(0);
    expect(legacy.every((o) => o.management === "monitor_only")).toBe(true);
  });

  it("stores daily insights in account currency and reads snapshots without calling Meta", async () => {
    const m = await brandMetrics(db(), ids.brands.masterclass, "2000-01-01", "2100-01-01");
    // failed about 1 run in 25 until the demo's legacy campaign was written atomically (test 14); on failure, show the sync jobs' state
    const why = async () => JSON.stringify(await db()`select kind, status, error_class, left(last_error, 200) as err from jobs where kind like 'sync%' or kind in ('verify_grant','discover_assets')`);
    if ([...m.byCurrency.keys()].join() !== "PHP" || !(m.byCurrency.get("PHP")!.spendMinor > 0n)) throw new Error(`No PHP spend for masterclass. Jobs: ${await why()}`);
    expect([...m.byCurrency.keys()]).toEqual(["PHP"]);
    expect(m.byCurrency.get("PHP")!.spendMinor).toBeGreaterThan(0n);
  });

  it("processes uploaded videos and drafts screened copy from approved claims only", async () => {
    const videos = await db()<{ status: string; duration_ms: number; thumbnail_key: string | null; opening_line: string | null; content_hash: string }[]>`select status, duration_ms, thumbnail_key, opening_line, content_hash from videos where brand_id = ${ids.brands.masterclass}`;
    expect(videos).toHaveLength(2);
    for (const v of videos) {
      expect(v.status).toBe("ready");
      expect(v.duration_ms).toBeGreaterThan(5000);
      expect(v.thumbnail_key).toMatch(/^brands\//);
      expect(v.opening_line).toBeTruthy();
    }
    const variants = await db()<{ internal_screening: string; claim_ids: string[] }[]>`select internal_screening, claim_ids from variants where brand_id = ${ids.brands.masterclass}`;
    expect(variants).toHaveLength(2);
    expect(variants.every((v) => v.claim_ids.every((c) => ["c_live", "c_replay"].includes(c)))).toBe(true);
  });
});
