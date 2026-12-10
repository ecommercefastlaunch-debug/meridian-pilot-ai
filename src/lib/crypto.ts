import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { env } from "./env";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

// ------------------------------------------------------------------ token encryption (AES-256-GCM, versioned keys)
function keyring(): Map<number, Buffer> {
  const raw = env().TOKEN_ENCRYPTION_KEYS;
  const map = new Map<number, Buffer>();
  if (!raw) {
    if (env().APP_ENV !== "demo") throw new Error("TOKEN_ENCRYPTION_KEYS is required outside demo mode");
    // Deterministic development key so demo mode works out of the box. Never used in production.
    map.set(1, createHash("sha256").update("meta-ads-autopilot-dev-key").digest());
    return map;
  }
  for (const part of raw.split(",")) {
    const [v, b64] = part.split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (key.length !== 32) throw new Error(`Encryption key version ${v} must be 32 bytes`);
    map.set(Number(v), key);
  }
  return map;
}

export function encryptSecret(plaintext: string): { ciphertext: string; keyVersion: number } {
  const keyVersion = env().TOKEN_ENCRYPTION_ACTIVE_VERSION;
  const key = keyring().get(keyVersion);
  if (!key) throw new Error(`No encryption key for active version ${keyVersion}`);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext: [iv, tag, enc].map((b) => b.toString("base64")).join("."), keyVersion };
}

export function decryptSecret(ciphertext: string, keyVersion: number): string {
  const key = keyring().get(keyVersion);
  if (!key) throw new Error(`No encryption key for version ${keyVersion}`);
  const [iv, tag, enc] = ciphertext.split(".").map((p) => Buffer.from(p, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

// ------------------------------------------------------------------ hashing helpers
export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Stable JSON (sorted keys) so that hashes of proposals do not depend on key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function hashObject(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

export function hmacSha256Hex(secret: string, payload: string | Buffer): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

/** Salted hash for CRM customer keys: never store raw emails or phone numbers. */
export function customerKeyHash(raw: string): string {
  const salt = env().CUSTOMER_HASH_SALT ?? "dev-salt";
  return createHmac("sha256", salt).update(raw.trim().toLowerCase()).digest("hex");
}

// ------------------------------------------------------------------ passwords (scrypt)
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const dk = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${dk.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltB64, hashB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const dk = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length);
  return timingSafeEqual(dk, expected);
}
