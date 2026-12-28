/**
 * Server-enforced Barn View permissions.
 * Stable owners and managers manage every camera in that barn.
 * Co-owners, trainers, vets, and foaling staff see only cameras they are granted
 * or that watch a horse they own or care for.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { isUuid } from "../middleware/stable";

export type BarnRole = "owner" | "manager" | "member" | null;

export type CameraAccess = {
  cameraId: string;
  stableId: string;
  canView: boolean;
  canManage: boolean;
  canReceiveAlerts: boolean;
  role: string;
};

type Row = Record<string, unknown>;

export async function stableRole(stableId: string, userId: string): Promise<BarnRole> {
  const { data } = await supabase
    .from("stable_memberships")
    .select("role")
    .eq("stable_id", stableId)
    .eq("user_id", userId)
    .maybeSingle();
  const role = data?.role;
  return role === "owner" || role === "manager" || role === "member" ? role : null;
}

export function isBarnManager(role: BarnRole) {
  return role === "owner" || role === "manager";
}

async function horseIdsForUser(userId: string) {
  const ids = new Set<string>();
  const owned = await supabase.from("owner_horses").select("id").eq("owner_id", userId);
  for (const row of owned.data ?? []) if (isUuid(row.id)) ids.add(row.id);
  const shared = await supabase.from("owner_horse_members").select("horse_id,status").eq("account_id", userId).eq("status", "accepted");
  if (!shared.error) {
    for (const row of shared.data ?? []) if (isUuid(row.horse_id)) ids.add(row.horse_id);
  }
  const care = await supabase.from("care_providers").select("horse_id,member_horse_id,status,account_id").eq("account_id", userId).eq("status", "active");
  if (!care.error) {
    for (const row of care.data ?? []) {
      if (isUuid(row.horse_id)) ids.add(row.horse_id);
      if (isUuid(row.member_horse_id)) ids.add(row.member_horse_id);
    }
  }
  return ids;
}

async function cameraHorseIds(cameraId: string) {
  const { data, error } = await supabase.from("barn_camera_horses").select("horse_id,repro_mare_id").eq("camera_id", cameraId);
  if (error) return [] as string[];
  const ids = new Set<string>();
  for (const row of data ?? []) {
    if (isUuid(row.horse_id)) ids.add(row.horse_id);
  }
  const mareIds = (data ?? []).map((row) => row.repro_mare_id).filter((id): id is string => isUuid(id));
  if (mareIds.length) {
    const mares = await supabase.from("repro_mares").select("id,member_horse_id").in("id", mareIds);
    for (const mare of mares.data ?? []) {
      if (isUuid(mare.member_horse_id)) ids.add(mare.member_horse_id);
    }
  }
  return [...ids];
}

export async function accessForCamera(userId: string, camera: Row): Promise<CameraAccess | null> {
  const cameraId = String(camera.id ?? "");
  const stableId = String(camera.stable_id ?? "");
  if (!isUuid(cameraId) || !isUuid(stableId) || !isUuid(userId)) return null;
  const role = await stableRole(stableId, userId);
  if (isBarnManager(role)) {
    return { cameraId, stableId, canView: true, canManage: true, canReceiveAlerts: true, role: role! };
  }
  const grant = await supabase
    .from("camera_access_grants")
    .select("*")
    .eq("camera_id", cameraId)
    .eq("grantee_user_id", userId)
    .maybeSingle();
  if (!grant.error && grant.data) {
    return {
      cameraId,
      stableId,
      canView: grant.data.can_view_live !== false,
      canManage: grant.data.can_manage === true,
      canReceiveAlerts: grant.data.can_receive_alerts !== false,
      role: String(grant.data.grantee_role ?? "staff"),
    };
  }
  const linked = await cameraHorseIds(cameraId);
  if (linked.length) {
    const mine = await horseIdsForUser(userId);
    const memberHorses = await supabase.from("member_horses").select("id,owner_horse_id").eq("stable_id", stableId).in("id", linked);
    const ownerIds = (memberHorses.data ?? []).map((row) => row.owner_horse_id).filter((id): id is string => isUuid(id));
    if (linked.some((id) => mine.has(id)) || ownerIds.some((id) => mine.has(id))) {
      return { cameraId, stableId, canView: true, canManage: false, canReceiveAlerts: true, role: "owner" };
    }
  }
  if (role === "member") {
    return { cameraId, stableId, canView: false, canManage: false, canReceiveAlerts: false, role: "member" };
  }
  return null;
}

export async function camerasVisibleTo(userId: string, filters: { stableId?: string | null; horseId?: string | null }) {
  let query = supabase.from("barn_cameras").select("*").order("created_at", { ascending: false });
  if (filters.stableId && isUuid(filters.stableId)) query = query.eq("stable_id", filters.stableId);
  const { data, error } = await query.limit(400);
  if (error) return { error, cameras: [] as Row[] };
  const visible: Array<Row & { access: CameraAccess }> = [];
  for (const camera of (data ?? []) as Row[]) {
    const access = await accessForCamera(userId, camera);
    if (!access?.canView) continue;
    if (filters.horseId && isUuid(filters.horseId)) {
      const horses = await cameraHorseIds(String(camera.id));
      if (!horses.includes(filters.horseId)) {
        const member = await supabase.from("member_horses").select("id,owner_horse_id").eq("id", filters.horseId).maybeSingle();
        const ownerHorse = member.data?.owner_horse_id;
        if (!horses.includes(String(ownerHorse ?? "")) && String(member.data?.id ?? "") !== filters.horseId) continue;
      }
    }
    visible.push({ ...camera, access });
  }
  return { error: null, cameras: visible };
}

export async function resolveHorseLink(stableId: string, horseId: string) {
  if (!isUuid(horseId)) return { error: "Choose a horse from My Horses or this barn." };
  const ownerHorse = await supabase.from("owner_horses").select("id,name,owner_id").eq("id", horseId).maybeSingle();
  if (ownerHorse.data) {
    const linked = await supabase.from("member_horses").select("id,owner_horse_id,inventory").eq("stable_id", stableId).eq("owner_horse_id", horseId).maybeSingle();
    const mare = linked.data
      ? await supabase.from("repro_mares").select("id").eq("stable_id", stableId).eq("member_horse_id", linked.data.id).maybeSingle()
      : { data: null };
    return {
      horseId,
      name: ownerHorse.data.name as string,
      memberHorseId: linked.data?.id ?? null,
      reproMareId: mare.data?.id ?? null,
    };
  }
  const memberHorse = await supabase.from("member_horses").select("id,owner_horse_id,inventory,stable_id").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (memberHorse.error && schemaMissing(memberHorse.error)) return { schema: memberHorse.error };
  if (!memberHorse.data) return { error: "That horse is not in My Horses or this barn." };
  const mare = await supabase.from("repro_mares").select("id").eq("stable_id", stableId).eq("member_horse_id", memberHorse.data.id).maybeSingle();
  const inventory = memberHorse.data.inventory && typeof memberHorse.data.inventory === "object" ? (memberHorse.data.inventory as { horseName?: string }) : {};
  return {
    horseId: (memberHorse.data.owner_horse_id as string) || memberHorse.data.id,
    name: inventory.horseName || "Horse",
    memberHorseId: memberHorse.data.id as string,
    reproMareId: mare.data?.id ?? null,
  };
}

export async function userCanManageStable(userId: string, stableId: string) {
  return isBarnManager(await stableRole(stableId, userId));
}
