# Deployment

Nothing here has been deployed yet. The worker image was built and started locally with Docker. Vercel, Railway and the real Meta API are untested until the owner steps in [owner-checklist.md](owner-checklist.md) are done.

## Pieces

| Piece | Runs on | Does |
|---|---|---|
| Web app | Vercel (Next.js) | Pages, sign-in, OAuth, webhooks, CRM import, signed upload URLs. Reads stored snapshots; never waits on Meta to render. |
| Cron | Vercel Cron, every 5 minutes | `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET`. Only enqueues jobs. |
| Worker | Railway (`Dockerfile.worker`, ffmpeg included) | Claims jobs from Postgres: Meta reads and writes, video processing, agents, retention. Health check on `/healthz`. |
| Database | Managed Postgres 15+ (Neon, Supabase, Railway Postgres) | All data, the job queue, audit log. Brand isolation with row-level security. |
| Storage | S3-compatible private bucket (Cloudflare R2 recommended) | Videos and thumbnails, uploaded directly from the browser with signed URLs. |

Run **two separate environments**: `preview` and `production`, each with its own database, bucket, Meta app, encryption keys and secrets. The app refuses to use a Meta connection created in the other environment, and demo connections never run in production.

## 1. Database

1. Create the database and copy its connection string (use the pooled URL on Vercel, direct URL on Railway).
2. Apply the schema: `DATABASE_URL=... npm run db:migrate`. Railway also runs this before each worker deploy (`railway.json`).
3. Row-level security uses a role called `mab_app`. The migration creates it. The database user the app connects as must be a member of it:

   ```sql
   grant mab_app to <app_db_user>;
   ```

   Check it with `select pg_has_role(current_user, 'mab_app', 'MEMBER');`. Without this grant the app still filters by brand in every query, but the database-level guard is off.
4. Never run `db:reset`, `db:seed` or `demo:workflow` against preview or production.

## 2. Storage

Create a private bucket with no public access. Allow CORS `PUT` and `GET` from the app's domain. Set `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. The local driver is refused on deployed servers.

## 3. Secrets

Generate each one separately per environment and store it only in Vercel and Railway settings:

```bash
openssl rand -hex 32     # SESSION_SECRET, CRON_SECRET, CRM_WEBHOOK_SECRET, CUSTOMER_HASH_SALT, META_WEBHOOK_VERIFY_TOKEN
openssl rand -base64 32  # TOKEN_ENCRYPTION_KEYS value, as 1:<base64>
```

Preview and production refuse to start without `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEYS`, `CRON_SECRET`, `CUSTOMER_HASH_SALT`, `META_APP_ID` and `META_APP_SECRET`. The full list with comments is in `.env.example`. The web app and the worker need the same values.

## 4. Vercel (web app)

1. Import the repository. Framework: Next.js. Node 22.
2. Set every variable from `.env.example` for the matching environment, including `APP_ENV` (`preview` or `production`) and `APP_URL` (the public URL, no trailing slash).
3. `vercel.json` registers the 5-minute cron. Vercel sends `CRON_SECRET` automatically when that variable is set. On the Hobby plan crons run at most once a day; there, set `WORKER_RUN_TICK=1` on the worker instead.
4. After deploying, open `/api/healthz`.

## 5. Railway (worker)

1. New service from the repository; Railway reads `railway.json` and builds `Dockerfile.worker`.
2. Set the same variables as Vercel, plus `WORKER_CONCURRENCY` (4 is fine to start).
3. Run exactly one worker per environment to start. More replicas are safe (jobs are claimed with leases and idempotency keys) but not needed.

## 6. Meta app

Create one Meta app per environment (Business type). In the App Dashboard:

| Setting | Value |
|---|---|
| Facebook Login for Business → Valid OAuth redirect URI | `{APP_URL}/api/meta/oauth/callback` |
| Deauthorize callback URL | `{APP_URL}/api/meta/deauthorize` |
| Data deletion request URL | `{APP_URL}/api/meta/data-deletion` |
| Webhooks → Ad Account object, callback | `{APP_URL}/api/meta/webhooks`, verify token `META_WEBHOOK_VERIFY_TOKEN` |
| Privacy policy URL | Required before Live mode |

