import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { formatMoney } from "@/lib/money";
import { UserError } from "@/lib/errors";
import { loadPromotedMediaBuyerSkill } from "./skill";
import { audienceTests, perUnit, RESULT_LABEL } from "./monitor";

/**
 * Learning records: what an audience test showed, versioned per brand (1, 2, 3…). Only aggregated
 * ad set numbers are kept as evidence; nothing about individual people. A record never changes:
 * a later test adds a new version.
 */
export async function recordLearning(tx: Db, brandId: string, batchId: string, userId: string, accountIds: string[]): Promise<{ version: number; finding: string }> {
  const [b] = await tx<{ status: string; start_at: Date | null; end_at: Date | null; tz: string | null }[]>`
    select b.status, t.start_at, t.end_at, t.timezone as tz from schedule_batches b left join launch_templates t on t.id = b.template_id where b.id = ${batchId} and b.brand_id = ${brandId} and b.purpose = 'audience_test'`;
  if (!b?.start_at || !b.end_at) throw new UserError("Only a scheduled audience test can be saved as a learning");
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: b.tz ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  const [g] = (await audienceTests(tx, brandId, { accountIds, since: day(b.start_at), until: day(b.end_at), attribution: "account_default" })).filter((x) => x.batchId === batchId);
  if (!g || g.prospecting.every((r) => r.spend === 0n)) throw new UserError("This test has no delivery yet, so there is nothing to learn from");
  const one = RESULT_LABEL[g.event]?.one ?? "result";
  const lead = g.prospecting.find((r) => r.decision.label.startsWith("Lowest"));
  const cost = (r: (typeof g.prospecting)[number]) => { const c = perUnit(r.spend, r.purchases); return c === null ? `no ${one}s` : `${formatMoney(c, r.currency)} per ${one}`; };
  const parts = g.prospecting.map((r) => `${r.name}: ${cost(r)} (${formatMoney(r.spend, r.currency)} spent, ${r.days} days)`);
  const finding = (lead
    ? `${lead.name} had the clearly lowest cost per ${one} for post ${g.postId}.`
    : `No audience was clearly better for post ${g.postId}.`) + ` ${parts.join("; ")}. Observational: ad sets shared the auction and audiences can overlap.`;
  const evidence = {
    post_id: g.postId, event: g.event, window: { since: day(b.start_at), until: day(b.end_at) }, attribution: "account_default", plan_source: g.planSource,
    audiences: g.prospecting.map((r) => ({ name: r.name, strategy: r.strategy, adset_id: r.adsetId, currency: r.currency, spend_minor: String(r.spend), impressions: String(r.impressions), link_clicks: String(r.linkClicks), results: String(r.purchases), days: r.days, decision: r.decision.label })),
  };
  const [{ v }] = await tx<{ v: number }[]>`select coalesce(max(version), 0) + 1 as v from media_learnings where brand_id = ${brandId}`;
  await tx`insert into media_learnings (brand_id, version, batch_id, finding, evidence, skill_version, created_by) values (${brandId}, ${v}, ${batchId}, ${finding}, ${tx.json(evidence as never)}, ${(await loadPromotedMediaBuyerSkill(tx)).version}, ${`user:${userId}`})`;
  await audit(tx, { brandId, actor: `user:${userId}`, action: "audience.learning_saved", target: batchId, detail: { version: v } });
  return { version: v, finding };
}

/** The brand's latest learnings, as evidence for the next plan (aggregates only). */
export async function recentLearnings(tx: Db, brandId: string, limit = 5) {
  return tx<{ version: number; finding: string; skill_version: string; created_at: Date }[]>`select version, finding, skill_version, created_at from media_learnings where brand_id = ${brandId} order by version desc limit ${limit}`;
}
