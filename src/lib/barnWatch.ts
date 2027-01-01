/**
 * Barn Watch: live barn cameras behind FEATURE_BARN_WATCH.
 * Camera upstream URLs stay on the server. Config is env-only; no migration.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { supabase } from "./supabase";
import { roleRank } from "./accounts";
import { siteOrigin } from "./site";
import type { User } from "../types";
import {
  forgetBarnWatchEventMemory,
  hydrateBarnWatchEvents,
  persistBarnWatchEvent,
  persistBarnWatchEventAck,
  resetBarnWatchEventStore,
} from "./barnWatchEventStore";

export const BARN_WATCH_TEST_HLS = "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8";
export const BARN_WATCH_TOKEN_TTL_MS = 10 * 60 * 1000;
export const BARN_WATCH_PROBE_TIMEOUT_MS = 3_000;
export const BARN_WATCH_PROBE_CACHE_MS = 30_000;
export const BARN_WATCH_PLAYLIST_TIMEOUT_MS = 8_000;
export const BARN_WATCH_SEGMENT_TIMEOUT_MS = 15_000;
export const BARN_WATCH_PLAYLIST_MAX_BYTES = 512 * 1024;
export const BARN_WATCH_SEGMENT_MAX_BYTES = 8 * 1024 * 1024;

const CAMERA_ID = /^[A-Za-z0-9._-]{1,64}$/;
const STAFF_ROLES = new Set(["owner", "manager"]);
const SAFE_UPSTREAM_HEADERS = new Set([
  "cf-access-client-id",
  "cf-access-client-secret",
  "authorization",
  "accept",
]);

export type BarnWatchQuality = "sub" | "main";

export type BarnWatchCameraConfig = {
  id: string;
  name: string;
  barnId: string;
  subUrl: string;
  mainUrl: string | null;
  snapshotUrl: string | null;
  upstreamHlsUrl: string;
  upstreamHeaders: Record<string, string>;
  isTest: boolean;
  misconfigured: boolean;
  hasMain: boolean;
  hasSnapshot: boolean;
  mode?: "watch" | "foaling" | "security" | "vet_alert";
};

export type BarnWatchCameraStatus = "live" | "offline" | "test" | "misconfigured";

export type BarnWatchEvent = {
  id: string;
  barnId: string;
  cameraId: string;
  type: string;
  confidence: number;
  snapshotUrl: string | null;
  at: string;
  receivedAt: string;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  severity?: string;
  details?: unknown;
  test?: boolean;
  resolvedAt?: string | null;
  title?: string;
};

type ProbeCache = { at: number; ok: boolean };
type AllowState = { urls: Set<string>; playlists: Set<string>; at: number };

const probeCache = new Map<string, ProbeCache>();
const allowCache = new Map<string, AllowState>();
const events: BarnWatchEvent[] = [];
const EVENT_CAP = 500;
const grantedViewers = new Map<string, Set<string>>();
const invites = new Map<string, BarnWatchInvite>();
const alertPrefs = new Map<string, BarnWatchAlertPrefs>();
const alertDedupe = new Map<string, number>();
const onCallLists = new Map<string, string[]>();
export const BARN_WATCH_ALERT_DEDUPE_MS = 10 * 60 * 1000;

export type BarnWatchInvite = {
  id: string;
  barnId: string;
  token: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  invitedBy: string;
  createdAt: string;
  acceptedAt: string | null;
  acceptedUserId: string | null;
  revokedAt: string | null;
  expiresAt: string;
};

export const BARN_WATCH_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type BarnWatchInviteStatus = "pending" | "accepted" | "revoked" | "expired";

export type BarnWatchAlertPrefs = {
  inApp: boolean;
  sms: boolean;
  email: boolean;
  call: boolean;
};

export function barnWatchCallsOn() {
  return (process.env.FEATURE_BARN_WATCH_CALLS ?? "").trim() === "on";
}

export function barnWatchEventById(eventId: string) {
  return events.find((event) => event.id === eventId) ?? null;
}

export function barnWatchEventsForBarn(barnId: string) {
  return events.filter((event) => event.barnId === barnId);
}

export function markBarnWatchEventAcked(eventId: string, userId: string | null) {
  const event = barnWatchEventById(eventId);
  if (!event) return null;
  if (!event.acknowledgedAt) {
    event.acknowledgedAt = new Date().toISOString();
    event.acknowledgedBy = userId;
  }
  void persistBarnWatchEventAck(event);
  return event;
}

export function resolveBarnWatchEvent(eventId: string) {
  const event = barnWatchEventById(eventId);
  if (!event) return null;
  if (!event.resolvedAt) event.resolvedAt = new Date().toISOString();
  void persistBarnWatchEventAck(event);
  return event;
}

export function eventSeverity(type: string, stored?: string | null) {
  if (stored && stored.trim()) return stored.trim();
  const value = type.trim().toLowerCase();
  if (value === "foaling" || value === "down_long" || value === "foal_watch_offline" || value === "test_alert") return "high";
  if (value === "restless" || value === "up_down" || value === "no_video") return "warn";
  return "normal";
}

export function getOnCallList(barnId: string) {
  return (onCallLists.get(barnId) ?? []).slice();
}

export function setOnCallList(barnId: string, userIds: string[]) {
  const clean = [...new Set(userIds.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))];
  onCallLists.set(barnId, clean);
  return clean;
}

export function barnWatchOn() {
  return (process.env.FEATURE_BARN_WATCH ?? "").trim() === "on";
}

export function barnWatchViewerListed(user: User) {
  const parsed = parseJsonEnv("BARN_WATCH_VIEWERS_JSON");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const email = (user.email ?? "").trim().toLowerCase();
  for (const list of Object.values(parsed as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string") {
        if (entry === user.id) return true;
        if (email && entry.trim().toLowerCase() === email) return true;
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const row = entry as { userId?: unknown; email?: unknown };
      if (row.userId === user.id) return true;
      if (email && typeof row.email === "string" && row.email.trim().toLowerCase() === email) return true;
    }
  }
  return false;
}

export function barnWatchPreviewAllowed(user: User | null | undefined) {
  if (!user || user.passwordSetupRequired) return false;
  return isPlatformAdmin(user) || barnWatchViewerListed(user);
}

export function barnWatchTestStreamForced() {
  return (process.env.BARN_WATCH_TEST_STREAM ?? "").trim() === "1";
}

export function isBarnWatchCameraId(value: unknown): value is string {
  return typeof value === "string" && CAMERA_ID.test(value);
}

export function resetBarnWatchState() {
  probeCache.clear();
  allowCache.clear();
  events.length = 0;
  grantedViewers.clear();
  invites.clear();
  alertPrefs.clear();
  alertDedupe.clear();
  onCallLists.clear();
  resetBarnWatchEventStore();
}

export function forgetBarnWatchEventRuntime() {
  events.length = 0;
  forgetBarnWatchEventMemory();
}

export async function hydrateBarnWatchEventLog() {
  await hydrateBarnWatchEvents((row) => {
    if (events.some((event) => event.id === row.id)) return;
    events.push(row);
    if (events.length > EVENT_CAP) events.splice(0, events.length - EVENT_CAP);
  });
}

export function barnWatchEvents() {
  return events.slice();
}

function logBarnWatch(message: string, extra?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "test") return;
  if (extra) console.info("[barn-watch]", message, extra);
  else console.info("[barn-watch]", message);
}

function tokenSecret() {
  const dedicated = (process.env.BARN_WATCH_TOKEN_SECRET ?? "").trim();
  if (dedicated) return dedicated;
  const fallback = (process.env.SUPABASE_SECRET_KEY ?? "").trim();
  if (fallback) return fallback;
  return process.env.NODE_ENV === "test" ? "barn-watch-test-secret" : "";
}

function parseJsonEnv(name: string): unknown {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    logBarnWatch(`${name} is not valid JSON`);
    return null;
  }
}

function allowedUpstreamUrl(value: string) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && (process.env.NODE_ENV === "test" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
    return parsed;
  }
  return null;
}

function lockedUpstreamUrl(camera: BarnWatchCameraConfig, target: URL) {
  if (target.username || target.password) return null;
  if (target.pathname.includes("..")) return null;
  const bases = [camera.subUrl, camera.mainUrl, camera.snapshotUrl]
    .map((value) => (value ? allowedUpstreamUrl(value) : null))
    .filter((value): value is URL => Boolean(value));
  const base = bases.find((item) => item.origin === target.origin);
  if (!base) return null;
  const locked = new URL(base.origin);
  locked.pathname = target.pathname;
  locked.search = target.search;
  return locked;
}

function cleanHeaders(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value !== "string" || !value.trim()) continue;
    const name = key.trim().toLowerCase();
    if (!SAFE_UPSTREAM_HEADERS.has(name)) continue;
    out[key.trim()] = value;
  }
  return out;
}

const BARN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function camerasFromEnv(): Map<string, BarnWatchCameraConfig[]> {
  const { parseBarnCamerasJson } = require("./barnWatchConfig") as typeof import("./barnWatchConfig");
  const parsed = parseBarnCamerasJson();
  const map = new Map<string, BarnWatchCameraConfig[]>();
  const forceTest = barnWatchTestStreamForced();
  for (const [barnId, list] of Object.entries(parsed.barns)) {
    if (!BARN_ID.test(barnId) || !Array.isArray(list)) continue;
    const cameras: BarnWatchCameraConfig[] = [];
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      const item = row as Record<string, unknown>;
      if (typeof item.barnId === "string" && item.barnId.trim() && item.barnId.trim() !== barnId) continue;
      if (!isBarnWatchCameraId(item.id) || typeof item.name !== "string" || !item.name.trim()) continue;
      const rawSub = typeof item.subUrl === "string" ? item.subUrl.trim()
        : typeof item.upstreamHlsUrl === "string" ? item.upstreamHlsUrl.trim()
        : "";
      const rawMain = typeof item.mainUrl === "string" ? item.mainUrl.trim() : "";
      const rawSnap = typeof item.snapshotUrl === "string" ? item.snapshotUrl.trim() : "";
      const parsedSub = rawSub ? allowedUpstreamUrl(rawSub) : null;
      const parsedMain = rawMain ? allowedUpstreamUrl(rawMain) : null;
      const parsedSnap = rawSnap ? allowedUpstreamUrl(rawSnap) : null;
      const isTest = forceTest;
      const misconfigured = !forceTest && !parsedSub;
      cameras.push({
        id: item.id,
        name: item.name.trim().slice(0, 80),
        barnId,
        subUrl: isTest ? BARN_WATCH_TEST_HLS : parsedSub?.toString() ?? "",
        mainUrl: isTest || misconfigured ? null : parsedMain?.toString() ?? null,
        snapshotUrl: isTest || misconfigured ? null : parsedSnap?.toString() ?? null,
        upstreamHlsUrl: isTest ? BARN_WATCH_TEST_HLS : parsedSub?.toString() ?? "",
        upstreamHeaders: isTest || misconfigured ? {} : cleanHeaders(item.upstreamHeaders),
        isTest,
        misconfigured,
        hasMain: Boolean(!isTest && !misconfigured && parsedMain),
        hasSnapshot: Boolean(!isTest && !misconfigured && parsedSnap),
        ...(item.mode === "watch" || item.mode === "foaling" || item.mode === "security" || item.mode === "vet_alert"
          ? { mode: item.mode }
          : {}),
      });
    }
    map.set(barnId, cameras);
  }
  return map;
}

export function camerasForBarn(barnId: string) {
  const listed = [...(camerasFromEnv().get(barnId) ?? [])];
  const { addedCamerasForBarn } = require("./barnWatchDevices") as typeof import("./barnWatchDevices");
  for (const extra of addedCamerasForBarn(barnId)) {
    if (listed.some((camera) => camera.id === extra.id)) continue;
    listed.push({
      id: extra.id,
      name: extra.name,
      barnId,
      subUrl: "",
      mainUrl: null,
      snapshotUrl: null,
      upstreamHlsUrl: "",
      upstreamHeaders: {},
      isTest: false,
      misconfigured: true,
      hasMain: false,
      hasSnapshot: false,
    });
  }
  return listed;
}

export function cameraForBarn(barnId: string, cameraId: string) {
  return camerasForBarn(barnId).find((camera) => camera.id === cameraId) ?? null;
}

export function playbackPath(barnId: string, cameraId: string, quality: BarnWatchQuality = "sub") {
  return quality === "main"
    ? `/api/barns/${barnId}/cameras/${cameraId}/hls/main/index.m3u8`
    : `/api/barns/${barnId}/cameras/${cameraId}/hls/index.m3u8`;
}

export function snapshotPath(barnId: string, cameraId: string) {
  return `/api/barns/${barnId}/cameras/${cameraId}/snapshot.jpg`;
}

export function cameraQualityUrl(camera: BarnWatchCameraConfig, quality: BarnWatchQuality) {
  return quality === "main" ? camera.mainUrl : camera.subUrl;
}

export function maxSubStreams() {
  const raw = Number(process.env.BARN_WATCH_MAX_SUB_STREAMS ?? 16);
  return Number.isInteger(raw) && raw >= 1 && raw <= 64 ? raw : 16;
}

export function deviceKeyForBarn(barnId: string) {
  const parsed = parseJsonEnv("BARN_WATCH_DEVICE_KEYS_JSON");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const value = (parsed as Record<string, unknown>)[barnId];
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof (value as { key?: unknown }).key === "string") {
    return String((value as { key: string }).key).trim();
  }
  return "";
}

export function deviceKeyMatches(barnId: string, sent: string) {
  if (!sent) return false;
  const { pairedKeyMatches } = require("./barnWatchDevices") as typeof import("./barnWatchDevices");
  if (pairedKeyMatches(barnId, sent)) return true;
  const expected = deviceKeyForBarn(barnId);
  if (!expected) return false;
  const left = Buffer.from(sent);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function isPlatformAdmin(user: User) {
  return roleRank(user.role) >= roleRank("admin");
}

export async function barnMembershipRole(userId: string, barnId: string) {
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("role")
    .eq("stable_id", barnId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data?.role ? String(data.role) : null;
}

export async function barnWatchIsOwner(user: User, barnId: string) {
  if (user.passwordSetupRequired) return false;
  if (isPlatformAdmin(user)) return true;
  try {
    return (await barnMembershipRole(user.id, barnId)) === "owner";
  } catch {
    return false;
  }
}

export async function barnWatchCanConfigure(user: User, barnId: string) {
  if (user.passwordSetupRequired) return false;
  if (isPlatformAdmin(user)) return true;
  try {
    const role = await barnMembershipRole(user.id, barnId);
    return role === "owner" || role === "manager";
  } catch {
    return false;
  }
}

export async function barnWatchUserHasAccess(userId: string, barnId: string) {
  try {
    const role = await barnMembershipRole(userId, barnId);
    if (role && STAFF_ROLES.has(role)) return true;
    const viewers = await barnWatchViewerIds(barnId);
    return viewers.has(userId);
  } catch {
    return false;
  }
}

function envViewerEntries(barnId: string) {
  const parsed = parseJsonEnv("BARN_WATCH_VIEWERS_JSON");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const list = (parsed as Record<string, unknown>)[barnId];
  if (!Array.isArray(list)) return [];
  return list;
}

async function accountIdForEmail(email: string) {
  const { data, error } = await supabase.from("accounts").select("id,status").eq("email", email).maybeSingle();
  if (error || !data || data.status !== "active") return null;
  return String(data.id);
}

export async function barnWatchViewerIds(barnId: string) {
  const ids = new Set<string>(grantedViewers.get(barnId) ?? []);
  for (const entry of envViewerEntries(barnId)) {
    if (typeof entry === "string") {
      if (/^[0-9a-f-]{36}$/i.test(entry)) ids.add(entry);
      else if (entry.includes("@")) {
        const id = await accountIdForEmail(entry.trim().toLowerCase());
        if (id) ids.add(id);
      }
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { userId?: unknown; email?: unknown };
    if (typeof row.userId === "string" && /^[0-9a-f-]{36}$/i.test(row.userId)) ids.add(row.userId);
    if (typeof row.email === "string" && row.email.includes("@")) {
      const id = await accountIdForEmail(row.email.trim().toLowerCase());
      if (id) ids.add(id);
    }
  }
  return ids;
}

export function grantBarnWatchViewer(barnId: string, userId: string) {
  const set = grantedViewers.get(barnId) ?? new Set<string>();
  set.add(userId);
  grantedViewers.set(barnId, set);
}

export function revokeBarnWatchViewer(barnId: string, userId: string) {
  grantedViewers.get(barnId)?.delete(userId);
}

export async function barnWatchAccess(user: User, barnId: string): Promise<"ok" | "denied" | "unavailable"> {
  if (user.passwordSetupRequired) return "denied";
  if (isPlatformAdmin(user)) return "ok";
  try {
    const role = await barnMembershipRole(user.id, barnId);
    if (role && STAFF_ROLES.has(role)) return "ok";
    const viewers = await barnWatchViewerIds(barnId);
    return viewers.has(user.id) ? "ok" : "denied";
  } catch {
    return "unavailable";
  }
}

export async function barnWatchStaffIds(barnId: string) {
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("user_id,role")
    .eq("stable_id", barnId);
  if (error) throw error;
  return (data ?? [])
    .filter((row) => STAFF_ROLES.has(String(row.role)))
    .map((row) => String(row.user_id));
}

export async function barnWatchMemberIds(barnId: string) {
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("user_id")
    .eq("stable_id", barnId);
  if (error) throw error;
  return (data ?? []).map((row) => String(row.user_id));
}

export async function barnWatchIsCurrentMember(userId: string, barnId: string) {
  try {
    const role = await barnMembershipRole(userId, barnId);
    if (role) return true;
    return barnWatchUserHasAccess(userId, barnId);
  } catch {
    return false;
  }
}

export async function barnWatchMemberAccess(user: User, barnId: string): Promise<"ok" | "denied" | "unavailable"> {
  if (user.passwordSetupRequired) return "denied";
  if (isPlatformAdmin(user)) return "ok";
  try {
    const role = await barnMembershipRole(user.id, barnId);
    if (role) return "ok";
    const viewers = await barnWatchViewerIds(barnId);
    return viewers.has(user.id) ? "ok" : "denied";
  } catch {
    return "unavailable";
  }
}

export function barnIdForDeviceKey(sent: string) {
  if (!sent) return null;
  const { deviceForKey } = require("./barnWatchDevices") as typeof import("./barnWatchDevices");
  const paired = deviceForKey(sent);
  if (paired) return paired.barnId;
  const parsed = parseJsonEnv("BARN_WATCH_DEVICE_KEYS_JSON");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  for (const barnId of Object.keys(parsed as Record<string, unknown>)) {
    if (BARN_ID.test(barnId) && deviceKeyMatches(barnId, sent)) return barnId;
  }
  return null;
}

export async function barnWatchAudience(barnId: string) {
  const ids = new Set<string>(await barnWatchStaffIds(barnId));
  for (const id of await barnWatchViewerIds(barnId)) ids.add(id);
  return [...ids];
}

export function liveViewPath(barnId: string, cameraId?: string) {
  return cameraId ? `/barn-watch/${barnId}?camera=${encodeURIComponent(cameraId)}` : `/barn-watch/${barnId}`;
}

export function inviteLink(token: string) {
  return `${siteOrigin()}/barn-watch/invite/${token}`;
}

function prefsKey(barnId: string, userId: string) {
  return `${barnId}:${userId}`;
}

export function defaultAlertPrefs(): BarnWatchAlertPrefs {
  return { inApp: true, sms: true, email: true, call: true };
}

export function getAlertPrefs(barnId: string, userId: string): BarnWatchAlertPrefs {
  return alertPrefs.get(prefsKey(barnId, userId)) ?? defaultAlertPrefs();
}

export function setAlertPrefs(barnId: string, userId: string, next: BarnWatchAlertPrefs) {
  alertPrefs.set(prefsKey(barnId, userId), next);
  return next;
}

export function parseAlertPrefs(body: unknown, current = defaultAlertPrefs()): BarnWatchAlertPrefs | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  const read = (key: keyof BarnWatchAlertPrefs) => {
    if (row[key] === undefined) return current[key];
    return typeof row[key] === "boolean" ? row[key] : null;
  };
  const inApp = read("inApp");
  const sms = read("sms");
  const email = read("email");
  const call = read("call");
  if (inApp === null || sms === null || email === null || call === null) return null;
  return { inApp, sms, email, call };
}

export function shouldSendBarnWatchAlert(barnId: string, cameraId: string, type: string, now = Date.now()) {
  const key = `${barnId}:${cameraId}:${type}`;
  const last = alertDedupe.get(key) ?? 0;
  if (now - last < BARN_WATCH_ALERT_DEDUPE_MS) return false;
  alertDedupe.set(key, now);
  return true;
}

export function createWatchInvite(input: {
  barnId: string;
  invitedBy: string;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
}) {
  const invite: BarnWatchInvite = {
    id: randomUUID(),
    barnId: input.barnId,
    token: randomBytes(24).toString("hex"),
    email: input.email ?? null,
    phone: input.phone ?? null,
    name: input.name ?? null,
    invitedBy: input.invitedBy,
    createdAt: new Date().toISOString(),
    acceptedAt: null,
    acceptedUserId: null,
    revokedAt: null,
    expiresAt: new Date(Date.now() + BARN_WATCH_INVITE_TTL_MS).toISOString(),
  };
  invites.set(invite.token, invite);
  return invite;
}

export function watchInviteStatus(invite: BarnWatchInvite, now = Date.now()): BarnWatchInviteStatus {
  if (invite.revokedAt) return "revoked";
  if (invite.acceptedAt) return "accepted";
  if (Date.parse(invite.expiresAt) <= now) return "expired";
  return "pending";
}

export function listWatchInvites(barnId: string) {
  return [...invites.values()].filter((invite) => invite.barnId === barnId && !invite.revokedAt);
}

export function watchInviteByToken(token: string) {
  return invites.get(token) ?? null;
}

export function watchInviteById(barnId: string, inviteId: string) {
  return [...invites.values()].find((invite) => invite.barnId === barnId && invite.id === inviteId) ?? null;
}

export function revokeWatchInvite(barnId: string, inviteId: string) {
  const invite = watchInviteById(barnId, inviteId);
  if (!invite || invite.revokedAt) return null;
  invite.revokedAt = new Date().toISOString();
  if (invite.acceptedUserId) revokeBarnWatchViewer(barnId, invite.acceptedUserId);
  return invite;
}

export function acceptWatchInvite(token: string, userId: string) {
  const invite = invites.get(token);
  if (!invite || invite.revokedAt) return null;
  if (watchInviteStatus(invite) === "expired") return null;
  if (invite.acceptedUserId && invite.acceptedUserId !== userId) return "taken" as const;
  invite.acceptedAt = invite.acceptedAt ?? new Date().toISOString();
  invite.acceptedUserId = userId;
  grantBarnWatchViewer(invite.barnId, userId);
  return invite;
}

export function publicInviteView(invite: BarnWatchInvite, barnName: string, inviterName: string) {
  return {
    barnName,
    inviterName,
    status: watchInviteStatus(invite),
  };
}

type TokenPayload = { userId: string; barnId: string; cameraId: string; exp: number };

export function mintBarnWatchToken(input: { userId: string; barnId: string; cameraId: string; now?: number; ttlMs?: number }) {
  const secret = tokenSecret();
  if (!secret) return null;
  const now = input.now ?? Date.now();
  const exp = now + (input.ttlMs ?? BARN_WATCH_TOKEN_TTL_MS);
  const payload = `${input.userId}.${input.barnId}.${input.cameraId}.${exp}`;
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    token: `${Buffer.from(payload).toString("base64url")}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function readBarnWatchToken(token: string, now = Date.now()): TokenPayload | null {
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
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const got = token.slice(cut + 1);
  const left = Buffer.from(expected);
  const right = Buffer.from(got);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  const parts = payload.split(".");
  if (parts.length !== 4) return null;
  const [userId, barnId, cameraId, expRaw] = parts;
  const exp = Number(expRaw);
  if (!userId || !barnId || !isBarnWatchCameraId(cameraId) || !Number.isFinite(exp)) return null;
  if (exp <= now) return null;
  return { userId, barnId, cameraId, exp };
}

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function normalizeUrl(url: URL) {
  url.hash = "";
  const pairs = [...url.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  url.search = "";
  for (const [key, value] of pairs) url.searchParams.append(key, value);
  return url.toString();
}

/** Drop the playback token and quality flag, and keep bare query flags such as `mp4`. */
export function proxySearch(rawSearch: string) {
  const kept: string[] = [];
  for (const part of String(rawSearch || "").replace(/^\?/, "").split("&")) {
    if (!part) continue;
    const key = decodeURIComponent(part.split("=")[0] ?? "");
    if (key === "t" || key === "q") continue;
    kept.push(part);
  }
  return kept.join("&");
}

