import { describe, expect, it } from "vitest";
import { GraphAdapter, LIVE_ADAPTER_FORBIDDEN } from "@/meta/graph-adapter";

describe("offline guard", () => {
  it("blocks outbound Meta traffic", async () => {
    for (const u of ["https://graph.facebook.com/v24.0/me", "https://www.facebook.com/x", "https://scontent.fbcdn.net/a.jpg", "https://graph.instagram.com/me"])
      await expect(fetch(u)).rejects.toThrow("Outbound Meta traffic is blocked in tests");
  });

  it("refuses to construct a live adapter, even with a token present", () => {
    expect(() => new GraphAdapter("EAAB-looks-real")).toThrow(LIVE_ADAPTER_FORBIDDEN);
    expect(() => new GraphAdapter("TOKEN", undefined, async () => new Response("{}"))).not.toThrow(); // tests/06 injects its own fetch
  });
});
