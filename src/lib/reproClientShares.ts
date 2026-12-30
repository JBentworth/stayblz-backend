/**
 * Client Foaling Tracker shares. Barn staff pick mares for one client.
 * Signed-in clients and token links only see those mares, never barn billing
 * or camera stream credentials.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { lookupAvatars } from "./avatarLookup";
import { clip, dayOut, horseName, newShareToken } from "./repro";
import { livePregnancies, withDeletedAtFallback, withoutDeletedPregnancyReminders } from "./reproPregnancy";
import { isUuid } from "../middleware/stable";

export const SHARE_TABLE = "repro_client_foaling_shares";
export const SHARE_MARE_TABLE = "repro_client_foaling_share_mares";

const CAMERA_SECRET_KEYS = [
  "stream_url",
  "snapshot_url",
  "streamUrl",
  "snapshotUrl",
  "username",
  "password",
  "credentials",
  "rtsp_url",
  "rtspUrl",
  "camera_username",
  "camera_password",
  "auth_token",
  "api_key",
  "secret",
  "rtsp_path_encrypted",
  "rtspPathEncrypted",
  "bridge_token",
  "bridgeToken",
  "bridge_token_hash",
  "pairing_code",
  "pairingCode",
  "stream_key",
  "streamKey",
];

const SAFE_FRAME_KEYS = ["latest_frame_url", "public_frame_url", "frame_url", "latestFrameUrl", "publicFrameUrl", "last_frame_url", "lastFrameUrl", "snapshot_url", "snapshotUrl"];
const WATCH_STATE_KEYS = ["ai_watch_state", "watch_state", "last_ai_state", "alert_level", "status", "aiWatchState", "watchState", "watch_mode", "watchMode"];

type Row = Record<string, unknown>;

export type ShareRow = {
  id: string;
  stable_id: string;
  client_user_id: string | null;
  billing_client_id: string | null;
  client_name: string;
  client_email: string | null;
  share_token: string;
  active: boolean;
  include_photo_checkins: boolean;
  include_shot_reminders: boolean;
  include_camera_snapshots: boolean;
  notify_on_foaling_alerts: boolean;
  note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export function sharePathFor(token: string) {
  return `/foaling-tracker/${token}`;
}

export function asShare(row: Row): ShareRow {
  return row as unknown as ShareRow;
}

export function normalizeEmail(value: unknown) {
  const email = clip(value, 254).toLowerCase();
  return email.includes("@") ? email : "";
}

export function searchNeedle(value: unknown) {
  return clip(value, 80).replace(/[%_,.()]/g, " ").replace(/\s+/g, " ").trim();
}

export function boolOr(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

async function rowsOrEmpty(table: string, run: () => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await run();
    if (result.error) {
      if (schemaMissing(result.error)) return [] as Row[];
      throw result.error;
    }
    return (Array.isArray(result.data) ? result.data : []) as Row[];
  } catch (error) {
    if (schemaMissing(error as { code?: string; message?: string })) return [] as Row[];
    throw error;
  }
}

export async function loadShareTablesReady() {
  const { error } = await supabase.from(SHARE_TABLE).select("id").limit(1);
  return error ?? null;
}

export async function resolveStableMares(stableId: string, mareIds: string[]) {
  const unique = [...new Set(mareIds.filter((id) => isUuid(id)))];
  if (!unique.length) return { mares: [] as Row[], missing: unique };
  const byId = await supabase.from("repro_mares").select("*").eq("stable_id", stableId).in("id", unique);
  if (byId.error) return { error: byId.error };
  const found = new Map((byId.data ?? []).map((row) => [row.id as string, row as Row]));
  const leftover = unique.filter((id) => !found.has(id));
  if (leftover.length) {
    const byHorse = await supabase.from("repro_mares").select("*").eq("stable_id", stableId).in("member_horse_id", leftover);
    if (byHorse.error) return { error: byHorse.error };
    for (const row of byHorse.data ?? []) found.set(row.member_horse_id as string, row as Row);
  }
  const mares: Row[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const id of unique) {
    const row = found.get(id);
    if (!row) {
      missing.push(id);
      continue;
    }
    const mareId = String(row.id);
    if (seen.has(mareId)) continue;
    seen.add(mareId);
    mares.push(row);
  }
  return { mares, missing };
}

async function horsesFor(stableId: string, horseIds: string[]) {
  const unique = [...new Set(horseIds.filter(Boolean))];
  if (!unique.length) return new Map<string, Row>();
  const { data } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).in("id", unique);
  return new Map((data ?? []).map((row) => [row.id as string, row as Row]));
}

async function pregnanciesFor(stableId: string, horseIds: string[]) {
  if (!horseIds.length) return [] as Row[];
  const { data } = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select("*")
      .eq("stable_id", stableId)
      .in("carrying_horse_id", horseIds)
      .in("status", ["in_foal", "foal_watch", "foaled"])
      .order("created_at", { ascending: false });
    if (live) query = livePregnancies(query);
    return query;
  });
  return (data ?? []) as Row[];
}

async function cyclesFor(stableId: string, horseIds: string[]) {
  if (!horseIds.length) return [] as Row[];
  const { data } = await supabase
    .from("repro_cycles")
    .select("id,member_horse_id,stallion_name,breeding_dates,created_at")
    .eq("stable_id", stableId)
    .in("member_horse_id", horseIds)
    .order("created_at", { ascending: false });
  return (data ?? []) as Row[];
}

function daysUntil(day: string | null) {
  if (!day) return null;
  const target = Date.parse(`${day}T12:00:00Z`);
  if (!Number.isFinite(target)) return null;
  const today = new Date();
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12);
  return Math.round((target - start) / 86_400_000);
}

function reminderVisible(row: Row) {
  const type = String(row.reminder_type ?? "");
  const title = String(row.title ?? "").toLowerCase();
  if (type === "foal_watch") return true;
  if (/(shot|vaccin|foal|10.?d|3.?d|live foal)/i.test(title)) return true;
  if (/(pre_foaling|foaling_shot|foaling_10|foaling_3|foaling_live)/i.test(type)) return true;
  return false;
}

function publicCheckin(row: Row) {
  return {
    id: row.id,
    marePhotoUrl: typeof row.mare_photo_url === "string" ? row.mare_photo_url : null,
    bagPhotoUrl: typeof row.bag_photo_url === "string" ? row.bag_photo_url : null,
    udderStage: row.udder_stage ?? null,
    bagReadiness: row.udder_stage ?? row.bag_readiness ?? null,
    checkedInAt: row.checked_in_at ?? row.created_at ?? null,
    notes: typeof row.notes === "string" ? clip(row.notes, 500) : "",
  };
}

function firstString(row: Row, keys: string[]) {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

export function publicCameraState(camera: Row | null, event: Row | null) {
  if (!camera && !event) return null;
  const source = { ...(camera ?? {}), ...(event ?? {}) };
  for (const key of CAMERA_SECRET_KEYS) delete source[key];
  const frame = firstString(source, SAFE_FRAME_KEYS);
  return {
    watchState: firstString(source, WATCH_STATE_KEYS),
    latestFrameUrl: frame,
    observedAt: source.observed_at ?? source.created_at ?? source.updated_at ?? null,
  };
}

export function payloadHasCameraSecrets(value: unknown): boolean {
  const text = JSON.stringify(value ?? {});
  return /stream_url|rtsp:\/\/|rtsp_path|camera_password|camera_username|bridge_token|pairing_code/i.test(text);
}

async function cameraRowsFor(stableId: string, mareIds: string[], horseIds: string[]) {
  const barnCameras = await rowsOrEmpty("barn_cameras", () =>
    supabase.from("barn_cameras").select("*").eq("stable_id", stableId),
  );
  const barnLinks = barnCameras.length
    ? await rowsOrEmpty("barn_camera_horses", () =>
        supabase.from("barn_camera_horses").select("*").in(
          "camera_id",
          barnCameras.map((row) => String(row.id)),
        ),
      )
    : [];
  const barnEvents = barnCameras.length
    ? await rowsOrEmpty("camera_ai_events", () =>
        supabase.from("camera_ai_events").select("*").eq("stable_id", stableId).order("created_at", { ascending: false }).limit(200),
      )
    : [];
  const cameras = barnCameras.length
    ? barnCameras
    : await rowsOrEmpty("repro_foaling_cameras", () =>
        supabase.from("repro_foaling_cameras").select("*").eq("stable_id", stableId),
      );
  const events = barnCameras.length
    ? barnEvents.map((row) => ({
        ...row,
        mare_id: row.mare_id ?? null,
        frame_url: row.snapshot_url ?? row.frame_url ?? null,
        last_ai_state: row.watch_mode ?? row.last_ai_state ?? null,
      }))
    : await rowsOrEmpty("repro_camera_ai_events", () =>
        supabase.from("repro_camera_ai_events").select("*").eq("stable_id", stableId).order("created_at", { ascending: false }).limit(200),
      );
  const linksByCamera = new Map<string, Row[]>();
  for (const link of barnLinks) {
    const list = linksByCamera.get(String(link.camera_id)) ?? [];
    list.push(link);
    linksByCamera.set(String(link.camera_id), list);
  }
  const memberHorses = horseIds.length
    ? ((await supabase.from("member_horses").select("id,owner_horse_id").eq("stable_id", stableId).in("id", horseIds)).data ?? []) as Row[]
    : [];
  const ownerByMember = new Map(memberHorses.map((row) => [String(row.id), String(row.owner_horse_id ?? "")]));
  const mareSet = new Set(mareIds);
  const horseSet = new Set(horseIds);
  const expanded: Row[] = [];
  for (const camera of cameras) {
    const links = linksByCamera.get(String(camera.id)) ?? [];
    if (!links.length) {
      expanded.push({
        ...camera,
        latest_frame_url: camera.last_frame_url ?? camera.latest_frame_url ?? null,
        last_ai_state: camera.last_ai_state ?? camera.watch_mode ?? camera.status ?? null,
      });
      continue;
    }
    for (const link of links) {
      const memberHorseId =
        horseIds.find((id) => id === String(link.horse_id) || ownerByMember.get(id) === String(link.horse_id)) ?? String(link.horse_id);
      expanded.push({
        ...camera,
        mare_id: link.repro_mare_id ?? camera.mare_id ?? null,
        repro_mare_id: link.repro_mare_id ?? camera.repro_mare_id ?? null,
        member_horse_id: memberHorseId,
        latest_frame_url: camera.last_frame_url ?? camera.latest_frame_url ?? null,
        last_ai_state: camera.last_ai_state ?? camera.watch_mode ?? camera.status ?? null,
      });
    }
  }
  const match = (row: Row) =>
    mareSet.has(String(row.mare_id ?? row.repro_mare_id ?? "")) || horseSet.has(String(row.member_horse_id ?? row.horse_id ?? ""));
  const matched = expanded.filter(match);
  const matchedIds = new Set(matched.map((row) => String(row.id)));
  return {
    cameras: matched,
    events: events.filter((row) => matchedIds.has(String(row.camera_id ?? "")) || match(row)),
  };
}

function cameraForMare(mare: Row, cameras: Row[], events: Row[]) {
  const mareId = String(mare.id);
  const horseId = String(mare.member_horse_id);
  const camera =
    cameras.find((row) => String(row.mare_id ?? row.repro_mare_id ?? "") === mareId) ??
    cameras.find((row) => String(row.member_horse_id ?? "") === horseId) ??
    null;
  const event =
    events.find((row) => String(row.mare_id ?? row.repro_mare_id ?? "") === mareId) ??
    events.find((row) => String(row.member_horse_id ?? "") === horseId) ??
    events.find((row) => camera && String(row.camera_id ?? "") === String(camera.id)) ??
    null;
  return publicCameraState(camera, event);
}

export async function mareSummaries(stableId: string, mares: Row[]) {
  const horseIds = mares.map((row) => String(row.member_horse_id));
  const horses = await horsesFor(stableId, horseIds);
  const pregnancies = await pregnanciesFor(stableId, horseIds);
  const cycles = await cyclesFor(stableId, horseIds);
  return mares.map((mare) => {
    const horse = horses.get(String(mare.member_horse_id));
    const pregnancy = pregnancies.find((row) => row.carrying_horse_id === mare.member_horse_id) ?? null;
    const cycle = cycles.find((row) => row.member_horse_id === mare.member_horse_id) ?? null;
    return {
      id: mare.id,
      mareId: mare.id,
      memberHorseId: mare.member_horse_id,
      name: horseName(horse?.inventory),
      horseName: horseName(horse?.inventory),
      stallion: (pregnancy?.stallion_name as string) || (cycle?.stallion_name as string) || null,
      dueDate: dayOut(pregnancy?.expected_foaling_date),
      photoUrl: typeof mare.mare_photo_url === "string" ? mare.mare_photo_url : null,
      marePhotoUrl: typeof mare.mare_photo_url === "string" ? mare.mare_photo_url : null,
      collarNumber: typeof mare.collar_number === "string" ? mare.collar_number : null,
    };
  });
}

export async function profilesFor(userIds: string[]) {
  const unique = [...new Set(userIds.filter((id) => isUuid(id)))];
  if (!unique.length) return new Map<string, { clientUserId: string; displayName: string; avatar: string | null; email: string }>();
  const { data } = await supabase.from("accounts").select("id,first_name,last_name,email,status").in("id", unique);
  const avatars = await lookupAvatars(unique);
  const map = new Map<string, { clientUserId: string; displayName: string; avatar: string | null; email: string }>();
  for (const row of data ?? []) {
    const displayName = `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim() || String(row.email ?? "Stayblz member");
    const version = avatars[row.id as string];
    map.set(row.id as string, {
      clientUserId: row.id as string,
      displayName,
      avatar: version ? `/api/avatars/${row.id}` : null,
      email: String(row.email ?? ""),
    });
  }
  return map;
}

export async function staffShareOut(share: ShareRow, mares: Row[]) {
  const summaries = await mareSummaries(share.stable_id, mares);
  const profiles = share.client_user_id ? await profilesFor([share.client_user_id]) : new Map();
  return {
    id: share.id,
    clientUserId: share.client_user_id,
    billingClientId: share.billing_client_id,
    clientName: share.client_name,
    clientEmail: share.client_email,
    shareToken: share.share_token,
    sharePath: sharePathFor(share.share_token),
    active: share.active,
    includePhotoCheckins: share.include_photo_checkins,
    includeShotReminders: share.include_shot_reminders,
    includeCameraSnapshots: share.include_camera_snapshots,
    notifyOnFoalingAlerts: share.notify_on_foaling_alerts,
    note: share.note,
    createdAt: share.created_at,
    updatedAt: share.updated_at,
    mares: summaries,
    clientProfile: share.client_user_id ? profiles.get(share.client_user_id) ?? null : null,
  };
}

export async function maresForShares(shareIds: string[]) {
  if (!shareIds.length) return new Map<string, string[]>();
  const { data, error } = await supabase.from(SHARE_MARE_TABLE).select("share_id,mare_id").in("share_id", shareIds);
  if (error) throw error;
  const map = new Map<string, string[]>();
  for (const row of data ?? []) {
    const list = map.get(row.share_id as string) ?? [];
    list.push(row.mare_id as string);
    map.set(row.share_id as string, list);
  }
  return map;
}

export async function replaceShareMares(shareId: string, mareIds: string[]) {
  const del = await supabase.from(SHARE_MARE_TABLE).delete().eq("share_id", shareId);
  if (del.error) return del.error;
  if (!mareIds.length) return null;
  const ins = await supabase.from(SHARE_MARE_TABLE).insert(mareIds.map((mare_id) => ({ share_id: shareId, mare_id })));
  return ins.error;
}

export async function addShareMares(shareId: string, mareIds: string[]) {
  if (!mareIds.length) return null;
  const existing = await supabase.from(SHARE_MARE_TABLE).select("mare_id").eq("share_id", shareId);
  if (existing.error) return existing.error;
  const have = new Set((existing.data ?? []).map((row) => row.mare_id as string));
  const add = mareIds.filter((id) => !have.has(id));
  if (!add.length) return null;
  const ins = await supabase.from(SHARE_MARE_TABLE).insert(add.map((mare_id) => ({ share_id: shareId, mare_id })));
  return ins.error;
}

async function barnContact(stableId: string) {
  const stable = await supabase.from("member_stables").select("id,name,owner_id").eq("id", stableId).maybeSingle();
  const ownerId = stable.data?.owner_id as string | undefined;
  let contactName = "Barn";
  if (ownerId) {
    const membership = await supabase
      .from("stable_memberships")
      .select("display_name")
      .eq("stable_id", stableId)
      .eq("user_id", ownerId)
      .maybeSingle();
    if (membership.data?.display_name) contactName = String(membership.data.display_name);
  }
  return {
    stableId,
    stableName: (stable.data?.name as string) || "Barn",
    barnContact: { name: contactName },
  };
}

export async function trackerForShares(shares: ShareRow[]) {
  const active = shares.filter((share) => share.active);
  const byStable = new Map<string, ShareRow[]>();
  for (const share of active) {
    const list = byStable.get(share.stable_id) ?? [];
    list.push(share);
    byStable.set(share.stable_id, list);
  }
  const stables = [];
  for (const [stableId, stableShares] of byStable) {
    const contact = await barnContact(stableId);
    const mareMap = await maresForShares(stableShares.map((share) => share.id));
    const mareIds = [...new Set([...mareMap.values()].flat())];
    const mareRows = mareIds.length
      ? ((await supabase.from("repro_mares").select("*").eq("stable_id", stableId).in("id", mareIds)).data ?? []) as Row[]
      : [];
    const horseIds = mareRows.map((row) => String(row.member_horse_id));
    const horses = await horsesFor(stableId, horseIds);
    const pregnancies = await pregnanciesFor(stableId, horseIds);
    const cycles = await cyclesFor(stableId, horseIds);
    const reminders = horseIds.length
      ? await withoutDeletedPregnancyReminders((((await supabase.from("repro_reminders").select("*").eq("stable_id", stableId).in("member_horse_id", horseIds).in("status", ["pending", "sent"]).order("due_at")).data ?? []) as Row[]))
      : [];
    const checkins = await rowsOrEmpty("repro_foaling_checkins", () =>
      supabase.from("repro_foaling_checkins").select("*").eq("stable_id", stableId).in("repro_mare_id", mareIds).order("checked_in_at", { ascending: false }).limit(200),
    );
    const cameras = await cameraRowsFor(stableId, mareIds, horseIds);
    const flagsByMare = new Map<string, { photos: boolean; shots: boolean; cameras: boolean }>();
    for (const share of stableShares) {
      for (const mareId of mareMap.get(share.id) ?? []) {
        const prev = flagsByMare.get(mareId) ?? { photos: false, shots: false, cameras: false };
        flagsByMare.set(mareId, {
          photos: prev.photos || share.include_photo_checkins,
          shots: prev.shots || share.include_shot_reminders,
          cameras: prev.cameras || share.include_camera_snapshots,
        });
      }
    }
    const mares = [];
    for (const mare of mareRows) {
      const flags = flagsByMare.get(String(mare.id)) ?? { photos: false, shots: false, cameras: false };
      const horse = horses.get(String(mare.member_horse_id));
      const pregnancy = pregnancies.find((row) => row.carrying_horse_id === mare.member_horse_id) ?? null;
      const cycle =
        (pregnancy?.cycle_id ? cycles.find((row) => row.id === pregnancy.cycle_id) : null) ??
        cycles.find((row) => row.member_horse_id === mare.member_horse_id) ??
        null;
      const breedDates = Array.isArray(cycle?.breeding_dates) ? (cycle?.breeding_dates as unknown[]).map((item) => dayOut(item)).filter(Boolean) : [];
      let recipIdentifier: string | null = null;
      if (pregnancy?.embryo_transfer_id || pregnancy?.donor_horse_id) {
        recipIdentifier = horseName(horse?.inventory);
      }
      const mareOut: Row = {
        mareId: mare.id,
        horseName: horseName(horse?.inventory),
        status: mare.reproductive_status,
        stallionName: (pregnancy?.stallion_name as string) || (cycle?.stallion_name as string) || null,
        breedDate: breedDates[0] ?? null,
        conceptionDate: dayOut(pregnancy?.conception_date),
        day320Date: dayOut(pregnancy?.foal_watch_start_date),
        expectedFoalingDate: dayOut(pregnancy?.expected_foaling_date),
        daysUntilFoaling: daysUntil(dayOut(pregnancy?.expected_foaling_date)),
        recipIdentifier,
        pregnancyStatus: pregnancy?.status ?? null,
      };
      if (typeof mare.collar_number === "string") mareOut.collarNumber = mare.collar_number;
      if (typeof mare.mare_photo_url === "string") mareOut.marePhotoUrl = mare.mare_photo_url;
      if (typeof mare.foaling_watch_active === "boolean") mareOut.foalingWatchActive = mare.foaling_watch_active;
      if (flags.shots) {
        mareOut.reminders = reminders
          .filter((row) => row.member_horse_id === mare.member_horse_id && reminderVisible(row))
          .map((row) => ({
            id: row.id,
            reminderType: row.reminder_type,
            title: row.title,
            dueAt: row.due_at,
            status: row.status,
          }));
      }
      if (flags.photos) {
        mareOut.photoCheckins = checkins.filter((row) => row.repro_mare_id === mare.id).slice(0, 8).map(publicCheckin);
      }
      if (flags.cameras) {
        mareOut.camera = cameraForMare(mare, cameras.cameras, cameras.events);
      }
      mares.push(mareOut);
    }
    stables.push({
      ...contact,
      note: stableShares.map((share) => share.note).filter(Boolean)[0] ?? null,
      mares,
    });
  }
  return { stables };
}

export async function findActiveShareByToken(token: string) {
  if (!token || token.length < 24 || token.length > 80) return { error: "missing" as const };
  const { data, error } = await supabase.from(SHARE_TABLE).select("*").eq("share_token", token).maybeSingle();
  if (error) return { error: schemaMissing(error) ? ("schema" as const) : ("unavailable" as const) };
  if (!data || data.active !== true) return { error: "missing" as const };
  return { data: asShare(data as Row) };
}

export async function sharesForClient(userId: string, email: string | undefined) {
  const byUser = await supabase.from(SHARE_TABLE).select("*").eq("client_user_id", userId).eq("active", true);
  if (byUser.error) return { error: byUser.error };
  const shares = [...((byUser.data ?? []) as Row[])];
  const normalized = normalizeEmail(email ?? "");
  if (normalized) {
    const byEmail = await supabase.from(SHARE_TABLE).select("*").eq("client_email", normalized).eq("active", true);
    if (byEmail.error) return { error: byEmail.error };
    for (const row of (byEmail.data ?? []) as Row[]) {
      if (!shares.some((share) => share.id === row.id)) shares.push(row);
    }
  }
  return { shares: shares.map(asShare) };
}

export async function lookupPeople(stableId: string, q: string) {
  const needle = searchNeedle(q);
  if (needle.length < 1) return { members: [], billingClients: [], results: [] };
  const like = `%${needle}%`;
  const [accounts, clients] = await Promise.all([
    supabase
      .from("accounts")
      .select("id,first_name,last_name,email,status")
      .eq("status", "active")
      .or(`first_name.ilike.${like},last_name.ilike.${like},email.ilike.${like}`)
      .limit(20),
    supabase
      .from("billing_clients")
      .select("id,name,email,phone")
      .eq("stable_id", stableId)
      .eq("archived", false)
      .or(`name.ilike.${like},email.ilike.${like}`)
      .limit(20),
  ]);
  const memberIds = (accounts.data ?? []).map((row) => row.id as string);
  const avatars = await lookupAvatars(memberIds);
  const members = (accounts.data ?? []).map((row) => {
    const displayName = `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim() || String(row.email ?? "Stayblz member");
    return {
      kind: "member" as const,
      id: row.id,
      clientUserId: row.id,
      displayName,
      email: row.email,
      avatar: avatars[row.id as string] ? `/api/avatars/${row.id}` : null,
    };
  });
  const billingClients = (clients.data ?? []).map((row) => ({
    kind: "billing_client" as const,
    id: row.id,
    billingClientId: row.id,
    displayName: row.name,
    name: row.name,
    email: row.email,
  }));
  return { members, billingClients, results: [...members, ...billingClients] };
}

export function newClientShareToken() {
  return newShareToken();
}

export async function existingActiveShare(stableId: string, clientUserId: string | null, billingClientId: string | null) {
  if (clientUserId) {
    const found = await supabase
      .from(SHARE_TABLE)
      .select("*")
      .eq("stable_id", stableId)
      .eq("client_user_id", clientUserId)
      .eq("active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (found.error) return { error: found.error };
    if (found.data) return { data: asShare(found.data as Row) };
  }
  if (billingClientId) {
    const found = await supabase
      .from(SHARE_TABLE)
      .select("*")
      .eq("stable_id", stableId)
      .eq("billing_client_id", billingClientId)
      .eq("active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (found.error) return { error: found.error };
    if (found.data) return { data: asShare(found.data as Row) };
  }
  return { data: null };
}
