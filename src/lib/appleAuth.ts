import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * Apple identity tokens are checked against Apple's published keys.
 * A token is accepted only when the signature, audience, issuer, and expiry match.
 */
const APPLE_CERTS = "https://appleid.apple.com/auth/keys";
const ISSUER = "https://appleid.apple.com";
const SKEW_MS = 60_000;

export class AppleAuthError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "not_configured") {
    super(code);
  }
}

export type AppleIdentity = {
  sub: string;
  email: string;
  emailVerified: boolean;
};

type CertKey = JsonWebKey & { kid?: string; alg?: string; use?: string };

let cached: { keys: CertKey[]; expires: number } | null = null;

export function appleClientIds(): string[] {
  const seen = new Set<string>();
  const raw = (process.env.APPLE_SIGNIN_CLIENT_IDS ?? "").trim() || (process.env.APPLE_BUNDLE_ID ?? "").trim() || "com.stayblz.app";
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id.length < 3 || id.length > 200 || /\s/.test(id)) continue;
    seen.add(id);
  }
  return [...seen];
}

export function appleSignInConfigured(): boolean {
  return appleClientIds().length > 0;
}

export function clearAppleCertCache() {
  cached = null;
}

async function loadAppleCerts(): Promise<CertKey[]> {
  if (cached && cached.expires > Date.now()) return cached.keys;
  const response = await fetch(APPLE_CERTS, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new AppleAuthError("unavailable");
  const body = (await response.json()) as { keys?: CertKey[] };
  if (!Array.isArray(body.keys) || body.keys.length === 0) throw new AppleAuthError("unavailable");
  const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "")?.[1] ?? 3600);
  const ttl = Math.min(Math.max(Number.isFinite(maxAge) ? maxAge : 3600, 60), 24 * 60 * 60) * 1000;
  cached = { keys: body.keys, expires: Date.now() + ttl };
  return body.keys;
}

function keyFor(keys: CertKey[], kid: string): KeyObject | null {
  const jwk = keys.find((key) => key.kid === kid && key.kty === "RSA");
  if (!jwk) return null;
  try {
    return createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return null;
  }
}

export async function verifyAppleIdToken(
  token: string,
  options: {
    clientIds?: string[];
    nonce?: string;
    now?: number;
    loadCerts?: () => Promise<CertKey[]>;
  } = {},
): Promise<AppleIdentity> {
  const clientIds = options.clientIds ?? appleClientIds();
  if (!clientIds.length) throw new AppleAuthError("not_configured");
  if (typeof token !== "string" || token.length < 20 || token.length > 8192) throw new AppleAuthError("invalid");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new AppleAuthError("invalid");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    throw new AppleAuthError("invalid");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) throw new AppleAuthError("invalid");
  const load = options.loadCerts ?? loadAppleCerts;
  let keys: CertKey[];
  try {
    keys = await load();
  } catch (error) {
    if (error instanceof AppleAuthError) throw error;
    throw new AppleAuthError("unavailable");
  }
  let publicKey = keyFor(keys, header.kid);
  if (!publicKey && !options.loadCerts) {
    clearAppleCertCache();
    try {
      keys = await loadAppleCerts();
    } catch {
      throw new AppleAuthError("unavailable");
    }
    publicKey = keyFor(keys, header.kid);
  }
  if (!publicKey) throw new AppleAuthError("invalid");
  const ok = verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedPayload}`), publicKey, Buffer.from(encodedSignature, "base64url"));
  if (!ok) throw new AppleAuthError("invalid");
  const now = options.now ?? Date.now();
  const exp = typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  const iat = typeof payload.iat === "number" ? payload.iat * 1000 : 0;
  if (!exp || exp + SKEW_MS < now) throw new AppleAuthError("invalid");
  if (iat && iat - SKEW_MS > now) throw new AppleAuthError("invalid");
  if (payload.iss !== ISSUER) throw new AppleAuthError("invalid");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.some((value) => typeof value === "string" && clientIds.includes(value))) throw new AppleAuthError("invalid");
  if (options.nonce && payload.nonce !== options.nonce) throw new AppleAuthError("invalid");
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (sub.length < 8 || sub.length > 255) throw new AppleAuthError("invalid");
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const emailVerified = payload.email_verified === true || payload.email_verified === "true";
  return { sub, email, emailVerified };
}
