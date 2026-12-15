import type { Db } from "@/lib/db";
import { sha256Hex } from "@/lib/crypto";
import { UserError } from "@/lib/errors";
import { audit } from "@/domain/audit";
import { enqueue } from "@/jobs/queue";
import { AuthError, type Role } from "@/server/auth";
import { attributionOn, attributionSettings, setAttributionEnabled } from "@/attribution/settings";
import { DEFAULT_AD_FIELDS, routeConfig, setRouteState } from "@/attribution/routes";
import { enqueueRematch } from "./ledger";
import { enqueuePosJob, enqueueReconcile, posLane, type ConnRef } from "./keys";
import { MAX_REFS, refOk } from "./refs";
import type { RouteKey } from "./route";

/**
 * The owner's controls behind the Connections page's Pancake POS panel (sales attribution plan, Task 14; design §12.1).
 *
 * Every function is the owner's (anyone else: AuthError), acts only on a connection of `brandId` (the brand the actor's role
 * was computed for; any other connection reads as "That Pancake connection does not exist."), and writes one audit row when
 * it changes something. Callers run them inside that brand's scope (`withBrandScope([brandId], …)`). None returns, logs,
 * audits or enqueues a key or a secret. Every job queued here is due now and keyed, so pressing a control twice adds nothing
 * (R1/R7): nothing arms a later run of itself.
 *
 * R8: `purchase_authority` is written here and nowhere else, only by `setPurchaseAuthority`, only for an owner who ticked the
 * confirmation; confirming amounts never changes it.
 */
type OwnerActor = { id: string; role: Role };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_CONNECTION = "That Pancake connection does not exist.";
const SWITCH_OFF = "Turn on sales from Pancake POS for this brand first.";
const CONFIRM_SOURCE = "Confirm that Pancake should be the source for sales and profit.";
const CONFIRM_AMOUNTS = "Confirm the sample amounts first.";
const DISCONNECTED = "This shop is disconnected. Connect it again with the form.";
const SHARED_SHOP = "Some orders of this shop belong to another brand, so it cannot be removed here. Nothing was deleted.";
const MAX_MINOR = 1_000_000_000_000n;
const minute = (now: Date) => new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();

function ownerOnly(actor: OwnerActor, what: string): void {
  if (actor.role !== "owner") throw new AuthError(`Only the owner can ${what}`, 403);
}

type Conn = { id: string; brand_id: string; tenant_id: string; status: string; status_code: string | null; shop_external_id: string; money_confirmed_at: Date | null };

/** The brand's own connection, locked for this transaction; any other reads as none. */
async function connOf(tx: Db, brandId: string, connectionId: string): Promise<Conn> {
  if (!UUID.test(connectionId) || !UUID.test(brandId)) throw new UserError(NO_CONNECTION);
  const [c] = await tx<Conn[]>`
    select c.id, c.brand_id, b.tenant_id, c.status, c.status_code, c.shop_external_id, c.money_confirmed_at
    from pos_connections c join brands b on b.id = c.brand_id
    where c.id = ${connectionId} and c.brand_id = ${brandId} for update of c`;
  if (!c) throw new UserError(NO_CONNECTION);
  return c;
}

/**
 * A read past the brand's scope inside the caller's transaction (row-level security lets the system context see every
 * brand): the setting is restored right after, and the query must name its connection and brand itself. A failed read aborts
 * the transaction, and the setting with it.
 */
async function systemRead<T>(tx: Db, read: () => Promise<T>): Promise<T> {
  const [was] = await tx<{ v: string | null }[]>`select current_setting('app.system', true) as v`;
  await tx`select set_config('app.system', 'on', true)`;
  const out = await read();
  await tx`select set_config('app.system', ${was?.v === "on" ? "on" : "off"}, true)`;
  return out;
}

const refOf = (c: Conn): ConnRef => ({ id: c.id, brandId: c.brand_id, tenantId: c.tenant_id });
const actorText = (a: OwnerActor) => `user:${a.id}`;

async function switchOn(tx: Db, brandId: string): Promise<void> {
  if (!(await attributionOn(tx, brandId))) throw new UserError(SWITCH_OFF);
}

