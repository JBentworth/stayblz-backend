import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

/**
 * Device biometrics (Face ID, Touch ID, fingerprint, Windows Hello) through WebAuthn.
 * The phone or computer checks the face or fingerprint. Stayblz stores the public key
 * and a sign-in counter only. No face image and no face template is uploaded or stored.
 * The relying party defaults to the production site https://stayblz-app.com.
 */
const CHALLENGE_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;
const TRANSPORTS = new Set(["usb", "nfc", "ble", "internal", "hybrid", "smart-card"]);

export class PasskeyError extends Error {
  constructor(readonly code: "invalid" | "incomplete" | "unavailable" | "missing" | "limit" | "not_found") {
    super(code);
  }
}

export type PasskeySummary = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  deviceType: string;
  backedUp: boolean;
};

type PasskeyRow = {
  id: string;
  account_id: string;
  credential_id: string;
  public_key: string;
  counter: number | string;
  transports: string[] | null;
  name: string;
  aaguid: string;
  device_type: string;
  backed_up: boolean;
  created_at: string;
  last_used_at: string | null;
};

export const webauthnApi = {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
};

function hostname(value: string): string | null {
  if (!/^[a-z0-9.-]{1,253}$/i.test(value)) return null;
  if (value.startsWith(".") || value.endsWith(".") || value.includes("..")) return null;
  return value.toLowerCase();
}

export function passkeyRpId(): string {
  return hostname((process.env.WEBAUTHN_RP_ID ?? "").trim()) ?? "stayblz-app.com";
}

export function passkeyRpName(): string {
  const name = (process.env.WEBAUTHN_RP_NAME ?? "").trim();
  return name && name.length <= 64 ? name : "Stayblz";
}

export function passkeyOrigins(): string[] {
  const origins = (process.env.WEBAUTHN_ORIGIN ?? "")
    .split(",")
    .map((part) => part.trim().replace(/\/+$/, ""))
    .filter((part) => {
      try {
        const url = new URL(part);
        return url.protocol === "https:" || url.protocol === "http:";
      } catch {
        return false;
      }
    });
  return origins.length ? origins : ["https://stayblz-app.com"];
}

export function passkeyConfig() {
  return {
    enabled: true,
    rpId: passkeyRpId(),
    rpName: passkeyRpName(),
    origin: passkeyOrigins()[0],
  };
}

function dbCode(error: unknown) {
  return error && typeof error === "object" ? String((error as { code?: string }).code ?? "") : "";
}

export async function passkeyTablesReady(): Promise<"ready" | "missing" | "down"> {
  const { error } = await supabase.from("account_passkeys").select("id").limit(1);
  if (!error) return "ready";
  if (schemaMissing(error)) {
    warnOnce("passkeys-table", "[passkeys] migration 202612280005 is not applied");
    return "missing";
  }
  return "down";
}

function passkeyName(value: unknown) {
  if (typeof value !== "string") return "This device";
  const cleaned = value.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80);
  return cleaned || "This device";
}

function transportsOf(value: unknown): AuthenticatorTransportFuture[] {
  if (!Array.isArray(value)) return [];
  const out: AuthenticatorTransportFuture[] = [];
  for (const item of value) {
    if (typeof item === "string" && TRANSPORTS.has(item) && !out.includes(item as AuthenticatorTransportFuture)) {
      out.push(item as AuthenticatorTransportFuture);
    }
    if (out.length >= 6) break;
  }
  return out;
}

