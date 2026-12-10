/** Make a value safe for JSON / jsonb: bigint -> string, Date -> ISO string. */
export function jsonSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}
