import type { Db } from "@/lib/db";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { untrustedText } from "@/lib/untrusted";
import { audit } from "@/domain/audit";
import type { Role } from "@/server/auth";
import { attributionInstalled, attributionSettings, type AttributionSettings } from "@/attribution/settings";
import { DEFAULT_AD_FIELDS, routeConfig, type RouteState } from "@/attribution/routes";
import { feedState, manilaTimeText } from "@/attribution/report";
import { crmOverlap } from "@/attribution/crosswalk";
import { TAG_LABEL, TAG_STATES, type TagState } from "@/attribution/tag-audit";
import { POS_STATUS_TEXT, type PosStatusCode } from "@/pos/status-text";
import { takePendingSecret } from "@/pos/hook-secret";
import { refOk } from "@/pos/refs";
import type { DiagnosticReport } from "@/pos/diagnostic";
import type { RouteKey } from "@/pos/route";
import { waitingJobs, workerStatus } from "@/ui/worker-status";

/**
 * What the Connections page's Pancake POS panel shows (sales attribution plan, Task 14; design §12.1), read inside the brand's
 * scope. Database reads only: no provider call, no job. It never holds the API key, its ciphertext, the webhook secret (pending
 * or not) or its hash: only whether a secret is waiting to be shown and when one was shown. `posPanelSecret` is the one place a
 * page obtains the secret, once.
 */
export const WEBHOOK_HEADER = "X-Ads-Pilot-Secret";
export const WAITING_TEXT = "Waiting for the next data refresh. Press Sync now to read Pancake now.";
const SIX_HOURS = 6 * 3_600_000;

export const ROUTE_LABEL: Record<RouteKey, string> = { form: "Form", chat: "Chat", manual: "Typed in", marketplace: "Marketplace", unknown: "Unknown" };
export const VERDICT_LABEL: Record<string, string> = { can_confirm: "Can be confirmed", needs_check: "Needs your check", cannot_carry: "Cannot carry an ad id: see why" };
export const STATUS_TAG: Record<string, { text: string; tone: "ok" | "warn" | "stop" | "neutral" }> = {
  active: { text: "Active", tone: "ok" },
  checking: { text: "Checking the key", tone: "warn" },
  pending: { text: "Waiting", tone: "neutral" },
  needs_attention: { text: "Needs attention", tone: "stop" },
  paused: { text: "Paused", tone: "warn" },
  disconnected: { text: "Disconnected", tone: "neutral" },
};

export interface PanelRoute { route: RouteKey; label: string; state: RouteState; orders: number; matched: number; verdict: string; canConfirm: boolean }
export interface PanelCost {
  effectiveDate: string; currency: string; cogs: string; outboundShipping: string; failedDelivery: string; returnCost: string; paymentFee: string; otherVariable: string;
  verifiedAt: Date | null;
}
export interface PanelShop {
  id: string;
  shop: string;
  shopExternalId: string;
  status: string;
  statusCode: PosStatusCode | null;
  statusLine: string;
  reconcileLine: string | null;
  /** Final review I9: when the webhook last brought a change (`last_hint_at`), with a plain hint on an active shop silent for a day. */
  webhookLine: string | null;
  keySavedAt: Date | null;
  hookId: string;
  webhookUrl: string;
  secretPending: boolean;
  secretShownAt: Date | null;
  moneyConfirmedAt: Date | null;
  amountsLine: string | null;
  samples: Array<{ displayRef: string; amount: string; placedManila: string }>;
  diagnostic: { at: Date; kind: string; state: string; sampleSize: number | null; report: Partial<DiagnosticReport> } | null;
  routes: PanelRoute[];
  /** Final review I2: the report's contract checks in words (yes or no, never a value); empty before a report has them. */
  checkLines: string[];
  countMismatchDays: string[];
  accounts: string[];
  orders: number;
  costs: PanelCost[];
  defaultCurrency: string;
  canSync: boolean;
  canRunDiagnostic: boolean;
  canCheckAgain: boolean;
  canPause: boolean;
  canResume: boolean;
  canConfirmAmounts: boolean;
  canRemove: boolean;
}
export interface PosPanelData {
  brandId: string;
  settings: AttributionSettings;
  /** The brand's newest shop that is not disconnected, and its lines (the same as `shops[0]`). */
  connection: PanelShop | null;
  statusLine: string | null;
  reconcileLine: string | null;
  diagnostic: PanelShop["diagnostic"];
  routes: PanelRoute[];
  countMismatchDays: string[];
  /** Every shop that is not disconnected, newest first. */
  shops: PanelShop[];
  /** Disconnected shops, which keep their imported orders until the owner removes them (T14-R1). */
  disconnected: PanelShop[];
  /** Disconnected shops replaced on every ad account by an open shop (the readers' `feedState.retired`), by connection, label cleaned. */
  retired: Array<{ connectionId: string; shop: string }>;
  /** Tasks waiting while the Mac is not online; null while it is. */
  waiting: number | null;
  macLine: string | null;
  tagAudit: { counts: Record<TagState, number>; labels: Record<TagState, string>; total: number; handMadeNotTracked: number; existingPost: ExistingPostAds };
  /** Orders that also arrive through the CRM import (linked in `pos_order_xref`); null while that link is not measured (never 0). */
  crmOverlap: number | null;
  crmLine: string | null;
  accounts: Array<{ metaId: string; name: string; currency: string | null; linked: boolean }>;
}

