import { describe, expect, it } from "vitest";
import { GraphAdapter, LIVE_ADAPTER_FORBIDDEN } from "@/meta/graph-adapter";

describe("offline guard", () => {
  // Every fetch here carries an already-aborted signal: if the guard ever regressed, fetch would reject with an AbortError before
  // opening a socket (and the assertion on the guard's own message would fail), so no request can leave the machine.
  const offline = () => ({ signal: AbortSignal.abort() });

  it("blocks outbound Meta traffic", async () => {
    for (const u of ["https://graph.facebook.com/v24.0/me", "https://www.facebook.com/x", "https://scontent.fbcdn.net/a.jpg", "https://graph.instagram.com/me"])
      await expect(fetch(u, offline())).rejects.toThrow("Outbound Meta traffic is blocked in tests");
  });

  it("refuses to construct a live adapter, even with a token present", () => {
    expect(() => new GraphAdapter("EAAB-looks-real")).toThrow(LIVE_ADAPTER_FORBIDDEN);
    expect(() => new GraphAdapter("TOKEN", undefined, async () => new Response("{}"))).not.toThrow(); // tests/06 injects its own fetch
  });
});
