"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { completeUploadAction, requestUploadAction } from "@/app/actions";

/** Uploads go straight from the browser to private storage with a short-lived signed URL. */
export function VideoUpload({ brandId, offers }: { brandId: string; offers: Array<{ id: string; name: string }> }) {
  const router = useRouter();
  const [state, setState] = useState<{ phase: "idle" | "uploading" | "done" | "error"; pct: number; text: string }>({ phase: "idle", pct: 0, text: "" });

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const file = (form.elements.namedItem("file") as HTMLInputElement).files?.[0];
    const offerId = (form.elements.namedItem("offerId") as HTMLSelectElement).value || null;
    if (!file) return setState({ phase: "error", pct: 0, text: "Choose a video file first." });
    setState({ phase: "uploading", pct: 0, text: `Uploading ${file.name}` });
    const start = await requestUploadAction({ brandId, offerId, filename: file.name, size: file.size, mime: file.type || "video/mp4" });
    if ("error" in start) return setState({ phase: "error", pct: 0, text: start.error });
    const ok = await new Promise<boolean>((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", start.url);
      xhr.setRequestHeader("content-type", file.type || "video/mp4");
      xhr.upload.onprogress = (ev) => ev.lengthComputable && setState((s) => ({ ...s, pct: Math.round((ev.loaded / ev.total) * 100) }));
      xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
      xhr.onerror = () => resolve(false);
      xhr.send(file);
    });
    if (!ok) return setState({ phase: "error", pct: 0, text: "The upload was interrupted. Try again; nothing was processed." });
    const done = await completeUploadAction({ brandId, videoId: start.videoId });
    if ("error" in done) return setState({ phase: "error", pct: 0, text: done.error });
    setState({ phase: "done", pct: 100, text: `${file.name} uploaded. Processing (checks, thumbnail, transcript, tags) runs in the background.` });
    form.reset();
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3 rounded-md border border-rule bg-card p-4">
      <label className="text-sm">
        <span className="font-medium">Video (MP4 or MOV)</span>
        <input name="file" type="file" accept="video/mp4,video/quicktime" className="mt-1 block text-sm" />
      </label>
      <label className="text-sm">
        <span className="font-medium">Offer</span>
        <select name="offerId" className="mt-1 block rounded border border-rule bg-card px-2 py-1.5">
          <option value="">No offer yet (no copy drafted)</option>
          {offers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      </label>
      <button disabled={state.phase === "uploading"} className="rounded bg-mint px-3 py-1.5 text-sm font-medium text-navy disabled:opacity-50">Upload video</button>
      <div className="w-full" aria-live="polite">
        {state.phase === "uploading" ? <progress max={100} value={state.pct} className="w-full" aria-label="Upload progress" /> : null}
        {state.text ? <p className={`text-sm ${state.phase === "error" ? "text-stop" : "text-ink-soft"}`}>{state.text}</p> : null}
      </div>
    </form>
  );
}
