import { requireUser } from "@/server/session";
import { markTrackingAction, saveBrandSetupAction, saveOfferAction } from "@/app/actions";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Field, FlashMessages, inputCls, PageHead, Panel, Tag } from "@/ui/components";
import { ago } from "@/ui/format";
import { brandAssets, loadWorkspace } from "@/ui/asset-choices";
import { BrandAssetSetup } from "@/ui/brand-assets";

interface Offer {
  id: string; name: string; description: string; offer_type: string; markets: string[]; approved_urls: string[]; language: string; price_minor: bigint | null; currency: string | null;
  approved_claims: Array<{ id: string; text: string }>; forbidden_phrases: string[]; special_ad_category: string; category_rationale: string;
  default_page_meta_id: string | null; default_ig_meta_id: string | null; conversion_event: string | null; dataset_meta_id: string | null;
}

const PRESETS = [
  { id: "ecommerce", title: "Ecommerce", text: "Judged on purchases and purchase value from Meta." },
  { id: "leadgen", title: "Lead generation", text: "Judged on qualified leads from your CRM; raw cost per lead when no CRM data is connected." },
  { id: "paid_training", title: "Paid training", text: "Registrations and paid enrollments are tracked separately; paid enrollments decide." },
];

function OfferForm({ brandId, o, disabled }: { brandId: string; o?: Offer; disabled: boolean }) {
  return (
    <form action={saveOfferAction} className="grid gap-3 md:grid-cols-2">
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/brand`} />
      <input type="hidden" name="offerId" value={o?.id ?? ""} />
      <fieldset disabled={disabled} className="contents">
        <Field label="Name"><input name="name" required defaultValue={o?.name} className={inputCls} /></Field>
        <Field label="Type">
          <select name="offerType" defaultValue={o?.offer_type ?? "course"} className={inputCls}>
            {["product", "lead_magnet", "course", "service", "event"].map((t) => <option key={t} value={t}>{t.replace("_", " ")}</option>)}
          </select>
        </Field>
        <Field label="Description"><textarea name="description" rows={2} defaultValue={o?.description} className={inputCls} /></Field>
        <Field label="Approved claims" hint='One per line as "id: claim". Copy may only use these.'>
          <textarea name="claims" rows={3} defaultValue={o?.approved_claims.map((c) => `${c.id}: ${c.text}`).join("\n")} className={inputCls} />
        </Field>
        <Field label="Approved landing pages" hint="Full https:// URLs, one per line."><textarea name="approvedUrls" rows={2} defaultValue={o?.approved_urls.join("\n")} className={inputCls} /></Field>
        <Field label="Phrases never to use" hint="One per line."><textarea name="forbidden" rows={2} defaultValue={o?.forbidden_phrases.join("\n")} className={inputCls} /></Field>
        <Field label="Markets" hint="Country codes, e.g. PH"><input name="markets" defaultValue={o?.markets.join(", ")} className={inputCls} /></Field>
        <Field label="Copy language">
          <select name="language" defaultValue={o?.language ?? "en"} className={inputCls}><option value="en">English</option><option value="taglish">Taglish</option></select>
        </Field>
        <Field label="Price"><input name="price" inputMode="decimal" defaultValue={o?.price_minor ? (Number(o.price_minor) / 100).toFixed(2) : ""} className={inputCls} /></Field>
        <Field label="Currency"><input name="currency" maxLength={3} defaultValue={o?.currency ?? "PHP"} className={inputCls} /></Field>
        <Field label="Facebook Page ID"><input name="pageId" defaultValue={o?.default_page_meta_id ?? ""} className={inputCls} /></Field>
        <Field label="Instagram account ID (optional)"><input name="igId" defaultValue={o?.default_ig_meta_id ?? ""} className={inputCls} /></Field>
        <Field label="Conversion event">
          <select name="conversionEvent" defaultValue={o?.conversion_event ?? ""} className={inputCls}>
            <option value="">Not set</option>
            {["purchase", "lead", "registration"].map((e) => <option key={e} value={e}>{e}</option>)}
          </select>
        </Field>
        <Field label="Dataset (pixel) ID"><input name="datasetId" defaultValue={o?.dataset_meta_id ?? ""} className={inputCls} /></Field>
        {o && o.special_ad_category !== "NONE" ? <p className="text-sm text-amber md:col-span-2">Special ad category: {o.special_ad_category}. {o.category_rationale}</p> : null}
        {!disabled ? <div className="md:col-span-2"><Button>{o ? "Save offer" : "Add offer"}</Button></div> : null}
      </fieldset>
    </form>
  );
}

export default async function Setup({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const isOwner = ctx.role === "owner";
  const { brand, offers, tracking } = await brandRead(brandId, async (tx) => ({
    brand: (await tx<{ outcome_preset: string | null; language: string; insights_retention_days: number; video_retention_days: number; crm_retention_days: number }[]>`
      select outcome_preset, language, insights_retention_days, video_retention_days, crm_retention_days from brands where id = ${brandId}`)[0],
    offers: await tx<Offer[]>`select * from offers where brand_id = ${brandId} and archived_at is null order by name`,
    tracking: await tx<{ signal: string; status: string; detail: string | null; last_event_at: Date | null }[]>`select signal, status, detail, last_event_at from tracking_health where brand_id = ${brandId} order by signal`,
  }));
  // everything the workspace's live Meta connections can see that this brand has not mapped yet
  const assets = brandAssets(await loadWorkspace(user.tenantId), brandId);
  const canTrack = isOwner || ctx.role === "operator";
  return (
    <>
      <PageHead title="Brand and offers" intro="What this brand sells, how results are measured, which Meta assets belong to it, and how long its data is kept." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      <div className="space-y-6">
        <Panel title="Measurement and data retention">
          <form action={saveBrandSetupAction} className="space-y-4">
            <input type="hidden" name="brandId" value={brandId} />
            <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/brand`} />
            <fieldset disabled={!isOwner} className="space-y-4">
              <div className="grid gap-3 md:grid-cols-3">
                {PRESETS.map((p) => (
                  <label key={p.id} className="flex gap-2 rounded border border-rule p-3 text-sm has-[:checked]:border-steel">
                    <input type="radio" name="preset" value={p.id} defaultChecked={brand.outcome_preset === p.id} className="mt-1" />
                    <span><strong>{p.title}</strong><span className="block text-ink-soft">{p.text}</span></span>
                  </label>
                ))}
              </div>
              <div className="grid gap-4 md:grid-cols-4">
                <Field label="Copy language"><select name="language" defaultValue={brand.language} className={inputCls}><option value="en">English</option><option value="taglish">Taglish</option></select></Field>
                <Field label="Keep ad data (days)" hint="At least 90."><input name="insightsDays" type="number" min={90} defaultValue={brand.insights_retention_days} className={inputCls} /></Field>
                <Field label="Keep unused videos (days)"><input name="videoDays" type="number" min={30} defaultValue={brand.video_retention_days} className={inputCls} /></Field>
                <Field label="Keep CRM events (days)"><input name="crmDays" type="number" min={30} defaultValue={brand.crm_retention_days} className={inputCls} /></Field>
              </div>
              {isOwner ? <Button>Save</Button> : null}
            </fieldset>
          </form>
        </Panel>

        <Panel title="Meta assets for this brand" aside={isOwner ? <a href={`/connections#brand-${brandId}`} className="text-sm underline underline-offset-2">Change on Connections</a> : undefined}>
          <p className="mb-3 text-sm text-ink-soft">Business Managers, ad accounts, Facebook Pages and pixels are set up per brand on the Connections page.</p>
          <BrandAssetSetup brandId={brandId} brandName={ctx.brand.name} data={assets} returnTo={`/b/${brandId}/settings/brand`} searching={false} canEdit={false} />
        </Panel>

        <Panel title="Tracking">
          <ul className="space-y-3 text-sm">
            {tracking.map((t) => (
              <li key={t.signal} className="flex flex-wrap items-center gap-2">
                <span className="min-w-40">{t.signal.replace("crm:", "CRM: ").replace(/_/g, " ")}</span>
                <Tag tone={t.status === "healthy" ? "ok" : t.status === "down" ? "stop" : "warn"}>{t.status}</Tag>
                <span className="text-ink-soft">last event {ago(t.last_event_at)}</span>
                {canTrack ? (
                  <form action={markTrackingAction} className="flex flex-wrap items-center gap-2">
                    <input type="hidden" name="brandId" value={brandId} />
                    <input type="hidden" name="returnTo" value={`/b/${brandId}/settings/brand`} />
                    <input type="hidden" name="signal" value={t.signal} />
                    <input type="hidden" name="status" value={t.status === "down" ? "healthy" : "down"} />
                    <label><span className="sr-only">Note</span><input name="note" required placeholder="Why" className="rounded border border-rule px-2 py-0.5 text-xs" /></label>
                    <button className="text-xs underline underline-offset-2">{t.status === "down" ? "Mark healthy" : "Mark down"}</button>
                  </form>
                ) : null}
              </li>
            ))}
            {tracking.length === 0 ? <li className="text-ink-soft">Signals appear after the first sync. CRM imports are sent to <code>/api/crm/{brandId}/events</code> with a signed header (see the operator guide).</li> : null}
          </ul>
        </Panel>

        <Panel title="Offers">
          <div className="space-y-6">
            {offers.map((o) => (
              <details key={o.id} className="rounded border border-rule p-3">
                <summary className="cursor-pointer font-medium">{o.name} <span className="font-normal text-ink-soft">· {o.approved_claims.length} approved claims · {o.approved_urls.length} landing pages</span></summary>
                <div className="mt-3"><OfferForm brandId={brandId} o={o} disabled={!isOwner} /></div>
              </details>
            ))}
            {isOwner ? (
              <details className="rounded border border-dashed border-rule p-3" open={offers.length === 0}>
                <summary className="cursor-pointer font-medium">Add an offer</summary>
                <div className="mt-3"><OfferForm brandId={brandId} disabled={false} /></div>
              </details>
            ) : null}
          </div>
        </Panel>
      </div>
    </>
  );
}