function summary(row: PasskeyRow): PasskeySummary {
  return {
    id: row.id,
    name: row.name || "This device",
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    deviceType: row.device_type,
    backedUp: row.backed_up === true,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function challengeOf(credential: Record<string, unknown>): string | null {
  const response = asRecord(credential.response);
  const raw = response?.clientDataJSON;
  if (typeof raw !== "string" || raw.length < 8 || raw.length > 4096) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { challenge?: unknown };
    if (typeof parsed.challenge !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(parsed.challenge)) return null;
    return parsed.challenge;
  } catch {
    return null;
  }
}

/** null when the authenticator sent no user handle. "" when it sent one we cannot read. */
function userHandle(credential: Record<string, unknown>): string | null {
  const response = asRecord(credential.response);
  const raw = response?.userHandle;
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 256) return "";
  try {
    return Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

async function takeChallenge(challenge: string, kind: "register" | "login", accountId?: string) {
  const removed = await supabase
    .from("webauthn_challenges")
    .delete()
    .eq("challenge", challenge)
    .select("id,account_id,kind,expires_at")
    .maybeSingle();
  if (removed.error) {
    if (schemaMissing(removed.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
  const row = removed.data as { account_id?: string | null; kind?: string; expires_at?: string } | null;
  if (!row || row.kind !== kind) return null;
  if (!row.expires_at || Date.parse(row.expires_at) <= Date.now()) return null;
  if (kind === "register" && row.account_id !== accountId) return null;
  return row;
}

async function saveChallenge(kind: "register" | "login", challenge: string, accountId: string | null) {
  if (accountId) {
    await supabase.from("webauthn_challenges").delete().eq("account_id", accountId).eq("kind", kind);
  }
  await supabase.from("webauthn_challenges").delete().lt("expires_at", new Date().toISOString());
  const saved = await supabase.from("webauthn_challenges").insert({
    account_id: accountId,
    kind,
    challenge,
    expires_at: new Date(Date.now() + CHALLENGE_MS).toISOString(),
  });
  if (saved.error) {
    if (schemaMissing(saved.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
}

export async function registrationOptions(user: { id: string; email: string; displayName: string }) {
  const existing = await supabase
    .from("account_passkeys")
    .select("credential_id,transports")
    .eq("account_id", user.id);
  if (existing.error) {
    if (schemaMissing(existing.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
  const rows = (existing.data ?? []) as { credential_id?: string; transports?: string[] | null }[];
  if (rows.length >= MAX_PASSKEYS) throw new PasskeyError("limit");
  const options = await webauthnApi.generateRegistrationOptions({
    rpName: passkeyRpName(),
    rpID: passkeyRpId(),
    userID: new TextEncoder().encode(user.id),
    userName: user.email || user.id,
    userDisplayName: user.displayName || user.email || "Stayblz member",
    attestationType: "none",
    authenticatorSelection: {
      authenticatorAttachment: "platform",
      residentKey: "required",
      userVerification: "required",
    },
    preferredAuthenticatorType: "localDevice",
    excludeCredentials: rows
      .filter((row) => typeof row.credential_id === "string")
      .map((row) => ({ id: row.credential_id as string, transports: transportsOf(row.transports) })),
    timeout: 60_000,
  });
  await saveChallenge("register", options.challenge, user.id);
  return options;
}

export async function verifyRegistration(userId: string, credential: unknown, name: unknown): Promise<PasskeySummary> {
  const body = asRecord(credential);
  if (!body || typeof body.id !== "string") throw new PasskeyError("incomplete");
  const challenge = challengeOf(body);
  if (!challenge) throw new PasskeyError("incomplete");
  const stored = await takeChallenge(challenge, "register", userId);
  if (!stored) throw new PasskeyError("invalid");
  const handle = userHandle(body);
  if (handle !== null && handle !== userId) throw new PasskeyError("invalid");
  let verified;
  try {
    verified = await webauthnApi.verifyRegistrationResponse({
      response: body as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(),
      expectedRPID: passkeyRpId(),
      requireUserVerification: true,
    });
  } catch {
    throw new PasskeyError("invalid");
  }
  if (!verified.verified || !verified.registrationInfo.userVerified) throw new PasskeyError("invalid");
  const credentialInfo = verified.registrationInfo.credential;
  const publicKey = Buffer.from(credentialInfo.publicKey).toString("base64url");
  if (publicKey.length < 16 || publicKey.length > 4096) throw new PasskeyError("invalid");
  const deviceType = verified.registrationInfo.credentialDeviceType;
  const inserted = await supabase
    .from("account_passkeys")
    .insert({
      account_id: userId,
      credential_id: credentialInfo.id,
      public_key: publicKey,
      counter: Number.isFinite(credentialInfo.counter) ? credentialInfo.counter : 0,
      transports: transportsOf(credentialInfo.transports),
      name: passkeyName(name),
      aaguid: (verified.registrationInfo.aaguid || "").slice(0, 80),
      device_type: deviceType === "singleDevice" || deviceType === "multiDevice" ? deviceType : "",
      backed_up: verified.registrationInfo.credentialBackedUp === true,
    })
    .select("id,account_id,credential_id,public_key,counter,transports,name,aaguid,device_type,backed_up,created_at,last_used_at")
    .maybeSingle();
  if (inserted.error || !inserted.data) {
    if (inserted.error && schemaMissing(inserted.error)) throw new PasskeyError("missing");
    if (dbCode(inserted.error) === "23505") throw new PasskeyError("invalid");
    throw new PasskeyError("unavailable");
  }
  return summary(inserted.data as PasskeyRow);
}

export async function authenticationOptions() {
  const options = await webauthnApi.generateAuthenticationOptions({
    rpID: passkeyRpId(),
    userVerification: "required",
    timeout: 60_000,
  });
  await saveChallenge("login", options.challenge, null);
  return options;
}

/** The account that owns this passkey, after the device signature checks out. */
export async function verifyAuthentication(credential: unknown): Promise<string> {
  const body = asRecord(credential);
  if (!body || typeof body.id !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(body.id)) {
    throw new PasskeyError("incomplete");
  }
  const challenge = challengeOf(body);
  if (!challenge) throw new PasskeyError("incomplete");
  const storedChallenge = await takeChallenge(challenge, "login");
  if (!storedChallenge) throw new PasskeyError("invalid");
  const found = await supabase.from("account_passkeys").select("*").eq("credential_id", body.id).maybeSingle();
  if (found.error) {
    if (schemaMissing(found.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
  const row = found.data as PasskeyRow | null;
  if (!row) throw new PasskeyError("invalid");
  const handle = userHandle(body);
  if (handle !== null && handle !== row.account_id) throw new PasskeyError("invalid");
  const counter = Number(row.counter);
  let verified;
  try {
    verified = await webauthnApi.verifyAuthenticationResponse({
      response: body as unknown as AuthenticationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(),
      expectedRPID: passkeyRpId(),
      requireUserVerification: true,
      credential: {
        id: row.credential_id,
        publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
        counter: Number.isFinite(counter) ? counter : 0,
        transports: transportsOf(row.transports),
      },
    });
  } catch {
    throw new PasskeyError("invalid");
  }
  if (!verified.verified || !verified.authenticationInfo.userVerified) throw new PasskeyError("invalid");
  const next = verified.authenticationInfo.newCounter;
  if (counter > 0 && next <= counter) throw new PasskeyError("invalid");
  const updated = await supabase
    .from("account_passkeys")
    .update({
      counter: next,
      last_used_at: new Date().toISOString(),
      device_type: verified.authenticationInfo.credentialDeviceType,
      backed_up: verified.authenticationInfo.credentialBackedUp === true,
    })
    .eq("id", row.id);
  if (updated.error) throw new PasskeyError("unavailable");
  return row.account_id;
}

export async function listPasskeys(userId: string): Promise<PasskeySummary[]> {
  const listed = await supabase
    .from("account_passkeys")
    .select("id,name,created_at,last_used_at,device_type,backed_up")
    .eq("account_id", userId)
    .order("created_at", { ascending: false });
  if (listed.error) {
    if (schemaMissing(listed.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
  return ((listed.data ?? []) as PasskeyRow[]).map(summary);
}

export async function removePasskey(userId: string, id: string): Promise<boolean> {
  const removed = await supabase
    .from("account_passkeys")
    .delete()
    .eq("id", id)
    .eq("account_id", userId)
    .select("id")
    .maybeSingle();
  if (removed.error) {
    if (schemaMissing(removed.error)) throw new PasskeyError("missing");
    throw new PasskeyError("unavailable");
  }
  return !!removed.data;
}
