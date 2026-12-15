import type { ReactNode } from "react";
import {
  checkAgainAction, confirmAmountsAction, confirmRouteAction, connectPosAction, disconnectPosAction, enableAttributionAction, newHookSecretAction, pausePosAction,
  removeShopAction, replaceKeyAction, resumePosAction, runDiagnosticAction, saveCostsAction, setAuthorityAction, syncNowAction,
} from "@/app/actions-pos";
import { BTN, Button, Field, FlashMessages, inputCls, Tag } from "@/ui/components";
import { when } from "@/ui/format";
import { STATUS_TAG, WEBHOOK_HEADER, type PanelShop, type PosPanelData } from "@/ui/pos-panel-data";
import { TAG_STATES } from "@/attribution/tag-audit";
import { AUTOPILOT_KEEPS_CRM, DISCONNECT_TYPED, UNKNOWN_AD_LABEL } from "@/attribution/labels";

/**
 * The Connections page's Pancake POS panel for one brand (sales attribution design §12.1), for that brand's owners only. A
 * SERVER component. The webhook secret is never part of this render: while one waits, the panel frames
 * `/connections/webhook-secret`, whose own never-cached document shows it once, so the page's payload (which the browser's
 * router keeps for Back) never holds it. The stored key is never rendered; the key field is a password field that starts empty.
 */
const CLASS_LABEL: Record<string, string> = {
  matched: "Matched to a known ad",
  missing_id: "No ad id",
  unresolved_macro: "Ad id left as a macro",
  invalid_format: "Ad id in the wrong form",
  unknown_ad: "Unknown ad",
  conflict: "Conflicting ids",
  wrong_shop: "Another shop's order",
  non_meta: "Not from Meta",
};

function Hidden({ brandId, connectionId }: { brandId: string; connectionId?: string }) {
  return (
    <>
      <input type="hidden" name="brandId" value={brandId} />
      {connectionId ? <input type="hidden" name="connectionId" value={connectionId} /> : null}
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="inline text-ink-soft">{label}: </dt>
      <dd className="inline break-words">{children}</dd>
    </div>
  );
}

const quietLink = "min-h-11 text-left underline underline-offset-2";

function ConnectForm({ data, title }: { data: PosPanelData; title: string }) {
  return (
    <form action={connectPosAction} className="mt-3 grid max-w-xl gap-3">
      <Hidden brandId={data.brandId} />
      <p className="text-sm font-medium">{title}</p>
      <Field label="Shop id" hint="As Pancake POS shows it under Settings. Letters, digits, - or _.">
        <input name="shopId" required maxLength={64} autoComplete="off" className={inputCls} />
      </Field>
      <Field label="API key (read-only)" hint="Create a key in Pancake with view permissions only. Ads Pilot stores it encrypted and never shows it again.">
        <input name="apiKey" type="password" autoComplete="off" required maxLength={512} className={inputCls} />
      </Field>
      <fieldset className="text-sm">
        <legend className="font-medium">Ad accounts whose ads can earn credit for this shop&apos;s orders</legend>
        {data.accounts.length === 0 ? <p className="mt-1 text-ink-soft">Set up an ad account for this brand first.</p> : null}
        {data.accounts.map((a) => (
          <label key={a.metaId} className="mt-1 flex min-h-11 items-center gap-2">
            <input type="checkbox" name="adAccountIds" value={a.metaId} defaultChecked={data.accounts.length === 1} />
            <span className="break-words">{a.name}{a.currency ? ` (${a.currency})` : ""}</span>
          </label>
        ))}
      </fieldset>
      <div><Button pendingLabel="Saving…">Save and check the key</Button></div>
    </form>
  );
}

