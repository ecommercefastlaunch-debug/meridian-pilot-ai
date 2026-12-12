# Owner checklist

Only the owner can do these: they need accounts, money or business decisions. Work through them in order. Keep every brand in **Observe** until the last section.

## Accounts and hosting

- [x] GitHub repository (private) with CI on every push.
- [x] Staging: Vercel project `meta-ads-autopilot-staging` (Singapore, deploys from `main`), Neon database and Neon storage bucket `mab-staging-media` through Vercel, schema applied, secrets generated and stored in the Vercel project.
- [ ] Install the staging worker on the Mac mini: `bash scripts/mac-worker/install.sh staging` ([deployment.md](deployment.md#where-things-run-now)). Keep the Mac mini on and signed in.
- [ ] Copy `TOKEN_ENCRYPTION_KEYS` from the Vercel project's settings into your password manager.
- [ ] Production, later: upgrade Vercel to Pro (Hobby is for non-commercial use), then a separate project `meta-ads-autopilot` with its own Neon database, bucket and secrets.

## Meta

- [ ] Create one Meta app per environment and set the four callback URLs from [deployment.md](deployment.md#6-meta-app).
- [ ] Decide: only your own ad accounts, or client accounts too? Client accounts need Business Verification, App Review for each permission and Live mode.
- [ ] Add each operator to the Meta app (needed in Development mode).
- [ ] Publish a privacy policy and a data deletion page on your domain.

## Claude and Google (release 0003)

- [ ] Claude Console: two workspaces (preview, production) with spend limits, one API key each, set in Vercel and the Mac worker. Run `npm run setup:claude` per environment ([claude-and-mcp.md](claude-and-mcp.md)).
- [ ] Decide the per-brand Claude monthly ceiling (default USD 25).
- [ ] Google Cloud: one project per environment, Drive API on, one service account with a JSON key ([google-drive.md](google-drive.md)).
- [ ] Share each editor folder with the service account (Viewer; Contributor only for the Upload button). Turn link sharing off.
- [ ] Set `DRIVE_WEBHOOK_URL` to `{APP_URL}/api/drive/notifications` (optional; otherwise 5-minute polling).
- [ ] Per offer: launch template (slots, test budget, length, review lead, overlap limit, missed-slot rule).
- [ ] Connect the chat connector in Claude and approve it on the consent page.
- [ ] On staging: approve one Drive batch and run `npm run staging:verify -- --confirm --batch <id>`; send me the output.

## Business decisions per brand

- [ ] Which ad accounts, Pages, Instagram accounts and datasets belong to it.
- [ ] Measurement preset (ecommerce, lead generation or paid training) and the one result tests are judged on.
- [ ] Target cost per result or ROAS, and the currency.
- [ ] Daily envelope, max increase, experiment allocation and reserve. Blank means automation cannot raise spend.
- [ ] Approved offer claims (exact wording copy may use) and allowed destination URLs.
- [ ] Who gets which role.
- [ ] Where paid results come from (checkout, CRM) and who will set up the signed CRM import.

## First live run (no spend)

- [ ] Deploy preview. Open `/api/healthz` and the worker's `/healthz`.
- [ ] Create your owner account on preview (`createUser` in `src/server/auth.ts`, via a one-off `tsx` script) and sign in.
- [ ] Connect Meta with read access only. Run `npm run smoke:meta` against preview and send me the counts it prints.
- [ ] Map one ad account. Watch a day of syncs: spend and results should match Ads Manager for the same dates and attribution setting.
- [ ] Send one signed test CRM event and confirm it appears as matched or unmatched.

## Before allowing any automated change

- [ ] Use **Stop automation** and **Pause managed delivery** once on a test campaign and confirm both in Ads Manager.
- [ ] Opt in one campaign, switch the brand to **Approval required**, and approve one small change by hand.
- [ ] Only after that: choose which actions Autopilot may take alone, with an expiry date on the grant.
