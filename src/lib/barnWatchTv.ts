/**
 * Barn Watch TV pairing and read-only sessions.
 * Codes and tokens are stored only as SHA-256 hashes. Missing tables return 503; there is no memory fallback.
 */
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { cookie } from "./identity";
import { isProduction } from "./site";
import { schemaMissing } from "./schemaGap";
import { supabase } from "./supabase";
import { peekAccount } from "./accounts";
import {
  BARN_WATCH_TOKEN_TTL_MS,
  barnMembershipRole,
  barnWatchEventsForBarn,
  cameraStatus,
  camerasForBarn,
  eventSeverity,
  hydrateBarnWatchEventLog,
  isBarnWatchCameraId,
  probeCamera,
  type BarnWatchEvent,
} from "./barnWatch";
import { cameraHeartbeat, HEARTBEAT_STALE_MS } from "./barnWatchIngest";
import { cameraWatchFor, outageFor } from "./barnWatchHeartbeatStore";
import { savedMonitoringByCamera, type MonitorMode } from "./barnWatchMonitor";
import { horseName } from "./repro";

export const TV_COOKIE = "stayblz_tv";
export const TV_SCOPE = "barn_watch:tv:read";
export const TV_PAIRING_TTL_MS = 10 * 60 * 1000;
export const TV_SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000;
export const TV_MAX_SESSIONS_PER_BARN = 5;
export const TV_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LAST_SEEN_MIN_MS = 60_000;
const MARE_CACHE_MS = 60_000;
const SESSION_CACHE_TTL_MS = 30_000;
const SESSION_CACHE_MAX = 500;
const PAIRING_FAIL_LIMIT = 5;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const PAIRING_KEEP_MS = 24 * 60 * 60 * 1000;
const SESSION_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOALING_BEHAVIOR = new Set([
  "foaling",
  "foaling_suspected",
  "mare_down_prolonged",
  "restless",
  "down_long",
  "up_down",
  "horse_not_visible",
  "no_horse",
]);

export type BarnWatchTvSession = {
  id: string;
  barnId: string;
  name: string;
  tokenHash: string;
  scope: typeof TV_SCOPE;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
};

export class BarnWatchTvStoreError extends Error {
  constructor(message = "tv_store_unavailable") {
    super(message);
    this.name = "BarnWatchTvStoreError";
  }
}

type MareCache = { at: number; partial: boolean; byCamera: Map<string, TvMare | null> };
const mareCache = new Map<string, MareCache>();
type SessionCacheEntry = { at: number; session: BarnWatchTvSession | null };
const sessionCache = new Map<string, SessionCacheEntry>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

export type TvMare = {
  name: string;
  stallionName: string | null;
  dueDate: string | null;
  daysUntilDue: number | null;
  gestationDay: number | null;
  foalWatchStartDate: string | null;
  pregnancyStatus: string | null;
  posture: "normal" | "watch_closely" | "high_alert" | "post_foaling" | null;
  postureLabel: string | null;
  latestCheck: { at: string; alertLevel: string | null; signs: string[] } | null;
};

function tokenSecret() {
  const dedicated = (process.env.BARN_WATCH_TOKEN_SECRET ?? "").trim();
  if (dedicated) return dedicated;
  const fallback = (process.env.SUPABASE_SECRET_KEY ?? "").trim();
  if (fallback) return fallback;
  return process.env.NODE_ENV === "test" ? "barn-watch-test-secret" : "";
}