/**
 * Owner requirement 7 (final review I5): the ads that reuse an existing post (`attr_tag_audit.uses_existing_post`), read-only.
 * `line` is null when there are none. `ads` lists them, those not tracked per ad first, then those that cannot be checked,
 * then the tracked ones, at most `EXISTING_POST_LIST`; `more` counts the rest. Names pass through the one cleaner.
 */
export interface ExistingPostAds {
  total: number;
  notTracked: number;
  cannotCheck: number;
  line: string | null;
  ads: Array<{ adMetaId: string; name: string; state: TagState; label: string; mark: string }>;
  more: number;
}
export const EXISTING_POST_LIST = 20;
export const REUSES_POST = "reuses a post";
const NO_EXISTING_POST: ExistingPostAds = { total: 0, notTracked: 0, cannotCheck: 0, line: null, ads: [], more: 0 };

async function existingPostAds(tx: Db, brandId: string): Promise<ExistingPostAds> {
  const rows = await tx<{ ad: string; state: TagState; name: string | null }[]>`
    select t.ad_meta_id as ad, t.tag_state as state,
      (select m.name from meta_objects m where m.brand_id = t.brand_id and m.level = 'ad' and m.meta_id = t.ad_meta_id order by m.last_synced_at desc nulls last limit 1) as name
    from attr_tag_audit t where t.brand_id = ${brandId} and t.uses_existing_post
    order by case when t.tag_state = 'unverifiable' then 1 when t.tag_state = 'ok' then 2 else 0 end, t.ad_meta_id`;
  if (rows.length === 0) return NO_EXISTING_POST;
  const notTracked = rows.filter((r) => r.state !== "ok" && r.state !== "unverifiable").length;
  const cannotCheck = rows.filter((r) => r.state === "unverifiable").length;
  return {
    total: rows.length,
    notTracked,
    cannotCheck,
    line: `${rows.length} ${rows.length === 1 ? "ad reuses" : "ads reuse"} an existing post: ${notTracked} not tracked, ${cannotCheck} cannot be checked`,
    ads: rows.slice(0, EXISTING_POST_LIST).map((r) => ({
      adMetaId: r.ad, name: untrustedText(r.name ?? "", 80) || "Unnamed ad", state: r.state, label: TAG_LABEL[r.state] ?? r.state, mark: REUSES_POST,
    })),
    more: Math.max(0, rows.length - EXISTING_POST_LIST),
  };
}

/**
 * The CRM overlap line while no link between CRM events and Pancake orders has been made (nothing links them yet, ruling
 * T16-R1): the count is not known, so it is never shown as 0.
 */
export const CRM_NOT_MEASURED = "Order records that arrive through both the CRM import and Pancake: Not measured yet. Only the chosen source is counted.";

