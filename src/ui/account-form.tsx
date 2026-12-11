"use client";

import { useMemo, useState } from "react";
import { filterFor, type BusinessChoice, type Choice } from "@/ui/account-filter";
import { BTN, inputCls } from "@/ui/components";
import { SubmitButton } from "@/ui/submit-button";

export interface AccountFormInitial { id: string; name: string; businessId: string; adAccountId: string; pageId: string; pixelId: string }

/**
 * One brand account: a name, then a Business Manager, then one ad account, Page and pixel. Only the
 * chosen Business Manager's ad accounts are listed; the server checks the same rule again.
 */
export function AccountForm({ action, brandId, brandName, returnTo, cancelHref, defaultName, initial, businesses, adAccounts, pages, pixels }: {
  action: (fd: FormData) => Promise<void>;
  brandId: string; brandName: string; returnTo: string; cancelHref?: string; defaultName: string;
  initial?: AccountFormInitial;
  businesses: BusinessChoice[]; adAccounts: Choice[]; pages: Choice[]; pixels: Choice[];
}) {
  const [bm, setBm] = useState(initial?.businessId ?? "");
  const [ad, setAd] = useState(initial?.adAccountId ?? "");
  const [page, setPage] = useState(initial?.pageId ?? "");
  const [pixel, setPixel] = useState(initial?.pixelId ?? "");
  const adMeta = adAccounts.find((a) => a.id === ad)?.metaId ?? null;
  const f = useMemo(() => (bm ? filterFor({ adAccounts, pages, pixels }, bm, adMeta) : null), [bm, adMeta, adAccounts, pages, pixels]);
  const key = `${brandId}-${initial?.id ?? "new"}`;
  const pickBm = (v: string) => {
    setBm(v);
    // a different Business Manager means a different ad account and pixel; the Page may stay
    setAd("");
    setPixel("");
  };
  const pickAd = (v: string) => {
    setAd(v);
    const meta = adAccounts.find((a) => a.id === v)?.metaId;
    const on = pixels.filter((p) => p.parent === meta);
    setPixel(on.length === 1 ? on[0].id : "");
  };
  const adOption = (a: Choice) => {
    const taken = a.takenBy && a.id !== initial?.adAccountId;
    const bits = [a.name, a.metaId, a.currency, a.status, taken ? `used by ${a.takenBy}` : null].filter(Boolean);
    return <option key={a.id} value={a.id} disabled={!!taken}>{bits.join(" · ")}</option>;
  };

  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {initial ? <input type="hidden" name="accountId" value={initial.id} /> : null}
      <label className="grid gap-1 text-sm sm:col-span-2" htmlFor={`name-${key}`}>
        <span className="font-medium">Account name</span>
        <input id={`name-${key}`} name="name" required maxLength={60} defaultValue={initial?.name ?? defaultName} className={inputCls} />
      </label>
      <label className="grid gap-1 text-sm" htmlFor={`bm-${key}`}>
        <span className="font-medium">1. Business Manager</span>
        <select id={`bm-${key}`} name="businessId" required value={bm} onChange={(e) => pickBm(e.target.value)} className={inputCls}>
          <option value="" disabled>Choose a Business Manager…</option>
          {businesses.map((b) => (
            <option key={b.id} value={b.id} disabled={b.adAccounts === 0}>
              {b.label} ({b.adAccounts === 0 ? "no ad accounts" : `${b.adAccounts} ad account${b.adAccounts === 1 ? "" : "s"}`}{b.member || b.id === "_none" ? "" : ", you are not in it"})
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-sm" htmlFor={`ad-${key}`}>
        <span className="font-medium">2. Ad account</span>
        <select id={`ad-${key}`} name="adAccountId" required value={ad} onChange={(e) => pickAd(e.target.value)} disabled={!f} className={inputCls}>
          <option value="" disabled>{f ? `Choose one of ${f.adAccounts.length}…` : "Choose a Business Manager first"}</option>
          {f?.adAccounts.map(adOption)}
        </select>
      </label>
      <label className="grid gap-1 text-sm" htmlFor={`page-${key}`}>
        <span className="font-medium">3. Facebook Page</span>
        <select id={`page-${key}`} name="pageId" required value={page} onChange={(e) => setPage(e.target.value)} disabled={!f} className={inputCls}>
          <option value="" disabled>{f ? "Choose a Page…" : "Choose a Business Manager first"}</option>
          {f && f.pagesOwn.length ? <optgroup label="In this Business Manager">{f.pagesOwn.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.metaId}</option>)}</optgroup> : null}
          {f && f.pagesOther.length ? <optgroup label="Other Pages you can use">{f.pagesOther.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.metaId}</option>)}</optgroup> : null}
        </select>
      </label>
      <label className="grid gap-1 text-sm" htmlFor={`px-${key}`}>
        <span className="font-medium">4. Pixel</span>
        <select id={`px-${key}`} name="pixelId" value={pixel} onChange={(e) => setPixel(e.target.value)} disabled={!f || !ad} className={inputCls}>
          <option value="">{!ad ? "Choose the ad account first" : f && f.pixelsOnAccount.length + f.pixelsOwn.length === 0 ? "No pixel found for this ad account" : "No pixel for now"}</option>
          {f && f.pixelsOnAccount.length ? <optgroup label="On this ad account">{f.pixelsOnAccount.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.metaId}</option>)}</optgroup> : null}
          {f && f.pixelsOwn.length ? <optgroup label="Other pixels in this Business Manager">{f.pixelsOwn.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.metaId}{p.seenOn ? ` · on ${p.seenOn}` : ""}</option>)}</optgroup> : null}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <SubmitButton className={BTN.primary} pendingLabel="Saving…">{initial ? "Save account" : "Add account"}<span className="sr-only"> to {brandName}</span></SubmitButton>
        {cancelHref ? <a href={cancelHref} className="text-sm underline underline-offset-2">Cancel</a> : null}
      </div>
    </form>
  );
}