/**
 * The owner confirms the shop's amounts (the three sample orders match what POS shows): sets `money_confirmed_at/by`, so
 * the readers may show amounts from this shop. Changes nothing else; in particular never `purchase_authority` (R8). Works on
 * a disconnected shop too (T14-R1), so a retired shop's imported orders can count. Confirming again changes nothing.
 */
export async function confirmAmounts(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, now: Date): Promise<void> {
  ownerOnly(actor, "confirm the amounts");
  const c = await connOf(tx, brandId, connectionId);
  if (c.money_confirmed_at !== null) return;
  await tx`update pos_connections set money_confirmed_at = ${now}, money_confirmed_by = ${actor.id} where id = ${c.id} and brand_id = ${brandId}`;
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.amounts_confirmed", target: c.id, detail: { shopId: c.shop_external_id } });
}

/**
 * R8: the owner's separate, confirmed control "Use Pancake for sales and profit", and the way back. To `pos`: the owner
 * ticked the confirmation, the brand's switch is on, and an active connection of the brand has its amounts confirmed. Back to
 * `crm`: the owner only. The same value again changes nothing. One audit row `attribution.authority` with `{ from, to }`.
 */
export async function setPurchaseAuthority(tx: Db, brandId: string, authority: "crm" | "pos", actor: OwnerActor, o: { confirmed: boolean }): Promise<void> {
  ownerOnly(actor, "choose the source for sales and profit");
  if (authority !== "crm" && authority !== "pos") throw new UserError("Choose Pancake or the CRM import.");
  if (!UUID.test(brandId)) throw new UserError("That brand does not exist.");
  if (authority === "pos") {
    if (o.confirmed !== true) throw new UserError(CONFIRM_SOURCE);
    await switchOn(tx, brandId);
    const [ready] = await tx`select 1 from pos_connections where brand_id = ${brandId} and status = 'active' and money_confirmed_at is not null limit 1`;
    if (!ready) throw new UserError(CONFIRM_AMOUNTS);
  }
  const [prev] = await tx<{ purchase_authority: "crm" | "pos" }[]>`select purchase_authority from attribution_settings where brand_id = ${brandId} for update`;
  const from = prev?.purchase_authority ?? "crm";
  if (from === authority) return;
  await tx`update attribution_settings set purchase_authority = ${authority}, updated_at = now() where brand_id = ${brandId}`;
  const [b] = await tx<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  await audit(tx, { brandId, tenantId: b?.tenant_id ?? null, actor: actorText(actor), action: "attribution.authority", target: brandId, detail: { from, to: authority } });
}

/**
 * The owner switches sales from Pancake POS on or off for the brand (`setAttributionEnabled`: owner only, audited, a repeat
 * changes nothing). Turning it on queues again, for each shop, the connect check and the report whose last run was skipped
 * because the switch was off (keys `pos_check:<id>:on:<now>` and `pos_diagnose:<id>:on:<now>`; the report keeps its payload,
 * typed order numbers included), so a shop connected while it was off is not left "checking". Returns how many were queued.
 */
export async function switchAttribution(tx: Db, brandId: string, on: boolean, actor: OwnerActor, now: Date): Promise<number> {
  ownerOnly(actor, "switch sales from Pancake POS on or off");
  const before = (await attributionSettings(tx, brandId)).enabled;
  await setAttributionEnabled(tx, brandId, on, actor);
  if (!on || before) return 0;
  const conns = await tx<Conn[]>`
    select c.id, c.brand_id, b.tenant_id, c.status, c.status_code, c.shop_external_id, c.money_confirmed_at
    from pos_connections c join brands b on b.id = c.brand_id
    where c.brand_id = ${brandId} and c.status not in ('disconnected', 'paused') order by c.created_at, c.id`;
  let queued = 0;
  for (const c of conns) {
    const [last] = await tx<{ status: string; skipped: string | null }[]>`
      select status, result->>'skipped' as skipped from jobs where kind = 'pos_check' and lane = ${posLane(c.id)} and brand_id = ${brandId}
      order by created_at desc, id desc limit 1`;
    if (last?.status === "succeeded" && last.skipped === "off" && (await enqueuePosJob(tx, refOf(c), "pos_check", `pos_check:${c.id}:on:${now.toISOString()}`))) queued++;
    const [report] = await tx<{ status: string; skipped: string | null; payload: Record<string, unknown> }[]>`
      select status, result->>'skipped' as skipped, payload from jobs where kind = 'pos_diagnose' and lane = ${posLane(c.id)} and brand_id = ${brandId}
      order by created_at desc, id desc limit 1`;
    if (report?.status === "succeeded" && report.skipped === "off") {
      const r = await enqueue(tx, { kind: "pos_diagnose", lane: posLane(c.id), brandId: c.brand_id, tenantId: c.tenant_id, payload: { ...report.payload, connectionId: c.id },
        idempotencyKey: `pos_diagnose:${c.id}:on:${now.toISOString()}`, priority: 60 });
      if (r.created) queued++;
    }
  }
  return queued;
}