/** A diagnostic sample's order number as the panel prints it: only when fit to show (`refOk`), as the drawer does. */
export const sampleRef = (v: unknown): string => (typeof v === "string" && refOk(v) ? v : typeof v === "number" && Number.isSafeInteger(v) && refOk(String(v)) ? String(v) : NO_REF);
export const NO_REF = "(number not shown)";

type ConnRow = {
  id: string; shop_external_id: string; shop_label: string | null; status: string; status_code: PosStatusCode | null; watermark_at: Date | null;
  last_reconciled_at: Date | null; money_confirmed_at: Date | null; key_saved_at: Date | null; hook_id: string; secret_pending: boolean; orders: number;
  last_hint_at: Date | null;
};
type CostRow = {
  effective_date: string; currency: string; cogs_basis: string; cogs_value: bigint; outbound_shipping_minor: bigint | null; failed_delivery_minor: bigint | null;
  return_cost_minor: bigint | null; payment_fee_bp: number | null; other_variable_minor: bigint | null; verified_at: Date | null;
};

const bpText = (bp: number | bigint | null) => (bp === null ? "Not set" : `${(Number(bp) / 100).toFixed(2)}%`);
const minorText = (m: bigint | null, currency: string) => (m === null ? "Not set" : formatMoney(m, currency));

function statusLineOf(status: string, code: PosStatusCode | null): string {
  switch (status) {
    case "active": return "Reading orders from this shop.";
    case "checking": return "Checking the key.";
    case "pending": return "Waiting for the connection check.";
    case "needs_attention": return `Needs attention: ${POS_STATUS_TEXT[code ?? "unreachable"] ?? POS_STATUS_TEXT.unreachable}`;
    case "paused": return "Paused. Ads Pilot reads nothing from this shop until you resume it.";
    case "disconnected": return "Disconnected. Its imported orders are kept until you remove the shop.";
    default: return status;
  }
}

/** `Last reconciled <time>`, and for an active shop whose orders are read up to more than six hours ago, what to do about it (R1). */
function reconcileLineOf(c: ConnRow, now: Date): string | null {
  if (c.status === "disconnected") return null;
  const base = c.last_reconciled_at ? `Last reconciled ${manilaTimeText(c.last_reconciled_at)}` : "Not reconciled yet";
  // keyed to watermark_at (how far orders are read), not last_reconciled_at: a reconcile that ran but moved nothing is still late
  const late = c.status === "active" && (c.watermark_at === null || now.getTime() - c.watermark_at.getTime() > SIX_HOURS);
  return late ? `${base}. ${WAITING_TEXT}` : base;
}

const yesNo = (b: boolean) => (b ? "yes" : "no");

/** The diagnostic's contract checks (I2) as the panel prints them: yes or no, the refund field's name, and early returns by order number. */
export function checkLinesOf(report: Partial<DiagnosticReport> | null): string[] {
  const k = report?.contractChecks;
  if (!k || typeof k !== "object") return [];
  const field = typeof k.refunds?.field === "string" && /^[A-Za-z0-9_]{1,64}$/.test(k.refunds.field) ? k.refunds.field : "refunds";
  const lines = [
    `Prepaid amounts seen: ${yesNo(k.prepaidSeen === true)}`,
    `Refund records seen (${field}): ${yesNo(k.refunds?.seen === true)}`,
    `Exchange or replacement orders seen: ${k.exchangeSeen === true ? "yes" : Number(k.exchangeRules) > 0 ? "no" : "no (no rule recognises them yet)"}`,
  ];
  const early = Number(k.returnsBeforeOriginal?.count) || 0;
  if (early > 0) {
    const refs = (Array.isArray(k.returnsBeforeOriginal?.orders) ? k.returnsBeforeOriginal.orders : []).map(sampleRef).slice(0, 10).join(", ");
    lines.push(`${early} ${early === 1 ? "return was" : "returns were"} placed before the order ${early === 1 ? "it points" : "they point"} to (${refs}). The link may run the other way: check these in POS before trusting returns.`);
  }
  return lines;
}