function Secret({ brandId, shop }: { brandId: string; shop: PanelShop }) {
  return (
    <div className="mt-1">
      {shop.secretPending ? (
        <iframe title="Webhook secret" src={`/connections/webhook-secret?b=${brandId}&c=${shop.id}`} referrerPolicy="no-referrer" sandbox=""
          className="mt-2 block h-48 w-full border-0 sm:h-28" />
      ) : (
        <p>{shop.secretShownAt ? `Secret shown on ${when(shop.secretShownAt)}. Lost it? Make a new one.` : "Lost the secret? Make a new one."}</p>
      )}
      {shop.status !== "disconnected" ? (
        <form action={newHookSecretAction} className="mt-1">
          <Hidden brandId={brandId} connectionId={shop.id} />
          <button className={quietLink}>Make a new webhook secret</button>
        </form>
      ) : null}
    </div>
  );
}

function Diagnostic({ brandId, shop }: { brandId: string; shop: PanelShop }) {
  const d = shop.diagnostic;
  const r = d?.report ?? {};
  const classes = r.classes ?? null;
  const currencies = r.money?.currencies ?? {};
  return (
    <div className="mt-4 border-t border-rule pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold">{d ? `Report from ${d.sampleSize ?? 0} recent orders (${when(d.at)})` : "Report from 30 recent orders"}</h4>
        {d && d.state !== "done" ? <Tag tone="stop">The order ids did not behave as documented</Tag> : null}
      </div>
      {!d ? <p className="mt-1 text-ink-soft">The report runs on the Mac as soon as the key is checked.</p> : null}
      {shop.routes.length ? (
        <ul className="mt-2 space-y-1">
          {shop.routes.map((x) => (
            <li key={x.route} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="font-medium">{x.label} orders {x.orders}</span>
              <span className="text-ink-soft">matched {x.matched} · {x.verdict}{x.state === "verified" ? " · confirmed" : ""}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {classes ? (
        <p className="mt-2 text-ink-soft">
          {Object.entries(classes).filter(([, v]) => v && v.count > 0).map(([k, v]) => `${CLASS_LABEL[k] ?? k} ${v.count}`).join(" · ") || "No orders in the sample."}
        </p>
      ) : null}
      {r.unknownAds && Object.values(r.unknownAds).some((n) => n > 0) ? (
        <p className="text-ink-soft">Unknown ads: {Object.entries(r.unknownAds).filter(([, n]) => n > 0).map(([k, n]) => `${UNKNOWN_AD_LABEL[k as keyof typeof UNKNOWN_AD_LABEL] ?? k} ${n}`).join(" · ")}</p>
      ) : null}
      {d ? (
        <p className="text-ink-soft">
          Currency: {Object.entries(currencies).map(([c, n]) => `${c} ${n}`).join(" · ") || "none"}{r.money?.unknownCurrency ? ` · unknown currency ${r.money.unknownCurrency}` : ""} · Status not recognised: {r.unknownStatusCodes?.length ?? 0}
        </p>
      ) : null}
      {shop.checkLines.length ? (
        <div className="mt-2">
          <p className="font-medium">Before counting this shop&apos;s money</p>
          <ul className="text-ink-soft">{shop.checkLines.map((l) => <li key={l} className="break-words">{l}</li>)}</ul>
        </div>
      ) : null}
      {classes ? (
        <details className="mt-1">
          <summary className="min-h-11 cursor-pointer underline underline-offset-2">See the orders</summary>
          <ul className="mt-1 space-y-1">
            {Object.entries(classes).filter(([, v]) => v && v.count > 0).map(([k, v]) => (
              <li key={k} className="break-words"><span className="text-ink-soft">{CLASS_LABEL[k] ?? k}:</span> {v.orders.join(", ")}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {shop.routes.filter((x) => x.canConfirm).map((x) => (
          <form key={x.route} action={confirmRouteAction}>
            <Hidden brandId={brandId} connectionId={shop.id} />
            <input type="hidden" name="route" value={x.route} />
            <Button tone="quiet" pendingLabel="Confirming…">{`Confirm route: ${x.label}`}</Button>
          </form>
        ))}
      </div>
      {shop.canRunDiagnostic ? (
        <form action={runDiagnosticAction} className="mt-2 flex flex-wrap items-end gap-2">
          <Hidden brandId={brandId} connectionId={shop.id} />
          <div className="min-w-0 flex-1 basis-56">
            <Field label="Order numbers to check (optional)" hint="Up to 30, separated by spaces or commas. Leave empty to read the 30 most recent orders.">
              <input name="refs" maxLength={1200} autoComplete="off" className={inputCls} />
            </Field>
          </div>
          <Button tone="quiet" pendingLabel="Queuing…">Run again</Button>
        </form>
      ) : null}
    </div>
  );
}

function Costs({ brandId, shop }: { brandId: string; shop: PanelShop }) {
  return (
    <details className="mt-4 border-t border-rule pt-3">
      <summary className="min-h-11 cursor-pointer font-semibold">Costs for contribution{shop.costs.length ? "" : ": needs your costs"}</summary>
      {shop.costs.map((c) => (
        <p key={`${c.effectiveDate}:${c.currency}`} className="mt-1 break-words text-ink-soft">
          From {c.effectiveDate} ({c.currency}): cost of goods {c.cogs} · outbound shipping {c.outboundShipping} · failed delivery {c.failedDelivery} · return {c.returnCost} · payment and COD fees {c.paymentFee} · other {c.otherVariable}
        </p>
      ))}
      <form action={saveCostsAction} className="mt-2 grid gap-3 sm:grid-cols-2">
        <Hidden brandId={brandId} connectionId={shop.id} />
        <Field label="Costs apply from"><input name="effectiveDate" type="date" required className={inputCls} /></Field>
        <Field label="Currency"><input name="currency" defaultValue={shop.defaultCurrency} required maxLength={3} className={inputCls} /></Field>
        <Field label="Cost of goods is counted">
          <select name="cogsBasis" className={inputCls} defaultValue="per_order">
            <option value="per_order">per order (amount)</option>
            <option value="percent">as a percentage of the sale</option>
          </select>
        </Field>
        <Field label="Cost of goods"><input name="cogsValue" inputMode="decimal" required className={inputCls} /></Field>
        <Field label="Outbound shipping per order"><input name="outboundShipping" inputMode="decimal" required className={inputCls} /></Field>
        <Field label="Cost of a failed delivery"><input name="failedDelivery" inputMode="decimal" required className={inputCls} /></Field>
        <Field label="Cost of a return"><input name="returnCost" inputMode="decimal" required className={inputCls} /></Field>
        <Field label="Payment and COD fees (%)"><input name="paymentFee" inputMode="decimal" required className={inputCls} /></Field>
        <Field label="Other costs per order"><input name="otherVariable" inputMode="decimal" required className={inputCls} /></Field>
        <div className="sm:col-span-2"><Button tone="quiet" pendingLabel="Saving…">Save costs</Button></div>
      </form>
    </details>
  );
}

function Shop({ data, shop }: { data: PosPanelData; shop: PanelShop }) {
  const tag = STATUS_TAG[shop.status] ?? { text: shop.status, tone: "neutral" as const };
  const accounts = data.accounts.filter((a) => shop.accounts.includes(a.metaId));
  return (
    <li className="rounded-[10px] border border-rule bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="min-w-0 break-words font-semibold">Shop: {shop.shop}</h4>
        <Tag tone={tag.tone}>{tag.text}</Tag>
      </div>
      <p className={`mt-1 ${shop.status === "needs_attention" ? "text-stop" : ""}`}>{shop.statusLine}</p>
      {shop.canCheckAgain ? (
        <form action={checkAgainAction} className="mt-1">
          <Hidden brandId={data.brandId} connectionId={shop.id} />
          <Button tone="quiet" pendingLabel="Queuing…">Run again</Button>
        </form>
      ) : null}

      <p className="mt-3">{shop.keySavedAt ? `Key saved on ${when(shop.keySavedAt)}` : "No key saved"}</p>
      <dl className="mt-1 grid gap-x-6 gap-y-1">
        <Row label="Webhook address"><code className="break-all font-mono text-[13px]">{shop.webhookUrl}</code></Row>
        <Row label="Header name"><code className="font-mono text-[13px]">{WEBHOOK_HEADER}</code></Row>
      </dl>
      {shop.webhookLine ? <p className={`mt-1 ${shop.webhookLine.includes("Nothing in a day") ? "text-amber" : "text-ink-soft"}`}>{shop.webhookLine}</p> : null}
      <Secret brandId={data.brandId} shop={shop} />

      <dl className="mt-3 grid gap-x-6 gap-y-1">
        {shop.reconcileLine ? <Row label="Orders">{shop.reconcileLine}</Row> : null}
        <Row label="Ad accounts that can earn credit">{accounts.map((a) => `${a.name}${a.currency ? ` (${a.currency})` : ""}`).join(", ") || "none"}</Row>
      </dl>
      {shop.countMismatchDays.map((d) => <p key={d} className="mt-1 text-amber">{d}: needs a re-read</p>)}
      {shop.canSync ? (
        <form action={syncNowAction} className="mt-2">
          <Hidden brandId={data.brandId} connectionId={shop.id} />
          <Button tone="quiet" pendingLabel="Queuing…">Sync now</Button>
        </form>
      ) : null}

      <div className="mt-4 border-t border-rule pt-3">
        <h4 className="font-semibold">Amounts</h4>
        {shop.amountsLine ? <p className="mt-1">{shop.amountsLine}</p> : <p className="mt-1 text-ink-soft">Three sample orders appear here after the first report.</p>}
        {!shop.moneyConfirmedAt && shop.samples.length ? (
          <ul className="mt-1 space-y-1">
            {shop.samples.map((s, i) => <li key={i}>Order {s.displayRef}: {s.amount}, placed {s.placedManila}</li>)}
          </ul>
        ) : null}
        {shop.canConfirmAmounts ? (
          <form action={confirmAmountsAction} className="mt-2">
            <Hidden brandId={data.brandId} connectionId={shop.id} />
            <Button tone="quiet" pendingLabel="Confirming…">Yes, these match POS</Button>
          </form>
        ) : null}
      </div>

      <Diagnostic brandId={data.brandId} shop={shop} />
      <Costs brandId={data.brandId} shop={shop} />

      <div className="mt-4 flex flex-wrap items-end gap-3 border-t border-rule pt-3">
        <form action={replaceKeyAction} className="flex min-w-0 flex-1 basis-64 flex-wrap items-end gap-2">
          <Hidden brandId={data.brandId} connectionId={shop.id} />
          <div className="min-w-0 flex-1 basis-48">
            <Field label="Replace key"><input name="apiKey" type="password" autoComplete="off" required maxLength={512} className={inputCls} /></Field>
          </div>
          <Button tone="quiet" pendingLabel="Saving…">Replace key</Button>
        </form>
        {shop.canPause ? (
          <form action={pausePosAction}><Hidden brandId={data.brandId} connectionId={shop.id} /><Button tone="quiet" pendingLabel="Pausing…">Pause</Button></form>
        ) : null}
        {shop.canResume ? (
          <form action={resumePosAction}><Hidden brandId={data.brandId} connectionId={shop.id} /><Button pendingLabel="Resuming…">Resume</Button></form>
        ) : null}
        <form action={disconnectPosAction} className="flex min-w-0 flex-wrap items-end gap-2">
          <Hidden brandId={data.brandId} connectionId={shop.id} />
          <div className="min-w-0 basis-48">
            <Field label={DISCONNECT_TYPED.replace(/\.$/, "")}>
              <input name="typed" autoComplete="off" required maxLength={12} className={inputCls} />
            </Field>
          </div>
          <Button tone="stop" pendingLabel="Disconnecting…">Disconnect</Button>
        </form>
      </div>
    </li>
  );
}

function Disconnected({ data, shop }: { data: PosPanelData; shop: PanelShop }) {
  const retired = data.retired.some((r) => r.connectionId === shop.id);
  return (
    <li className="rounded-[10px] border border-rule p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="min-w-0 break-words font-semibold">Shop: {shop.shop}</h4>
        <Tag>{retired ? "Disconnected, replaced" : "Disconnected"}</Tag>
      </div>
      <p className="mt-1">
        {shop.orders} imported orders are kept.{" "}
        {shop.moneyConfirmedAt ? `Amounts: confirmed by you on ${when(shop.moneyConfirmedAt)}.` : "Their amounts are not confirmed, so amounts that include them are not shown."}
        {retired ? "" : " Days after it stopped read as not synced until it is removed or connected again."}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        {shop.canConfirmAmounts ? (
          <form action={confirmAmountsAction}><Hidden brandId={data.brandId} connectionId={shop.id} /><Button tone="quiet" pendingLabel="Confirming…">Confirm its amounts</Button></form>
        ) : null}
        <form action={removeShopAction} className="flex min-w-0 flex-wrap items-end gap-2">
          <Hidden brandId={data.brandId} connectionId={shop.id} />
          <div className="min-w-0 basis-48">
            <Field label="Type DELETE to remove this shop and its imported orders">
              <input name="typed" autoComplete="off" required maxLength={10} className={inputCls} />
            </Field>
          </div>
          <Button tone="stop" pendingLabel="Removing…">Remove shop</Button>
        </form>
      </div>
    </li>
  );
}

export function PancakePanel({ brandName, data, msg, error }: {
  brandName: string;
  data: PosPanelData;
  msg?: string;
  error?: string;
}) {
  const on = data.settings.enabled;
  const anyConfirmedActive = data.shops.some((s) => s.status === "active" && s.moneyConfirmedAt);
  return (
    <section id={`pancake-${data.brandId}`} aria-labelledby={`pancake-${data.brandId}-title`} className="mt-10">
      <h2 id={`pancake-${data.brandId}-title`} className="text-lg font-semibold">Pancake POS · {brandName}</h2>
      <p className="mt-1 max-w-3xl text-sm text-ink-soft">
        Ads Pilot can read this brand&apos;s orders from Pancake POS with a read-only key and match them to the ads they came from, so spend sits beside the sales that were actually collected. It never changes anything in Pancake or in Meta.
      </p>
      {msg || error ? <div className="mt-3"><FlashMessages msg={msg} error={error} /></div> : null}

      {!on ? (
        <form action={enableAttributionAction} className="mt-3">
          <Hidden brandId={data.brandId} />
          <input type="hidden" name="on" value="1" />
          <Button pendingLabel="Turning on…">Turn on sales from Pancake POS</Button>
        </form>
      ) : (
        <div className="mt-3 space-y-4 text-sm">
          {data.macLine ? <p className="text-amber">{data.macLine}</p> : null}
          {data.shops.length ? (
            <ul className="space-y-4">{data.shops.map((s) => <Shop key={s.id} data={data} shop={s} />)}</ul>
          ) : (
            <div className="rounded-[10px] border border-rule bg-card p-4"><ConnectForm data={data} title="Connect a Pancake POS shop" /></div>
          )}
          {data.shops.length ? (
            <details className="rounded-[10px] border border-rule p-4">
              <summary className="min-h-11 cursor-pointer font-medium">Connect another shop</summary>
              <ConnectForm data={data} title="Another Pancake POS shop" />
            </details>
          ) : null}

          {data.disconnected.length ? (
            <div>
              <h3 className="font-semibold">Disconnected shops</h3>
              {data.retired.length ? <p className="mt-1 text-ink-soft">Replaced by a connected shop: {data.retired.map((r) => r.shop).join(", ")}.</p> : null}
              <ul className="mt-2 space-y-3">{data.disconnected.map((s) => <Disconnected key={s.id} data={data} shop={s} />)}</ul>
            </div>
          ) : null}

          {data.crmLine ? <p>{data.crmLine}</p> : null}

          <div className="rounded-[10px] border border-rule bg-card p-4">
            <h3 className="font-semibold">Tags on your ads (from the last Meta sync)</h3>
            {data.tagAudit.total === 0 ? <p className="mt-1 text-ink-soft">Not checked yet. The check runs with the next data refresh.</p> : (
              <p className="mt-1">{TAG_STATES.filter((s) => data.tagAudit.counts[s] > 0).map((s) => `${data.tagAudit.labels[s]} ${data.tagAudit.counts[s]}`).join(" · ")}</p>
            )}
            {data.tagAudit.existingPost.line ? (
              <>
                <p className="mt-1">{data.tagAudit.existingPost.line}</p>
                <details className="mt-1">
                  <summary className="min-h-11 cursor-pointer underline underline-offset-2">See which ads</summary>
                  <ul className="mt-1 space-y-1">
                    {data.tagAudit.existingPost.ads.map((a) => (
                      <li key={a.adMetaId} className="break-words">{a.name} <span className="text-ink-soft">· {a.label} · {a.mark}</span></li>
                    ))}
                  </ul>
                  {data.tagAudit.existingPost.more > 0 ? <p className="mt-1 text-ink-soft">and {data.tagAudit.existingPost.more} more</p> : null}
                  <p className="mt-1 text-ink-soft">Ads Pilot keeps these posts as they are and never changes their tags.</p>
                </details>
              </>
            ) : null}
            {data.tagAudit.handMadeNotTracked > 0 ? (
              <p className="mt-1 text-ink-soft">{data.tagAudit.handMadeNotTracked} ads made by hand in Ads Manager are not tracked per ad. Change their URL tags in Ads Manager; Ads Pilot never changes them.</p>
            ) : null}
          </div>

          <div className="rounded-[10px] border border-rule bg-card p-4">
            <h3 className="font-semibold">Source for sales and profit</h3>
            {data.settings.purchaseAuthority === "pos" ? (
              <>
                <p className="mt-1">Pancake POS is the source for sales and profit. {AUTOPILOT_KEEPS_CRM}</p>
                <form action={setAuthorityAction} className="mt-2">
                  <Hidden brandId={data.brandId} />
                  <input type="hidden" name="authority" value="crm" />
                  <Button tone="quiet" pendingLabel="Switching…">Use the CRM import again</Button>
                </form>
              </>
            ) : (
              <>
                <p className="mt-1">The CRM import is the source for sales and profit. Pancake figures are shown beside it, labelled.</p>
                <p className="mt-1">Switching changes the figures you see. {AUTOPILOT_KEEPS_CRM}</p>
                <form action={setAuthorityAction} className="mt-2 space-y-2">
                  <Hidden brandId={data.brandId} />
                  <input type="hidden" name="authority" value="pos" />
                  <label className="flex min-h-11 items-start gap-2">
                    <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
                    <span>I checked the sample amounts. Pancake should be the source for sales and profit; the CRM import stops counting for them.</span>
                  </label>
                  {!anyConfirmedActive ? <p className="text-ink-soft">Confirm the sample amounts first.</p> : null}
                  <Button pendingLabel="Switching…">Use Pancake for sales and profit</Button>
                </form>
              </>
            )}
          </div>

          <form action={enableAttributionAction}>
            <Hidden brandId={data.brandId} />
            <input type="hidden" name="on" value="0" />
            <button className={`${BTN.quiet}`}>Turn off sales from Pancake POS</button>
          </form>
        </div>
      )}
    </section>
  );
}
