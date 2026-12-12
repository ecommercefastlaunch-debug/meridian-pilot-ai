import { beforeAll, describe, expect, it } from "vitest";
import { db, freshDemo, sys } from "./helpers";
import type { DemoIds } from "@/demo/seed";
import { manilaAt, manilaDate, reviewClose, slotFor } from "@/cycle/clock";
import { beginRun, finishRun, missedSlots } from "@/cycle/runs";

const at = (d: string, t: string) => manilaAt(d, t);
let brand: string;
beforeAll(async () => {
  const ids: DemoIds = await freshDemo();
  brand = ids.brands.masterclass;
});

describe("slotFor", () => {
  it("maps times to slots", () => {
    expect(slotFor("refresh", at("2026-12-12", "07:59"))).toMatchObject({ slot: at("2026-12-12", "06:00") });
    expect(slotFor("refresh", at("2026-12-12", "00:00"))).toMatchObject({ slot: at("2026-12-12", "00:00") });
    expect(slotFor("plan", at("2026-12-12", "11:59"))).toEqual({ refused: "The noon plan opens at 12:00 PM Manila time." });
    expect(slotFor("plan", at("2026-12-12", "12:00"))).toMatchObject({ slot: at("2026-12-12", "12:00") });
    expect(slotFor("plan", at("2026-12-12", "20:00"))).toEqual({ refused: "The noon plan window closed at 8:00 PM Manila time." });
    expect(slotFor("morning_summary", at("2026-12-12", "12:00"))).toEqual({ refused: "The morning summary window closed at 12:00 PM Manila time." });
    expect(slotFor("cutoff", at("2026-12-12", "21:59"))).toEqual({ refused: "The cutoff opens at 10:00 PM Manila time." });
    expect(slotFor("cutoff", at("2026-12-12", "23:30"))).toMatchObject({ cycleDate: "2026-12-12" });
    expect(slotFor("publish", at("2026-12-12", "23:59"))).toMatchObject({ slot: at("2026-12-12", "20:00") });
    expect(slotFor("learning", at("2026-12-13", "02:00"))).toMatchObject({ slot: at("2026-12-12", "23:00"), cycleDate: "2026-12-12" });
    expect(slotFor("learning", at("2026-12-13", "08:00"))).toEqual({ refused: "The learning pass opens at 11:00 PM Manila time." });
    expect(slotFor("learning", at("2026-12-12", "23:00"))).toMatchObject({ cycleDate: "2026-12-12" });
  });
  it("uses the Manila date, not the UTC date", () => {
    expect(manilaDate(new Date("2026-12-12T17:00:00Z"))).toBe("2026-12-13");
  });
  it("gives a late publication its full two hours", () => {
    expect(reviewClose(at("2026-12-12", "20:00"), "2026-12-12")).toEqual(at("2026-12-12", "22:00"));
    expect(reviewClose(at("2026-12-12", "21:10"), "2026-12-12")).toEqual(at("2026-12-12", "23:10"));
  });
});

describe("run ledger", () => {
  it("a repeated call resumes, and a finished run is returned as is", async () => {
    const slot = at("2026-12-12", "12:00");
    const a = await sys((tx) => beginRun(tx, brand, "plan", slot, "test"));
    expect(a).toMatchObject({ resumed: false, finished: false });
    expect(a.run.status).toBe("running");
    await sys((tx) => finishRun(tx, a.run.id, "partial", { step: 1 }));
    const b = await sys((tx) => beginRun(tx, brand, "plan", slot, "duet"));
    expect(b).toMatchObject({ resumed: true, finished: false });
    expect(b.run.id).toBe(a.run.id);
    expect(b.run.status).toBe("running");
    await sys((tx) => finishRun(tx, a.run.id, "done", { ok: true }));
    const c = await sys((tx) => beginRun(tx, brand, "plan", slot, "duet"));
    expect(c).toMatchObject({ resumed: true, finished: true });
    expect(c.run.status).toBe("done");
    expect(c.run.result).toEqual({ ok: true });
  });
  it("lists missed slots only after the cycle was enabled", async () => {
    expect(await sys((tx) => missedSlots(tx, brand, at("2026-12-13", "13:00")))).toEqual([]);
    await db()`insert into cycle_settings (brand_id, enabled, enabled_at) values (${brand}, true, ${at("2026-12-13", "05:00")})
      on conflict (brand_id) do update set enabled = true, enabled_at = excluded.enabled_at`;
    await sys((tx) => beginRun(tx, brand, "refresh", at("2026-12-13", "06:00"), "test"));
    const missed = await sys((tx) => missedSlots(tx, brand, at("2026-12-13", "13:00")));
    expect(missed).toEqual([{ routine: "morning_summary", slot: at("2026-12-13", "08:00") }]);
  });
});
