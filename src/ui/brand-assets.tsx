import { mapAssetAction, removeAssetAction } from "@/app/actions";
import { ACCOUNT_STATUS, businessLabel, type BrandAssets, type PickGroup, type PickKind } from "@/ui/asset-choices";
import { Button, FlashMessages, inputCls, Tag } from "@/ui/components";

export const KIND_TITLE: Record<PickKind, string> = { business: "Business Managers", ad_account: "Ad accounts", page: "Facebook Pages", dataset: "Pixels" };
const KIND_ONE: Record<PickKind, string> = { business: "a Business Manager", ad_account: "an ad account", page: "a Facebook Page", dataset: "a pixel" };
const KIND_HINT: Record<PickKind, string> = {
  business: "Its ad accounts, Pages and pixels are listed first below.",
  ad_account: "Where this brand's ads run and spend is reported. One brand per ad account.",
  page: "The Pages this brand's ads run under.",
  dataset: "The pixels that tell Meta about purchases and sign-ups.",
};

function optionText(kind: PickKind, a: PickGroup["items"][number]): string {
  const bits = [a.name, a.metaId];
  if (kind === "ad_account") {
    if (a.currency) bits.push(a.currency);
    if (a.accountStatus !== null && a.accountStatus !== 1) bits.push(ACCOUNT_STATUS[a.accountStatus] ?? `status ${a.accountStatus}`);
    if (a.usedElsewhere) bits.push("used by another brand");
  }
  if (kind === "dataset" && a.seenOn) bits.push(`on ${a.seenOn}`);
  return bits.join(" · ");
}

/** One brand's Meta setup: what it has of each kind (with Remove), and a picker to add more. */
export function BrandAssetSetup({ brandId, brandName, data, returnTo, searching, canEdit, msg, error }: {
  brandId: string; brandName: string; data: BrandAssets; returnTo: string; searching: boolean; canEdit: boolean;
  /** The result of the last add or remove for this brand, shown inside its card. */
  msg?: string; error?: string;
}) {
  const kinds: PickKind[] = ["business", "ad_account", "page", "dataset"];
  return (
    <section id={`brand-${brandId}`} aria-labelledby={`brand-${brandId}-title`} className="rounded-md border border-rule bg-card p-4">
      <h3 id={`brand-${brandId}-title`} className="text-base font-semibold">{brandName}</h3>
      {msg || error ? <div className="mt-2"><FlashMessages msg={msg} error={error} /></div> : null}
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        {kinds.map((kind) => {
          const have = data.assigned[kind];
          const groups = data.choices[kind];
          const count = groups.reduce((n, g) => n + g.items.length, 0);
          const pickId = `pick-${brandId}-${kind}`;
          return (
            <div key={kind} className="rounded border border-rule p-3">
              <p className="text-sm font-medium">{KIND_TITLE[kind]} <span className="font-normal text-ink-soft">({have.length})</span></p>
              <p className="text-xs text-ink-soft">{KIND_HINT[kind]}</p>
              <ul className="mt-2 space-y-1.5 text-sm">
                {have.map((g) => (
                  <li key={g.grant_id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 break-words">{g.name ?? "No longer listed by Meta"} <span className="text-ink-soft">{g.meta_id}</span></span>
                    {kind !== "business" && g.businessId ? <span className="text-xs text-ink-soft">{businessLabel(g.businessId, g.businessName)}</span> : null}
                    {kind === "dataset" && g.seenOn ? <span className="text-xs text-ink-soft">on {g.seenOn}</span> : null}
                    {kind === "ad_account" ? <Tag tone={g.verification_status === "verified" ? "ok" : g.verification_status === "failed" ? "stop" : "warn"}>{g.verification_status === "verified" ? "checked with Meta" : g.verification_status === "failed" ? "check failed" : "checking"}</Tag> : null}
                    {canEdit ? (
                      <form action={removeAssetAction} className="ml-auto">
                        <input type="hidden" name="brandId" value={brandId} />
                        <input type="hidden" name="returnTo" value={returnTo} />
                        <input type="hidden" name="grantId" value={g.grant_id} />
                        <button className="text-xs text-stop underline underline-offset-2" aria-label={`Remove ${g.name ?? g.meta_id} from ${brandName}`}>Remove</button>
                      </form>
                    ) : null}
                  </li>
                ))}
                {have.length === 0 ? <li className="text-ink-soft">None yet.</li> : null}
              </ul>
              {canEdit ? (
                count === 0 ? <p className="mt-2 text-xs text-ink-soft">{searching ? "Nothing matches the search." : "Nothing else found. Reconnect Meta to look again."}</p> : (
                  <form action={mapAssetAction} className="mt-3 flex flex-wrap items-center gap-2 border-t border-rule pt-3">
                    <input type="hidden" name="brandId" value={brandId} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <label htmlFor={pickId} className="sr-only">Add {KIND_ONE[kind]} to {brandName}</label>
                    <select id={pickId} name="assetId" required defaultValue="" className={`${inputCls} min-w-0 flex-1`}>
                      <option value="" disabled>Add {KIND_ONE[kind]} ({count})…</option>
                      {groups.map((g) => (
                        <optgroup key={g.businessId ?? g.label} label={`${g.ofBrand ? "This brand's: " : ""}${g.label} (${g.items.length})`}>
                          {g.items.map((a) => <option key={a.id} value={a.id} disabled={a.usedElsewhere}>{optionText(kind, a)}</option>)}
                        </optgroup>
                      ))}
                    </select>
                    <Button tone="quiet">Add<span className="sr-only"> the chosen {KIND_ONE[kind].replace(/^an? /, "")} to {brandName}</span></Button>
                  </form>
                )
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
