import type { Db } from "@/lib/db";
import type { Candidate } from "@/autopilot/discovery";

/**
 * The audiences a cycle test may run to (decisions 13 and 14). Only audiences a person already approved and Meta already
 * created for this account are reused: the cycle never creates a saved, lookalike or custom audience, and never targets one of
 * another brand or account. One variable per test: a creative already testing to the broad audience may be offered once to
 * one such audience, as its own test (one campaign, one ad set, one ad).
 *
 * An audience's ref is "broad" or "<strategy>:<key>" of its stored row. It goes into a move id (launch_test:<key>@<ref>), so
 * a stored key is used only when it is plain (letters, digits, "_" and "-", at most 64): never "@", ":", spaces or anything
 * that would let one move id read as another. Audience names are untrusted text: shown as text only, cleaned and bounded,
 * never in an identifier, a path or SQL.
 */

export type AudienceStrategy = "broad" | "interest" | "lookalike" | "retargeting";
export type Funnel = "prospecting" | "retargeting";

export interface AudienceOption { ref: string; strategy: AudienceStrategy; funnel: Funnel; name: string; sourceRowId: string | null }

export const BROAD: AudienceOption = { ref: "broad", strategy: "broad", funnel: "prospecting", name: "a broad audience", sourceRowId: null };

export const AUDIENCE_GONE = "That audience is no longer approved for this account";
/** The account's authorization does not include "test_audience" (off unless the owner ticked it): tests use the broad audience only. */
export const SECOND_AUDIENCE_OFF = "Testing a second audience is not allowed for this account";

/** Whether this account's authorization lets a creative also be tested to an approved audience (the owner's opt-in; off by default). */
export const secondAudienceAllowed = (auth: { actions: string[] } | null | undefined): boolean => !!auth?.actions.includes("test_audience");

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ORDER: Record<string, number> = { interest: 0, lookalike: 1, retargeting: 2 };
const NAME_MAX = 60;

