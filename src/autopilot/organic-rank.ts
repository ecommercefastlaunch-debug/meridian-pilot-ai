import type { OrganicFormat } from "@/meta/types";

/**
 * Organic signal earns a test, never a budget (brief step 7, decision 6). A published post is compared only with the
 * brand's other posts of the same format and age band, on rates per reach (never raw counts), and only with posts that
 * reached at least MIN_ORGANIC_REACH people. A post that cannot be compared fairly (no numbers yet, too little reach, too
 * few comparable posts) goes to the exploration route, which keeps one test slot in EXPLORE_ONE_IN for it, so popularity
 * never starves new or unmeasured content. Pure: no database, no clock, no float decides a comparison.
 */
export const MIN_ORGANIC_REACH = 500n;
export const MIN_PEERS = 3;
/** Age bands in days: up to 7, 8–30, 31–90, older. */
export const AGE_BANDS = [7, 30, 90] as const;
export const EXPLORE_ONE_IN = 3;

export interface OrganicSignal {
  format: OrganicFormat;
  ageDays: number;
  reach: bigint | null;
  engagements: bigint | null;
  saves: bigint | null;
  shares: bigint | null;
  clicks: bigint | null;
}

export type OrganicStanding =
  | { route: "ranked"; score: number; peers: number; band: string; reach: bigint; clickRateBp: number | null; keepRateBp: number | null; engageRateBp: number | null }
  | { route: "explore"; reason: string };

export const NO_NUMBERS = "No organic numbers yet";
export const LOW_REACH = `Reach under ${MIN_ORGANIC_REACH}`;
export const FEW_PEERS = `Fewer than ${MIN_PEERS} comparable posts`;

/** The band an age falls in: "up to 7 days", "8–30 days", "31–90 days" or "over 90 days". */
export function ageBand(ageDays: number): string {
  const [a, b, c] = AGE_BANDS;
  if (ageDays <= a) return `up to ${a} days`;
  if (ageDays <= b) return `${a + 1}–${b} days`;
  if (ageDays <= c) return `${b + 1}–${c} days`;
  return `over ${c} days`;
}

type Rate = { num: bigint; den: bigint } | null;
/** The three rates, each over reach: clicks; saves plus shares; engagements. Null without its numerator. */
function rates(s: OrganicSignal): [Rate, Rate, Rate] {
  const den = s.reach ?? 0n;
  const r = (n: bigint | null): Rate => (n === null || den <= 0n ? null : { num: n, den });
  const keep = s.saves === null && s.shares === null ? null : (s.saves ?? 0n) + (s.shares ?? 0n);
  return [r(s.clicks), r(keep), r(s.engagements)];
}
const bp = (x: Rate): number | null => (x ? Number((x.num * 10_000n) / x.den) : null);

/**
 * Where a post stands among its peers. Peers are the brand's other posts (the caller leaves the post itself out) of the
 * same format and age band that reached at least MIN_ORGANIC_REACH. For each rate the post has, its percentile is
 * floor(100 × peers it is at least equal to / peers with that rate), compared by cross-multiplication; its score is the
 * mean of those percentiles, rounded down.
 */
export function organicStanding(s: OrganicSignal, peers: OrganicSignal[]): OrganicStanding {
  if (s.reach === null) return { route: "explore", reason: NO_NUMBERS };
  if (s.reach < MIN_ORGANIC_REACH) return { route: "explore", reason: LOW_REACH };
  const band = ageBand(s.ageDays);
  const like = peers.filter((p) => p.format === s.format && ageBand(p.ageDays) === band && p.reach !== null && p.reach >= MIN_ORGANIC_REACH);
  if (like.length < MIN_PEERS) return { route: "explore", reason: FEW_PEERS };
  const mine = rates(s);
  const theirs = like.map(rates);
  const percentiles: number[] = [];
  for (let k = 0; k < 3; k++) {
    const a = mine[k];
    if (!a) continue;
    const others = theirs.map((t) => t[k]).filter((t): t is NonNullable<Rate> => t !== null);
    if (!others.length) continue;
    const atLeast = others.filter((b) => a.num * b.den >= b.num * a.den).length;
    percentiles.push(Math.floor((100 * atLeast) / others.length));
  }
  if (!percentiles.length) return { route: "explore", reason: NO_NUMBERS };
  const score = Math.floor(percentiles.reduce((x, y) => x + y, 0) / percentiles.length);
  return { route: "ranked", score, peers: like.length, band, reach: s.reach, clickRateBp: bp(mine[0]), keepRateBp: bp(mine[1]), engageRateBp: bp(mine[2]) };
}

/** Test slots kept for the exploration route out of `open`: one in EXPLORE_ONE_IN, never more. */
export function exploreSlots(open: number): number {
  return Math.floor(open / EXPLORE_ONE_IN);
}

/** Rank points a ranked post earns from its organic score: up to 30. The test amount never changes. */
export const organicPoints = (st: OrganicStanding): number => (st.route === "ranked" ? Math.floor(st.score * 0.3) : 0);

const PLURAL: Record<OrganicFormat, string> = { video: "videos", image: "images", carousel: "carousels", other: "posts" };
const SINCE: Record<string, string> = {};
SINCE[ageBand(AGE_BANDS[0])] = `from the last ${AGE_BANDS[0]} days`;
SINCE[ageBand(AGE_BANDS[1])] = `from the last ${AGE_BANDS[1]} days`;
SINCE[ageBand(AGE_BANDS[2])] = `from the last ${AGE_BANDS[2]} days`;
const thousands = (n: bigint): string => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const pct = (b: number): string => `${Math.floor(b / 100)}.${Math.floor((b % 100) / 10)}%`;

/**
 * The one sentence the owner and the planner read: "Organic: ahead of 80% of 12 videos from the last 30 days (reach
 * 4,200, 3.1% clicked)", or "Organic: no numbers yet, so it is tried on the exploration route". Numbers only, never a
 * caption, link or address.
 */
export function organicSummary(format: OrganicFormat, st: OrganicStanding): string {
  if (st.route === "explore") {
    const why = st.reason === NO_NUMBERS ? "no numbers yet" : `${st.reason.charAt(0).toLowerCase()}${st.reason.slice(1)}`;
    return `Organic: ${why}, so it is tried on the exploration route`;
  }
  const since = SINCE[st.band] ?? "older than 90 days";
  const figures = [`reach ${thousands(st.reach)}`, ...(st.clickRateBp !== null ? [`${pct(st.clickRateBp)} clicked`] : [])].join(", ");
  return `Organic: ahead of ${st.score}% of ${st.peers} ${PLURAL[format] ?? "posts"} ${since} (${figures})`;
}
