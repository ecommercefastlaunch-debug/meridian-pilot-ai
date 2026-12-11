# Google Drive

## Sign in with Google (recommended)

Creatives uploaded in Ads Pilot are saved in the owner's own Google Drive, in a folder called **Ads Pilot** (**Ads Pilot (staging)** on staging). The sign-in asks for one Drive permission, `drive.file`: Ads Pilot sees only the files it saved itself and files you pick in Google's own file picker. It cannot list, read or change anything else in the Drive.

The refresh token is stored encrypted (`TOKEN_ENCRYPTION_KEYS`) and never sent to the browser or written to logs. The Mac worker uses it to download files before sending them to Meta. If Google stops accepting it (you removed access, changed your password, or the sign-in expired) the connection shows **Needs reconnecting** and uploads stop until an owner signs in again.

### One-time setup in Google Cloud (owner, about 10 minutes)

Sign in to <https://console.cloud.google.com> with the Google account whose Drive should hold the creatives.

1. Create a project, for example `ads-pilot`.
2. **APIs & Services → Library**: enable **Google Drive API** and **Google Picker API**.
3. **Google Auth Platform → Branding**: app name `Ads Pilot`, your support email, your developer contact email. Leave the logo empty (a logo needs Google's brand review).
4. **Audience**: user type **External**.
5. **Data access → Add or remove scopes**: tick `openid`, `.../auth/userinfo.email` and `.../auth/drive.file`. Nothing else. All three are non-sensitive, so no Google review is needed.
6. **Clients → Create client → Web application**, name `Ads Pilot staging`. Under **Authorized redirect URIs** add exactly:
   `https://meta-ads-autopilot-staging.vercel.app/api/google/oauth/callback`
   (production later: `{APP_URL}/api/google/oauth/callback` on its own client).
7. **Audience → Publish app** so the status reads **In production**. While it says *Testing*, Google ends every sign-in after 7 days.
8. Copy the **Client ID** and **Client secret**. Add them to the Vercel project yourself (each command asks for the value; paste it there, not in a chat):

   ```bash
   vercel env add GOOGLE_OAUTH_CLIENT_ID production
   vercel env add GOOGLE_OAUTH_CLIENT_SECRET production
   ```

   Then let the next deployment pick them up, and run `bash scripts/mac-worker/install.sh staging` on the Mac so the worker has them too.

### In Ads Pilot

**Connections → Google Drive → Sign in with Google**, choose the account, allow "See, edit, create and delete only the specific Google Drive files you use with this app". Ads Pilot creates the **Ads Pilot** folder and shows a link to it. **Disconnect Google** asks Google to revoke the access and forgets it here; files already in Drive stay.

## Drive inbox (service account, older setup)

Editors drop videos into a private Drive folder (or use **Upload to Drive** in the dashboard). The worker notices new files, imports them, and Claude prepares one batch per folder. Files are never made public, and Meta never receives a Drive link: the worker downloads the bytes and uploads them to Meta itself.

### 1. Google Cloud (once per environment)

1. Create a Google Cloud project per environment (`ads-autopilot-preview`, `ads-autopilot-production`).
2. Enable the **Google Drive API**.
3. Create a **service account** (IAM → Service accounts). No project roles are needed.
4. Create a JSON key for it and download it. Keep it in your password manager; paste it only into the dashboard (step 3 below). It is stored encrypted with `TOKEN_ENCRYPTION_KEYS` and never logged.

A service account is recommended: it is not a person's login, it can only see what you share with it, and it does not stop working when someone leaves. Connecting a person's Google account (OAuth) is supported for Workspace setups that block sharing with service accounts; that needs `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` and an OAuth consent screen limited to the `drive` scope your Workspace allows.

### 2. Sharing (least privilege)

For each offer, make one folder, for example `AI Side Hustle / Editor uploads`.

| Who | Access | Why |
|---|---|---|
| The service account email | **Viewer** on the folder | Enough to watch and download. Use **Contributor/Editor** only if people will use the dashboard's **Upload to Drive** button. |
| Each editor | **Contributor** (Shared Drive) or **Editor** (My Drive folder) | To add files |
| Anyone with the link | **Off** | Files stay private |

In a Shared Drive, add the service account as a member of the drive or of the folder. If your Workspace blocks sharing outside the domain, allow the service account's domain (`iam.gserviceaccount.com`) for that drive, or use the OAuth option.

Files uploaded by a teammate into a My Drive folder are owned by that teammate. The inbox can only read them if the folder is shared with the service account; the **Check access** button on the Drive inbox screen tests a teammate's file and tells you exactly what to change.

### 3. In the dashboard

1. **Drive inbox → Connect Google**: paste the service account JSON (owner only).
2. Create a **launch template** for the offer first (Schedule screen). The template fixes account, Page, destination, budget, slots and limits.
3. **Drive inbox → Watch a folder**: paste the folder link, choose the offer and template. The dashboard shows the folder's full path and refuses a folder that is the same as, inside, or contains a folder already watched.
4. Click **Check access**. Fix anything it reports before editors start uploading.

### 4. How files are handled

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

### 5. Upload to Drive button

The dashboard uploads in 4 MiB chunks through the server to a Google resumable upload session. The session address is kept encrypted on the server and never sent to the browser. If a chunk fails, it retries and resumes from what Google confirms.
