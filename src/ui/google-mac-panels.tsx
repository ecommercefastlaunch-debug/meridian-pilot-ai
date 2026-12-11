import { disconnectGoogleAction } from "@/app/actions";
import { Tag } from "@/ui/components";
import { ago, when } from "@/ui/format";
import type { WorkerStatus } from "@/ui/worker-status";

export interface GoogleConnRow {
  id: string; kind: string; identity_email: string; status: string; status_detail: string | null;
  root_folder_id: string | null; last_checked_at: Date | null; created_at: Date;
}

const KIND: Record<string, string> = { oauth_user: "Google account", service_account: "Service account", fixture: "Simulated Drive (demo)" };

/** Google Drive: where uploads are saved. One Google account per environment is enough. */
export function GoogleDrivePanel({ conns, isOwner, unavailable }: { conns: GoogleConnRow[]; isOwner: boolean; unavailable: string | null }) {
  const live = conns.find((c) => c.kind === "oauth_user" && c.status === "active");
  return (
    <section aria-labelledby="google-drive" className="mt-10">
      <h2 id="google-drive" className="text-lg font-semibold">Google Drive</h2>
      <p className="mt-1 max-w-3xl text-sm text-ink-soft">
        Creatives you upload in Ads Pilot are saved to your Google Drive, in a folder called &ldquo;Ads Pilot&rdquo;. Ads Pilot can only see the files it saved there and files you pick yourself; the rest of your Drive stays private to you.
      </p>
      {unavailable ? <p className="mt-3 text-sm text-ink-soft">{unavailable}</p> : null}
      {!unavailable && isOwner && !live ? (
        <a href="/api/google/oauth/start" className="mt-3 inline-flex min-h-11 items-center rounded-[10px] bg-mint px-4 text-[15px] font-semibold text-navy hover:bg-[#c3f9ea]">
          {conns.some((c) => c.kind === "oauth_user") ? "Reconnect Google" : "Sign in with Google"}
        </a>
      ) : null}
      {!unavailable && !isOwner && !live ? <p className="mt-3 text-sm">An owner needs to sign in with Google.</p> : null}
      {conns.length ? (
        <ul className="mt-4 space-y-3">
          {conns.map((c) => (
            <li key={c.id} className="rounded-[10px] border border-rule bg-card p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold">{c.identity_email} <span className="font-normal text-ink-soft">· {KIND[c.kind] ?? c.kind}</span></h3>
                <Tag tone={c.status === "active" ? "ok" : "stop"}>{c.status === "active" ? "Connected" : c.status === "error" ? "Needs reconnecting" : c.status}</Tag>
              </div>
              {c.status !== "active" && c.status_detail ? <p className="mt-1 text-stop">{c.status_detail}</p> : null}
              <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                <div><dt className="inline text-ink-soft">Connected: </dt><dd className="inline">{when(c.created_at)}</dd></div>
                <div><dt className="inline text-ink-soft">Last checked: </dt><dd className="inline">{ago(c.last_checked_at)}</dd></div>
                {c.kind === "oauth_user" ? (
                  <div className="sm:col-span-2">
                    <dt className="inline text-ink-soft">Uploads folder: </dt>
                    <dd className="inline">
                      {c.root_folder_id ? (
                        <a className="text-steel underline underline-offset-2" href={`https://drive.google.com/drive/folders/${encodeURIComponent(c.root_folder_id)}`} target="_blank" rel="noreferrer">Open &ldquo;Ads Pilot&rdquo; in Google Drive</a>
                      ) : "created on the first upload"}
                    </dd>
                  </div>
                ) : null}
              </dl>
              {isOwner && c.kind === "oauth_user" ? (
                <div className="mt-3 flex flex-wrap gap-3 border-t border-rule pt-3">
                  {c.status !== "active" && !unavailable ? <a className="underline underline-offset-2" href="/api/google/oauth/start">Reconnect Google</a> : null}
                  <form action={disconnectGoogleAction}>
                    <input type="hidden" name="connectionId" value={c.id} />
                    <button className="text-stop underline underline-offset-2">Disconnect Google</button>
                  </form>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The Mac that downloads, processes and sends: it must be on and awake for that work to happen. */
export function MacWorkerPanel({ status, appEnv }: { status: WorkerStatus; appEnv: string }) {
  const tone = status.state === "online" ? "ok" : "stop";
  return (
    <section aria-labelledby="mac-worker" className="mt-10">
      <h2 id="mac-worker" className="text-lg font-semibold">Mac worker</h2>
      <p className="mt-1 max-w-3xl text-sm text-ink-soft">
        A Mac runs the background work: data refreshes, processing uploads, and sending approved ads to Meta. While it is off or asleep that work waits; nothing is lost.
      </p>
      <div className="mt-3 rounded-[10px] border border-rule bg-card p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{status.host ?? "No Mac yet"}</h3>
          <Tag tone={status.state === "never" ? "neutral" : tone}>{status.state === "online" ? "Online" : status.state === "offline" ? "Offline" : "Never checked in"}</Tag>
        </div>
        {status.state === "never" ? (
          <p className="mt-1">Set it up on the Mac with <code>bash scripts/mac-worker/install.sh {appEnv === "production" ? "production" : "staging"}</code> (docs/deployment.md).</p>
        ) : (
          <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
            <div><dt className="inline text-ink-soft">Last seen: </dt><dd className="inline">{ago(status.lastSeen)}</dd></div>
            <div><dt className="inline text-ink-soft">Running since: </dt><dd className="inline">{when(status.startedAt)}</dd></div>
            {status.version ? <div><dt className="inline text-ink-soft">Version: </dt><dd className="inline">{status.version}</dd></div> : null}
          </dl>
        )}
      </div>
    </section>
  );
}
