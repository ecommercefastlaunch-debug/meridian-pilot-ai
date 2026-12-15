"use server";

import { withBrandScope } from "@/lib/db";
import { appNow } from "@/lib/clock";
import { UserError } from "@/lib/errors";
import { parseDecimalToMinor } from "@/lib/money";
import type { Role, SessionUser } from "@/server/auth";
import { field, runAction } from "@/server/action-runner";
import { confirmDisconnect, connectPos, disconnectPos, newHookSecret, replaceKey } from "@/pos/connect";
import {
  checkAgain, confirmAmounts, confirmRoute, deleteImportedOrders, pausePos, resumePos, runDiagnosticAgain, saveCostInputs, setPurchaseAuthority,
  switchAttribution, syncNow,
} from "@/pos/owner";
import type { RouteKey } from "@/pos/route";

/**
 * The owner's Pancake POS controls on the Connections page (sales attribution plan, Task 14). Every action re-checks the
 * session and that the user is an OWNER of the brand (`runAction`), runs inside that brand's scope, and returns to
 * `/connections?b=<brandId>&pos=1` with one plain sentence. No action returns, redirects with or writes anywhere a key or a
 * webhook secret: the key is read from the POSTed form body and passed straight to the connection store, and the secret is
 * shown only by the page's own server render. There is no action for the tag helper (plan decision 12).
 */

/** Every Pancake action returns to the brand's panel on Connections. */
function backToPanel(fd: FormData): void {
  fd.set("returnTo", `/connections?b=${encodeURIComponent(field(fd, "brandId"))}&pos=1`);
}
const actorOf = (u: SessionUser, brandId: string): { id: string; role: Role } => ({ id: u.id, role: u.roles[brandId] });
const connectionOf = (fd: FormData) => field(fd, "connectionId");

export async function enableAttributionAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const on = field(fd, "on") === "1";
    await withBrandScope([brandId], async (tx) => switchAttribution(tx, brandId, on, actorOf(u, brandId), await appNow(tx)));
    return on ? "Sales from Pancake POS are on for this brand." : "Sales from Pancake POS are off for this brand. Stored orders are kept.";
  });
}

export async function connectPosAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const adAccountIds = fd.getAll("adAccountIds").map((a) => String(a));
    const status = await withBrandScope([brandId], async (tx) => {
      const r = await connectPos(tx, { brandId, shopId: field(fd, "shopId"), apiKey: String(fd.get("apiKey") ?? ""), adAccountIds, actor: actorOf(u, brandId), now: await appNow(tx) });
      const [c] = await tx<{ status: string }[]>`select status from pos_connections where id = ${r.connectionId} and brand_id = ${brandId}`;
      return { created: r.created, paused: c?.status === "paused" };
    });
    if (status.paused) return "Key saved. The shop stays paused until you resume it.";
    return status.created
      ? "Shop saved. The Mac checks the key next. Copy the webhook secret below now: it is shown once."
      : "Key saved. The Mac checks it next.";
  });
}

export async function replaceKeyAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const paused = await withBrandScope([brandId], async (tx) => {
      await replaceKey(tx, brandId, connectionOf(fd), String(fd.get("apiKey") ?? ""), actorOf(u, brandId), await appNow(tx));
      const [c] = await tx<{ status: string }[]>`select status from pos_connections where id = ${connectionOf(fd)} and brand_id = ${brandId}`;
      return c?.status === "paused";
    });
    return paused ? "Key saved. The shop stays paused until you resume it." : "Key replaced. The Mac checks it next; the webhook stays as it is.";
  });
}

export async function newHookSecretAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withBrandScope([brandId], async (tx) => newHookSecret(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx)));
    return "A new webhook secret was made. Copy it below and paste it in Pancake: the old one no longer works.";
  });
}

export async function disconnectPosAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    confirmDisconnect(field(fd, "typed"));
    await withBrandScope([brandId], (tx) => disconnectPos(tx, brandId, connectionOf(fd), actorOf(u, brandId)));
    return "Shop disconnected. Its key is erased; its imported orders are kept until you remove the shop.";
  });
}

