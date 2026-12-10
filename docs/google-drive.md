# Google Drive inbox

Editors drop videos into a private Drive folder (or use **Upload to Drive** in the dashboard). The worker notices new files, imports them, and Claude prepares one batch per folder. Files are never made public, and Meta never receives a Drive link: the worker downloads the bytes and uploads them to Meta itself.

## 1. Google Cloud (once per environment)

1. Create a Google Cloud project per environment (`ads-autopilot-preview`, `ads-autopilot-production`).
2. Enable the **Google Drive API**.
3. Create a **service account** (IAM → Service accounts). No project roles are needed.
4. Create a JSON key for it and download it. Keep it in your password manager; paste it only into the dashboard (step 3 below). It is stored encrypted with `TOKEN_ENCRYPTION_KEYS` and never logged.

A service account is recommended: it is not a person's login, it can only see what you share with it, and it does not stop working when someone leaves. Connecting a person's Google account (OAuth) is supported for Workspace setups that block sharing with service accounts; that needs `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` and an OAuth consent screen limited to the `drive` scope your Workspace allows.

## 2. Sharing (least privilege)

For each offer, make one folder, for example `AI Side Hustle / Editor uploads`.

| Who | Access | Why |
|---|---|---|
| The service account email | **Viewer** on the folder | Enough to watch and download. Use **Contributor/Editor** only if people will use the dashboard's **Upload to Drive** button. |
| Each editor | **Contributor** (Shared Drive) or **Editor** (My Drive folder) | To add files |
| Anyone with the link | **Off** | Files stay private |

In a Shared Drive, add the service account as a member of the drive or of the folder. If your Workspace blocks sharing outside the domain, allow the service account's domain (`iam.gserviceaccount.com`) for that drive, or use the OAuth option.

Files uploaded by a teammate into a My Drive folder are owned by that teammate. The inbox can only read them if the folder is shared with the service account; the **Check access** button on the Drive inbox screen tests a teammate's file and tells you exactly what to change.

## 3. In the dashboard

1. **Drive inbox → Connect Google**: paste the service account JSON (owner only).
2. Create a **launch template** for the offer first (Schedule screen). The template fixes account, Page, destination, budget, slots and limits.
3. **Drive inbox → Watch a folder**: paste the folder link, choose the offer and template. The dashboard shows the folder's full path and refuses a folder that is the same as, inside, or contains a folder already watched.
4. Click **Check access**. Fix anything it reports before editors start uploading.

## 4. How files are handled

| Event | What happens |
|---|---|
| New video | Imported once (dedupe by brand + Drive file + content hash), processed, then batched after a short quiet period |
| Same file reported twice | Ignored |
| Renamed | Name updated; never relaunched |
| Replaced with a new version | Old version superseded; an unlaunched batch item for it is held for your review. A test already delivering is never silently replaced |
| Removed, trashed, moved out, or access lost | Unlaunched work for it is held and its approvals cancelled; a live test gets an alert, not a silent change |
| Not a video, or an unsupported format | Listed as unsupported; nothing runs |
| Still uploading | Waits until the upload is complete |

Change detection: Google push notifications when `DRIVE_WEBHOOK_URL` is set to `{APP_URL}/api/drive/notifications` (https), renewed automatically before they expire, plus a poll every 5 minutes and a full reconcile every 6 hours. Notifications are checked (channel id, token, expiry, resource) and deduplicated; they only trigger a read of the changes feed.

## 5. Upload to Drive button

The dashboard uploads in 4 MiB chunks through the server to a Google resumable upload session. The session address is kept encrypted on the server and never sent to the browser. If a chunk fails, it retries and resumes from what Google confirms.