function safeRelativePath(splat: string) {
  if (!splat || splat.includes("\\") || splat.includes("\0")) return null;
  let decoded = splat;
  try {
    decoded = decodeURIComponent(splat);
  } catch {
    return null;
  }
  if (decoded.includes("..") || decoded.startsWith("/") || decoded.includes("//")) return null;
  return decoded;
}

export function qualityFromSplat(splat: string): { quality: BarnWatchQuality; path: string } {
  if (splat === "main" || splat.startsWith("main/")) {
    return { quality: "main", path: splat === "main" ? "index.m3u8" : splat.slice("main/".length) || "index.m3u8" };
  }
  return { quality: "sub", path: splat || "index.m3u8" };
}

export function resolveProxyTarget(camera: BarnWatchCameraConfig, splat: string, search: URLSearchParams, rawSearch = "") {
  const { quality, path: qualityPath } = qualityFromSplat(splat);
  const source = cameraQualityUrl(camera, quality);
  const upstream = source ? allowedUpstreamUrl(source) : null;
  if (!upstream) return null;
  const path = safeRelativePath(qualityPath || "index.m3u8");
  if (!path) return null;
  if (path === "index.m3u8") return upstream;
  const base = new URL(".", upstream);
  const target = new URL(path, base);
  if (target.origin !== upstream.origin || !target.pathname.startsWith(base.pathname)) return null;
  const kept = proxySearch(rawSearch);
  if (kept) target.search = kept;
  else {
    for (const [key, value] of search.entries()) {
      if (key === "t" || key === "q") continue;
      target.searchParams.append(key, value);
    }
  }
  return target;
}