/** An audience name as text only: links, handles and addresses dropped, quotes made plain, spacing collapsed, bounded. */
export function audienceName(t: string | null | undefined): string {
  const s = (t ?? "").replace(/\S*(https?:\/\/|www\.)\S*/gi, "").replace(/\S*@\S*/g, "").replace(/\S*[a-z0-9-]\.[a-z]{2,}\S*/gi, "")
    .replace(/["<>`]/g, "'").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "an approved audience";
  return s.length <= NAME_MAX ? s : `${s.slice(0, NAME_MAX - 1)}…`;
}

/** True for a ref this module can produce: "broad" or "<strategy>:<plain key>". */
export function validRef(ref: string): boolean {
  if (ref === "broad") return true;
  const [strategy, key, ...rest] = ref.split(":");
  return rest.length === 0 && strategy in ORDER && KEY_RE.test(key ?? "");
}

/**
 * BROAD first, then the brand's audiences a person approved and Meta created in this account: a row of an audience test batch
 * a person requested, created (its ad set exists in this account's mirror), included, with nothing unresolved and nothing left
 * to create, its mirrored ad set not deleted or archived. The newest row per ref decides (a newer row not created hides an
 * older created one); ordered interest, lookalike, retargeting, then key. No lookalike when the offer has a
 * special ad category (or no offer is known).
 */
export async function approvedAudiences(tx: Db, brandId: string, adAccountId: string, offerId: string | null): Promise<AudienceOption[]> {
  const [offer] = offerId ? await tx<{ special_ad_category: string }[]>`select special_ad_category from offers where id = ${offerId} and brand_id = ${brandId}` : [];
  const lookalikeOk = offer?.special_ad_category === "NONE";
  // the newest row per ref decides: a newer row that is not created (removed, excluded, failed) hides an older created one
  const rows = await tx<{ id: string; key: string; strategy: string; funnel: Funnel; name: string }[]>`
    select n.id, n.key, n.strategy, n.funnel, n.name from (
      select distinct on (a.strategy, a.key) a.id, a.key, a.strategy, a.funnel, a.name, a.status, a.included, a.unresolved, a.requires, a.adset_meta_id
      from launch_audiences a join schedule_batches b on b.id = a.batch_id and b.brand_id = a.brand_id
      where a.brand_id = ${brandId} and a.strategy <> 'broad' and b.purpose = 'audience_test' and b.requested_by like 'user:%'
      order by a.strategy, a.key, a.created_at desc, a.id desc) n
    where n.status = 'created' and n.included and n.unresolved = '[]'::jsonb and n.requires = '[]'::jsonb
      and exists (select 1 from meta_objects o where o.brand_id = ${brandId} and o.ad_account_meta_id = ${adAccountId} and o.level = 'adset' and o.meta_id = n.adset_meta_id
        and coalesce(o.status, '') not in ('DELETED', 'ARCHIVED'))`;
  const out: AudienceOption[] = [];
  for (const r of rows) {
    if (!(r.strategy in ORDER) || !KEY_RE.test(r.key)) continue; // a key that cannot be a plain ref is never offered
    if (r.strategy === "lookalike" && !lookalikeOk) continue;
    out.push({ ref: `${r.strategy}:${r.key}`, strategy: r.strategy as AudienceStrategy, funnel: r.funnel === "retargeting" ? "retargeting" : "prospecting", name: audienceName(r.name), sourceRowId: r.id });
  }
  out.sort((a, b) => ORDER[a.strategy] - ORDER[b.strategy] || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return [BROAD, ...out];
}

/**
 * Whether this candidate is already tested, or planned, with this audience: a test of the candidate with that audience in any
 * state but failed or cancelled, or a launch of the candidate with that audience in a current (not superseded) plan of any
 * day that is still open for review and not settled. `o.exceptKey` leaves out the test and the action of one idempotency key
 * (the action being run, or judged, itself). With `o.today` (the Manila cycle date), an action of an earlier day that was
 * never claimed is left out too: its day's 11:59 PM passed, so nothing can send it (the nightly sweep expires it); one claimed
 * or unconfirmed still counts. An action stored before audiences existed is broad.
 */
export interface TakenOpts { exceptKey?: string | null; today?: string | null }

const LIVE_ACTION = (tx: Db, o: TakenOpts) => tx`p.status <> 'superseded' and a.review_status in ('pending', 'approved')
  and (a.exec_status in ('dispatched', 'ambiguous') or (a.exec_status in ('not_dispatched', 'deferred') and (${o.today ?? null}::date is null or p.cycle_date >= ${o.today ?? null}::date)))
  and a.idempotency_key is distinct from ${o.exceptKey ?? null}`;

export async function taken(tx: Db, brandId: string, candidate: Pick<Candidate, "id" | "key">, ref: string, o: TakenOpts = {}): Promise<boolean> {
  const exceptKey = o.exceptKey ?? null;
  const [t] = await tx`select 1 from discovery_tests where brand_id = ${brandId} and candidate_id = ${candidate.id} and audience_ref = ${ref}
    and state not in ('failed', 'cancelled') and idempotency_key is distinct from ${exceptKey} limit 1`;
  if (t) return true;
  const [a] = await tx`select 1 from plan_actions a join daily_plans p on p.id = a.plan_id
    where a.brand_id = ${brandId} and a.kind = 'launch_test' and a.candidate_key = ${candidate.key} and coalesce(a.audience_ref, 'broad') = ${ref}
      and ${LIVE_ACTION(tx, o)} limit 1`;
  return !!a;
}

/** Whether this candidate already has (or has planned) a test with an audience other than broad: the one extra audience is used. */
export async function otherAudienceUsed(tx: Db, brandId: string, candidate: Pick<Candidate, "id" | "key">, o: TakenOpts = {}): Promise<boolean> {
  const exceptKey = o.exceptKey ?? null;
  const [t] = await tx`select 1 from discovery_tests where brand_id = ${brandId} and candidate_id = ${candidate.id} and audience_ref <> 'broad'
    and state not in ('failed', 'cancelled') and idempotency_key is distinct from ${exceptKey} limit 1`;
  if (t) return true;
  const [a] = await tx`select 1 from plan_actions a join daily_plans p on p.id = a.plan_id
    where a.brand_id = ${brandId} and a.kind = 'launch_test' and a.candidate_key = ${candidate.key} and coalesce(a.audience_ref, 'broad') <> 'broad'
      and ${LIVE_ACTION(tx, o)} limit 1`;
  return !!a;
}

/** The candidate's broad test in this account is open (OPEN_STATES): only then may it be offered one more audience. */
export async function broadTestOpen(tx: Db, brandId: string, adAccountId: string, candidateId: string, openStates: readonly string[]): Promise<boolean> {
  const [t] = await tx`select 1 from discovery_tests where brand_id = ${brandId} and candidate_id = ${candidateId} and ad_account_meta_id = ${adAccountId}
    and audience_ref = 'broad' and state = any(${[...openStates]}) limit 1`;
  return !!t;
}

/**
 * The one extra audience a testing candidate may be offered now, or null: its broad test of this account is open, it has not
 * used its one extra audience, and the first approved option it is not tested or planned with. `o` as in `taken`.
 */
export async function nextAudience(tx: Db, brandId: string, adAccountId: string, c: Pick<Candidate, "id" | "key" | "offer_id">, openStates: readonly string[], o: TakenOpts = {}): Promise<AudienceOption | null> {
  if (!(await broadTestOpen(tx, brandId, adAccountId, c.id, openStates))) return null;
  if (await otherAudienceUsed(tx, brandId, c, o)) return null;
  for (const opt of (await approvedAudiences(tx, brandId, adAccountId, c.offer_id)).slice(1)) if (!(await taken(tx, brandId, c, opt.ref, o))) return opt;
  return null;
}