const DAY_MS = 24 * 3_600_000;
export const WEBHOOK_SILENT = "Nothing in a day: check that the webhook is still on in Pancake (Settings › Apps › Webhook/API).";

/** `Webhook: last change received <time>`; on an active shop with nothing for over 24 hours (since the last change, or since the key was saved), what to check. */
function webhookLineOf(c: ConnRow, now: Date): string | null {
  if (c.status === "disconnected") return null;
  const base = c.last_hint_at ? `Webhook: last change received ${manilaTimeText(c.last_hint_at)}` : "Webhook: no change received yet";
  const since = c.last_hint_at ?? c.key_saved_at;
  const silent = c.status === "active" && since !== null && now.getTime() - since.getTime() > DAY_MS;
  return silent ? `${base}. ${WEBHOOK_SILENT}` : base;
}

async function shopOf(tx: Db, brandId: string, c: ConnRow, now: Date, accountCurrency: string | null): Promise<PanelShop> {
  const accounts = (await tx<{ a: string }[]>`select ad_account_meta_id as a from pos_shop_accounts where connection_id = ${c.id} and brand_id = ${brandId} order by 1`).map((r) => r.a);
  const [run] = await tx<{ created_at: Date; kind: string; state: string; sample_size: number | null; report: Partial<DiagnosticReport> | null }[]>`
    select created_at, kind, state, sample_size, report from pos_diagnostic_runs where connection_id = ${c.id} and brand_id = ${brandId} order by created_at desc, id desc limit 1`;
  const report = run?.report ?? null;
  const routes: PanelRoute[] = [];
  for (const r of Array.isArray(report?.routes) ? report.routes : []) {
    if (!r || !Object.hasOwn(ROUTE_LABEL, r.route)) continue;
    const cfg = await routeConfig(tx, c.id, r.route);
    routes.push({
      route: r.route, label: ROUTE_LABEL[r.route], state: cfg.state, orders: Number(r.orders) || 0, matched: Number(r.matched) || 0,
      // C1: any route that can carry an ad id may be confirmed, whatever the sample said about it
      verdict: VERDICT_LABEL[r.verdict] ?? "", canConfirm: c.status !== "disconnected" && cfg.state !== "verified" && DEFAULT_AD_FIELDS[r.route].length > 0,
    });
  }
  const days = (await tx<{ d: string }[]>`
    select distinct to_char((range_start at time zone 'Asia/Manila')::date, 'YYYY-MM-DD') as d from pos_sync_intervals
    where connection_id = ${c.id} and brand_id = ${brandId} and kind = 'count_check' and state = 'failed' order by 1`).map((r) => r.d);
  const costs = await tx<CostRow[]>`
    select effective_date::text as effective_date, currency, cogs_basis, cogs_value, outbound_shipping_minor, failed_delivery_minor, return_cost_minor,
      payment_fee_bp, other_variable_minor, verified_at
    from pos_cost_inputs where connection_id = ${c.id} and brand_id = ${brandId} and superseded_at is null order by effective_date desc, created_at desc`;
  const shown = await secretShownAt(tx, brandId, c.id);
  const samples = Array.isArray(report?.money?.samples)
    ? report.money.samples.slice(0, 3).map((s) => ({ displayRef: sampleRef(s.displayRef), amount: String(s.amount), placedManila: String(s.placedManila) }))
    : [];
  const open = c.status !== "disconnected";
  return {
    checkLines: checkLinesOf(report),
    id: c.id,
    shop: untrustedText(c.shop_label ?? "", 80) || c.shop_external_id,
    shopExternalId: c.shop_external_id,
    status: c.status,
    statusCode: c.status_code,
    statusLine: statusLineOf(c.status, c.status_code),
    reconcileLine: reconcileLineOf(c, now),
    webhookLine: webhookLineOf(c, now),
    keySavedAt: c.key_saved_at,
    hookId: c.hook_id,
    webhookUrl: `${env().APP_URL.replace(/\/+$/, "")}/api/pos/pancake/${c.hook_id}`,
    secretPending: c.secret_pending,
    secretShownAt: shown,
    moneyConfirmedAt: c.money_confirmed_at,
    amountsLine: c.money_confirmed_at ? `Amounts: confirmed by you on ${manilaTimeText(c.money_confirmed_at)}` : samples.length ? "Do these match what POS shows?" : null,
    samples,
    diagnostic: run ? { at: run.created_at, kind: run.kind, state: run.state, sampleSize: run.sample_size, report: report ?? {} } : null,
    routes,
    countMismatchDays: days,
    accounts,
    orders: c.orders,
    costs: costs.map((r) => ({
      effectiveDate: r.effective_date,
      currency: r.currency,
      cogs: r.cogs_basis === "percent" ? `${bpText(r.cogs_value)} of the sale` : `${formatMoney(r.cogs_value, r.currency)} per order`,
      outboundShipping: minorText(r.outbound_shipping_minor, r.currency),
      failedDelivery: minorText(r.failed_delivery_minor, r.currency),
      returnCost: minorText(r.return_cost_minor, r.currency),
      paymentFee: bpText(r.payment_fee_bp),
      otherVariable: minorText(r.other_variable_minor, r.currency),
      verifiedAt: r.verified_at,
    })),
    defaultCurrency: costs[0]?.currency ?? accountCurrency ?? "PHP",
    canSync: c.status === "active",
    canRunDiagnostic: c.status === "active" || c.status === "needs_attention",
    canCheckAgain: c.status === "needs_attention",
    canPause: open && c.status !== "paused",
    canResume: c.status === "paused",
    canConfirmAmounts: c.money_confirmed_at === null && (open ? samples.length > 0 : c.orders > 0),
    canRemove: !open,
  };
}

