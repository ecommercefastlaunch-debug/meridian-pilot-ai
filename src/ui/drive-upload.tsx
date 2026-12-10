"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

type Row = { name: string; size: number; sent: number; state: "waiting" | "uploading" | "retrying" | "done" | "failed"; note: string };

/**
 * "Upload to Drive": sends files in 4 MiB chunks through our server into the mapped Drive folder
 * (Google's resumable session address stays on the server). After a dropped connection it asks
 * the server how many bytes Google confirmed and resumes from there, with a few retries per file.
 */
export function DriveUpload({ brandId, mappings }: { brandId: string; mappings: Array<{ id: string; label: string }> }) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const mapRef = useRef<HTMLSelectElement>(null);
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function send(i: number, file: File, mappingId: string) {
    const start = await fetch(`/api/b/${brandId}/drive/uploads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mappingId, filename: file.name, mime: file.type || "video/mp4", size: file.size }) });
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
        set(i, { sent: offset, state: j.complete ? "done" : "uploading", note: j.complete ? "In Drive. Import, checks and copy start automatically." : "" });
        if (j.complete) return;
      } catch (e) {
        failures++;
        if (failures > 4) return set(i, { state: "failed", note: `${(e as Error).message}. Upload stopped at ${Math.round((offset / file.size) * 100)}%.` });
        set(i, { state: "retrying", note: `Connection problem, retry ${failures} of 4…` });
        await new Promise((res) => setTimeout(res, 1000 * 2 ** failures));
        // the next PUT at the same offset makes the server re-read Google's confirmed byte count
      }
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const files = Array.from((e.currentTarget.elements.namedItem("files") as HTMLInputElement).files ?? []);
    const mappingId = mapRef.current?.value ?? "";
    if (!files.length || !mappingId) return;
    setBusy(true);
    setRows(files.map((f) => ({ name: f.name, size: f.size, sent: 0, state: "waiting", note: "" })));
    for (let i = 0; i < files.length; i++) await send(i, files[i], mappingId);
    setBusy(false);
    router.refresh();
  }

  if (!mappings.length) return null;
  return (
    <form onSubmit={onSubmit} className="grid gap-3 rounded-md border border-rule bg-card p-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm"><span className="font-medium">Inbox folder</span>
          <select ref={mapRef} className="mt-1 block rounded border border-rule bg-card px-2 py-1.5">{mappings.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
        </label>
        <label className="text-sm"><span className="font-medium">Videos (MP4 or MOV)</span>
          <input name="files" type="file" multiple accept="video/mp4,video/quicktime" className="mt-1 block text-sm" />
        </label>
        <button disabled={busy} className="rounded bg-ink px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">Upload to Drive</button>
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
