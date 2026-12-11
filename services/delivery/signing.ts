import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Short-lived signed tokens for media links (stream / download of local files).
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256). Set VV_SIGNING_SECRET
 * in production; locally a random secret is kept in runs/.signing-secret.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let secret: Buffer | null = null;

function signingSecret(): Buffer {
  if (secret) return secret;
  const env = process.env.VV_SIGNING_SECRET;
  if (env && env.length >= 16) return (secret = Buffer.from(env, "utf-8"));
  const file = path.join(REPO_ROOT, "runs", ".signing-secret");
  try {
    secret = Buffer.from(readFileSync(file, "utf-8").trim(), "hex");
  } catch {
    secret = randomBytes(32);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, secret.toString("hex"), { encoding: "utf-8", mode: 0o600 });
  }
  if (process.env.NODE_ENV === "production") {
    console.warn("[signing] VV_SIGNING_SECRET is not set; using a local file secret.");
  }
  return secret;
}

function mac(body: string): string {
  return createHmac("sha256", signingSecret()).update(body).digest("base64url");
}

export function signToken(payload: Record<string, unknown>, ttlSeconds: number, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds }), "utf-8").toString("base64url");
  return `${body}.${mac(body)}`;
}

/** The payload, or null if the token is malformed, tampered with or expired. */
export function verifyToken<T extends Record<string, unknown>>(token: string, now = Date.now()): (T & { exp: number }) | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(mac(body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8")) as T & { exp: number };
    if (typeof payload.exp !== "number" || payload.exp * 1000 < now) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Opaque random id for share links. */
export function randomToken(bytes = 18): string {
  return randomBytes(bytes).toString("base64url");
}
