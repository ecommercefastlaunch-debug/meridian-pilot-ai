import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, PageHead, Panel, Tag } from "@/ui/components";
import { addResearchAction, deleteResearchAction } from "@/app/actions-insights";

export default async function Research({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string; tag?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const data = await brandRead(brandId, async (tx) => ({
    refs: await tx<{ id: string; url: string; library_id: string | null; advertiser: string | null; seen_on: string | null; tags: string[]; hook_note: string; offer_note: string; observation: string; hypothesis: string | null; experiment_id: string | null }[]>`
      select id, url, library_id, advertiser, seen_on::text, tags, hook_note, offer_note, observation, hypothesis, experiment_id from research_refs where brand_id = ${brandId} ${sp.tag ? tx`and ${sp.tag} = any(tags)` : tx``} order by created_at desc limit 100`,
    experiments: await tx<{ id: string; name: string }[]>`select id, name from experiments where brand_id = ${brandId} order by created_at desc limit 20`,
  }));
  const canEdit = ctx.role === "owner" || ctx.role === "operator";
  const back = `/b/${brandId}/settings/research`;
  return (
    <>
      <PageHead title="Research" intro="Ads you saw in the Meta Ad Library, with your own notes and the test idea they inspired. Links are added by hand; the dashboard does not scrape the Ad Library, does not know other advertisers' results, and never reuses their footage." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {data.refs.length === 0 ? <Empty title="No references yet">Paste an Ad Library link below with what you noticed about its hook and offer.</Empty> : (
        <div className="grid gap-3 md:grid-cols-2">
          {data.refs.map((r) => (
            <Panel key={r.id} title={r.advertiser ?? r.library_id ?? "Reference"} aside={r.seen_on ? <span className="text-xs text-ink-soft">seen {r.seen_on}</span> : null}>
              <a className="break-all text-sm underline" href={r.url} target="_blank" rel="noreferrer noopener">Open in Ad Library</a>
              <div className="mt-1 flex flex-wrap gap-1">{r.tags.map((t) => <a key={t} href={`?tag=${encodeURIComponent(t)}`}><Tag>{t}</Tag></a>)}</div>
              {r.hook_note ? <p className="mt-2 text-sm"><strong>Hook:</strong> {r.hook_note}</p> : null}
              {r.offer_note ? <p className="text-sm"><strong>Offer:</strong> {r.offer_note}</p> : null}
              {r.observation ? <p className="text-sm"><strong>Observed:</strong> {r.observation}</p> : null}
              {r.hypothesis ? <p className="text-sm"><strong>Our hypothesis:</strong> {r.hypothesis}{r.experiment_id ? <> · <a className="underline" href={`/b/${brandId}/campaigns/experiments/${r.experiment_id}`}>linked test</a></> : null}</p> : null}
              {canEdit ? <form action={deleteResearchAction} className="mt-2"><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={back} /><input type="hidden" name="refId" value={r.id} /><button className="text-xs underline">Remove</button></form> : null}
            </Panel>
          ))}
        </div>
      )}
      {canEdit ? (
        <Panel title="Add a reference" className="mt-6">
          <form action={addResearchAction} className="grid max-w-xl gap-2">
            <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={back} />
            <Field label="Ad Library link"><input className={inputCls} name="url" required placeholder="https://www.facebook.com/ads/library/?id=…" /></Field>
            <Field label="Advertiser"><input className={inputCls} name="advertiser" /></Field>
            <Field label="Date seen"><input className={inputCls} name="seenOn" type="date" /></Field>
            <Field label="Tags (comma separated)"><input className={inputCls} name="tags" placeholder="ugc, taglish, price-hook" /></Field>
            <Field label="What the hook does"><input className={inputCls} name="hookNote" /></Field>
            <Field label="What the offer is"><input className={inputCls} name="offerNote" /></Field>
            <Field label="Other observations"><textarea className={inputCls} name="observation" /></Field>
            <Field label="Hypothesis to test in our own footage"><input className={inputCls} name="hypothesis" /></Field>
            <Field label="Link to one of our tests (optional)"><select className={inputCls} name="experimentId"><option value="">None</option>{data.experiments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field>
            <Button>Save reference</Button>
          </form>
        </Panel>
      ) : null}
    </>
  );
}
