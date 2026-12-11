# Plan: unified Creatives library, then Launch from folder

Status: in progress on branch `feat/creative-library`, 2026-12-11. Source briefs: "Ads Pilot unified Creatives library" and "Ads Pilot Local Launch" (RD, 2026-12-11). Library first, then launch; both live in the existing Creatives page and share one database, approval flow and scheduler.

## Decisions

- **One library row per unique media asset.** A video, an image, a Page post, or a multi-asset group (carousel or asset feed whose results Meta does not split per asset). Every Meta ad maps to exactly one row, so totals never count an ad twice. Copy variants (creatives) and ads hang under their row.
- **Identity.**
  - Same asset when: the same Meta video id or image hash in one ad account, or a video Ads Pilot uploaded (recorded in `meta_video_uploads`), or the same SHA-256 of downloaded or local bytes.
  - Never by file name. Uncertain matches stay apart; an owner can link two rows by hand.
- **Sources.**
  - New creatives come only from Google Drive: Drive for desktop folders on the Mac, folder or file links resolved through Drive for desktop, and uploads saved to the Ads Pilot Drive folder.
  - Meta history is imported read-only, including:
    - archived, deleted (where Meta still returns them), paused and completed ads
    - ads with no spend
    - images and videos in the media library that were never used
    - Page posts, where the permission allows
- **Metrics.**
  - Ad-level daily insights, aggregated per unique ad per period, then per asset.
  - Weighted ratios only:
    - CTR = link clicks / impressions × 100
    - CPC = spend / link clicks
    - CPP = spend / purchases
    - ROAS = purchase value / spend
  - Purchases use Meta's `purchase` action (all channels) and say so. Website purchases (`offsite_conversion.fb_pixel_purchase`) are a separate optional column and are never added to `purchase`.
  - Attribution is the account default, labelled.
  - Mixed currencies are converted to PHP at the owner's rate (PHP 65 = USD 1) and labelled. Without a rate they are shown separately.
  - Missing or undefined values show as "—"; a true zero shows as 0.
- **History.** Ad-level history is fetched backwards in 30-day windows, from today to the earliest ad in the account, but no further back than Meta's 37 months or the brand's insights retention (25 months by default). Coverage is stored per account and source.
- **Live checks are read-only.** Nothing in the library writes to Meta.

## Data

- `library_assets`: kind, source, name, account, local `videos.id`, SHA-256, thumbnail (Meta URL, cached copy, or a generated frame, labelled), dimensions, duration, created time, availability (available / thumbnail only / unavailable).
- `library_asset_keys`: (account, kind, Meta key) → asset.
- `library_creatives`: copy, CTA, link, story ids, media keys, multi-asset flag, child keys.
- `library_ads`: ad → asset; this mapping drives every metric. It includes ads known only from insights, which get an "unavailable media" row.
- `media_downloads`: per asset and target (local cache, or the Drive archive folder). Holds status (queued, downloading, paused, done, failed, unavailable), bytes, quality (original or rendition), format, dimensions, duration and checksum.
- `meta_objects` gains `creative_meta_id` and `meta_created_time`. `insights_daily` gains all-click `clicks`.
- `sync_state` gets `library_*` kinds; their cursor holds coverage, checkpoints and errors.

## Jobs (Mac worker, resumable)

- `library_sync`: one page per job, with the cursor checkpointed. The order is:
  1. creatives
  2. ads (all statuses)
  3. images
  4. videos
  5. Page posts
  6. links
  7. thumbnails
- `library_history`: one 30-day window per job, going backwards.
- `library_thumbs`: caches Meta thumbnails in storage, since Meta's URLs expire.
- `media_download`: streams to the app data folder with byte ranges, so an interrupted download resumes where it stopped. It checksums the file, probes it, stores it, then merges rows whose checksums match. Pausing stops it at the next chunk.
- Every Meta call goes through the existing call guard (hourly budgets, error brake).

## Screen (Creatives → Library)

- **Controls:**
  - Account scope: all accessible accounts, or one.
  - Status tabs: All · Never run · Needs approval · Scheduled · Running · Previously run.
  - Search by name, file name or id.
  - Filters: brand, media type, campaign, source and date.
  - Table by default, grid as an option.
  - Paginated at 50 rows, with lazy thumbnails.
  - Metric columns sort as numbers; missing values sort last.
- **Columns:**
  - Default: creative, delivery status, spend, purchases, cost per purchase, link CTR, link CPC, ROAS, actions.
  - Optional: impressions, reach, link clicks, all-click CTR and CPC, purchase value, frequency, leads, CPL, 3-second plays, ThruPlays.
  - Presets: Performance, and Preparation (source, Drive link, import time, approval and planned schedule).
- **Header:** unique creative count, sync progress, last successful refresh, Sync all, Refresh.
- **Detail panel:**
  - large preview, source, copy, ids and details
  - downloads, and where the asset is used (campaign / ad set / ad)
  - per-ad metrics and a trend
  - exact schedule in account time with Manila time beside it, and status history
  - "Use in campaign" opens the existing draft and approval flow. Meta-only media is used through a downloaded copy, or the panel explains why it can't be and asks for the Drive original.

## Then: Launch from folder

This follows the existing `docs/plans/launch-from-folder.md`, phases 2 to 6, with these additions from the new brief:

- local folders and Drive-for-desktop paths read by the Mac worker
- several links per batch, with Remember this folder (drafts only)
- static images
- six cover frames per video
- a review grid
- a batch settings panel that puts compatible ads in one ad set
- a single "Approve and schedule N ads" button
- Manila time beside account time
- cover thumbnails uploaded and read back
- reconcile before any retry, with a result per ad

Library rows show the launch state of each asset, so there is one place to look.