function proxyUri(
  barnId: string,
  cameraId: string,
  target: URL,
  token: string | null,
  quality: BarnWatchQuality,
  camera: BarnWatchCameraConfig,
) {
  const source = cameraQualityUrl(camera, quality);
  const upstream = source ? allowedUpstreamUrl(source) : null;
  const basePath = upstream ? new URL(".", upstream).pathname : "/";
  const path = target.pathname.startsWith(basePath)
    ? target.pathname.slice(basePath.length)
    : target.pathname.replace(/^\/+/, "");
  const kept = proxySearch(target.search);
  const query = token ? `${kept}${kept ? "&" : ""}t=${encodeURIComponent(token)}` : kept;
  const prefix = quality === "main" ? "main/" : "";
  return `/api/barns/${barnId}/cameras/${cameraId}/hls/${prefix}${path}${query ? `?${query}` : ""}`;
}

function playlistUris(text: string) {
  const uris: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const matches = line.matchAll(/URI="([^"]+)"/gi);
      for (const match of matches) uris.push(match[1]);
      continue;
    }
    uris.push(line);
  }
  return uris;
}

export function rewritePlaylist(input: {
  text: string;
  playlistUrl: URL;
  barnId: string;
  cameraId: string;
  camera: BarnWatchCameraConfig;
  token: string | null;
  quality?: BarnWatchQuality;
}) {
  const quality = input.quality ?? "sub";
  const source = cameraQualityUrl(input.camera, quality);
  const upstream = source ? allowedUpstreamUrl(source) : null;
  if (!upstream) throw new Error("bad_upstream");
  const allowed: URL[] = [];
  const rewriteOne = (uri: string) => {
    let resolved: URL;
    try {
      resolved = new URL(uri, input.playlistUrl);
    } catch {
      return null;
    }
    if (resolved.origin !== upstream.origin) return null;
    if (resolved.username || resolved.password) return null;
    allowed.push(resolved);
    return proxyUri(input.barnId, input.cameraId, resolved, input.token, quality, input.camera);
  };

  const lines = input.text.split(/\r?\n/).map((rawLine) => {
    const line = rawLine.trimEnd();
    if (!line) return rawLine;
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/gi, (_full, uri: string) => {
        const next = rewriteOne(uri);
        return next ? `URI="${next}"` : 'URI=""';
      });
    }
    return rewriteOne(line.trim()) ?? "";
  });

  rememberAllowed(input.barnId, input.cameraId, input.playlistUrl, allowed, quality);
  return lines.join("\n");
}

