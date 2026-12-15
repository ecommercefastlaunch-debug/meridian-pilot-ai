import { requireUser } from "@/server/session";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { money, num } from "@/ui/format";
import { creativeReport, type CreativeRow } from "@/domain/creative";
import { signedReadUrl } from "@/media/storage";
import { appNow } from "@/lib/clock";
import { readScope } from "@/ui/scope";
import { posCreatives } from "@/ui/pos-data";
import { PosCreativeTable } from "@/ui/pos-blocks";

const rate = (n: number | null, d: number) => (n === null ? "Unavailable" : d === 0 ? "No impressions" : `${((n / d) * 100).toFixed(1)}% (${num(n)} of ${num(d)})`);

export default async function Creative({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ days?: string; acct?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  // the Pancake POS columns follow the accounts and dates chosen in the top bar, as the library does
  const scope = await readScope(brandId, ctx.accounts, sp);
  const days = Math.min(90, Math.max(3, Number(sp.days ?? 14) || 14));
  const data = await brandRead(brandId, async (tx) => {
    const now = await appNow(tx);
    const until = now.toISOString().slice(0, 10);
    const since = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const report = await creativeReport(tx, brandId, since, until);
    const segs = await tx<{ id: string; transcript: { segments?: Array<{ start_ms: number; text: string }> } | null }[]>`select id, transcript from videos where id = any(${report.rows.map((r) => r.video_id)})`;
    const [brief] = await tx<{ title: string; opening_line: string; variable_to_change: string; body: string }[]>`select title, opening_line, variable_to_change, body from creative_briefs where brand_id = ${brandId} order by created_at desc limit 1`;
    const pos = await posCreatives(tx, brandId, { accountIds: scope.accountIds, from: scope.w.since, to: scope.w.until }, now);
    return { ...report, since, until, segs, brief, pos };
  });
  const thumbs = new Map(await Promise.all(data.rows.filter((r) => r.thumbnail_key).map(async (r) => [r.ad_meta_id, await signedReadUrl(r.thumbnail_key!, 900)] as const)));
  const groups = new Map<string, CreativeRow[]>();
  for (const r of data.rows) groups.set(r.footage_group, [...(groups.get(r.footage_group) ?? []), r]);
  const opening = (videoId: string) => (data.segs.find((s) => s.id === videoId)?.transcript?.segments ?? []).filter((s) => s.start_ms < 3000).map((s) => s.text).join(" ");
  return (
    <>
      <PageHead title="Creative performance" intro={`How each video's first three seconds performed, ${data.since} to ${data.until}. Rates show their denominator. Paid enrollments come from your CRM, never from Claude, and are left blank when payment tracking is not healthy.`} />
      {data.pos.on ? (
        <PosCreativeTable rows={data.pos.rows} names={data.pos.names} error={data.pos.error} rangeLabel={scope.rangeLabel}
          detailHref={(id) => `/b/${brandId}/creatives?${new URLSearchParams({ open: id, ...(sp.days ? { days: sp.days } : {}), ...(sp.acct ? { acct: sp.acct } : {}) }).toString()}`} />
      ) : null}
      {data.paidTracking !== "healthy" ? <Notice tone="warn" title={`Payment tracking is ${data.paidTracking.replace("_", " ")}`}>Paid enrollments per ad are unknown for this period, so “few paid enrollments” cannot be judged yet.</Notice> : null}
      {data.rows.length === 0 ? <Empty title="No launched ads yet">Ads appear here once a scheduled test has been created in Meta and Insights have synced.</Empty> : [...groups.entries()].map(([g, rows]) => (
        <Panel key={g} title={`Footage: ${rows[0].filename}`} className="mb-4">
          <div className="grid gap-4 md:grid-cols-3">
            {rows.map((r) => (
              <figure key={r.ad_meta_id} className="rounded border border-rule p-2 text-sm">
                {thumbs.get(r.ad_meta_id) ? <img src={thumbs.get(r.ad_meta_id)} alt={`Opening frame of ${r.filename}`} className="aspect-[9/16] w-full rounded object-cover" /> : <div className="aspect-[9/16] w-full rounded bg-rule" />}
                <figcaption className="mt-2 grid gap-1">
                  <p className="font-medium">{r.headline}</p>
                  <div className="flex flex-wrap gap-1">{r.hook_tag ? <Tag>{r.hook_tag}</Tag> : null}{r.flags.map((f) => <Tag key={f} tone="warn">{f}</Tag>)}</div>
                  <p className="text-xs text-ink-soft">First 3 s said: “{opening(r.video_id) || r.opening_line || "no speech detected"}”</p>
                  {r.first3s ? <p className="text-xs text-ink-soft">First 3 s shows: {r.first3s}</p> : null}
                  <dl className="grid grid-cols-[8rem_1fr] gap-x-2 text-xs">
                    <dt>Spend</dt><dd>{money(r.spend_minor, r.currency)}</dd>
                    <dt>3-second views</dt><dd>{rate(r.v3s, r.impressions)}</dd>
                    <dt>Completed</dt><dd>{rate(r.p100, r.impressions)}</dd>
                    <dt>Link clicks</dt><dd>{rate(r.link_clicks, r.impressions)}</dd>
                    <dt>Registrations</dt><dd>{num(r.registrations)}</dd>
                    <dt>Paid enrollments</dt><dd>{r.paid === null ? "Unknown (tracking)" : num(r.paid)}</dd>
                  </dl>
                </figcaption>
              </figure>
            ))}
          </div>
        </Panel>
      ))}
      {data.brief ? <Panel title="Next brief from the Media Buyer"><p className="font-medium">{data.brief.title}</p><p className="text-sm">Open with “{data.brief.opening_line}”. Change only: {data.brief.variable_to_change}.</p><p className="mt-1 whitespace-pre-line text-sm text-ink-soft">{data.brief.body}</p></Panel> : null}
    </>
  );
}
