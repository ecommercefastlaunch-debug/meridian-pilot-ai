import { refreshDataAction } from "@/app/actions";
import type { RefreshState } from "@/domain/refresh";
import { BTN } from "./components";
import { SubmitButton } from "./submit-button";
import { ago } from "./format";

/**
 * "Refresh now": downloads the accounts in scope from Meta ahead of the hourly schedule. The server
 * enforces the limits (once per ad account every 15 minutes, never while a download is running);
 * this only shows them, so the button is not offered when it could not do anything.
 */
export function RefreshControl({ brandId, accountIds, returnTo, state, canRefresh, tz }: {
  brandId: string; accountIds: string[]; returnTo: string; state: RefreshState; canRefresh: boolean; tz: string | null;
}) {
  if (accountIds.length === 0) return null;
  const at = (d: Date) => d.toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: tz ?? "UTC" });
  const note = state.running && state.waitingUntil
    ? `Download waiting for Meta's call limits; it starts at ${at(state.waitingUntil)}.`
    : state.running
    ? `Downloading from Meta${state.runningSince ? `, started ${ago(state.runningSince)}` : ""}. Reload in a minute.`
    : state.availableAt
      ? `Refreshed recently. Available again at ${at(state.availableAt)}.`
      : !canRefresh
        ? "Viewers cannot start a refresh. Data updates every hour."
        : "Updates every hour on its own.";
  return (
    <form action={refreshDataAction} className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {accountIds.map((id) => <input key={id} type="hidden" name="adAccountId" value={id} />)}
      <span className="text-[13px] text-ink-soft" role="status">{note}</span>
      <SubmitButton className={`${BTN.quiet} min-h-10 px-3 text-[14px]`} disabled={!canRefresh || state.running || !!state.availableAt} pendingLabel="Starting…">
        <svg aria-hidden viewBox="0 0 20 20" className={`h-4 w-4 ${state.running ? "animate-spin" : ""}`}><path fill="currentColor" d="M10 3a7 7 0 0 1 6.32 4H14a1 1 0 1 0 0 2h4a1 1 0 0 0 1-1V4a1 1 0 1 0-2 0v1.27A9 9 0 1 0 19 10a1 1 0 1 0-2 0 7 7 0 1 1-7-7Z" /></svg>
        {state.running ? "Refreshing…" : "Refresh now"}
      </SubmitButton>
    </form>
  );
}
