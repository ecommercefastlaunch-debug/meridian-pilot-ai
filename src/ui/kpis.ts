import { derive, emptyTotals, type BrandMetrics, type Preset, type Totals } from "@/domain/measurement";
import { countLabels } from "@/cycle/numbers";

export type KpiFormat = "money" | "count" | "ratio";
export type KpiState = "ok" | "no_data" | "not_tracked" | "unknown";

export interface Kpi {
  key: string;
  label: string;
  format: KpiFormat;
  /** Minor units for money, a plain number otherwise. Null when it cannot be computed. */
  value: number | null;
  prior: number | null;
  state: KpiState;
  note?: string;
  /** For cost metrics a fall is good news; for everything else a rise is. */
  lowerIsBetter?: boolean;
}

export interface KpiRow {
  currency: string;
  goal: "sales" | "leads";
  kpis: Kpi[];
}

export interface TrackingSignal {
  signal: string;
  status: string;
}

/** Sales brands are judged on purchases and Meta-attributed ROAS; lead brands on leads and, when a CRM reports them, qualified leads. */
export function goalFor(preset: Preset): "sales" | "leads" {
  return preset === "ecommerce" ? "sales" : "leads";
}

/** The one event the brand's outcome is counted by (Home's headline and its account blocks both use it: M4). */
export function outcomeEvent(preset: Preset): string {
  return goalFor(preset) === "sales" ? "purchase" : leadEvent(preset).event;
}

/**
 * Home's Top campaigns table and trend chart (M-6): the counted event named from the same label source as the blocks and the
 * headline, so a brand counting registrations reads "Registrations" everywhere on the page.
 */
export function homeTableLabels(preset: Preset): { count: string; cost: string; sortCount: string; sortCost: string; perDay: string } {
  const l = countLabels(outcomeEvent(preset));
  return { count: l.count, cost: l.cost, sortCount: l.count.toLowerCase(), sortCost: l.cost.toLowerCase(), perDay: `${l.count} per day` };
}

/** The lead event of a preset; its count and cost are named by `countLabels`, the one label source Home's blocks use too (m-10). */
export function leadEvent(preset: Preset) {
  const event = preset === "paid_training" ? "registration" : "lead";
  const l = countLabels(event);
  return { event, label: l.count, costLabel: l.cost, note: event === "registration" ? "Registrations (Meta)" : "Raw leads (Meta)" };
}

function qualifiedEvent(preset: Preset) {
  return preset === "paid_training" ? { event: "paid_enrollment", label: "Paid enrollments" } : { event: "qualified_lead", label: "Qualified leads" };
}

const n = (v: bigint | number | null | undefined) => (v === null || v === undefined ? null : Number(v));

/**
 * Four headline numbers per currency, with the prior period. Ratios are always computed from the
 * period totals (never averaged from daily ratios). Missing data is "no data", never zero; a CRM
 * outcome whose tracking is not healthy is "unknown"; one that is not set up is "not tracked".
 * ROAS is Meta-attributed revenue over spend, never profit.
 */
export function buildKpis(
  preset: Preset,
  cur: BrandMetrics,
  prior: BrandMetrics,
  tracking: TrackingSignal[],
  opts: { crmScopedToBrand: boolean; currencies: string[]; syncCovered: boolean; priorCovered: boolean },
): KpiRow[] {
  const goal = goalFor(preset);
  const currencies = [...new Set([...cur.byCurrency.keys(), ...prior.byCurrency.keys(), ...opts.currencies])].sort();
  return currencies.map((currency) => {
    // A successful sync that returned no rows means nothing delivered: a true zero. Without a sync it is unknown.
    const t: Totals | undefined = cur.byCurrency.get(currency) ?? (opts.syncCovered ? emptyTotals(currency) : undefined);
    const p: Totals | undefined = prior.byCurrency.get(currency) ?? (opts.priorCovered ? emptyTotals(currency) : undefined);
    const has = !!t;
    const hadPrior = !!p;
    const spend: Kpi = { key: "spend", label: "Spend", format: "money", value: has ? n(t!.spendMinor) : null, prior: hadPrior ? n(p!.spendMinor) : null, state: has ? "ok" : "no_data" };

    if (goal === "sales") {
      const dc = has ? derive(t!, "purchase") : null;
      const dp = hadPrior ? derive(p!, "purchase") : null;
      return {
        currency,
        goal,
        kpis: [
          spend,
          { key: "purchases", label: "Purchases", format: "count", value: dc?.conversions ?? null, prior: dp?.conversions ?? null, state: has ? "ok" : "no_data", note: "Meta-attributed" },
          { key: "cpp", label: "Cost per purchase", format: "money", value: dc?.cpaMinor ?? null, prior: dp?.cpaMinor ?? null, state: has ? "ok" : "no_data", lowerIsBetter: true },
          {
            key: "roas",
            label: "ROAS",
            format: "ratio",
            value: dc?.roas ?? null,
            prior: dp?.roas ?? null,
            state: has ? "ok" : "no_data",
            note: "Meta-attributed revenue ÷ spend. Not profit.",
          },
        ],
      };
    }

    const le = leadEvent(preset);
    const dc = has ? derive(t!, le.event) : null;
    const dp = hadPrior ? derive(p!, le.event) : null;
    const q = qualifiedEvent(preset);
    const signal = tracking.find((s) => s.signal === `crm:${q.event}`);
    const qState: KpiState = !signal ? "not_tracked" : signal.status === "healthy" ? "ok" : "unknown";
    const crmCur = cur.crm[q.event];
    const crmPrior = prior.crm[q.event];
    const crmInCurrency = !crmCur?.currency || crmCur.currency === currency;
    return {
      currency,
      goal,
      kpis: [
        spend,
        { key: "leads", label: le.label, format: "count", value: dc?.conversions ?? null, prior: dp?.conversions ?? null, state: has ? "ok" : "no_data", note: le.note },
        { key: "cpl", label: le.costLabel, format: "money", value: dc?.cpaMinor ?? null, prior: dp?.cpaMinor ?? null, state: has ? "ok" : "no_data", lowerIsBetter: true },
        {
          key: "qualified",
          label: q.label,
          format: "count",
          value: qState === "ok" && crmInCurrency ? (crmCur?.count ?? 0) : null,
          prior: qState === "ok" && crmInCurrency ? (crmPrior?.count ?? 0) : null,
          state: qState,
          note:
            qState === "not_tracked"
              ? "Not tracked. Connect a CRM or payment import in Settings."
              : qState === "unknown"
                ? "Tracking is not healthy, so this is unknown, not zero."
                : !crmInCurrency
                  ? `Recorded in ${crmCur!.currency}, so not set against ${currency} spend.`
                  : `${crmCur?.matched ?? 0} matched to an ad${opts.crmScopedToBrand ? " · brand-wide" : ""}`,
        },
      ],
    };
  });
}

/** Change from the prior period as a fraction, or null when either side is missing or the base is zero. */
export function change(k: Kpi): number | null {
  if (k.value === null || k.prior === null || k.prior === 0) return null;
  return (k.value - k.prior) / Math.abs(k.prior);
}