export async function pausePosAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withBrandScope([brandId], (tx) => pausePos(tx, brandId, connectionOf(fd), actorOf(u, brandId)));
    return "Shop paused. Ads Pilot reads nothing from it until you resume it.";
  });
}

export async function resumePosAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withBrandScope([brandId], async (tx) => resumePos(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx)));
    return "Shop resumed. The Mac checks the key first.";
  });
}

export async function checkAgainAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withBrandScope([brandId], async (tx) => checkAgain(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx)));
    return "The Mac checks the shop again next.";
  });
}

export async function confirmAmountsAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    await withBrandScope([brandId], async (tx) => confirmAmounts(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx)));
    return "Amounts confirmed. Pancake amounts can now be shown; the source for sales and profit is unchanged.";
  });
}

export async function setAuthorityAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const to = field(fd, "authority") === "pos" ? "pos" : "crm";
    await withBrandScope([brandId], (tx) => setPurchaseAuthority(tx, brandId, to, actorOf(u, brandId), { confirmed: field(fd, "confirm") === "yes" }));
    return to === "pos" ? "Pancake is now the source for sales and profit." : "The CRM import is the source for sales and profit again.";
  });
}

export async function confirmRouteAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const n = await withBrandScope([brandId], async (tx) => confirmRoute(tx, brandId, connectionOf(fd), field(fd, "route") as RouteKey, actorOf(u, brandId), await appNow(tx)));
    return `Route confirmed. ${n} orders on it are matched again by the Mac.`;
  });
}

export async function syncNowAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const queued = await withBrandScope([brandId], async (tx) => syncNow(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx)));
    return queued ? "Sync queued. The Mac reads Pancake when it next runs." : "A sync is already queued for this minute.";
  });
}

export async function runDiagnosticAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const refs = field(fd, "refs").split(/[\s,;]+/).filter((r) => r !== "");
    const queued = await withBrandScope([brandId], async (tx) => runDiagnosticAgain(tx, brandId, connectionOf(fd), actorOf(u, brandId), await appNow(tx), refs));
    return queued ? "The report runs again on the Mac." : "The report is already queued.";
  });
}

export async function removeShopAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const n = await withBrandScope([brandId], (tx) => deleteImportedOrders(tx, brandId, connectionOf(fd), actorOf(u, brandId), field(fd, "typed")));
    return `Shop removed with its ${n} imported orders.`;
  });
}

/** A percentage typed by the owner ("2.5") in basis points (250), without float arithmetic. */
function percentToBp(text: string, what: string): number {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new UserError(`Enter ${what} as a percentage, such as 2.5.`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

function amountOf(fd: FormData, name: string, what: string, currency: string): bigint {
  const v = parseDecimalToMinor(field(fd, name), currency);
  if (v === null) throw new UserError(`Enter ${what}. Type 0 when there is none.`);
  return v;
}

export async function saveCostsAction(fd: FormData) {
  backToPanel(fd);
  return runAction(fd, ["owner"], async (u, brandId) => {
    const currency = field(fd, "currency").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Enter the currency as three letters, such as PHP.");
    const cogsBasis = field(fd, "cogsBasis") === "percent" ? "percent" : "per_order";
    const cogsValue = cogsBasis === "percent" ? BigInt(percentToBp(field(fd, "cogsValue"), "cost of goods")) : amountOf(fd, "cogsValue", "cost of goods", currency);
    const input = {
      effectiveDate: field(fd, "effectiveDate"),
      currency,
      cogsBasis,
      cogsValue,
      outboundShippingMinor: amountOf(fd, "outboundShipping", "outbound shipping", currency),
      failedDeliveryMinor: amountOf(fd, "failedDelivery", "the cost of a failed delivery", currency),
      returnCostMinor: amountOf(fd, "returnCost", "the cost of a return", currency),
      paymentFeeBp: percentToBp(field(fd, "paymentFee"), "the payment and COD fee"),
      otherVariableMinor: amountOf(fd, "otherVariable", "other costs per order", currency),
    } as const;
    await withBrandScope([brandId], async (tx) => saveCostInputs(tx, brandId, connectionOf(fd), input, actorOf(u, brandId), await appNow(tx)));
    return "Costs saved. Contribution uses them from the date you gave.";
  });
}
