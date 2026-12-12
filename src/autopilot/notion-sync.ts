import type { Db } from "@/lib/db";
import { withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import type { NotionCollection } from "./notion-outbox";

/**
 * Copies the Notion outbox into the owner's "Ads Pilot Brain" page. One database per collection is
 * created under the page the owner shared with the integration; each outbox entry becomes one page,
 * found again by its stable key, so a retry or a replayed job updates the entry instead of adding one.
 *
 * Writes only. Aggregates only (the outbox never holds customer-level data). The integration token is
 * read from NOTION_TOKEN on the worker; it is never stored in the database, shown or logged.
 * Notion is a notebook: nothing read from it can change spending (that comes from the approved policy).
 */

const NOTION_VERSION = "2022-06-28";
const BATCH = 25;
const MAX_ATTEMPTS = 8;
/** Bump when a collection gains properties, so databases made earlier are brought up to date. */
const SCHEMA_VERSION = 2;
const upgraded = new Set<string>();
/** Property names databases made before SCHEMA_VERSION 2 already have. An upgrade adds only names outside these; it never changes, renames or removes one. */
const LEGACY_PROPS: Record<string, string[]> = {
  decisions: ["Name", "Key", "Kind", "Status", "Outcome", "Why", "Budget change", "Evidence", "Result", "Next check", "Source", "Created"],
  daily_summary: ["Name", "Key", "Date", "Status", "Tests running", "Scaling", "Tests decided", "Decisions", "Testing", "Scaling budget", "Reserve"],
  offer_economics: ["Name", "Key", "Version", "Price", "Before ads", "Profit wanted", "CPP limit", "ROAS floor", "Basis", "Source", "Effective"],
  research: ["Name", "Key", "Link", "Status", "Watched", "Lesson", "Tactics", "Not done because", "Studied"],
};

export interface NotionApi {
  createDatabase(parentPageId: string, title: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  createPage(databaseId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  updatePage(pageId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  /** Adds the properties a newer schema has to a database made earlier. Optional: a client without it leaves old databases as they were. */
  updateDatabase?(databaseId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
}

export class NotionHttpError extends Error {
  constructor(message: string, public readonly status: number, public readonly retryAfterSec: number | null) {
    super(message);
  }
}

export function notionHttp(token: string, base = "https://api.notion.com/v1"): NotionApi {
  const call = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json().catch(() => ({}))) as { id?: string; message?: string; code?: string };
    if (!r.ok) {
      const ra = Number(r.headers.get("retry-after"));
      // Notion's own message (it never echoes the token); trimmed so nothing long ends up in our tables
      throw new NotionHttpError(`Notion ${r.status} ${j.code ?? ""}: ${(j.message ?? "").slice(0, 200)}`.trim(), r.status, Number.isFinite(ra) && ra > 0 ? ra : null);
    }
    return { id: String(j.id) };
  };
  return {
    createDatabase: (parent, title, properties) => call("POST", "/databases", { parent: { type: "page_id", page_id: parent }, title: [{ type: "text", text: { content: title } }], properties }),
    createPage: (db, properties) => call("POST", "/pages", { parent: { database_id: db }, properties }),
    updatePage: (id, properties) => call("PATCH", `/pages/${id}`, { properties }),
    updateDatabase: (id, properties) => call("PATCH", `/databases/${id}`, { properties }),
  };
}

/** A Notion page link or id → the 32-hex page id, or null. */
export function parseNotionPageId(input: string): string | null {
  const s = input.trim();
  const m = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(s.replace(/-/g, "")) ?? /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i.exec(s);
  if (!m) return null;
  const hex = m[1].replace(/-/g, "").toLowerCase();
  return hex.length === 32 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
}

// ---------- property helpers ----------
const text = (v: unknown) => ({ rich_text: v === null || v === undefined || v === "" ? [] : [{ type: "text", text: { content: String(v).slice(0, 1990) } }] });
const title = (v: unknown) => ({ title: [{ type: "text", text: { content: String(v ?? "Untitled").slice(0, 200) } }] });
const date = (v: unknown) => ({ date: v ? { start: String(v instanceof Date ? v.toISOString() : v).slice(0, 25) } : null });
const num = (v: unknown) => ({ number: v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v) });
const select = (v: unknown) => ({ select: v ? { name: String(v).replace(/,/g, " ").slice(0, 90) } : null });
const url = (v: unknown) => ({ url: typeof v === "string" && /^https:\/\//.test(v) ? v.slice(0, 1900) : null });
const json = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

interface CollectionDef { title: string; schema: Record<string, unknown>; props(p: Record<string, unknown>, key: string): Record<string, unknown> }

export const COLLECTIONS: Record<NotionCollection, CollectionDef> = {
  decisions: {
    title: "Ads Pilot: Decisions",
    schema: {
      Name: { title: {} }, Key: { rich_text: {} }, Kind: { select: {} }, Status: { select: {} }, Why: { rich_text: {} }, Evidence: { rich_text: {} }, Source: { select: {} }, Created: { date: {} }, Result: { rich_text: {} }, "Next check": { date: {} },
      Account: { rich_text: {} }, Campaign: { rich_text: {} }, "Ad set": { rich_text: {} }, "Post id": { rich_text: {} }, Audience: { rich_text: {} }, Hypothesis: { rich_text: {} },
      "Baseline window": { rich_text: {} }, "Old settings": { rich_text: {} }, "New settings": { rich_text: {} }, "Budget change": { rich_text: {} }, "Expected outcome": { rich_text: {} },
      Outcome: { select: {} }, "Outcome summary": { rich_text: {} }, Label: { select: {} }, "Next evaluation": { date: {} }, "Skill version": { rich_text: {} },
    },
    props: (p, key) => ({
      Name: title(p.title), Key: text(key), Kind: select(String(p.kind ?? "").replace(/_/g, " ")), Status: select(p.status), Why: text(p.rationale), Evidence: text(json(p.evidence)), Source: select(p.source), Created: date(p.created_at),
      Account: text(p.account), Campaign: text(p.campaign), "Ad set": text(p.adset), "Post id": text(p.post), Audience: text(p.audience), Hypothesis: text(p.hypothesis),
      "Baseline window": text(p.baseline_window), "Old settings": text(json(p.old_value)), "New settings": text(json(p.new_value)),
      "Budget change": text(p.budget_change ? `${p.currency ?? ""} ${(Number(p.budget_change) / 100).toFixed(2)}`.trim() : ""), "Expected outcome": text(p.expected),
      Outcome: select(p.outcome_label), "Outcome summary": text(p.outcome_text ?? json(p.outcome)), Label: select(p.outcome_label), "Next evaluation": date(p.next_evaluation), "Skill version": text(p.skill_version),
    }),
  },
  daily_summary: {
    title: "Ads Pilot: Daily summary",
    schema: { Name: { title: {} }, Key: { rich_text: {} }, Date: { date: {} }, Status: { select: {} }, "Tests running": { number: {} }, Scaling: { number: {} }, "Tests decided": { number: {} }, Decisions: { number: {} }, Testing: { rich_text: {} }, "Scaling budget": { rich_text: {} }, Reserve: { rich_text: {} }, Changed: { rich_text: {} }, Cost: { rich_text: {} }, Earned: { rich_text: {} }, "Needs evidence": { rich_text: {} }, Next: { rich_text: {} } },
    props: (p, key) => ({
      Name: title(p.title), Key: text(key), Date: date(p.date), Status: select(p.status), "Tests running": num(p.tests_running), Scaling: num(p.scaling), "Tests decided": num(p.tests_decided_today), Decisions: num(p.decisions_today),
      Testing: text(p.testing_budget === undefined ? "" : `${p.testing_committed} of ${p.testing_budget}`), "Scaling budget": text(p.scaling_budget === undefined ? "" : `${p.scaling_committed} of ${p.scaling_budget}`), Reserve: text(p.reserve),
      Changed: text(p.changed), Cost: text(p.cost), Earned: text(p.earned), "Needs evidence": text(p.needs_evidence), Next: text(p.next),
    }),
  },
  offer_economics: {
    title: "Ads Pilot: Offer economics",
    schema: { Name: { title: {} }, Key: { rich_text: {} }, Version: { number: {} }, Price: { rich_text: {} }, "Before ads": { rich_text: {} }, "Profit wanted": { rich_text: {} }, "CPP limit": { rich_text: {} }, "ROAS floor": { number: {} }, Basis: { select: {} }, "Data source": { rich_text: {} }, "Effective date": { date: {} } },
    props: (p, key) => ({
      Name: title(p.title), Key: text(key), Version: num(p.version), Price: text(p.price), "Before ads": text(p.before_ads), "Profit wanted": text(p.profit_wanted), "CPP limit": text(p.cpp_limit),
      "ROAS floor": num(p.roas_floor), Basis: select(p.basis), "Data source": text(p.source), "Effective date": date(p.effective_date),
    }),
  },
  research: {
    title: "Ads Pilot: Research",
    schema: { Name: { title: {} }, Key: { rich_text: {} }, Link: { url: {} }, Status: { select: {} }, Watched: { rich_text: {} }, Lesson: { rich_text: {} }, Tactics: { rich_text: {} }, "Not done because": { rich_text: {} }, Studied: { date: {} },
      Tactic: { rich_text: {} }, "Source video": { url: {} }, Timestamp: { rich_text: {} }, Conditions: { rich_text: {} }, "Evidence strength": { select: {} }, "Linked experiments": { rich_text: {} }, "Skill version": { rich_text: {} } },
    props: (p, key) => ({
      Name: title(p.title), Key: text(key), Link: url(p.url), Status: select(p.status), Watched: text(p.watched), Lesson: text(p.lesson), Tactics: text(json(p.tactics)), "Not done because": text(p.skip_reason), Studied: date(p.studied_at),
      Tactic: text(p.tactic), "Source video": url(p.source_video ?? p.url), Timestamp: text(p.timestamp), Conditions: text(p.conditions), "Evidence strength": select(p.evidence_strength),
      "Linked experiments": text(json(p.linked_experiments)), "Skill version": text(p.skill_version),
    }),
  },
};

export interface SyncResult { status: "not_configured" | "no_link" | "synced" | "error"; written: number; failed: number; message: string | null }

/** One pass for a brand: make sure the databases exist, then copy due outbox entries. */
export async function syncNotion(brandId: string, api?: NotionApi): Promise<SyncResult> {
  const link = await withSystem(async (tx) => (await tx<{ parent_page_id: string; databases: Record<string, string>; status: string }[]>`select parent_page_id, databases, status from notion_links where brand_id = ${brandId}`)[0]);
  if (!link) return { status: "no_link", written: 0, failed: 0, message: null };
  const token = env().NOTION_TOKEN;
  if (!api && !token) {
    await setLink(brandId, "error", "NOTION_TOKEN is not set on the worker. Add the integration token to the worker's environment.");
    return { status: "not_configured", written: 0, failed: 0, message: "NOTION_TOKEN is not set" };
  }
  const notion = api ?? notionHttp(token!);

  // 1. databases (created once, ids kept)
  const dbs = { ...link.databases };
  const createdNow = new Set<string>();
  try {
    for (const [c, def] of Object.entries(COLLECTIONS)) {
      if (dbs[c]) continue;
      dbs[c] = (await notion.createDatabase(link.parent_page_id, def.title, def.schema)).id;
      createdNow.add(c);
      await withSystem((tx) => tx`update notion_links set databases = ${tx.json(dbs as never)}, updated_at = now() where brand_id = ${brandId}`);
    }
  } catch (e) {
    const msg = e instanceof NotionHttpError && (e.status === 404 || e.status === 403)
      ? "Notion cannot see that page. Open it in Notion, then Connections, and add the Ads Pilot integration."
      : (e as Error).message;
    await setLink(brandId, "error", msg);
    return { status: "error", written: 0, failed: 0, message: msg };
  }

  // 1b. databases made by an earlier version get the properties added since. Additions only, and never allowed to block the copy.
  let upgradeError: string | null = null;
  if (notion.updateDatabase) {
    for (const [c, def] of Object.entries(COLLECTIONS)) {
      const seen = `${dbs[c]}:${SCHEMA_VERSION}`;
      if (!dbs[c] || upgraded.has(seen) || createdNow.has(c)) continue;
      const legacy = new Set(LEGACY_PROPS[c] ?? []);
      const added = Object.fromEntries(Object.entries(def.schema).filter(([name]) => !legacy.has(name)));
      try {
        await notion.updateDatabase(dbs[c], added);
        upgraded.add(seen);
      } catch (err) {
        upgradeError = `Could not add new properties to the ${def.title} database: ${(err as Error).message.slice(0, 200)}`;
        log.warn("notion schema upgrade failed", { brandId, collection: c, error: (err as Error).message.slice(0, 200) });
      }
    }
  }

  // 2. due entries
  const due = await withSystem((tx) => tx<{ id: string; collection: NotionCollection; stable_key: string; payload: Record<string, unknown>; notion_page_id: string | null; attempts: number }[]>`
    select id, collection, stable_key, payload, notion_page_id, attempts from notion_outbox
    where brand_id = ${brandId} and status = 'pending' and next_attempt_at <= now() order by updated_at limit ${BATCH}`);
  let written = 0;
  let failed = 0;
  for (const e of due) {
    const def = COLLECTIONS[e.collection];
    const props = def.props(e.payload, e.stable_key);
    try {
      let pageId = e.notion_page_id;
      if (pageId) {
        try {
          await notion.updatePage(pageId, props);
        } catch (err) {
          // the page was deleted or archived in Notion: write a new entry rather than fail forever
          if (err instanceof NotionHttpError && (err.status === 404 || (err.status === 400 && /archived/i.test(err.message)))) pageId = null;
          else throw err;
        }
      }
      if (!pageId) pageId = (await notion.createPage(dbs[e.collection], props)).id;
      await withSystem((tx) => tx`update notion_outbox set status = 'done', notion_page_id = ${pageId}, last_error = null, updated_at = now()
        where id = ${e.id} and payload = ${tx.json(e.payload as never)}`); // a newer payload queued meanwhile stays pending
      written++;
    } catch (err) {
      failed++;
      const attempts = e.attempts + 1;
      const wait = err instanceof NotionHttpError && err.retryAfterSec ? err.retryAfterSec : Math.min(60 * 2 ** attempts, 6 * 3600);
      await withSystem((tx) => tx`update notion_outbox set attempts = ${attempts}, last_error = ${(err as Error).message.slice(0, 300)},
        status = ${attempts >= MAX_ATTEMPTS ? "failed" : "pending"}, next_attempt_at = now() + make_interval(secs => ${wait}), updated_at = now() where id = ${e.id}`);
      if (err instanceof NotionHttpError && err.status === 429) break; // rate limited: stop this pass
    }
  }
  await setLink(brandId, failed && !written ? "error" : "connected", failed ? `${failed} entr${failed === 1 ? "y" : "ies"} could not be written; retrying later` : upgradeError, true);
  log.info("notion sync", { brandId, written, failed });
  return { status: "synced", written, failed, message: null };
}

async function setLink(brandId: string, status: "connected" | "error", error: string | null, synced = false) {
  await withSystem((tx) => tx`update notion_links set status = ${status}, last_error = ${error}, last_sync_at = case when ${synced} then now() else last_sync_at end, updated_at = now() where brand_id = ${brandId}`);
}

/** The owner links (or re-links) the Brain page. Changing the page starts fresh databases there. */
export async function linkNotion(db: Db, brandId: string, pageInput: string, actor: string): Promise<string> {
  const id = parseNotionPageId(pageInput);
  if (!id) throw new Error("Paste the link of a Notion page (it ends in a 32-character id)");
  await db`insert into notion_links (brand_id, parent_page_id, status) values (${brandId}, ${id}, 'setup')
    on conflict (brand_id) do update set parent_page_id = excluded.parent_page_id,
      databases = case when notion_links.parent_page_id = excluded.parent_page_id then notion_links.databases else '{}'::jsonb end,
      status = 'setup', last_error = null, updated_at = now()`;
  // entries already copied to the old page are copied again to the new one
  await db`update notion_outbox set status = 'pending', notion_page_id = null, attempts = 0, next_attempt_at = now()
    where brand_id = ${brandId} and exists (select 1 from notion_links l where l.brand_id = ${brandId} and l.databases = '{}'::jsonb)`;
  const { audit } = await import("@/domain/audit");
  await audit(db, { brandId, actor, action: "notion.linked", target: id, detail: {} });
  return id;
}

export async function unlinkNotion(db: Db, brandId: string, actor: string): Promise<void> {
  await db`delete from notion_links where brand_id = ${brandId}`;
  const { audit } = await import("@/domain/audit");
  await audit(db, { brandId, actor, action: "notion.unlinked", target: brandId, detail: {} });
}
