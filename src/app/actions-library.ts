"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { withSystem } from "@/lib/db";
import { audit } from "@/domain/audit";
import { AuthError, requireRole, type SessionUser } from "@/server/auth";
import { currentUser } from "@/server/session";
import { startLibrarySync } from "@/library/sync";
import { pauseDownloads, requestDownload, resumeDownloads, type DownloadTarget } from "@/library/media";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const UUID = /^[0-9a-f-]{36}$/i;

async function who(fd: FormData): Promise<{ user: SessionUser; brandId: string }> {
  const brandId = s(fd, "brandId");
  if (!UUID.test(brandId)) throw new AuthError("Unknown brand", 404);
  const user = await currentUser();
  if (!user) redirect("/login");
  requireRole(user, brandId, ["owner", "operator"]);
  return { user, brandId };
}

/** Back to the page the person was on (only within this brand's Creatives), with a message. */
function back(fd: FormData, brandId: string, msg: { msg?: string; error?: string }): never {
  const base = `/b/${brandId}/creatives`;
  const raw = s(fd, "back");
  const u = new URL(raw.startsWith(base) ? raw : base, "http://x");
  u.searchParams.delete("msg");
  u.searchParams.delete("error");
  if (msg.msg) u.searchParams.set("msg", msg.msg);
  if (msg.error) u.searchParams.set("error", msg.error);
  revalidatePath(base);
  redirect(`${u.pathname}${u.search}`);
}

/** "Sync all" / "Refresh": read every creative, ad, file and Page post from Meta again. Read only. */
export async function syncLibraryAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const r = await withSystem(async (tx) => {
    const out = await startLibrarySync(tx, brandId, { reason: "manual" });
    if (out.status === "started") await audit(tx, { brandId, actor: `user:${user.id}`, action: "library.sync_requested", target: brandId, detail: { accounts: out.accounts, pages: out.pages } });
    return out;
  });
  if (r.status === "running") back(fd, brandId, { msg: "An import is already running; it continues where it is." });
  if (!r.accounts.length && !r.pages.length) back(fd, brandId, { error: "No ad account or Page with an active Meta connection is mapped to this brand. Reconnect Meta under Connections." });
  back(fd, brandId, { msg: `Importing from Meta: ${r.accounts.length} ad account${r.accounts.length === 1 ? "" : "s"}${r.pages.length ? ` and ${r.pages.length} Page${r.pages.length === 1 ? "" : "s"}` : ""}. Rows appear as pages arrive.` });
}

/** Download one creative to Ads Pilot's storage, or copy it into the Drive archive folder. */
export async function downloadCreativeAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const assetId = s(fd, "assetId");
  if (!UUID.test(assetId)) throw new AuthError("Unknown creative", 404);
  const target: DownloadTarget = s(fd, "target") === "drive_archive" ? "drive_archive" : "cache";
  const r = await withSystem((tx) => requestDownload(tx, brandId, assetId, target, user.id));
  if (!r.ok) back(fd, brandId, { error: r.reason });
  back(fd, brandId, { msg: target === "drive_archive" ? "Queued: copying to your Drive archive folder. Archived files never become drafts." : "Queued for download. Progress shows on the row." });
}

/** Download every downloadable creative in view (one at a time in the queue). */
export async function downloadManyAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  const ids = fd.getAll("assetIds").map(String).filter((v) => UUID.test(v)).slice(0, 500);
  let queued = 0;
  const reasons = new Set<string>();
  await withSystem(async (tx) => {
    for (const id of ids) {
      const r = await requestDownload(tx, brandId, id, "cache", user.id);
      if (r.ok) queued += 1;
      else reasons.add(r.reason);
    }
  });
  back(fd, brandId, queued ? { msg: `${queued} download${queued === 1 ? "" : "s"} queued.${reasons.size ? ` ${ids.length - queued} skipped: ${[...reasons][0]}` : ""}` } : { error: [...reasons][0] ?? "Nothing in view can be downloaded" });
}

export async function pauseDownloadsAction(fd: FormData) {
  const { brandId } = await who(fd);
  const id = s(fd, "downloadId");
  const n = await withSystem((tx) => pauseDownloads(tx, brandId, UUID.test(id) ? [id] : "all"));
  back(fd, brandId, { msg: n ? `Paused ${n} download${n === 1 ? "" : "s"}. Finished parts are kept.` : "Nothing to pause." });
}

export async function resumeDownloadsAction(fd: FormData) {
  const { user, brandId } = await who(fd);
  void user;
  const id = s(fd, "downloadId");
  const n = await withSystem((tx) => resumeDownloads(tx, brandId, UUID.test(id) ? [id] : "all"));
  back(fd, brandId, { msg: n ? `Resumed ${n} download${n === 1 ? "" : "s"} from where ${n === 1 ? "it" : "they"} stopped.` : "Nothing to resume." });
}
