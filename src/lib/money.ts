/**
 * Money is always integer minor units + ISO-4217 currency. Never floats, never mixed currencies.
 * Meta reports budgets in the account currency's minor units ("offset" currencies such as JPY,
 * KRW, VND have no minor unit). Keep this table in sync with Meta's currency offsets doc.
 */
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "PYG", "ISK", "HUF", "TWD", "COP", "IDR"]);
// Meta treats HUF, TWD, COP, IDR budgets as offset 1 (no minor units) as well; we follow the API.

export function minorUnitDigits(currency: string): number {
  if (!/^[A-Z]{3}$/.test(currency)) throw new UnknownCurrencyError(currency);
  return ZERO_DECIMAL.has(currency) ? 0 : 2;
}

export class UnknownCurrencyError extends Error {
  constructor(currency: unknown) {
    super(`Unknown or missing currency: ${String(currency)}`);
  }
}

export class CurrencyMismatchError extends Error {
  constructor(a: string, b: string) {
    super(`Refusing to combine ${a} and ${b} without an explicit dated FX rate`);
  }
}

export interface Money {
  minor: bigint;
  currency: string;
}

export function money(minor: bigint | number, currency: string): Money {
  minorUnitDigits(currency);
  return { minor: BigInt(minor), currency };
}

export function add(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
  return { minor: a.minor + b.minor, currency: a.currency };
}

/** Parse a Meta decimal string (e.g. insights "spend": "123.45") into minor units without float math. */
export function parseDecimalToMinor(value: string | number | null | undefined, currency: string): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const digits = minorUnitDigits(currency);
  const s = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const neg = s.startsWith("-");
  const [intPart, fracPart = ""] = s.replace("-", "").split(".");
  const frac = (fracPart + "0".repeat(digits)).slice(0, digits);
  // round half up on the next digit
  const next = Number(fracPart[digits] ?? "0");
  let minor = BigInt(intPart) * 10n ** BigInt(digits) + BigInt(frac || "0");
  if (next >= 5) minor += 1n;
  return neg ? -minor : minor;
}

export function formatMoney(minor: bigint | number | null | undefined, currency: string | null | undefined): string {
  if (minor === null || minor === undefined || !currency) return "unavailable";
  const digits = minorUnitDigits(currency);
  const big = BigInt(minor);
  const neg = big < 0n;
  const abs = neg ? -big : big;
  const base = 10n ** BigInt(digits);
  const whole = abs / base;
  const frac = abs % base;
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const str = digits > 0 ? `${wholeStr}.${frac.toString().padStart(digits, "0")}` : wholeStr;
  return `${neg ? "-" : ""}${currency} ${str}`;
}

/** Convert using an explicit dated rate (rate_micros = units of `to` per 1 `from` × 1e6). */
export function convert(m: Money, to: string, rateMicros: bigint): Money {
  const fromDigits = minorUnitDigits(m.currency);
  const toDigits = minorUnitDigits(to);
  const scaled = m.minor * rateMicros * 10n ** BigInt(toDigits);
  const denom = 1_000_000n * 10n ** BigInt(fromDigits);
  return { minor: (scaled + denom / 2n) / denom, currency: to };
}

/** Percentage of a base, in basis points, rounded down (conservative for caps). */
export function bpOf(base: bigint, bp: number): bigint {
  return (base * BigInt(bp)) / 10_000n;
}

export function toBig(v: unknown): bigint | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return null;
}
