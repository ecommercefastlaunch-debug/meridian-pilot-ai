import { requireUser } from "@/server/session";
import { brandRead, loadBrand, sql } from "@/ui/data";
import { Button, Empty, Field, FlashMessages, inputCls, Notice, PageHead, Panel, Tag } from "@/ui/components";
import { DriveUpload } from "@/ui/drive-upload";
import { money, when } from "@/ui/format";
import { env } from "@/lib/env";
import { signedReadUrl } from "@/media/storage";
import { createMappingAction, connectGoogleAction, verifyMappingAction, batchFromDriveAction, syncDriveAction, disableMappingAction } from "@/app/actions-schedule";

const FILE_TONE: Record<string, "ok" | "warn" | "stop" | "neutral"> = { imported: "ok", importing: "warn", discovered: "neutral", incomplete: "warn", unsupported: "stop", removed: "stop", access_lost: "stop", failed: "stop" };
const FILE_LABEL: Record<string, string> = { imported: "Ready", importing: "Importing", discovered: "Found", incomplete: "Upload not finished", unsupported: "Unsupported type", removed: "Removed from folder", access_lost: "No access", failed: "Import failed" };

export default async function DriveInbox({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  const canEdit = ctx.role === "owner" || ctx.role === "operator";
  const conns = await sql()<{ id: string; kind: string; identity_email: string; status: string; environment: string }[]>`select id, kind, identity_email, status, environment from google_connections where tenant_id = ${user.tenantId} and status = 'active' order by created_at`;
  const data = await brandRead(brandId, async (tx) => {
    const mappings = await tx<{ id: string; folder_id: string; folder_path: string[]; drive_id: string | null; status: string; access_check: { detail?: string; corrective?: string | null; checked_at?: string; identity?: string }; offer: string; template: string; template_id: string; account: string; page: string; url: string; currency: string; timezone: string; daily: bigint; duration: number; max_tests: number }[]>`
      select m.id, m.folder_id, m.folder_path, m.drive_id, m.status, m.access_check, o.name as offer, t.name as template, t.id as template_id, t.ad_account_meta_id as account, t.page_meta_id as page,
        t.destination_url as url, t.currency, t.timezone, t.test_daily_budget_minor as daily, t.duration_hours as duration, t.max_simultaneous_tests as max_tests
      from drive_mappings m join offers o on o.id = m.offer_id join launch_templates t on t.id = m.template_id where m.brand_id = ${brandId} and m.status <> 'disabled' order by m.created_at`;
    const files = await tx<{ id: string; mapping_id: string; name: string; status: string; status_detail: string | null; size_bytes: bigint | null; last_seen_at: Date; video_id: string | null; thumb: string | null; version_status: string | null; in_batch: boolean }[]>`
      select f.id, f.mapping_id, f.name, f.status, f.status_detail, f.size_bytes, f.last_seen_at, dv.video_id, v.thumbnail_key as thumb, dv.status as version_status,
        exists (select 1 from schedule_items si where si.video_id = dv.video_id) as in_batch
      from drive_files f left join drive_file_versions dv on dv.id = f.current_version_id left join videos v on v.id = dv.video_id
      where f.brand_id = ${brandId} order by f.last_seen_at desc limit 100`;
    const offers = await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} order by name`;
    const templates = await tx<{ id: string; name: string; offer_id: string }[]>`select id, name, offer_id from launch_templates where brand_id = ${brandId} and status = 'active' order by name`;
    return { mappings, files, offers, templates };
  });
  const demo = env().APP_ENV === "demo";
  const thumbs = new Map(await Promise.all(data.files.filter((f) => f.thumb).map(async (f) => [f.id, await signedReadUrl(f.thumb!, 900)] as const)));
  return (
    <>
      <PageHead title="Drive inbox" intro="Editors drop finished videos into a private Google Drive folder for each offer. New files are copied into private storage, checked, and grouped into a batch of scheduled tests for your approval. Files are never made public and Drive links are never sent to Meta." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {conns.length === 0 ? <Notice tone="warn" title="Google Drive is not connected">{demo ? "In demo mode you can use the simulated Drive below." : "Connect a service account (recommended) or a Google account with read access to the inbox folders. See docs/google-drive-setup.md."}</Notice> : null}
      {conns.some((c) => c.kind === "fixture") ? <Notice tone="warn" title="Simulated Drive">This connection is the built-in simulation used in demo mode and tests. It is not your Google Drive.</Notice> : null}

      {data.mappings.length ? (
        <div className="mb-6 grid gap-4 lg:grid-cols-2">
          {data.mappings.map((m) => (
            <Panel key={m.id} title={m.folder_path.join(" / ") || m.folder_id} aside={<Tag tone={m.status === "active" ? "ok" : m.status === "access_problem" ? "stop" : "warn"}>{m.status === "active" ? "Watching" : m.status === "access_problem" ? "Access problem" : "Checking access"}</Tag>}>
              <dl className="grid grid-cols-[9rem_1fr] gap-1 text-sm">
                <dt className="text-ink-soft">Offer</dt><dd>{m.offer}</dd>
                <dt className="text-ink-soft">Launch template</dt><dd>{m.template}</dd>
                <dt className="text-ink-soft">Ad account</dt><dd>{m.account}</dd>
                <dt className="text-ink-soft">Page</dt><dd>{m.page}</dd>
                <dt className="text-ink-soft">Destination</dt><dd className="break-all">{m.url}</dd>
                <dt className="text-ink-soft">Currency / zone</dt><dd>{m.currency} · {m.timezone}</dd>
                <dt className="text-ink-soft">Test allowance</dt><dd>{money(m.daily, m.currency)} a day for {m.duration} h, at most {m.max_tests} at once</dd>
                <dt className="text-ink-soft">Drive</dt><dd>{m.drive_id ? `Shared Drive ${m.drive_id}` : "My Drive"} · folder {m.folder_id}</dd>
              </dl>
              {m.access_check?.detail ? <p className="mt-2 text-sm">{m.access_check.detail}{m.access_check.corrective ? <><br /><strong>Fix:</strong> {m.access_check.corrective}</> : null} <span className="text-xs text-ink-soft">({when(m.access_check.checked_at)})</span></p> : null}
              {canEdit ? (
                <div className="mt-3 flex flex-wrap gap-3 text-sm">
                  <form action={verifyMappingAction} className="flex flex-wrap items-end gap-2">
                    <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="mappingId" value={m.id} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} />
                    <input className={`${inputCls} w-56`} name="teammateFileId" placeholder="Teammate's file id (optional)" aria-label="File id uploaded by a teammate" />
                    <Button tone="quiet">Check teammate access</Button>
                  </form>
                  <form action={syncDriveAction}><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="mappingId" value={m.id} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} /><Button tone="quiet">Check folder now</Button></form>
                  {ctx.role === "owner" ? <form action={disableMappingAction}><input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="mappingId" value={m.id} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} /><Button tone="quiet">Stop watching</Button></form> : null}
                </div>
              ) : null}
            </Panel>
          ))}
        </div>
      ) : null}

      {canEdit ? <div className="mb-6"><DriveUpload brandId={brandId} mappings={data.mappings.filter((m) => m.status !== "access_problem").map((m) => ({ id: m.id, label: `${m.offer}: ${m.folder_path.slice(-1)[0] ?? m.folder_id}` }))} /></div> : null}

      <Panel title="Files">
        {data.files.length === 0 ? <Empty title="No files yet">Files appear here within a few minutes of being added to a watched folder.</Empty> : (
          <form action={batchFromDriveAction}>
            <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} />
            <ul className="divide-y divide-rule">
              {data.files.map((f) => {
                const selectable = f.status === "imported" && !!f.video_id && !f.in_batch;
                return (
                  <li key={f.id} className="flex items-center gap-3 py-2 text-sm">
                    <input type="checkbox" name="fileId" value={f.id} disabled={!selectable || !canEdit} aria-label={`Select ${f.name}`} />
                    {thumbs.get(f.id) ? <img src={thumbs.get(f.id)} alt="" className="h-12 w-8 rounded object-cover" /> : <div className="h-12 w-8 rounded bg-paper" />}
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{f.name}</p>
                      <p className="text-xs text-ink-soft">{f.status_detail ?? (f.in_batch ? "In a batch" : f.status === "imported" ? "Ready to schedule" : "")} · seen {when(f.last_seen_at)}</p>
                    </div>
                    <Tag tone={FILE_TONE[f.status]}>{FILE_LABEL[f.status] ?? f.status}</Tag>
                  </li>
                );
              })}
            </ul>
            {canEdit ? <div className="mt-3"><Button>Prepare batch from selected</Button><span className="ml-2 text-xs text-ink-soft">Claude reviews each video and drafts copy; nothing is scheduled until the batch is approved (or matches a standing authorization).</span></div> : null}
          </form>
        )}
      </Panel>

      {ctx.role === "owner" ? (
        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          <Panel title="Watch a folder">
            {data.templates.length === 0 ? <p className="text-sm">Create a launch template on the Schedule screen first; each folder is tied to one offer and one template.</p> : conns.length === 0 ? <p className="text-sm">Connect Google Drive first.</p> : (
              <form action={createMappingAction} className="grid gap-2">
                <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} />
                <Field label="Google connection"><select className={inputCls} name="connectionId">{conns.map((c) => <option key={c.id} value={c.id}>{c.identity_email}{c.kind === "fixture" ? " (simulated)" : ""}</option>)}</select></Field>
                <Field label="Launch template (sets the offer)"><select className={inputCls} name="templateId">{data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {data.offers.find((o) => o.id === t.offer_id)?.name}</option>)}</select></Field>
                <Field label="Folder link or id" hint="Share the folder with the connection's email as Viewer first. Nested or duplicate folders are refused."><input className={inputCls} name="folderId" required /></Field>
                <Button>Watch folder</Button>
              </form>
            )}
          </Panel>
          <Panel title="Connect Google Drive">
            <form action={connectGoogleAction} className="grid gap-2">
              <input type="hidden" name="brandId" value={brandId} /><input type="hidden" name="returnTo" value={`/b/${brandId}/creatives/drive`} />
              <Field label="Service account key (JSON)" hint="Create it in Google Cloud for this environment only. It is encrypted at rest and never shown again."><textarea className={`${inputCls} h-24 font-mono text-xs`} name="serviceAccountJson" /></Field>
              <Button>Connect</Button>
              {demo ? <Button tone="quiet" name="kind" value="fixture">Use the simulated Drive (demo)</Button> : null}
            </form>
          </Panel>
        </div>
      ) : null}
    </>
  );
}
