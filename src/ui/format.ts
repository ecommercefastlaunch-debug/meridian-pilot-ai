import { formatMoney } from "@/lib/money";

export const money = (minor: bigint | number | null | undefined, currency: string | null | undefined) =>
  minor === null || minor === undefined ? "Unavailable" : formatMoney(minor, currency);

export const num = (n: bigint | number | null | undefined) => (n === null || n === undefined ? "Unavailable" : Number(n).toLocaleString("en-PH"));
export const pct = (r: number | null | undefined, digits = 2) => (r === null || r === undefined ? "Unavailable" : `${(r * 100).toFixed(digits)}%`);

export function ago(d: Date | string | null | undefined): string {
  if (!d) return "never";
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export const when = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" }) : "—";

export const ACTION_LABEL: Record<string, string> = {
  create_paused: "Create paused",
  activate: "Turn on",
  pause: "Pause",
  resume: "Resume",
  change_budget: "Change daily budget",
  launch_test: "Launch test",
  schedule_delivery: "Schedule paid test",
  cancel_schedule: "Cancel scheduled test",
  request_review: "Request review",
  emergency_pause: "Emergency pause",
};

export function adsManagerUrl(adAccountId: string | null, objectId?: string | null) {
  const act = (adAccountId ?? "").replace(/^act_/, "");
  const u = new URL("https://adsmanager.facebook.com/adsmanager/manage/campaigns");
  if (act) u.searchParams.set("act", act);
  if (objectId) u.searchParams.set("selected_campaign_ids", objectId);
  return u.toString();
}