/**
 * The owner confirms a route ("Confirm route: Form"): the route becomes `verified` with the ad fields in force, and every
 * order of the shop on that route is queued for a re-match (`attr_rematch`, reason `route:<version>`), so its provisional
 * matches stop being provisional. A route that cannot carry an ad id has nothing to confirm. Returns the orders queued.
 */
export async function confirmRoute(tx: Db, brandId: string, connectionId: string, route: RouteKey, actor: OwnerActor, now: Date): Promise<number> {
  ownerOnly(actor, "confirm a route");
  if (!Object.hasOwn(DEFAULT_AD_FIELDS, route)) throw new UserError("That route setting is not one Ads Pilot knows.");
  const c = await connOf(tx, brandId, connectionId);
  if (c.status === "disconnected") throw new UserError(DISCONNECTED);
  const current = await routeConfig(tx, c.id, route);
  if (current.adFields.length === 0) throw new UserError("Orders on this route cannot carry an ad id, so there is nothing to confirm.");
  if (current.state === "verified") return 0;
  const version = await setRouteState(tx, c.id, brandId, route, "verified", current.adFields, actorText(actor), now);
  const orders = await tx<{ id: string; brand_id: string }[]>`select id, brand_id from pos_orders where connection_id = ${c.id} and route_key = ${route} order by id`;
  for (const o of orders) await enqueueRematch(tx, { orderId: o.id, brandId: o.brand_id, tenantId: c.tenant_id }, `route:${version}`);
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.route_confirmed", target: c.id, detail: { route, version, orders: orders.length } });
  return orders.length;
}

export interface CostInputs {
  effectiveDate: string;
  currency: string;
  cogsBasis: "per_order" | "percent";
  cogsValue: bigint;
  outboundShippingMinor: bigint;
  failedDeliveryMinor: bigint;
  returnCostMinor: bigint;
  paymentFeeBp: number;
  otherVariableMinor: bigint;
}

function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * The owner's cost inputs for contribution (§10.5), verified by the owner who saves them. A save supersedes the open row of
 * the same shop, currency and effective date (`superseded_at`); every row stays on record. Amounts are minor units; cost of
 * goods is minor units per order, or basis points of the kept value when the basis is `percent`.
 */
export async function saveCostInputs(tx: Db, brandId: string, connectionId: string, i: CostInputs, actor: OwnerActor, now: Date): Promise<void> {
  ownerOnly(actor, "save the costs");
  if (!validDate(i.effectiveDate)) throw new UserError("Enter the date the costs start from as a real date.");
  if (!/^[A-Z]{3}$/.test(i.currency)) throw new UserError("Enter the currency as three letters, such as PHP.");
  if (i.cogsBasis !== "per_order" && i.cogsBasis !== "percent") throw new UserError("Choose how cost of goods is counted: per order or a percentage.");
  const amounts = [i.cogsValue, i.outboundShippingMinor, i.failedDeliveryMinor, i.returnCostMinor, i.otherVariableMinor];
  if (amounts.some((a) => typeof a !== "bigint" || a < 0n || a > MAX_MINOR)) throw new UserError("Costs cannot be negative or that large.");
  if (i.cogsBasis === "percent" && i.cogsValue > 10_000n) throw new UserError("Cost of goods cannot be more than 100% of the sale.");
  if (!Number.isInteger(i.paymentFeeBp) || i.paymentFeeBp < 0 || i.paymentFeeBp > 10_000) throw new UserError("The payment and COD fee must be between 0% and 100%.");
  const c = await connOf(tx, brandId, connectionId);
  await tx`update pos_cost_inputs set superseded_at = ${now}
    where connection_id = ${c.id} and brand_id = ${brandId} and currency = ${i.currency} and effective_date = ${i.effectiveDate} and superseded_at is null`;
  await tx`insert into pos_cost_inputs (brand_id, connection_id, effective_date, currency, cogs_basis, cogs_value, outbound_shipping_minor, failed_delivery_minor,
      return_cost_minor, payment_fee_bp, other_variable_minor, verified_by, verified_at, created_at)
    values (${brandId}, ${c.id}, ${i.effectiveDate}, ${i.currency}, ${i.cogsBasis}, ${i.cogsValue}, ${i.outboundShippingMinor}, ${i.failedDeliveryMinor},
      ${i.returnCostMinor}, ${i.paymentFeeBp}, ${i.otherVariableMinor}, ${actor.id}, ${now}, ${now})`;
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.costs_saved", target: c.id, detail: { effectiveDate: i.effectiveDate, currency: i.currency } });
}

