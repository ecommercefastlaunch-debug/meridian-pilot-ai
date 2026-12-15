/**
 * Error text that carries no value from the failure (final review M16). A driver error can quote a value it was given (an id
 * from a webhook, a field of an order), so only its SQLSTATE code is kept: `<what> (<code>)`, or `<what> (error)` when there is
 * no code. Shared by the POS webhook receiver and the POS jobs.
 */
export function cleanErrorText(err: unknown, what: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  return `${what} (${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "error"})`;
}