function rememberAllowed(barnId: string, cameraId: string, playlistUrl: URL, targets: URL[], quality: BarnWatchQuality = "sub") {
  const key = `${cameraKey(barnId, cameraId)}:${quality}`;
  const current = allowCache.get(key) ?? { urls: new Set<string>(), playlists: new Set<string>(), at: Date.now() };
  current.urls.add(normalizeUrl(new URL(playlistUrl.toString())));
  current.playlists.add(normalizeUrl(new URL(playlistUrl.toString())));
  for (const target of targets) {
    const href = normalizeUrl(new URL(target.toString()));
    current.urls.add(href);
    if (/\.m3u8($|\?)/i.test(target.pathname) || target.pathname.endsWith(".m3u8")) current.playlists.add(href);
  }
  current.at = Date.now();
  allowCache.set(key, current);
}

export function rememberAllowedTarget(barnId: string, cameraId: string, target: URL, quality: BarnWatchQuality = "sub") {
  rememberAllowed(barnId, cameraId, target, [target], quality);
}

export function isAllowedTarget(barnId: string, camera: BarnWatchCameraConfig, target: URL, quality: BarnWatchQuality = "sub") {
  const source = cameraQualityUrl(camera, quality);
  const upstream = source ? allowedUpstreamUrl(source) : null;
  if (!upstream) return false;
  if (normalizeUrl(new URL(target.toString())) === normalizeUrl(new URL(upstream.toString()))) return true;
  const state = allowCache.get(`${cameraKey(barnId, camera.id)}:${quality}`);
  if (!state) return false;
  return state.urls.has(normalizeUrl(new URL(target.toString())));
}

