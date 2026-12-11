import { deleteBrandAccountAction, removeAssetAction, saveBrandAccountAction } from "@/app/actions";
import type { BrandSetup } from "@/ui/asset-choices";
import { AccountForm } from "@/ui/account-form";
import { FlashMessages, Tag } from "@/ui/components";

const KIND: Record<string, string> = { ad_account: "Ad account", page: "Facebook Page", dataset: "Pixel" };

function nextName(names: string[]): string {
  const taken = new Set(names.map((n) => n.trim().toLowerCase()));
  let n = names.length + 1;
  while (taken.has(`account ${n}`)) n++;
  return `Account ${n}`;
}

/**
 * One brand's Meta setup: its named accounts, each with one Business Manager, ad account, Facebook Page
 * and pixel, and a form to add another. Read-only where canEdit is false (Brand setup).
 */
export function BrandAssetSetup({ brandId, brandName, data, base, canEdit, editId, msg, error }: {
  brandId: string; brandName: string; data: BrandSetup;
  /** Where forms return to, without the #brand anchor, e.g. /connections?b=… */
  base: string; canEdit: boolean;
  /** The account being edited, if any. */
  editId?: string;
  msg?: string; error?: string;
}) {
  const anchor = `#brand-${brandId}`;
  const returnTo = `${base}${anchor}`;
  const lists = { businesses: data.businesses, adAccounts: data.adAccounts, pages: data.pages, pixels: data.pixels };
  const idOf = (list: { id: string; metaId: string }[], metaId: string | null | undefined) => (metaId ? (list.find((c) => c.metaId === metaId)?.id ?? "") : "");
  const editing = canEdit ? data.accounts.find((a) => a.id === editId) : undefined;
  return (
    <section id={`brand-${brandId}`} aria-labelledby={`brand-${brandId}-title`} className="rounded-md border border-rule bg-card p-4">
      <h3 id={`brand-${brandId}-title`} className="text-base font-semibold">{brandName} <span className="font-normal text-ink-soft">({data.accounts.length} account{data.accounts.length === 1 ? "" : "s"})</span></h3>
      {msg || error ? <div className="mt-2"><FlashMessages msg={msg} error={error} /></div> : null}

      <ul className="mt-3 space-y-3">
        {data.accounts.map((a) => (
          <li key={a.id} className="rounded border border-rule p-3">
            {editing?.id === a.id ? (
              <>
                <p className="mb-3 text-sm font-medium">Edit {a.name}</p>
                <AccountForm action={saveBrandAccountAction} brandId={brandId} brandName={brandName} returnTo={returnTo} cancelHref={`${base}${anchor}`} defaultName={a.name} {...lists}
                  initial={{ id: a.id, name: a.name, businessId: a.businessId ?? "_none", adAccountId: idOf(data.adAccounts, a.adAccount.metaId), pageId: idOf(data.pages, a.page.metaId), pixelId: idOf(data.pixels, a.pixel?.metaId) }} />
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <p className="font-medium">{a.name}</p>
                  {a.adAccount.verification ? <Tag tone={a.adAccount.verification === "verified" ? "ok" : a.adAccount.verification === "failed" ? "stop" : "warn"}>{a.adAccount.verification === "verified" ? "checked with Meta" : a.adAccount.verification === "failed" ? "check failed" : "checking"}</Tag> : null}
                  {canEdit ? (
                    <span className="ml-auto flex items-center gap-4 text-sm">
                      <a href={`${base}&edit=${a.id}${anchor}`} aria-label={`Edit ${a.name}`} className="underline underline-offset-2">Edit</a>
                      <form action={deleteBrandAccountAction}>
                        <input type="hidden" name="brandId" value={brandId} />
                        <input type="hidden" name="returnTo" value={returnTo} />
                        <input type="hidden" name="accountId" value={a.id} />
                        <button aria-label={`Delete ${a.name}`} className="text-stop underline underline-offset-2">Delete</button>
                      </form>
                    </span>
                  ) : null}
                </div>
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[9rem_1fr]">
                  <dt className="text-ink-soft">Business Manager</dt><dd className="min-w-0 break-words">{a.businessLabel}</dd>
                  <dt className="text-ink-soft">Ad account</dt><dd className="min-w-0 break-words">{a.adAccount.name ?? "No longer listed by Meta"} <span className="text-ink-soft">{a.adAccount.metaId}{a.adAccount.currency ? ` · ${a.adAccount.currency}` : ""}</span></dd>
                  <dt className="text-ink-soft">Facebook Page</dt><dd className="min-w-0 break-words">{a.page.name ?? "No longer listed by Meta"} <span className="text-ink-soft">{a.page.metaId}</span></dd>
                  <dt className="text-ink-soft">Pixel</dt><dd className="min-w-0 break-words">{a.pixel ? <>{a.pixel.name ?? "No longer listed by Meta"} <span className="text-ink-soft">{a.pixel.metaId}</span></> : <span className="text-ink-soft">None</span>}</dd>
                </dl>
              </>
            )}
          </li>
        ))}
        {data.accounts.length === 0 ? <li className="text-sm text-ink-soft">No accounts yet.</li> : null}
      </ul>

      {canEdit && !editing ? (
        data.accounts.length === 0 ? (
          <div className="mt-4 border-t border-rule pt-4">
            <p className="mb-3 text-sm font-medium">Add the first account</p>
            <AccountForm action={saveBrandAccountAction} brandId={brandId} brandName={brandName} returnTo={returnTo} defaultName="Account 1" {...lists} />
          </div>
        ) : (
          <details className="mt-4 border-t border-rule pt-4">
            <summary className="cursor-pointer text-sm font-medium">Add another account</summary>
            <div className="mt-3">
              <AccountForm action={saveBrandAccountAction} brandId={brandId} brandName={brandName} returnTo={returnTo} defaultName={nextName(data.accounts.map((a) => a.name))} {...lists} />
            </div>
          </details>
        )
      ) : null}

      {data.loose.length ? (
        <div className="mt-4 border-t border-rule pt-3">
          <p className="text-sm font-medium">Added before accounts existed</p>
          <p className="text-xs text-ink-soft">Not part of any account. Ad accounts here still sync. Put them in an account, or remove them.</p>
          <ul className="mt-2 space-y-1.5 text-sm">
            {data.loose.map((g) => (
              <li key={g.grant_id} className="flex flex-wrap items-center gap-x-2">
                <span className="min-w-0 break-words">{KIND[g.kind] ?? g.kind}: {g.name ?? "No longer listed by Meta"} <span className="text-ink-soft">{g.meta_id}</span></span>
                {canEdit ? (
                  <form action={removeAssetAction} className="ml-auto">
                    <input type="hidden" name="brandId" value={brandId} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <input type="hidden" name="grantId" value={g.grant_id} />
                    <button aria-label={`Remove ${g.name ?? g.meta_id} from ${brandName}`} className="text-xs text-stop underline underline-offset-2">Remove</button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
