# Floating Ads Pilot assistant: design

Source: RD's brief "Modify Ads Pilot into a floating chat assistant" (2026-12-11). It supersedes the
Home Autopilot panel and the header "Ask Ads Pilot" drawer from the 24/7 Autopilot work. RD opted out
of further questions, so the calls below are mine and are marked as such.

## Intent

Make one floating chat the main way to steer the assistant. RD keeps working in Home, Campaigns and
Creatives. The assistant answers questions, carries out one-time orders and takes on recurring work,
all through the existing engine (chat actions, testing workflow, scheduler, policy, Notion outbox).

## Goals / non-goals / anti-goals

- Goals: one draggable button across all brand pages; a compact chat anchored to it; inline approvals
  and the real job state; the five example requests working end to end with fixtures.
- Non-goals: a settings form, a metrics dashboard or a full-height rail inside the chat. The Autopilot
  page stays as the record of limits and decisions that the chat links to.
- Anti-goals: anything that spends, schedules or changes delivery because the widget opened, closed or
  was dragged; installing the change switching on any new recurring job.

## Approaches considered

1. **Reuse the chat engine; new floating client; small backend additions (chosen).** Same
   `ask()`/`decide()`/`confirmAction()` path, extended with four action kinds and a routines table.
2. A separate assistant service with its own command parser: duplicates authorisation and audit; no.
3. A third-party chat widget: would need tokens and customer context outside the app; no.

## Design

**Widget (`src/ui/assistant/`).** Mounted once in `app/b/[brandId]/layout.tsx`, so it survives
navigation with its thread and pending results. It starts closed. Pointer events tell a tap from a
drag: past 6 px of movement it is a drag and never opens. The position is saved in `localStorage` per
user (one key per user, so per device) as fractions of the viewport. It is clamped on resize, rotation
and `visualViewport` changes. Keyboard: Alt+arrow keys move it, Alt+Home resets it (my call), with a
visible hint on focus. Esc closes and returns focus to the button. On wide screens the panel opens
toward the larger free space. Under 640 px it is a compact overlay sized to the visual viewport, so the
phone keyboard never covers the field. The open panel shows only the title, current ad account,
conversation, message field, Send and Close.

**Scope and binding.** Each message carries the page path, the `?open=` creative, the selected ad
account and the date range. The server re-checks each against the brand. Each action stores its own
ad account (`chat_actions.ad_account_meta_id`). Confirm uses that stored account, never the one
currently selected.

**New action kinds.**
- `test_creative {assetId, dailyBudget}`: one creative, one campaign, one ad set, one ad, through the
  existing test workflow. Up to the saved per-test cap it runs at once, or is queued with the reason.
  With no saved cap, it asks one question. Above the cap, it explains and proposes no spend.
- `schedule_find_test {time, timezone}`: new recurring authority, so it needs Confirm. The card shows
  amount, account, frequency and stop condition. Confirm creates an `assistant_routines` row, and the
  scheduler runs it daily; each run starts or queues one test inside the testing budget.
- `stop_discovery`: protective, immediate. Stops new launches and queued replacements, stops the
  find-test routines, and leaves running tests and ads delivering. `resume_discovery` needs Confirm.
- `stop_routine {routineId}`: protective, immediate.

**Verified cards.** The reply may ask the server to attach `candidates` (ranked creatives with their
evidence), `activity` (today's verified actions with links) or `routines` (recurring jobs with the next
run). The server reads these from the database; the model never writes them.

**Live state.** Cards show queued, running, done or failed from the actual proposal, test or routine
row. The widget re-reads while it is open and something is unfinished.

## Left to the builder (my calls)

- Alt+arrow / Alt+Home for keyboard move and reset.
- Panel 380 px wide, 560 px tall at most on desktop.
- Asking for a test above the per-test cap is answered with the cap and the way to change it, not a
  one-off override.
