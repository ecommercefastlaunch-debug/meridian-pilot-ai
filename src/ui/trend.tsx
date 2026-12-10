import { addDays } from "./period";

/**
 * A small daily line chart drawn on the server. Days without a stored snapshot are gaps in the line,
 * not zeros. Values are plain numbers (minor units for money); `format` renders the axis labels.
 */
export function TrendChart({ title, since, until, points, format }: { title: string; since: string; until: string; points: Map<string, number>; format: (v: number) => string }) {
  const days: string[] = [];
  for (let d = since; d <= until; d = addDays(d, 1)) days.push(d);
  const vals = days.map((d) => points.get(d) ?? null);
  const known = vals.filter((v): v is number => v !== null);
  const W = 520;
  const H = 150;
  const pad = { l: 8, r: 8, t: 12, b: 22 };
  const max = Math.max(1, ...known);
  const x = (i: number) => pad.l + (days.length === 1 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (days.length - 1));
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const segs: string[] = [];
  let cur = "";
  vals.forEach((v, i) => {
    if (v === null) {
      if (cur) segs.push(cur);
      cur = "";
    } else cur += `${cur ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
  });
  if (cur) segs.push(cur);
  const label = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const total = known.reduce((a, b) => a + b, 0);
  return (
    <figure className="min-w-0">
      <figcaption className="mb-2 flex items-baseline justify-between gap-3 text-[14px]">
        <span className="font-medium">{title}</span>
        <span className="text-ink-soft">peak {known.length ? format(max) : "no data"}</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`${title}: ${known.length} of ${days.length} days with data, total ${format(total)}, peak ${format(max)}.`}>
        <line x1={pad.l} x2={W - pad.r} y1={H - pad.b} y2={H - pad.b} stroke="#293A50" />
        <line x1={pad.l} x2={W - pad.r} y1={pad.t} y2={pad.t} stroke="#293A50" strokeDasharray="2 4" />
        {segs.map((d, i) => (
          <path key={i} d={d} fill="none" stroke="#719EBB" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {vals.map((v, i) => (v === null ? null : <circle key={i} cx={x(i)} cy={y(v)} r={days.length > 16 ? 1.8 : 2.6} fill="#719EBB" />))}
        <text x={pad.l} y={H - 5} fill="#B3C2D2" fontSize="11">{label(since)}</text>
        <text x={W - pad.r} y={H - 5} fill="#B3C2D2" fontSize="11" textAnchor="end">{label(until)}</text>
      </svg>
      {known.length < days.length ? <p className="mt-1 text-[12px] text-ink-soft">{days.length - known.length} day{days.length - known.length === 1 ? "" : "s"} without data are gaps, not zeros.</p> : null}
    </figure>
  );
}