export function knownPlaylists(barnId: string, camera: BarnWatchCameraConfig, quality: BarnWatchQuality = "sub") {
  const source = cameraQualityUrl(camera, quality);
  const upstream = source ? allowedUpstreamUrl(source) : null;
  const urls = new Set<string>();
  if (upstream) urls.add(normalizeUrl(new URL(upstream.toString())));
  const state = allowCache.get(`${cameraKey(barnId, camera.id)}:${quality}`);
  if (state) for (const href of state.playlists) urls.add(href);
  return [...urls];
}

async function readLimited(response: Response, maxBytes: number) {
  const length = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > maxBytes) {
    throw Object.assign(new Error("too_large"), { code: "too_large" });
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw Object.assign(new Error("too_large"), { code: "too_large" });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function fetchUpstream(
  camera: BarnWatchCameraConfig,
  target: URL,
  timeoutMs: number,
) {
  const headers = new Headers({ Accept: "*/*" });
  for (const [key, value] of Object.entries(camera.upstreamHeaders)) headers.set(key, value);
  const locked = lockedUpstreamUrl(camera, target);
  if (!locked) throw Object.assign(new Error("bad_upstream"), { code: "bad_upstream" });
  const response = await fetch(locked.href, {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) return response;
    const next = lockedUpstreamUrl(camera, new URL(location, locked));
    if (!next) {
      throw Object.assign(new Error("bad_redirect"), { code: "bad_redirect" });
    }
    return fetch(next.href, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  return response;
}

export async function probeCamera(barnId: string, camera: BarnWatchCameraConfig) {
  const key = cameraKey(barnId, camera.id);
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < BARN_WATCH_PROBE_CACHE_MS) return cached.ok;
  const upstream = allowedUpstreamUrl(camera.upstreamHlsUrl);
  let ok = false;
  if (upstream) {
    try {
      const response = await fetchUpstream(camera, upstream, BARN_WATCH_PROBE_TIMEOUT_MS);
      if (response.ok) {
        const body = await readLimited(response, BARN_WATCH_PLAYLIST_MAX_BYTES);
        ok = body.toString("utf8").includes("#EXTM3U");
      }
    } catch {
      ok = false;
    }
  }
  probeCache.set(key, { at: Date.now(), ok });
  return ok;
}

export function cameraStatus(camera: BarnWatchCameraConfig, probeOk: boolean): BarnWatchCameraStatus {
  if (camera.misconfigured) return "misconfigured";
  if (!probeOk) return "offline";
  return camera.isTest ? "test" : "live";
}

export function isPlaylistTarget(target: URL, contentType: string | null) {
  if (/\.m3u8$/i.test(target.pathname)) return true;
  const type = (contentType ?? "").toLowerCase();
  return type.includes("mpegurl") || type.includes("application/vnd.apple.mpegurl");
}

export function contentTypeFor(target: URL, upstreamType: string | null) {
  const type = (upstreamType ?? "").split(";")[0].trim().toLowerCase();
  if (type && type !== "application/octet-stream" && type !== "binary/octet-stream") return upstreamType!.split(";")[0].trim();
  if (/\.m3u8$/i.test(target.pathname)) return "application/vnd.apple.mpegurl";
  if (/\.ts$/i.test(target.pathname)) return "video/mp2t";
  if (/\.m4s$/i.test(target.pathname) || /\.mp4$/i.test(target.pathname)) return "video/mp4";
  if (/\.aac$/i.test(target.pathname)) return "audio/aac";
  if (/\.vtt$/i.test(target.pathname)) return "text/vtt";
  return "application/octet-stream";
}

export async function readPlaylistBody(response: Response) {
  return (await readLimited(response, BARN_WATCH_PLAYLIST_MAX_BYTES)).toString("utf8");
}

export async function readSegmentBody(response: Response) {
  return readLimited(response, BARN_WATCH_SEGMENT_MAX_BYTES);
}

const EVENT_TYPES = /^[A-Za-z0-9._:-]{1,64}$/;

export function parseBarnWatchEvent(body: unknown): { ok: true; event: Omit<BarnWatchEvent, "id" | "barnId" | "cameraId" | "receivedAt"> } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send a camera event." };
  const row = body as Record<string, unknown>;
  if (typeof row.type !== "string" || !EVENT_TYPES.test(row.type.trim())) return { ok: false, error: "Event type is required." };
  const confidence = typeof row.confidence === "number" ? row.confidence : Number(row.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return { ok: false, error: "Confidence must be between 0 and 1." };
  let snapshotUrl: string | null = null;
  if (row.snapshotUrl != null && row.snapshotUrl !== "") {
    if (typeof row.snapshotUrl !== "string" || row.snapshotUrl.length > 2000) return { ok: false, error: "Snapshot URL is invalid." };
    try {
      const parsed = new URL(row.snapshotUrl);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return { ok: false, error: "Snapshot URL is invalid." };
      snapshotUrl = parsed.toString();
    } catch {
      return { ok: false, error: "Snapshot URL is invalid." };
    }
  }
  let at = new Date().toISOString();
  if (row.at != null && row.at !== "") {
    if (typeof row.at !== "string" || Number.isNaN(Date.parse(row.at))) return { ok: false, error: "Event time is invalid." };
    at = new Date(row.at).toISOString();
  }
  return { ok: true, event: { type: row.type.trim(), confidence, snapshotUrl, at, acknowledgedBy: null, acknowledgedAt: null } };
}

export function storeBarnWatchEvent(event: BarnWatchEvent) {
  if (!event.id) event.id = randomUUID();
  event.acknowledgedBy = event.acknowledgedBy ?? null;
  event.acknowledgedAt = event.acknowledgedAt ?? null;
  events.push(event);
  if (events.length > EVENT_CAP) events.splice(0, events.length - EVENT_CAP);
  void persistBarnWatchEvent(event);
  logBarnWatch("event accepted", {
    barnId: event.barnId,
    cameraId: event.cameraId,
    type: event.type,
    confidence: event.confidence,
    at: event.at,
    hasSnapshot: Boolean(event.snapshotUrl),
  });
}
