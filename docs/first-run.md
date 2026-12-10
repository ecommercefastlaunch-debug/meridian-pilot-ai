# First run: from three Drive videos to scheduled tests

Do this on **staging (preview)** first, where activation is off: the furthest a test can get is a verified paused draft on Meta. Nothing spends.

## Before you start

- Deployment done ([deployment.md](deployment.md)), migration 0003 applied, worker running.
- Claude key set and `npm run setup:claude` passed ([claude-and-mcp.md](claude-and-mcp.md)).
- Meta connected with management access; the ad account, Page and dataset mapped to the brand.
- Google service account connected and the editor folder shared with it ([google-drive.md](google-drive.md)).
- Brand policy set: currency, daily envelope, experiment allocation, approved claims and destinations. Mode: **Approval required**.

## Steps

1. **Schedule → New launch template** for the offer. Pick the account, Page, destination and event; set the test budget (for example PHP 500/day), slot times (for example `Tue 19:00, Thu 19:00`), test length (72 h), review lead (24 h) and how many tests may overlap.
2. **Drive inbox → Watch a folder**: paste the editor folder link, choose the offer and the template. Click **Check access**.
3. Ask the editor to drop **three videos** in the folder (or use **Upload to Drive**).
4. Within a few minutes the files show as imported on the Drive inbox screen, and a batch appears on **Schedule**. **Agents** shows each Claude run as it works.
5. Open the batch. For each test check the preview, the start and end times, the maximum cost and the claims matched to the footage. Use **New headline** or **Move** if needed (each change needs approval again), tick **Leave this one out** for any you don't want.
6. **Approve and schedule.** On staging each item ends as **Paused draft verified**. Open it in Ads Manager to see the paused ad set with its start and end time.
7. On your machine, with the staging variables:

   ```bash
   APP_ENV=preview npm run staging:verify -- --confirm --batch <batch id>
   ```

   It prints PASS / BLOCKED / FAIL for the environment, database, Claude, Meta, Drive, push notifications, the chat connector and each item of the batch. Send me the output.

## In production

Same steps. After approval the items become **Meta schedule confirmed**, then **Delivering** once Insights show impressions. The batch page shows what Claude did, the start time, whether Meta accepted it, whether it delivered, and the next creative brief ("What to film next").

Optional, after a few batches you were happy with: **Schedule → template → Standing authorization** lets matching batches go ahead without a click, within the daily and weekly limits you set and until its expiry. Revoke it anytime.

## From the chat

After connecting the chat connector: *"Use next week's approved Masterclass slots for the three new Drive videos and show me the previews."* Claude replies with the batch id and a dashboard link; you approve there.

## Try it without any accounts (demo)

```bash
npx tsx scripts/migrate.ts --reset
npm run demo:workflow
npm run dev
```

Sign in as `owner@demo.local` (password in `src/demo/seed.ts`) and open **AI Side Hustle Masterclass (DEMO)**: three hooks in the simulated Drive inbox, two placed in the first approved slot (the template allows two tests at once), the third waiting for capacity because the next slot would run past the template's end date. Everything there is simulated and labelled as such.