/** "Sync now": one reconcile of an active shop, keyed by the minute (`manual`), so pressing it again in the minute adds none. True when queued. */
export async function syncNow(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, now: Date): Promise<boolean> {
  ownerOnly(actor, "sync Pancake");
  await switchOn(tx, brandId);
  const c = await connOf(tx, brandId, connectionId);
  if (c.status !== "active") throw new UserError("Sync now reads a shop that is connected and checked. This shop is not, yet: see its status above.");
  const created = await enqueueReconcile(tx, refOf(c), now, "manual");
  if (created) await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.sync_requested", target: c.id, detail: {} });
  return created;
}

/**
 * The diagnostic's "Run again": one manual `pos_diagnose` with payload `{ connectionId, kind: "manual", refs }` (its own
 * enqueue: `enqueuePosJob` carries no payload beyond the connection). `refs` are the order numbers the owner typed (a leading
 * `#` dropped, repeats dropped, at most 30); anything that does not look like an order number, a phone number above all, is
 * dropped before it is stored. Runs on an active shop or one that needs attention (T10-R1). Keyed by the minute and the
 * numbers. True when queued.
 */
export async function runDiagnosticAgain(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, now: Date, refs?: string[]): Promise<boolean> {
  ownerOnly(actor, "run the diagnostic");
  await switchOn(tx, brandId);
  const typed = [...new Set((refs ?? []).map((r) => String(r).trim().replace(/^#/, "")).filter((r) => r !== ""))];
  if (typed.length > MAX_REFS) throw new UserError(`Type at most ${MAX_REFS} order numbers.`);
  const kept = typed.filter(refOk);
  if (typed.length > 0 && kept.length === 0) throw new UserError("Those do not look like order numbers. Type them as POS shows them, such as 1234.");
  const c = await connOf(tx, brandId, connectionId);
  if (c.status !== "active" && c.status !== "needs_attention") throw new UserError("The report runs on a shop that is connected. Resume or connect this shop first.");
  const key = `pos_diagnose:${c.id}:manual:${minute(now)}:${sha256Hex(kept.join(",")).slice(0, 16)}`;
  const r = await enqueue(tx, { kind: "pos_diagnose", lane: posLane(c.id), brandId: c.brand_id, tenantId: c.tenant_id, payload: { connectionId: c.id, kind: "manual", refs: kept }, idempotencyKey: key, priority: 60 });
  if (r.created) await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.diagnostic_requested", target: c.id, detail: { orders: kept.length } });
  return r.created;
}

/**
 * "Run again" after the connect check gave up (needs attention): one `pos_check` is queued for the saved key, keyed by the
 * press's own instant (`pos_check:<id>:again:<now>`, as Resume is), so a press after a later give-up always queues one. Only
 * when a job was queued does the shop go back to checking and the press get its audit row: the status never says "checking"
 * with nothing queued. "Sync now" alone does not restart a check. True when queued.
 */
export async function checkAgain(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, now: Date): Promise<boolean> {
  ownerOnly(actor, "check the shop again");
  await switchOn(tx, brandId);
  const c = await connOf(tx, brandId, connectionId);
  if (c.status !== "needs_attention") throw new UserError("Run again is for a shop that needs attention.");
  const created = await enqueuePosJob(tx, refOf(c), "pos_check", `pos_check:${c.id}:again:${now.toISOString()}`);
  if (!created) return false;
  await tx`update pos_connections set status = 'checking', status_code = null where id = ${c.id} and brand_id = ${brandId}`;
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.check_requested", target: c.id, detail: {} });
  return true;
}

/** The owner pauses a shop: nothing is read from it, and its webhook answers as unknown, until the owner resumes it. */
export async function pausePos(tx: Db, brandId: string, connectionId: string, actor: OwnerActor): Promise<void> {
  ownerOnly(actor, "pause Pancake");
  const c = await connOf(tx, brandId, connectionId);
  if (c.status === "disconnected") throw new UserError(DISCONNECTED);
  if (c.status === "paused") return;
  await tx`update pos_connections set status = 'paused', status_code = null where id = ${c.id} and brand_id = ${brandId}`;
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.paused", target: c.id, detail: {} });
}

/**
 * "Resume": the only way out of paused (T14-R2). The shop goes to checking and one `pos_check` is queued for the key saved
 * now (a key saved while paused included), keyed `pos_check:<id>:resume:<now>`.
 */
export async function resumePos(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, now: Date): Promise<void> {
  ownerOnly(actor, "resume Pancake");
  const c = await connOf(tx, brandId, connectionId);
  if (c.status !== "paused") throw new UserError("This shop is not paused.");
  await tx`update pos_connections set status = 'checking', status_code = null where id = ${c.id} and brand_id = ${brandId}`;
  await enqueuePosJob(tx, refOf(c), "pos_check", `pos_check:${c.id}:resume:${now.toISOString()}`);
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.resumed", target: c.id, detail: {} });
}

/**
 * "Remove shop" (T14-R1), behind the typed word `DELETE`: a DISCONNECTED shop of the brand is removed with everything
 * imported from it, in this one transaction: its account links, its orders (and their status events, adjustments, links,
 * evidence, matches and crosswalk rows), its sync intervals and refresh requests, its routes, reports, costs and the
 * connection itself. That is what clears the days it kept at "Orders not synced since …" and the amounts it kept
 * unconfirmed. The CRM import is not touched. A connected shop is refused (it would import its orders again).
 *
 * T14-R3: removing the connection cascades to every order of it, and a foreign key's cascade ignores row-level security. So
 * while any order of the shop belongs to another brand, or any brand rule of the shop sends orders to another brand, nothing
 * is deleted and the owner is told why. That check reads past the brand's scope (orders of another brand are hidden in it),
 * naming this connection and brand explicitly, in this same transaction. Returns the number of orders removed, which is the
 * number the audit row records.
 */
export async function deleteImportedOrders(tx: Db, brandId: string, connectionId: string, actor: OwnerActor, typed: string): Promise<number> {
  ownerOnly(actor, "remove a shop");
  if (String(typed ?? "").trim() !== "DELETE") throw new UserError("Type DELETE to remove this shop and its imported orders.");
  const c = await connOf(tx, brandId, connectionId);
  if (c.status !== "disconnected") throw new UserError("Disconnect the shop first. A connected shop would import its orders again.");
  const [elsewhere] = await systemRead(tx, () => tx<{ orders: number; rules: number }[]>`
    select (select count(*)::int from pos_orders where connection_id = ${c.id} and brand_id <> ${brandId}) as orders,
      (select count(*)::int from pos_brand_rules where connection_id = ${c.id} and target_brand_id <> ${brandId}) as rules`);
  if (elsewhere.orders > 0 || elsewhere.rules > 0) throw new UserError(SHARED_SHOP);
  await tx`delete from pos_shop_accounts where connection_id = ${c.id} and brand_id = ${brandId}`;
  const removed = await tx`delete from pos_orders where connection_id = ${c.id} and brand_id = ${brandId}`;
  await tx`delete from pos_order_refresh where connection_id = ${c.id} and brand_id = ${brandId}`;
  await tx`delete from pos_sync_intervals where connection_id = ${c.id} and brand_id = ${brandId}`;
  await tx`delete from pos_connections where id = ${c.id} and brand_id = ${brandId}`;
  await audit(tx, { brandId, tenantId: c.tenant_id, actor: actorText(actor), action: "pos.shop_removed", target: c.id, detail: { shopId: c.shop_external_id, orders: removed.count } });
  return removed.count;
}
