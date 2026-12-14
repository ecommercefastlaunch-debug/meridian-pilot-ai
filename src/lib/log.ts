/**
 * Structured logger that redacts secrets. Never log tokens, signed URLs or raw lead details.
 * Redaction is by key name and by value pattern, applied recursively.
 */
const SECRET_KEYS = /(token|secret|password|authorization|cookie|signature|appsecret_proof|code_verifier|access_key|api_key|apikey|key_ciphertext|hook_secret|email|phone|full_name|first_name|last_name|field_data)/i;
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /EAA[A-Za-z0-9]{20,}/g, // Meta access tokens
  /ya29\.[A-Za-z0-9_-]{20,}/g, // Google access tokens
  /1\/\/0[A-Za-z0-9_-]{20,}/g, // Google refresh tokens
  // signed URLs and keys in a query string (api_key, shop_key, client_secret ...): group 1 is the prefix ending in "="
  /([?&][\w.-]*(?:access_token|X-Amz-Signature|X-Amz-Credential|signature|sig|token|key|secret)[\w.-]*=)[^&\s"]+/gi,
  /AIza[A-Za-z0-9_-]{30,}/g, // Google API keys
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
];

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (typeof value === "string") {
    let s = value;
    for (const re of SECRET_VALUE_PATTERNS) s = s.replace(re, (_m, p1) => (typeof p1 === "string" && p1.endsWith("=") ? `${p1}[redacted]` : "[redacted]"));
    return s;
  }
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

type Level = "debug" | "info" | "warn" | "error";
function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (process.env.LOG_SILENT === "1" && level !== "error") return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg: redact(msg), ...(redact(fields ?? {}) as object) });
  if (level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => process.env.LOG_DEBUG === "1" && emit("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => emit("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => emit("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => emit("error", m, f),
};