- **Permissions.** Read connection: `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`, `instagram_basic`. Managing ads adds `ads_management` and `pages_manage_ads`. Lead retrieval adds `leads_retrieval`.
- **Your own ad accounts only:** Standard Access in Development mode is enough, as long as everyone who connects has a role on the app.
- **Client-owned ad accounts:** need Advanced Access for each permission (App Review), Business Verification and Live mode. Create a Facebook Login for Business configuration and set its id as `META_LOGIN_CONFIG_ID`.
- Details and sources: [meta-capabilities.md](meta-capabilities.md).

### First live check (read-only)

1. Sign in on preview, open **Connections**, connect with read access.
2. Run `npm run smoke:meta` locally with the preview `DATABASE_URL` and keys. It makes GET requests only and prints counts.
3. Map one ad account to a brand. Leave the brand in **Observe**. Watch one day of syncs before allowing any writes.

## Monitoring

- **Health:** `/api/healthz` (web, checks the database) and the worker's `/healthz` (database plus a loop heartbeat). Point an uptime monitor at both.
- **Logs:** JSON lines on stdout in both services. Tokens, signed URLs, emails, phones and raw lead details are redacted before logging.
- **In the app:** each brand shows stale-data and disconnected banners, tracking health and open alerts. Failed jobs and refused changes appear in **Decisions** and **History**.
- Watch for: jobs stuck in `queued` (worker down), repeated `throttled` lanes (Meta rate limits), `evidence_incomplete` decisions (tracking).

## Backup and restore

- Turn on the provider's daily backups and point-in-time recovery (Neon and Supabase both offer it). Keep 7 days at least.
- Back up the bucket with versioning or a scheduled copy.
- Keep `TOKEN_ENCRYPTION_KEYS` in a password manager. A database restore without the keys leaves every Meta connection unreadable, and everyone must reconnect.
- Practise a restore into a new database once before going live.

## Rotation and revocation

- **Token encryption key:** add `2:<new key>` to `TOKEN_ENCRYPTION_KEYS`, set `TOKEN_ENCRYPTION_ACTIVE_VERSION=2`, deploy. New and refreshed tokens use version 2; old ones still decrypt with version 1. Remove version 1 only after every connection has reconnected.
- **Session secret:** rotating it signs everyone out and invalidates outstanding upload URLs.
- **Meta app secret:** rotate in the App Dashboard, update both services, deploy.
- **Revoking access:** **Disconnect** in the app revokes the token and purges that connection's data. Removing the app in Facebook settings does the same through the deauthorize callback. To stop everything at once: **Pause managed delivery** on each brand, then disconnect.

## Rollback

- **Web:** promote the previous deployment in Vercel (Instant Rollback).
- **Worker:** redeploy the previous Railway deployment.
- **Database:** migrations only add; a rolled-back build runs against the newer schema. If a migration must be undone, restore from point-in-time recovery into a new database and switch `DATABASE_URL`.
- Rolling back code never turns paused ads back on.

## Costs (estimates, December 2026 list prices; check before relying on them)

| Item | Likely cost |
|---|---|
| Vercel Pro (needed for 5-minute cron) | about USD 20/month per member |
| Railway worker (small, always on) | about USD 5–20/month by usage |
| Postgres (Neon or Supabase starter paid tier) | about USD 19–25/month |
| Cloudflare R2 | storage about USD 0.015/GB-month, no egress fees |
| Anthropic API (only with `AGENT_PROVIDER=anthropic`) | by tokens used; hourly agent runs per brand |
| OpenAI Whisper (only with `TRANSCRIBE_PROVIDER=openai`) | per audio minute |
| Meta Marketing API | free |

The deterministic agent provider costs nothing and is the default. Ad spend is separate and controlled by the envelopes.

## Known gaps

- Insights are synced at account and object level. Breakdowns (age, placement and so on) are checked for compatibility but not synced on a schedule yet.
- Organic posting and comment replies are not built; the flags exist and default to off.
- On-screen text and the first-3-seconds description need a vision provider. Without one they fall back to the transcript and frame metadata.
- Nothing has run against the real Meta API. The first live check above is the way to find differences between the documentation and real responses.
