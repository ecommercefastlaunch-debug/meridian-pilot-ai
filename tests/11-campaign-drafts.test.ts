import { describe, expect, it } from "vitest";
import { mergeDraft, resolveDraft, suggestName, type DraftAccount, type DraftOffer, type DraftVariant } from "@/domain/drafts";

const offer = (o: Partial<DraftOffer> = {}): DraftOffer => ({
  id: "o1", name: "Masterclass", approved_urls: ["https://example.test/a"], default_page_meta_id: "page_1",
  conversion_event: "CompleteRegistration", markets: ["PH"], special_ad_category: "NONE", ...o,
});
const acct = (a: Partial<DraftAccount> = {}): DraftAccount => ({ metaId: "act_1", name: "PH", currency: "PHP", timezone: "Asia/Manila", connection: "active", ...a });
const v = (id: string, offer_id: string | null = "o1"): DraftVariant => ({ id, label: `hook ${id}`, video_id: `vid_${id}`, offer_id });
const ctx = (c: Partial<Parameters<typeof resolveDraft>[1]> = {}) => ({
  offers: [offer()], accounts: [acct()], variants: [v("x1"), v("x2")], allocationMinor: null, leadForm: false, today: "2026-12-11", ...c,
});

describe("campaign drafts never guess", () => {
  it("a complete draft resolves with no errors and the account's currency", () => {
    const r = resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx());
    expect(r.errors).toEqual({});
    expect(r.budgetMinor).toBe(50000n);
    expect(r.currency).toBe("PHP");
    expect(r.destination).toBe("https://example.test/a");
  });

  it("refuses to invent a budget when no allocation is set", () => {
    const r = resolveDraft({ variantIds: ["x1"] }, ctx());
    expect(r.errors.dailyBudget).toMatch(/none is assumed/);
    expect(r.budgetMinor).toBeNull();
  });

  it("uses the brand's own test allocation only when the field is blank, and says so", () => {
    const r = resolveDraft({ variantIds: ["x1"] }, ctx({ allocationMinor: 120000n }));
    expect(r.errors.dailyBudget).toBeUndefined();
    expect(r.usesAllocation).toBe(true);
    expect(r.budgetMinor).toBe(120000n);
  });

  it("blocks an offer missing a Page, event, market or landing page instead of filling one in", () => {
    const r = resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx({ offers: [offer({ default_page_meta_id: null, conversion_event: null, markets: [] })] }));
    expect(r.errors.offerId).toMatch(/a Facebook Page/);
    expect(r.errors.offerId).toMatch(/a conversion event/);
    expect(r.errors.offerId).toMatch(/a market/);
    expect(r.errors.offerId).toMatch(/never guessed/);
  });

  it("lead-form brands do not need a website event or landing page", () => {
    const r = resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx({ leadForm: true, offers: [offer({ conversion_event: null, approved_urls: [] })] }));
    expect(r.errors.offerId).toBeUndefined();
  });

  it("an unconfirmed special ad category blocks the launch", () => {
    const r = resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx({ offers: [offer({ special_ad_category: "REVIEW_REQUIRED" })] }));
    expect(r.errors.offerId).toMatch(/special ad category/);
  });

  it("several approved landing pages require an explicit choice", () => {
    const two = offer({ approved_urls: ["https://example.test/a", "https://example.test/b"] });
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx({ offers: [two] })).errors.destinationUrl).toBeTruthy();
    const picked = resolveDraft({ dailyBudget: "500", variantIds: ["x1"], destinationUrl: "https://example.test/b" }, ctx({ offers: [two] }));
    expect(picked.destination).toBe("https://example.test/b");
    const forged = resolveDraft({ dailyBudget: "500", variantIds: ["x1"], destinationUrl: "https://evil.test/" }, ctx({ offers: [two] }));
    expect(forged.destination).toBeNull();
  });

  it("with two accounts the person must choose; a disconnected account is never picked", () => {
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["x1"] }, ctx({ accounts: [acct(), acct({ metaId: "act_2", currency: "USD" })] })).errors.adAccountId).toBeTruthy();
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["x1"], adAccountId: "act_9" }, ctx({ accounts: [acct({ metaId: "act_9", connection: "revoked" })] })).errors.adAccountId).toMatch(/Reconnect/);
  });

  it("creatives must be ready, all of them, and written for this offer", () => {
    expect(resolveDraft({ dailyBudget: "500", variantIds: [] }, ctx()).errors.variantIds).toBeTruthy();
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["x1", "gone"] }, ctx()).errors.variantIds).toMatch(/no longer ready/);
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["y1"] }, ctx({ variants: [v("y1", "other")] })).errors.variantIds).toMatch(/different offer/);
  });

  it("a budget typed before the account is chosen asks for the account, not a new amount", () => {
    const r = resolveDraft({ dailyBudget: "20", variantIds: ["x1"] }, ctx({ accounts: [acct(), acct({ metaId: "act_2", currency: "USD" })] }));
    expect(r.errors.adAccountId).toBeTruthy();
    expect(r.errors.dailyBudget).toMatch(/Choose the ad account first/);
  });

  it("rejects a non-numeric or zero budget and an out-of-range duration", () => {
    expect(resolveDraft({ dailyBudget: "lots", variantIds: ["x1"] }, ctx()).errors.dailyBudget).toBeTruthy();
    expect(resolveDraft({ dailyBudget: "0", variantIds: ["x1"] }, ctx()).errors.dailyBudget).toBeTruthy();
    expect(resolveDraft({ dailyBudget: "500", variantIds: ["x1"], durationDays: "60" }, ctx()).errors.durationDays).toBeTruthy();
  });
});

describe("draft steps keep what other steps hold", () => {
  it("saving one step leaves the other steps' fields alone", () => {
    const prev = { offerId: "o1", dailyBudget: "500", variantIds: ["x1"] };
    expect(mergeDraft(prev, { variantIds: ["x2"] }, ["variantIds"])).toEqual({ offerId: "o1", dailyBudget: "500", variantIds: ["x2"] });
    expect(mergeDraft(prev, { dailyBudget: "" }, ["dailyBudget"]).dailyBudget).toBeUndefined();
  });

  it("an edited name sticks; clearing it goes back to the generated one", () => {
    const edited = mergeDraft({}, { name: "  My test  " }, ["name"]);
    expect(edited).toMatchObject({ name: "My test", nameEdited: true });
    expect(resolveDraft({ ...edited, dailyBudget: "500", variantIds: ["x1"] }, ctx()).name).toBe("My test");
    const cleared = mergeDraft(edited, { name: "" }, ["name"]);
    expect(cleared.nameEdited).toBe(false);
    expect(resolveDraft({ ...cleared, dailyBudget: "500", variantIds: ["x1"] }, ctx()).name).toBe("Masterclass · hook x1 · Dec 11");
  });

  it("the generated name counts creatives", () => {
    expect(suggestName(offer(), [v("a"), v("b")], "2026-12-11")).toBe("Masterclass · 2 creatives · Dec 11");
  });
});
