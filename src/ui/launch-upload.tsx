"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Row = { name: string; size: number; sent: number; state: "waiting" | "uploading" | "retrying" | "done" | "failed"; note: string };

/**
 * Upload into this launch batch. Files go to the brand's Google Drive first (Ads Pilot/Uploads/<brand>/<date>)
 * in 4 MiB chunks through our server, which keeps Google's upload address private; then the batch reads
 * them from Drive like any other file. A dropped connection resumes from the bytes Google confirmed.
 */
export function LaunchUpload({ brandId, batchId }: { brandId: string; batchId: string }) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function send(i: number, file: File) {
    const start = await fetch(`/api/b/${brandId}/launch/${batchId}/uploads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ filename: file.name, mime: file.type || "video/mp4", size: file.size }) });
    const sj = await start.json().catch(() => ({}));
    if (!start.ok) return set(i, { state: "failed", note: sj.error ?? "Could not start the upload" });
    const { uploadId, chunkBytes } = sj as { uploadId: string; chunkBytes: number };
    let offset = 0;
    let failures = 0;
    set(i, { state: "uploading" });
    while (offset < file.size) {
      const chunk = file.slice(offset, Math.min(offset + chunkBytes, file.size));
      try {
        const r = await fetch(`/api/b/${brandId}/drive/uploads/${uploadId}`, { method: "PUT", headers: { "x-upload-offset": String(offset), "content-type": "application/octet-stream" }, body: chunk });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        offset = j.received;
        failures = 0;
        set(i, { sent: offset, state: j.complete ? "done" : "uploading", note: j.complete ? "In your Drive. It appears below once it is prepared." : "" });
        if (j.complete) return;
      } catch (e) {
        failures++;
        if (failures > 4) return set(i, { state: "failed", note: `${(e as Error).message}. Stopped at ${Math.round((offset / file.size) * 100)}%. Upload it again to continue.` });
        set(i, { state: "retrying", note: `Connection problem, retry ${failures} of 4…` });
        await new Promise((res) => setTimeout(res, 1000 * 2 ** failures));
      }
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const files = Array.from((e.currentTarget.elements.namedItem("files") as HTMLInputElement).files ?? []);
    if (!files.length) return;
    setBusy(true);
    setRows(files.map((f) => ({ name: f.name, size: f.size, sent: 0, state: "waiting", note: "" })));
    for (let i = 0; i < files.length; i++) await send(i, files[i]);
    setBusy(false);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          <span className="font-medium">Add files</span>
          <span className="block text-xs text-ink-soft">MP4 or MOV videos, JPG, PNG or WebP images. They are saved to your Google Drive first.</span>
          <input name="files" type="file" multiple accept="video/mp4,video/quicktime,image/jpeg,image/png,image/webp" className="mt-1 block text-sm" />
        </label>
        <button disabled={busy} className="inline-flex min-h-11 items-center rounded-[10px] border border-rule px-4 text-[15px] font-medium hover:border-steel hover:bg-raised disabled:opacity-50">
          {busy ? "Uploading…" : "Upload to Drive"}
        </button>
      </div>
      {rows.length ? (
        <ul className="grid gap-2 text-sm" aria-live="polite">
          {rows.map((r) => (
            <li key={r.name}>
              <div className="flex justify-between gap-2"><span className="truncate">{r.name}</span><span className={r.state === "failed" ? "text-stop" : "text-ink-soft"}>{r.state === "done" ? "Uploaded" : r.state === "failed" ? "Failed" : `${Math.round((r.sent / r.size) * 100)}%`}</span></div>
              <progress className="w-full" max={r.size} value={r.sent} aria-label={`${r.name} upload progress`} />
              {r.note ? <p className={`text-xs ${r.state === "failed" ? "text-stop" : "text-ink-soft"}`}>{r.note}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}
