import { PosApiError } from "@/pos/types";

/**
 * Parsing a provider body without losing a digit (sales attribution plan, Task 2). A module of its own, with nothing of the
 * provider client in it, so the webhook route and the demo can parse a body without loading the Pancake code;
 * `src/pos/pancake/normalize.ts` re-exports it.
 */
const badJson = () => new PosApiError({ status: 0, endpoint: "parse", kind: "bad_json" });

/** The significant digits of a number written in decimal or exponent form (sign, point, exponent and outer zeros removed). */
function significantDigits(text: string): string {
  const mantissa = text.split(/[eE]/)[0].replace(/^[-+]/, "").replace(".", "");
  return mantissa.replace(/^0+/, "").replace(/0+$/, "");
}

/**
 * JSON.parse that loses nothing. An integer token that is not a safe integer becomes its source digits as a string (ids
 * survive); any other number that cannot be held exactly, or an unsafe number whose source text is not available, throws
 * PosApiError kind 'bad_json'. Never rounds.
 */
export function parseLossless(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    if (typeof value !== "number") return value;
    const source = context?.source;
    if (source === undefined) {
      if (Number.isSafeInteger(value) || (Number.isFinite(value) && !Number.isInteger(value))) return value;
      throw badJson();
    }
    if (/^-?\d+$/.test(source)) return Number.isSafeInteger(value) ? value : source;
    if (Number.isFinite(value) && significantDigits(String(value)) === significantDigits(source)) return value;
    throw badJson();
  };
  try {
    return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown);
  } catch (err) {
    if (err instanceof PosApiError) throw err;
    throw badJson();
  }
}
