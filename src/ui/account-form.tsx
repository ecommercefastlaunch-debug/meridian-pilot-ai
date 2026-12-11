"use client";

import { useMemo, useState } from "react";
import { filterFor, type BusinessChoice, type Choice } from "@/ui/account-filter";
import { BTN, inputCls } from "@/ui/components";
import { SearchSelect } from "@/ui/search-select";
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
    const taken = !!a.takenBy && a.id !== initial?.adAccountId;
    const bits = [a.name, a.metaId, a.currency, a.status, taken ? `used by ${a.takenBy}` : null].filter(Boolean);
    return { value: a.id, text: bits.join(" · "), disabled: taken };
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
      <SearchSelect id={`bm-${key}`} name="businessId" label="1. Business Manager" searchLabel="Search Business Managers" required value={bm} onChange={pickBm}
        placeholder="Choose a Business Manager…"
        groups={[{ options: businesses.map((b) => ({
          value: b.id, disabled: b.adAccounts === 0,
          // typing an ad account's name or ID finds the Business Manager that owns it
          keywords: adAccounts.filter((a) => (a.businessId ?? "_none") === b.id).map((a) => `${a.name} ${a.metaId}`).join(" "),
          text: `${b.label}${b.id !== "_none" && !b.label.endsWith(b.id) ? ` · ${b.id}` : ""} (${b.adAccounts === 0 ? "no ad accounts" : `${b.adAccounts} ad account${b.adAccounts === 1 ? "" : "s"}`}${b.member || b.id === "_none" ? "" : ", you are not in it"})`,
        })) }]} />
      <SearchSelect id={`ad-${key}`} name="adAccountId" label="2. Ad account" searchLabel="Search ad accounts" required value={ad} onChange={pickAd} disabled={!f}
        placeholder={f ? `Choose one of ${f.adAccounts.length}…` : "Choose a Business Manager first"}
        groups={[{ options: (f?.adAccounts ?? []).map(adOption) }]} />
      <SearchSelect id={`page-${key}`} name="pageId" label="3. Facebook Page" searchLabel="Search Pages" required value={page} onChange={setPage} disabled={!f}
        placeholder={f ? "Choose a Page…" : "Choose a Business Manager first"}
        groups={f ? [
          { label: "In this Business Manager", options: f.pagesOwn.map((p) => ({ value: p.id, text: `${p.name} · ${p.metaId}` })) },
          { label: "Other Pages you can use", options: f.pagesOther.map((p) => ({ value: p.id, text: `${p.name} · ${p.metaId}` })) },
        ] : []} />
      <SearchSelect id={`px-${key}`} name="pixelId" label="4. Pixel" searchLabel="Search pixels" value={pixel} onChange={setPixel} disabled={!f || !ad}
        placeholder={!ad ? "Choose the ad account first" : f && f.pixelsOnAccount.length + f.pixelsOwn.length === 0 ? "No pixel found for this ad account" : "No pixel for now"}
        groups={f ? [
          { label: "On this ad account", options: f.pixelsOnAccount.map((p) => ({ value: p.id, text: `${p.name} · ${p.metaId}` })) },
          { label: "Other pixels in this Business Manager", options: f.pixelsOwn.map((p) => ({ value: p.id, text: `${p.name} · ${p.metaId}${p.seenOn ? ` · on ${p.seenOn}` : ""}` })) },
        ] : []} />
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <SubmitButton className={BTN.primary} pendingLabel="Saving…">{initial ? "Save account" : "Add account"}<span className="sr-only"> to {brandName}</span></SubmitButton>
        {cancelHref ? <a href={cancelHref} className="text-sm underline underline-offset-2">Cancel</a> : null}
      </div>
    </form>
  );
}