export function hashTvSecret(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function hashesEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function normalizeTvCode(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function makeTvCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += TV_CODE_ALPHABET[randomInt(TV_CODE_ALPHABET.length)];
  return code;
}

function newTvToken() {
  return `sbtv_${randomBytes(32).toString("base64url")}`;
}

function storeFailed(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  return schemaMissing(error) || /barn_watch_tv_/i.test(String(error.message ?? ""));
}

function throwIfStoreError(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (storeFailed(error)) throw new BarnWatchTvStoreError();
  throw error;
}

export async function barnWatchTvTablesReady() {
  const probe = await supabase.from("barn_watch_tv_sessions").select("id").limit(1);
  if (probe.error) {
    if (storeFailed(probe.error)) return false;
    throw probe.error;
  }
  return true;
}

function sessionFromRow(row: Record<string, unknown>): BarnWatchTvSession {
  return {
    id: String(row.id),
    barnId: String(row.barn_id),
    name: String(row.name ?? "Barn TV"),
    tokenHash: String(row.token_hash ?? ""),
    scope: TV_SCOPE,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
  };
}

export function tvSessionPublic(session: BarnWatchTvSession) {
  return {
    id: session.id,
    name: session.name,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expiresAt: session.expiresAt,
    revokedAt: session.revokedAt,
  };
}

export function setTvCookie(res: Response, token: string, expiresAt: string) {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  const parts = [
    `${TV_COOKIE}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/api/tv",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
  ];
  if (isProduction()) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearTvCookie(res: Response) {
  const parts = [`${TV_COOKIE}=`, "HttpOnly", "Path=/api/tv", "SameSite=Strict", "Max-Age=0"];
  if (isProduction()) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function readTvCookie(req: Request) {
  const value = cookie(req, TV_COOKIE);
  if (!value || !value.startsWith("sbtv_") || value.length > 200) return null;
  return value;
}

export async function barnWatchTvIsOwner(userId: string, barnId: string) {
  try {
    return (await barnMembershipRole(userId, barnId)) === "owner";
  } catch {
    throw new BarnWatchTvStoreError();
  }
}

async function ownerStillValid(userId: string, barnId: string) {
  const account = await peekAccount(userId);
  if (!account || account.status !== "active") return false;
  return barnWatchTvIsOwner(userId, barnId);
}

async function cleanupExpiredPairings() {
  const cleaned = await supabase.from("barn_watch_tv_pairings").delete().lt("expires_at", new Date().toISOString()).is("claimed_at", null);
  throwIfStoreError(cleaned.error);
}

export async function createTvPairing() {
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  await cleanupExpiredPairings();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = makeTvCode();
    const claimSecret = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + TV_PAIRING_TTL_MS).toISOString();
    const id = randomUUID();
    const inserted = await supabase.from("barn_watch_tv_pairings").insert({
      id,
      code_hash: hashTvSecret(code),
      claim_secret_hash: hashTvSecret(claimSecret),
      expires_at: expiresAt,
    }).select("id").maybeSingle();
    if (inserted.error) {
      if (storeFailed(inserted.error)) throw new BarnWatchTvStoreError();
      if (String(inserted.error.code ?? "") === "23505") continue;
      throw inserted.error;
    }
    return {
      pairingId: id,
      code,
      displayCode: `${code.slice(0, 3)}-${code.slice(3)}`,
      claimSecret,
      expiresAt,
      interval: 3,
    };
  }
  throw new BarnWatchTvStoreError("tv_pairing_unavailable");
}

export async function approveTvPairing(input: { barnId: string; ownerId: string; code: string; name: string }) {
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const code = normalizeTvCode(input.code);
  if (code.length !== 6) return { ok: false as const, reason: "invalid" as const };
  const name = input.name.trim().slice(0, 80) || "Barn TV";
  const pairingResult = await supabase.from("barn_watch_tv_pairings").select("*").eq("code_hash", hashTvSecret(code)).maybeSingle();
  throwIfStoreError(pairingResult.error);
  const pairing = pairingResult.data as Record<string, unknown> | null;
  if (!pairing) return { ok: false as const, reason: "invalid" as const };
  if (pairing.claimed_at || Date.parse(String(pairing.expires_at)) <= Date.now() || pairing.approved_barn_id) {
    await noteFailedApprove(pairing);
    return { ok: false as const, reason: pairing.claimed_at || pairing.approved_barn_id ? "used" as const : "expired" as const };
  }
  const updated = await supabase
    .from("barn_watch_tv_pairings")
    .update({
      approved_barn_id: input.barnId,
      approved_by: input.ownerId,
      name,
    })
    .eq("id", pairing.id)
    .is("approved_barn_id", null)
    .is("claimed_at", null)
    .select("*")
    .maybeSingle();
  if (updated.error) {
    if (storeFailed(updated.error)) throw new BarnWatchTvStoreError();
    throw updated.error;
  }
  if (!updated.data) {
    await noteFailedApprove(pairing);
    return { ok: false as const, reason: "used" as const };
  }
  return { ok: true as const, pairingId: String(pairing.id), name, expiresAt: String(pairing.expires_at) };
}

async function noteFailedApprove(pairing: Record<string, unknown>) {
  const attempts = Number(pairing.failed_attempts ?? 0) + 1;
  const patch: Record<string, unknown> = { failed_attempts: attempts };
  if (attempts >= PAIRING_FAIL_LIMIT) patch.expires_at = new Date().toISOString();
  const updated = await supabase.from("barn_watch_tv_pairings").update(patch).eq("id", pairing.id);
  throwIfStoreError(updated.error);
}

export async function listApprovedTvPairings(barnId: string) {
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const listed = await supabase
    .from("barn_watch_tv_pairings")
    .select("id,name,created_at,expires_at,approved_barn_id,claimed_at")
    .eq("approved_barn_id", barnId)
    .is("claimed_at", null);
  throwIfStoreError(listed.error);
  const now = Date.now();
  return (listed.data ?? [])
    .filter((row) => Date.parse(String(row.expires_at)) > now)
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Barn TV",
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    }));
}

export async function revokeTvPairing(barnId: string, pairingId: string) {
  if (!UUID.test(pairingId)) return null;
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const updated = await supabase
    .from("barn_watch_tv_pairings")
    .update({ expires_at: new Date().toISOString() })
    .eq("id", pairingId)
    .eq("approved_barn_id", barnId)
    .is("claimed_at", null)
    .select("id,name,created_at,expires_at")
    .maybeSingle();
  if (updated.error) {
    if (storeFailed(updated.error)) throw new BarnWatchTvStoreError();
    throw updated.error;
  }
  return updated.data
    ? {
        id: String(updated.data.id),
        name: typeof updated.data.name === "string" && updated.data.name.trim() ? updated.data.name.trim() : "Barn TV",
        createdAt: String(updated.data.created_at),
        expiresAt: String(updated.data.expires_at),
      }
    : null;
}

export async function claimTvPairing(pairingId: string, claimSecret: string) {
  if (!UUID.test(pairingId) || !claimSecret) return { status: "missing" as const };
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const token = newTvToken();
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + TV_SESSION_TTL_MS).toISOString();
  const rpc = await supabase.rpc("barn_watch_tv_claim_pairing", {
    p_pairing_id: pairingId,
    p_claim_secret_hash: hashTvSecret(claimSecret),
    p_token_hash: hashTvSecret(token),
    p_session_id: sessionId,
    p_expires_at: expiresAt,
  });
  if (rpc.error) {
    if (storeFailed(rpc.error)) throw new BarnWatchTvStoreError();
    throw rpc.error;
  }
  const payload = (rpc.data ?? {}) as { status?: string; session?: Record<string, unknown> };
  if (payload.status === "claimed" && payload.session) {
    const session = sessionFromRow({ ...payload.session, token_hash: hashTvSecret(token), scope: TV_SCOPE });
    if (!(await ownerStillValid(session.createdBy, session.barnId))) {
      await revokeTvSession(session.barnId, session.id);
      return { status: "missing" as const };
    }
    return { status: "claimed" as const, token, session };
  }
  if (payload.status === "pending") return { status: "pending" as const };
  if (payload.status === "expired") return { status: "expired" as const };
  if (payload.status === "used") return { status: "used" as const };
  if (payload.status === "limit") return { status: "limit" as const };
  return { status: "missing" as const };
}

export async function createTvSessionForOwner(input: { barnId: string; ownerId: string; name: string }) {
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const token = newTvToken();
  const expiresAt = new Date(Date.now() + TV_SESSION_TTL_MS).toISOString();
  const rpc = await supabase.rpc("barn_watch_tv_create_session", {
    p_session_id: randomUUID(),
    p_barn_id: input.barnId,
    p_name: input.name.trim().slice(0, 80) || "Barn TV",
    p_token_hash: hashTvSecret(token),
    p_created_by: input.ownerId,
    p_expires_at: expiresAt,
  });
  if (rpc.error) {
    if (storeFailed(rpc.error)) throw new BarnWatchTvStoreError();
    throw rpc.error;
  }
  const payload = (rpc.data ?? {}) as { status?: string; session?: Record<string, unknown> };
  if (payload.status === "limit") return { ok: false as const, reason: "limit" as const };
  if (payload.status !== "created" || !payload.session) throw new BarnWatchTvStoreError();
  return { ok: true as const, token, session: sessionFromRow(payload.session) };
}

export async function listTvSessions(barnId: string) {
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const listed = await supabase.from("barn_watch_tv_sessions").select("*").eq("barn_id", barnId).order("created_at", { ascending: false });
  throwIfStoreError(listed.error);
  return (listed.data ?? []).map((row) => sessionFromRow(row as Record<string, unknown>));
}

export async function revokeTvSession(barnId: string, sessionId: string) {
  if (!UUID.test(sessionId)) return null;
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const updated = await supabase
    .from("barn_watch_tv_sessions")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", sessionId)
    .eq("barn_id", barnId)
    .is("revoked_at", null)
    .select("*")
    .maybeSingle();
  if (updated.error) {
    if (storeFailed(updated.error)) throw new BarnWatchTvStoreError();
    throw updated.error;
  }
  const session = updated.data ? sessionFromRow(updated.data as Record<string, unknown>) : null;
  if (session) forgetTvSessionCache(session.id);
  return session;
}

function cacheSession(sessionId: string, session: BarnWatchTvSession | null) {
  if (sessionCache.size >= SESSION_CACHE_MAX && !sessionCache.has(sessionId)) {
    const oldest = sessionCache.keys().next().value;
    if (oldest) sessionCache.delete(oldest);
  }
  sessionCache.set(sessionId, { at: Date.now(), session });
}

function forgetTvSessionCache(sessionId: string) {
  sessionCache.delete(sessionId);
}

function cachedSession(sessionId: string) {
  const hit = sessionCache.get(sessionId);
  if (!hit) return undefined;
  if (Date.now() - hit.at > SESSION_CACHE_TTL_MS) {
    sessionCache.delete(sessionId);
    return undefined;
  }
  return hit.session;
}

async function touchTvSession(session: BarnWatchTvSession) {
  const last = session.lastSeenAt ? Date.parse(session.lastSeenAt) : 0;
  if (last && Date.now() - last < LAST_SEEN_MIN_MS) return;
  const now = new Date().toISOString();
  session.lastSeenAt = now;
  void supabase.from("barn_watch_tv_sessions").update({ last_seen_at: now }).eq("id", session.id);
}

export async function tvSessionFromToken(token: string | null) {
  if (!token) return null;
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const tokenHash = hashTvSecret(token);
  const found = await supabase.from("barn_watch_tv_sessions").select("*").eq("token_hash", tokenHash).maybeSingle();
  throwIfStoreError(found.error);
  if (!found.data) return null;
  const session = sessionFromRow(found.data as Record<string, unknown>);
  if (!hashesEqual(session.tokenHash, tokenHash)) return null;
  if (session.scope !== TV_SCOPE) return null;
  if (session.revokedAt) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) return null;
  if (!(await ownerStillValid(session.createdBy, session.barnId))) return null;
  await touchTvSession(session);
  return session;
}

export async function tvSessionById(sessionId: string) {
  if (!UUID.test(sessionId)) return null;
  const cached = cachedSession(sessionId);
  if (cached !== undefined) return cached;
  if (!(await barnWatchTvTablesReady())) throw new BarnWatchTvStoreError();
  const found = await supabase.from("barn_watch_tv_sessions").select("*").eq("id", sessionId).maybeSingle();
  throwIfStoreError(found.error);
  if (!found.data) {
    cacheSession(sessionId, null);
    return null;
  }
  const session = sessionFromRow(found.data as Record<string, unknown>);
  if (session.revokedAt || Date.parse(session.expiresAt) <= Date.now() || !(await ownerStillValid(session.createdBy, session.barnId))) {
    cacheSession(sessionId, null);
    return null;
  }
  cacheSession(sessionId, session);
  return session;
}

export function mintBarnWatchTvToken(input: { sessionId: string; barnId: string; cameraId: string; sessionExpiresAt: string; now?: number }) {
  const secret = tokenSecret();
  if (!secret) return null;
  const now = input.now ?? Date.now();
  const cap = Date.parse(input.sessionExpiresAt);
  const exp = Math.min(now + BARN_WATCH_TOKEN_TTL_MS, Number.isFinite(cap) ? cap : now + BARN_WATCH_TOKEN_TTL_MS);
  if (exp <= now) return null;
  const cameraPart = Buffer.from(input.cameraId, "utf8").toString("base64url");
  const payload = `tv1.${input.sessionId}.${input.barnId}.${cameraPart}.${exp}`;
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    token: `${Buffer.from(payload).toString("base64url")}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function readBarnWatchTvPlaybackToken(token: string, now = Date.now()) {
  const secret = tokenSecret();
  if (!secret || !token || token.length > 2048) return null;
  const cut = token.lastIndexOf(".");
  if (cut < 1) return null;
  let payload = "";
  try {
    payload = Buffer.from(token.slice(0, cut), "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!payload.startsWith("tv1.")) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const got = token.slice(cut + 1);
  const left = Buffer.from(expected);
  const right = Buffer.from(got);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  const parts = payload.split(".");
  if (parts.length !== 5) return null;
  const [, sessionId, barnId, cameraPart, expRaw] = parts;
  let cameraId = "";
  try {
    cameraId = Buffer.from(cameraPart, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const exp = Number(expRaw);
  if (!UUID.test(sessionId) || !UUID.test(barnId) || !isBarnWatchCameraId(cameraId) || !Number.isFinite(exp)) return null;
  if (exp <= now) return null;
  return { sessionId, barnId, cameraId, exp };
}

export function denverCalendarDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function daysUntilDue(dueDate: string | null, now = new Date()) {
  if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return null;
  const today = denverCalendarDate(now);
  const start = Date.parse(`${today}T00:00:00Z`);
  const due = Date.parse(`${dueDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(due)) return null;
  return Math.round((due - start) / 86_400_000);
}

function postureFor(days: number | null, status: string | null): TvMare["posture"] {
  if (status === "foaled") return "post_foaling";
  if (days == null) return status === "foal_watch" ? "watch_closely" : "normal";
  if (days < 0) return "high_alert";
  if (days <= 7 || status === "foal_watch") return "watch_closely";
  return "normal";
}

function postureLabel(posture: TvMare["posture"]) {
  if (posture === "watch_closely") return "Watch closely";
  if (posture === "high_alert") return "High alert";
  if (posture === "post_foaling") return "Post foaling";
  if (posture === "normal") return "Normal";
  return null;
}

function gestationDay(conception: string | null, now = new Date()) {
  if (!conception || !/^\d{4}-\d{2}-\d{2}$/.test(conception)) return null;
  const today = denverCalendarDate(now);
  const start = Date.parse(`${conception}T00:00:00Z`);
  const current = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(current)) return null;
  return Math.max(0, Math.round((current - start) / 86_400_000));
}

type CameraMareLink = {
  camera_id?: string;
  pregnancy_id?: string;
  horse_id?: string;
  member_horse_id?: string;
  mare_name?: string;
  stallion_name?: string;
  due_date?: string;
  barn_id?: string;
  stable_id?: string;
};

// TODO: align this reader with #610's final barn_watch_camera_mares schema once that PR lands.
async function cameraMareLinks(barnId: string): Promise<{ links: CameraMareLink[]; partial: boolean }> {
  const probe = await supabase.from("barn_watch_camera_mares").select("*");
  if (probe.error) {
    if (schemaMissing(probe.error) || /column|schema cache|does not exist/i.test(String(probe.error.message ?? ""))) {
      return { links: [], partial: true };
    }
    throw probe.error;
  }
  const rows = (probe.data ?? []) as CameraMareLink[];
  if (rows.length && rows.every((row) => !row.camera_id || (!row.barn_id && !row.stable_id))) {
    return { links: [], partial: true };
  }
  return {
    links: rows.filter((row) => String(row.stable_id ?? row.barn_id ?? "") === barnId),
    partial: false,
  };
}

async function loadMare(barnId: string, pregnancyId: string | null, horseId: string | null): Promise<TvMare | null> {
  let pregnancy: Record<string, unknown> | null = null;
  if (pregnancyId && UUID.test(pregnancyId)) {
    const row = await supabase
      .from("repro_pregnancies")
      .select("id,carrying_horse_id,stallion_name,conception_date,expected_foaling_date,foal_watch_start_date,status")
      .eq("id", pregnancyId)
      .eq("stable_id", barnId)
      .maybeSingle();
    if (row.error && !schemaMissing(row.error)) throw row.error;
    pregnancy = (row.data as Record<string, unknown> | null) ?? null;
  }
  const mareId = String(pregnancy?.carrying_horse_id ?? horseId ?? "");
  if (!mareId || !UUID.test(mareId)) return null;
  const horse = await supabase.from("member_horses").select("id,inventory").eq("id", mareId).eq("stable_id", barnId).maybeSingle();
  if (horse.error && !schemaMissing(horse.error)) throw horse.error;
  const name = horseName(horse.data?.inventory) || "Mare";
  const dueDate = typeof pregnancy?.expected_foaling_date === "string" ? pregnancy.expected_foaling_date : null;
  const status = typeof pregnancy?.status === "string" ? pregnancy.status : null;
  const days = daysUntilDue(dueDate);
  const posture = postureFor(days, status);
  let latestCheck: TvMare["latestCheck"] = null;
  if (pregnancy?.id) {
    const logs = await supabase
      .from("repro_foal_watch_logs")
      .select("checked_at,alert_level,waxing,udder_score")
      .eq("pregnancy_id", pregnancy.id)
      .eq("stable_id", barnId)
      .order("checked_at", { ascending: false })
      .limit(1);
    if (logs.error && !schemaMissing(logs.error)) throw logs.error;
    const check = logs.data?.[0];
    if (check) {
      const signs: string[] = [];
      if (check.waxing === true) signs.push("waxing");
      if (check.udder_score != null) signs.push(`udder ${check.udder_score}`);
      if (typeof check.alert_level === "string" && check.alert_level) signs.push(check.alert_level);
      latestCheck = {
        at: String(check.checked_at),
        alertLevel: typeof check.alert_level === "string" ? check.alert_level : null,
        signs,
      };
    }
  }
  return {
    name,
    stallionName: typeof pregnancy?.stallion_name === "string" && pregnancy.stallion_name.trim() ? pregnancy.stallion_name.trim() : null,
    dueDate,
    daysUntilDue: days,
    gestationDay: gestationDay(typeof pregnancy?.conception_date === "string" ? pregnancy.conception_date : null),
    foalWatchStartDate: typeof pregnancy?.foal_watch_start_date === "string" ? pregnancy.foal_watch_start_date : null,
    pregnancyStatus: status,
    posture,
    postureLabel: postureLabel(posture),
    latestCheck,
  };
}

async function maresForBarn(barnId: string) {
  const cached = mareCache.get(barnId);
  if (cached && Date.now() - cached.at < MARE_CACHE_MS) return cached;
  try {
    const loaded = await cameraMareLinks(barnId);
    const byCamera = new Map<string, TvMare | null>();
    for (const link of loaded.links) {
      const cameraId = String(link.camera_id ?? "");
      if (!cameraId) continue;
      const horseId = link.member_horse_id ?? link.horse_id ?? null;
      let mare = await loadMare(barnId, link.pregnancy_id ?? null, horseId);
      if (!mare && typeof link.mare_name === "string" && link.mare_name.trim()) {
        const dueDate = typeof link.due_date === "string" ? link.due_date : null;
        const days = daysUntilDue(dueDate);
        const posture = postureFor(days, null);
        mare = {
          name: link.mare_name.trim(),
          stallionName: typeof link.stallion_name === "string" && link.stallion_name.trim() ? link.stallion_name.trim() : null,
          dueDate,
          daysUntilDue: days,
          gestationDay: null,
          foalWatchStartDate: null,
          pregnancyStatus: null,
          posture,
          postureLabel: postureLabel(posture),
          latestCheck: null,
        };
      }
      byCamera.set(cameraId, mare);
    }
    const value = { at: Date.now(), partial: loaded.partial, byCamera };
    mareCache.set(barnId, value);
    return value;
  } catch {
    return { at: Date.now(), partial: true, byCamera: new Map<string, TvMare | null>() };
  }
}

function normalizeLevel(severity: string) {
  const value = severity.trim().toLowerCase();
  if (value === "critical" || value === "high") return "critical" as const;
  if (value === "warning" || value === "warn") return "warning" as const;
  return "info" as const;
}

function applySavedOverride(overrides: Record<string, "info" | "warning" | "critical"> | undefined, type: string, severity: string) {
  const normalized = severity === "warn" ? "warning" : severity;
  const cap = overrides?.[type];
  if (!cap) return normalized;
  const rank = { info: 0, warning: 1, warn: 1, critical: 2, high: 2 } as Record<string, number>;
  return (rank[normalized] ?? 0) > (rank[cap] ?? 0) ? cap : normalized;
}

function cameraHealth(barnId: string, cameraId: string, now: number) {
  const beat = cameraHeartbeat(barnId, cameraId);
  const stored = cameraWatchFor(barnId, cameraId);
  const lastSeenMs = beat?.lastSeenMs ?? stored?.lastSeenMs ?? 0;
  const videoOk = beat?.videoOk ?? stored?.videoOk ?? null;
  // A missing heartbeat is not an offline camera. Watch-mode cameras keep the
  // watchdog off, so they may never send one. The workspace grid decides live
  // from the HLS probe, and the TV snapshot uses that same probe for status.
  const stale = Boolean(lastSeenMs) && now - lastSeenMs > HEARTBEAT_STALE_MS;
  return {
    lastHeartbeatAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
    videoOk,
    stale,
    outage: Boolean(outageFor(barnId, cameraId) ?? outageFor(barnId, "barn")),
  };
}

function eventOutcome(event: BarnWatchEvent) {
  if (event.resolvedAt) return "resolved";
  if (event.acknowledgedAt) return "acknowledged";
  return "active";
}

export async function barnWatchTvSnapshot(session: BarnWatchTvSession) {
  const now = Date.now();
  let savedModes;
  try {
    savedModes = await savedMonitoringByCamera(session.barnId);
  } catch {
    throw new BarnWatchTvStoreError("monitoring_unavailable");
  }
  try {
    await hydrateBarnWatchEventLog();
  } catch {
    throw new BarnWatchTvStoreError("events_unavailable");
  }

  const barn = await supabase.from("member_stables").select("name").eq("id", session.barnId).maybeSingle();
  if (barn.error) throw new BarnWatchTvStoreError();
  const mares = await maresForBarn(session.barnId);
  const cameras = await Promise.all(camerasForBarn(session.barnId).map(async (camera) => {
    const saved = savedModes.get(camera.id);
    const mode: MonitorMode = saved?.mode ?? "watch";
    const health = cameraHealth(session.barnId, camera.id, now);
    const mare = mares.byCamera.get(camera.id) ?? null;
    const ok = await probeCamera(session.barnId, camera);
    const status = cameraStatus(camera, ok);
    return {
      id: camera.id,
      name: camera.name,
      mode,
      status,
      hasMain: camera.hasMain,
      hasSnapshot: camera.hasSnapshot,
      isTest: camera.isTest,
      mare,
      health,
    };
  }));

  const modeByCamera = new Map(cameras.map((camera) => [camera.id, camera.mode]));
  const nameByCamera = new Map(cameras.map((camera) => [camera.id, camera.name]));
  let events: BarnWatchEvent[];
  try {
    events = barnWatchEventsForBarn(session.barnId);
  } catch {
    throw new BarnWatchTvStoreError("events_unavailable");
  }

  const alerts = events
    .filter((event) => !event.acknowledgedAt && !event.resolvedAt)
    .map((event) => {
      const mode = modeByCamera.get(event.cameraId) ?? "watch";
      if (mode === "watch" && FOALING_BEHAVIOR.has(event.type)) return null;
      const saved = savedModes.get(event.cameraId);
      const raw = eventSeverity(event.type, event.severity);
      const overridden = applySavedOverride(saved?.severityOverrides, event.type, raw);
      const level = normalizeLevel(overridden);
      const foalingGrade =
        mode === "foaling" && (level === "critical" || event.type === "foal_watch_offline" || raw === "high");
      return {
        id: event.id,
        cameraId: event.cameraId,
        cameraName: nameByCamera.get(event.cameraId) ?? event.cameraId,
        type: event.type,
        severity: overridden,
        level,
        foalingGrade,
        at: event.at || event.receivedAt,
      };
    })
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => {
      if (a.foalingGrade !== b.foalingGrade) return a.foalingGrade ? -1 : 1;
      return Date.parse(b.at) - Date.parse(a.at);
    });

  const recent = events
    .filter((event) => event.acknowledgedAt || event.resolvedAt)
    .sort((a, b) => Date.parse(b.resolvedAt || b.acknowledgedAt || b.at) - Date.parse(a.resolvedAt || a.acknowledgedAt || a.at))
    .slice(0, 3)
    .map((event) => ({
      id: event.id,
      cameraId: event.cameraId,
      cameraName: nameByCamera.get(event.cameraId) ?? event.cameraId,
      type: event.type,
      at: event.at || event.receivedAt,
      outcome: eventOutcome(event),
    }));

  const foalingMare = cameras.find((camera) => camera.mode === "foaling" && camera.mare)?.mare ?? null;
  const partial = mares.partial ? ["mare"] : [];

  return {
    serverTime: new Date(now).toISOString(),
    timezone: "America/Denver",
    barn: { name: typeof barn.data?.name === "string" && barn.data.name.trim() ? barn.data.name.trim() : "the barn" },
    display: { name: session.name, expiresAt: session.expiresAt },
    cameras,
    mare: foalingMare,
    alerts,
    recent,
    partial,
  };
}

export async function sweepBarnWatchTv(now = Date.now()) {
  if (!(await barnWatchTvTablesReady())) return { pairings: 0, sessions: 0 };
  const pairingCut = new Date(now - PAIRING_KEEP_MS).toISOString();
  const sessionCut = new Date(now - SESSION_KEEP_MS).toISOString();
  const claimed = await supabase.from("barn_watch_tv_pairings").delete().lt("claimed_at", pairingCut);
  throwIfStoreError(claimed.error);
  const expiredPairings = await supabase.from("barn_watch_tv_pairings").delete().lt("expires_at", pairingCut);
  throwIfStoreError(expiredPairings.error);
  const revoked = await supabase.from("barn_watch_tv_sessions").delete().lt("revoked_at", sessionCut);
  throwIfStoreError(revoked.error);
  const expiredSessions = await supabase.from("barn_watch_tv_sessions").delete().lt("expires_at", sessionCut);
  throwIfStoreError(expiredSessions.error);
  const count = (rows: unknown) => (Array.isArray(rows) ? rows.length : 0);
  return {
    pairings: count(claimed.data) + count(expiredPairings.data),
    sessions: count(revoked.data) + count(expiredSessions.data),
  };
}

export function startBarnWatchTvSweep() {
  if (sweepTimer) return true;
  sweepTimer = setInterval(() => {
    void sweepBarnWatchTv().catch(() => undefined);
  }, SWEEP_EVERY_MS);
  if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  return true;
}

export function resetBarnWatchTvCache() {
  mareCache.clear();
  sessionCache.clear();
}
