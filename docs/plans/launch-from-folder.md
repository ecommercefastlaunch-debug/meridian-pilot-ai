# Plan: Launch from folder (Creatives → review → approve → Meta)

Status: proposed, 2026-12-11, revised the same day after RD's direction. Nothing here is built yet.

## RD's direction (2026-12-11)

People upload creatives **in Ads Pilot**. Ads Pilot saves every file to RD's own Google Drive (the ecommercefastlaunch account), in an "Ads Pilot" folder with one subfolder per brand and batch. Drive is the single store; S3 is not used for creatives. The Mac worker reads from that Drive, processes, and publishes to Meta.

## Where we start

Already working and reused:

- Drive inbox (service account), dedupe by file id + md5, rename/replace/removal handling, encrypted credentials, resumable "Upload to Drive".
- ffmpeg processing: probe, one cover, 10 analysis frames, scene cuts, silences.
- Claude copy (Anthropic SDK, `claude-opus-5-5`): primary text, headline, description, CTA, claim evidence, deterministic screening.
- Versioned items: any edit after approval needs approval again; execution re-checks versions, policy and budgets.
- Meta execution with client refs, `launch_steps`, reconcile-before-retry, readback of status, budget and start/end; missed start is held, never activated late; DST handling.
- The Meta call guard (budgets, error brake), job queue with leases, worker under launchd with `caffeinate`.

What staging has today: S3 storage, no AI key, no Google connection, no launch templates or batches yet.

What the spec needs that does not exist, or conflicts:

| Spec | Today | Change |
|---|---|---|
| Group compatible creatives as ads in one ad set | One ad set (and campaign) per video | New batch model: one ad set per schedule group, N ads inside (Meta allows 50 per ad set) |
| Free batch settings: objective, pixel, audience, placements, daily or lifetime budget, start/end | Fixed launch template with weekly slots | New settings panel; templates stay for the existing scheduled tests |
| Static images | Video only | Images end to end: ingest, `adimages` hash, link ads |
| Local folders, Drive for desktop, remembered folders | Nothing reads local disk; worker has an open `/healthz` on all interfaces | Loopback companion in the Mac worker |
| Paste file links, several links, shortcuts, subfolders | One folder per watch, folders only | New link resolver |
| Review rows: edit copy, pick cover frame, per-row status | Batch page: exclude, move slot, regenerate headline | New review grid |
| Bytes stay on the Mac | Production requires S3; Meta pulls a signed URL | Stage on the Mac; upload to Meta from the staged file (chunked `advideos`, `adimages` bytes) |
| Mac-awake visibility | None | Worker heartbeat + banner |

## How it runs

- **Google sign-in once** with RD's Google account, scope `drive.file`: Ads Pilot can see only the files it uploaded itself, plus any existing Drive file RD explicitly picks in Google's own file picker. Nothing else in the Drive is readable. Stored encrypted like the Meta token; if Google revokes or expires it, the dashboard shows "Reconnect Google" and uploads pause.
- **Upload in Ads Pilot:** drag in several videos and images at once. Each goes in resumable chunks into `Ads Pilot/<Brand>/<batch date>/` in RD's Drive. The Google upload address stays on the server, never in the browser. A failed chunk resumes from what Google confirms.
- **Files already in Drive:** "Add from Google Drive" opens Google's picker (explicit selection, folders included). Files dropped into a synced Drive for desktop folder count only once they are picked or are inside a remembered folder. A remembered folder only ever adds drafts.
- **On the Mac:** the worker downloads each file by id + revision into `~/Library/Application Support/Ads Pilot/<env>/staging/<job>/` (checksummed, immutable, never inside Google Drive), makes previews and cover frames there, and uploads to Meta from that copy. A worker heartbeat drives the "Mac online" banner and "Keep this Mac awake until N ads are submitted".
- No loopback companion is needed: the browser never reads local folders, because uploads go through Ads Pilot to Drive.
- Start: `bash scripts/mac-worker/install.sh staging` (exists). After a restart launchd brings it back and jobs resume from their last confirmed step.

## Phases (one PR each, each tested before the next)

1. **Google sign-in and heartbeat.** *(built on branch feat/google-signin-heartbeat, 2026-12-11)* OAuth with `drive.file` (consent screen published "In production" so the sign-in does not expire weekly), the "Ads Pilot" folder tree, Reconnect Google state, worker heartbeat + Mac banner, `/healthz` bound to 127.0.0.1.
2. **Upload and pick.** "Launch from folder" in Creatives: multi-file drag and drop (video and image) uploading to Drive, "Add from Google Drive" picker, remembered folders. Report found / skipped with a reason. Revision id + checksum dedupe; re-uploading the same file creates nothing new.
3. **Processing and drafts.** Images (jpg, png, webp) and videos. Six candidate cover frames per video, with the real crop shown for 1:1, 4:5 and 9:16; a static ad uses its own image as the preview. Caption draft per asset (primary text, headline, CTA) from offer facts, brand guidance, on-screen text and transcript, with "missing offer facts" flags and a plain list of what is sent to Anthropic. One row per asset, each with its own status, so a bad file never blocks the rest. AI unavailable: rows open for manual copy.
4. **Review and approval.** Review grid: preview, file name, primary text, headline, CTA, cover; inline edit, choose another frame, exclude, approve all ready rows. Batch settings: account, Page, eligible pixel, objective, destination (a separate landing page link; Drive links are never a destination), audience, placements, budget basis and amount, currency, start, optional end, time zone (account time, with Manila time beside it when different). Existing eligible campaign or ad set, or a new one; compatible creatives grouped in one ad set; the effective budget owner and any spending change shown before approval. One button: "Approve and schedule N ads", with account, budget, dates and time zone beside it. Approval stores a version; an edit to an approved ad needs approval again.
5. **Publishing to Meta.** Upload from the staged copy (chunked video, image bytes). Cover uploaded and attached via `image_hash`, never silently replaced. Creatives and ads go into the shared ad set with Meta's start/end. Readback of ids, schedule, effective status and cover. States: local queue, processing, submitted, in review, scheduled, delivering, failed; "Scheduled" only after readback. Timeout: reconcile with Meta before any retry, then resume missing steps only. Each ad gets a result with its ids and an Ads Manager link. Missed start (Mac asleep before submission): ask for a new time. Fixes found on the way: video lookup reads `title` but upload sets `name`; alert links point to a non-existent `/schedule/` route.
6. **Proof.** Tests for every scenario below, a Mac startup guide, and a walkthrough with screenshots using fixtures.

## Scenarios to test (fixtures, no spend)

One folder and one repeated link · a video and a static image · an edited caption · a replacement cover · one approval for the selected ads · unreadable Drive item · expired Google authorization · AI provider unavailable · Mac restart mid-batch · missed start · timeout after Meta created the ad · partially successful batch · budget across several creatives in one ad set · desktop review table interactions.

## Needs RD (credentials, never typed by Claude)

- `ANTHROPIC_API_KEY` for caption drafts on the Mac (not set on staging today). Without it, rows open for manual copy.
- A Google OAuth client in Google Cloud (Drive API + Picker API enabled, consent screen "In production", scope `drive.file`), with its client id and secret added to the Mac and Vercel settings by RD, then one sign-in as the ecommercefastlaunch account. I will write the click-by-click steps.
- Live verification on the MacBook: a paused test batch only, unless RD approves real ads, spend and schedule in the product.
