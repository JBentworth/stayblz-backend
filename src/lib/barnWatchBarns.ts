/**
 * Barns the signed-in user can watch, with cameras and recent alert counts.
 * Uses the same per-barn authorization as GET /api/barns/:barnId/cameras.
 */
import { supabase } from "./supabase";
import type { User } from "../types";
import {
  barnWatchAccess,
  barnWatchViewerBarnIds,
  cameraStatus,
  camerasForBarn,
  hydrateBarnWatchEventLog,
  probeCamera,
  snapshotPath,
} from "./barnWatch";
import { hydrateBarnWatchDevices } from "./barnWatchDevices";
import { getMonitoring, hydrateBarnWatchMonitor } from "./barnWatchMonitor";
import { listedWatchEvents } from "./barnWatchFeedback";
import { barnWatchSelfServeOn } from "./barnWatchSelfServe";

const STAFF_ROLES = new Set(["owner", "manager"]);
const RECENT_MS = 24 * 60 * 60 * 1000;

function envViewerBarnIds(user: User) {
  const raw = (process.env.BARN_WATCH_VIEWERS_JSON ?? "").trim();
  if (!raw) return [] as string[];
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const email = (user.email ?? "").trim().toLowerCase();
    const ids: string[] = [];
    for (const [barnId, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry === "string" && (entry === user.id || (email && entry.trim().toLowerCase() === email))) {
          ids.push(barnId);
          break;
        }
        if (entry && typeof entry === "object") {
          const row = entry as { userId?: unknown; email?: unknown };
          if (row.userId === user.id || (email && typeof row.email === "string" && row.email.trim().toLowerCase() === email)) {
            ids.push(barnId);
            break;
          }
        }
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export async function listWatchableBarns(user: User) {
  if (user.passwordSetupRequired) return [];
  if (barnWatchSelfServeOn()) await hydrateBarnWatchDevices();
  await hydrateBarnWatchMonitor();
  await hydrateBarnWatchEventLog();

  const candidate = new Set<string>();
  const memberships = await supabase
    .from("stable_memberships")
    .select("stable_id,role")
    .eq("user_id", user.id);
  if (memberships.error) throw memberships.error;
  for (const row of memberships.data ?? []) {
    if (STAFF_ROLES.has(String(row.role))) candidate.add(String(row.stable_id));
  }
  for (const barnId of await barnWatchViewerBarnIds(user.id)) candidate.add(barnId);
  for (const barnId of envViewerBarnIds(user)) candidate.add(barnId);
  const barns = [];
  for (const barnId of candidate) {
    const access = await barnWatchAccess(user, barnId);
    if (access !== "ok") continue;
    const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
    const cameras = [];
    for (const camera of camerasForBarn(barnId)) {
      const ok = camera.pendingCapacity ? false : await probeCamera(barnId, camera);
      cameras.push({
        id: camera.id,
        name: camera.name,
        mode: getMonitoring(barnId, camera.id).mode,
        status: cameraStatus(camera, ok),
        thumbnailPath: camera.hasSnapshot ? snapshotPath(barnId, camera.id) : null,
      });
    }
    const events = await listedWatchEvents(barnId, false);
    const active = await listedWatchEvents(barnId, true);
    const now = Date.now();
    barns.push({
      id: barnId,
      name: typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn",
      cameras,
      alerts: {
        active: active.length,
        recent: events.filter((event) => now - Date.parse(event.at || event.createdAt || "") <= RECENT_MS).length,
      },
    });
  }
  barns.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  return barns;
}