/**
 * The panel's data for one brand; null when migration 0019 is not installed (the panel is absent). While the brand's switch
 * is off it holds the settings and the ad accounts only (the panel then offers the switch and nothing else).
 */
export async function posPanelData(tx: Db, brandId: string, now: Date): Promise<PosPanelData | null> {
  if (!(await attributionInstalled(tx))) return null;
  const settings = await attributionSettings(tx, brandId);
  const grants = await tx<{ meta_id: string; name: string | null; currency: string | null }[]>`
    select distinct on (g.meta_id) g.meta_id, ma.name, ma.currency from asset_grants g left join meta_assets ma on ma.id = g.asset_id
    where g.brand_id = ${brandId} and g.kind = 'ad_account' order by g.meta_id, g.created_at`;
  const empty: PosPanelData = {
    brandId, settings, connection: null, statusLine: null, reconcileLine: null, diagnostic: null, routes: [], countMismatchDays: [], shops: [], disconnected: [], retired: [],
    waiting: null, macLine: null,
    tagAudit: { counts: Object.fromEntries(TAG_STATES.map((s) => [s, 0])) as Record<TagState, number>, labels: { ...TAG_LABEL }, total: 0, handMadeNotTracked: 0, existingPost: NO_EXISTING_POST },
    crmOverlap: null, crmLine: null,
    accounts: grants.map((g) => ({ metaId: g.meta_id, name: untrustedText(g.name ?? "", 80) || g.meta_id, currency: g.currency, linked: false })),
  };
  if (!settings.enabled) return empty;

  const rows = await tx<ConnRow[]>`
    select c.id, c.shop_external_id, c.shop_label, c.status, c.status_code, c.watermark_at, c.last_reconciled_at, c.money_confirmed_at, c.key_saved_at, c.hook_id, c.last_hint_at,
      c.pending_secret_ciphertext is not null as secret_pending,
      (select count(*)::int from pos_orders o where o.connection_id = c.id) as orders
    from pos_connections c where c.brand_id = ${brandId} order by c.created_at desc, c.id`;
  const linkedAll = new Set((await tx<{ a: string }[]>`select distinct ad_account_meta_id as a from pos_shop_accounts where brand_id = ${brandId}`).map((r) => r.a));
  const currencyOf = (acc: string[]) => grants.find((g) => acc.includes(g.meta_id))?.currency ?? grants[0]?.currency ?? null;
  const shops: PanelShop[] = [];
  const disconnected: PanelShop[] = [];
  for (const r of rows) {
    const links = (await tx<{ a: string }[]>`select ad_account_meta_id as a from pos_shop_accounts where connection_id = ${r.id}`).map((x) => x.a);
    const s = await shopOf(tx, brandId, r, now, currencyOf(links));
    (r.status === "disconnected" ? disconnected : shops).push(s);
  }
  const feed = await feedState(tx, brandId, now);

  const tags = await tx<{ tag_state: TagState; n: number; hand: number }[]>`
    select t.tag_state, count(*)::int as n,
      count(*) filter (where t.tag_state <> 'ok' and coalesce(m.management, 'monitor_only') <> 'managed')::int as hand
    from attr_tag_audit t
    left join meta_objects m on m.brand_id = t.brand_id and m.level = 'ad' and m.meta_id = t.ad_meta_id and m.ad_account_meta_id = t.ad_account_meta_id
    where t.brand_id = ${brandId} group by t.tag_state`;
  const counts = { ...empty.tagAudit.counts };
  for (const t of tags) if (Object.hasOwn(counts, t.tag_state)) counts[t.tag_state] = t.n;

  const overlap = await crmOverlap(tx, brandId);
  const mac = await workerStatus(tx, env().APP_ENV, now);
  const waiting = mac.state === "online" ? null : await waitingJobs(tx, brandId);
  const first = shops[0] ?? null;
  return {
    ...empty,
    connection: first,
    statusLine: first?.statusLine ?? null,
    reconcileLine: first?.reconcileLine ?? null,
    diagnostic: first?.diagnostic ?? null,
    routes: first?.routes ?? [],
    countMismatchDays: first?.countMismatchDays ?? [],
    shops,
    disconnected,
    retired: feed.retired.map((r) => ({ connectionId: r.id, shop: untrustedText(r.shop, 80) || "(shop)" })),
    waiting,
    macLine: waiting === null ? null : `Mac offline: ${waiting} tasks waiting`,
    tagAudit: {
      counts, labels: { ...TAG_LABEL }, total: tags.reduce((a, t) => a + t.n, 0), handMadeNotTracked: tags.reduce((a, t) => a + t.hand, 0),
      existingPost: await existingPostAds(tx, brandId),
    },
    crmOverlap: overlap > 0 ? overlap : null,
    crmLine: overlap > 0 ? `${overlap} order records arrive through both the CRM import and Pancake. Only the chosen source is counted.`
      : shops.length || disconnected.length ? CRM_NOT_MEASURED : null,
    accounts: empty.accounts.map((a) => ({ ...a, linked: linkedAll.has(a.metaId) })),
  };
}

