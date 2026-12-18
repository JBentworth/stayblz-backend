import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { frontendOrigins } from "./site";

/**
 * Google ID tokens are checked here, against Google's published keys.
 * The client secret never leaves the server. A token is accepted only when the signature,
 * audience, issuer, and expiry all match. email_verified is reported to the caller;
 * linking and account creation refuse anything that is not verified.
 */
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const SKEW_MS = 60_000;

export class GoogleAuthError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "not_configured" | "code_incomplete") {
    super(code);
  }
}

export type GoogleIdentity = {
  sub: string;
  email: string;
  emailVerified: boolean;
  givenName: string;
  familyName: string;
  name: string;
};

type CertKey = JsonWebKey & { kid?: string; alg?: string; use?: string };

let cached: { keys: CertKey[]; expires: number } | null = null;

export function googleClientIds(): string[] {
  const seen = new Set<string>();
  for (const part of (process.env.GOOGLE_OAUTH_CLIENT_ID ?? "").split(",")) {
    const id = part.trim();
    if (id.length < 8 || id.length > 200 || /\s/.test(id)) continue;
    seen.add(id);
  }
  return [...seen];
}

export function googleClientSecret(): string | null {
  const secret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "").trim();
  if (secret.length < 8 || secret.length > 256 || /\s/.test(secret)) return null;
  return secret;
}

export function googleConfigured(): boolean {
  return googleClientIds().length > 0;
}

export function clearGoogleCertCache() {
  cached = null;
}

async function loadGoogleCerts(): Promise<CertKey[]> {
  if (cached && cached.expires > Date.now()) return cached.keys;
  const response = await fetch(GOOGLE_CERTS, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new GoogleAuthError("unavailable");
  const body = (await response.json()) as { keys?: CertKey[] };
  if (!Array.isArray(body.keys) || body.keys.length === 0) throw new GoogleAuthError("unavailable");
  const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "")?.[1] ?? 3600);
  const ttl = Math.min(Math.max(Number.isFinite(maxAge) ? maxAge : 3600, 60), 24 * 60 * 60) * 1000;
  cached = { keys: body.keys, expires: Date.now() + ttl };
  return body.keys;
}

function keyFor(keys: CertKey[], kid: string): KeyObject | null {
  const jwk = keys.find((key) => key.kid === kid && key.kty === "RSA" && key.use !== "enc");
  if (!jwk || (jwk.alg && jwk.alg !== "RS256")) return null;
  try {
    return createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return null;
  }
}

const plainName = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80) : "";

/**
 * Verifies a Google ID token. Throws GoogleAuthError. Does not link or create an account.
 * `loadCerts` is for tests; production reads Google's JWKS.
 */
export async function verifyGoogleIdToken(
  token: string,
  options: {
    clientIds: string[];
    nonce?: string;
    now?: number;
    loadCerts?: () => Promise<CertKey[]>;
  },
): Promise<GoogleIdentity> {
  if (!options.clientIds.length) throw new GoogleAuthError("not_configured");
  if (typeof token !== "string" || token.length < 20 || token.length > 8192) throw new GoogleAuthError("invalid");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new GoogleAuthError("invalid");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    throw new GoogleAuthError("invalid");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) throw new GoogleAuthError("invalid");
  const load = options.loadCerts ?? loadGoogleCerts;
  let keys: CertKey[];
  try {
    keys = await load();
  } catch (error) {
    if (error instanceof GoogleAuthError) throw error;
    throw new GoogleAuthError("unavailable");
  }
  let publicKey = keyFor(keys, header.kid);
  if (!publicKey && !options.loadCerts) {
    clearGoogleCertCache();
    try {
      keys = await load();
    } catch (error) {
      if (error instanceof GoogleAuthError) throw error;
      throw new GoogleAuthError("unavailable");
    }
    publicKey = keyFor(keys, header.kid);
  }
  if (!publicKey) throw new GoogleAuthError("invalid");
  const signatureOk = verify(
    "RSA-SHA256",
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    publicKey,
    Buffer.from(encodedSignature, "base64url"),
  );
  if (!signatureOk) throw new GoogleAuthError("invalid");

  const now = options.now ?? Date.now();
  if (typeof payload.iss !== "string" || !ISSUERS.has(payload.iss)) throw new GoogleAuthError("invalid");
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience.some((value) => typeof value === "string" && options.clientIds.includes(value))) {
    throw new GoogleAuthError("invalid");
  }
  if (typeof payload.azp === "string" && !options.clientIds.includes(payload.azp)) throw new GoogleAuthError("invalid");
  if (typeof payload.exp !== "number" || payload.exp * 1000 + SKEW_MS < now) throw new GoogleAuthError("invalid");
  if (typeof payload.iat !== "number" || payload.iat * 1000 - SKEW_MS > now) throw new GoogleAuthError("invalid");
  if (typeof payload.nbf === "number" && payload.nbf * 1000 - SKEW_MS > now) throw new GoogleAuthError("invalid");
  if (options.nonce !== undefined && payload.nonce !== options.nonce) throw new GoogleAuthError("invalid");
  if (typeof payload.sub !== "string" || !/^[A-Za-z0-9._:-]{1,255}$/.test(payload.sub)) throw new GoogleAuthError("invalid");
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new GoogleAuthError("invalid");
  return {
    sub: payload.sub,
    email,
    emailVerified: payload.email_verified === true || payload.email_verified === "true",
    givenName: plainName(payload.given_name),
    familyName: plainName(payload.family_name),
    name: plainName(payload.name),
  };
}

export function allowedGoogleRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > 500) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  return frontendOrigins().includes(url.origin);
}

export function validCodeVerifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

export function validNonce(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{8,128}$/.test(value);
}

/** Exchanges an authorization code for a Google ID token. The secret stays on the server. */
export async function exchangeGoogleCode(input: {
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  clientId: string;
  clientSecret: string | null;
}): Promise<string> {
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    grant_type: "authorization_code",
  });
  if (input.clientSecret) body.set("client_secret", input.clientSecret);
  if (input.codeVerifier) body.set("code_verifier", input.codeVerifier);
  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new GoogleAuthError("unavailable");
  }
  const payload = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!response.ok || typeof payload?.id_token !== "string" || payload.id_token.length > 8192) {
    throw new GoogleAuthError("invalid");
  }
  return payload.id_token;
}

export const googleTokens = {
  verify(token: string, nonce?: string) {
    return verifyGoogleIdToken(token, { clientIds: googleClientIds(), nonce });
  },
  exchangeCode(input: { code: string; redirectUri: string; codeVerifier?: string }) {
    const clientIds = googleClientIds();
    const clientSecret = googleClientSecret();
    if (!clientIds.length) throw new GoogleAuthError("not_configured");
    if (!clientSecret && !input.codeVerifier) throw new GoogleAuthError("code_incomplete");
    return exchangeGoogleCode({ ...input, clientId: clientIds[0], clientSecret });
  },
};