/** When the shop's webhook secret was last shown (the audit row `pos.hook_secret_shown`), or null. */
export async function secretShownAt(tx: Db, brandId: string, connectionId: string): Promise<Date | null> {
  const [shown] = await tx<{ at: Date | null }[]>`select max(created_at) as at from audit_log where brand_id = ${brandId} and action = 'pos.hook_secret_shown' and target = ${connectionId}`;
  return shown?.at ?? null;
}

/**
 * The webhook secret for its one showing (only the Connections page's secret frame, `/connections/webhook-secret`, calls
 * this): `takePendingSecret` reads and clears it in one statement, so the next call gets null. Owners only (anyone else:
 * AuthError, and the secret stays). One audit row `pos.hook_secret_shown` with an EMPTY detail records that it was shown,
 * never what. Callers run it inside the brand's scope.
 */
export async function posPanelSecret(tx: Db, brandId: string, connectionId: string, actor: { id: string; role: Role }): Promise<string | null> {
  const secret = await takePendingSecret(tx, brandId, connectionId, actor);
  if (secret === null) return null;
  const [b] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  await audit(tx, { brandId, tenantId: b?.tenant_id ?? null, actor: `user:${actor.id}`, action: "pos.hook_secret_shown", target: connectionId, detail: {} });
  return secret;
}
