/**
 * Barn Watch mare assignment. Links each foaling camera to the existing
 * reproduction foaling list (repro_pregnancies). Mode stays on barnWatchMonitor.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseName } from "./repro";
import { camerasForBarn } from "./barnWatch";
import { getMonitoring, setMonitoring, defaultMonitoring, type CameraMonitoring } from "./barnWatchMonitor";

export const SUPREME_Q_BARN_ID = "5e8cb950-c822-4f08-bad0-ade43c1cade7";
export const GESTATION_MEAN_DAYS = 340;
export const GESTATION_MIN_DAYS = 320;
export const GESTATION_MAX_DAYS = 370;
export const WATCH_CLOSELY_DAYS = 320;
export const HIGH_ALERT_DAYS = 330;
export const POST_FOALING_WATCH_HOURS = 36;

export type FoalingPosture = "normal" | "watch_closely" | "high_alert" | "post_foaling";

export type MareSigns = {
  waxing?: boolean;
  baggingUp?: boolean;
  udderScore?: number | null;
  tailheadRelaxation?: number | null;
  milkCalciumPpm?: number | null;
  milkPh?: number | null;
  markedHighAlert?: boolean;
};

export type CameraMareAssignment = {
  barnId: string;
  cameraId: string;
  memberHorseId: string | null;
  pregnancyId: string | null;
  mareName: string;
  stallionName: string;
  coverDate: string | null;
  dueDate: string | null;
  postFoalingUntil: string | null;
  signs: MareSigns;
  updatedAt: string;
};

export type FoalingListMare = {
  source: "foaling_list" | "barn_horse";
  memberHorseId: string;
  pregnancyId: string | null;
  mareName: string;
  stallionName: string;
  coverDate: string | null;
  dueDate: string | null;
  status: string;
};

export type MareWatchView = CameraMareAssignment & {
  cameraName: string;
  mode: string;
  gestationDay: number | null;
  daysUntilDue: number | null;
  expectedGestationDays: number;
  posture: FoalingPosture;
  postureLabel: string;
  summary: string;
  callOnWarning: boolean;
  sensitivity: "low" | "med" | "high";
  threshold: number;
  dueWindowStart: string | null;
  dueWindowEnd: string | null;
  previousFoalings: { foaledAt: string | null; foalSex: string; foalColor: string; gestationDays: number | null }[];
  foalingRecordPath: string | null;
};

const assignments = new Map<string, CameraMareAssignment>();
const hydrated = new Set<string>();
const FOALING_EVENT_TYPES = new Set([
  "restless",
  "up_down",
  "down_long",
  "foaling",
  "foaling_suspected",
  "mare_down_prolonged",
]);

function key(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function dayStamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  return value.slice(0, 10);
}

function utcDay(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

export function daysBetween(from: string, to: string) {
  return Math.round((utcDay(to) - utcDay(from)) / 86_400_000);
}

export function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number) {
  return new Date(utcDay(day) + days * 86_400_000).toISOString().slice(0, 10);
}

function asSigns(value: unknown): MareSigns {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  const num = (input: unknown) => (typeof input === "number" && Number.isFinite(input) ? input : null);
  return {
    waxing: row.waxing === true,
    baggingUp: row.baggingUp === true,
    udderScore: num(row.udderScore),
    tailheadRelaxation: num(row.tailheadRelaxation),
    milkCalciumPpm: num(row.milkCalciumPpm),
    milkPh: num(row.milkPh),
    markedHighAlert: row.markedHighAlert === true,
  };
}

export function signsRaiseHighAlert(signs: MareSigns) {
  if (signs.markedHighAlert || signs.waxing || signs.baggingUp) return true;
  if ((signs.udderScore ?? 0) >= 3) return true;
  if ((signs.tailheadRelaxation ?? 0) >= 3) return true;
  if ((signs.milkCalciumPpm ?? 0) >= 200) return true;
  if (signs.milkPh != null && signs.milkPh <= 6.4) return true;
  return false;
}

export function expectedGestationDays(previousLengths: number[]) {
  const usable = previousLengths.filter((days) => days >= GESTATION_MIN_DAYS && days <= GESTATION_MAX_DAYS);
  if (!usable.length) return GESTATION_MEAN_DAYS;
  return Math.round(usable.reduce((sum, days) => sum + days, 0) / usable.length);
}

export function computePosture(input: {
  coverDate: string | null;
  dueDate: string | null;
  expectedGestationDays: number;
  signs: MareSigns;
  postFoalingUntil: string | null;
  now?: Date;
}): { posture: FoalingPosture; gestationDay: number | null; daysUntilDue: number | null } {
  const now = input.now ?? new Date();
  if (input.postFoalingUntil && Date.parse(input.postFoalingUntil) > now.getTime()) {
    return { posture: "post_foaling", gestationDay: null, daysUntilDue: null };
  }
  const today = todayUtc(now);
  const gestationDay = input.coverDate ? daysBetween(input.coverDate, today) : null;
  const due = input.dueDate ?? (input.coverDate ? addDays(input.coverDate, input.expectedGestationDays) : null);
  const daysUntilDue = due ? daysBetween(today, due) : null;
  if (signsRaiseHighAlert(input.signs) || (gestationDay != null && gestationDay >= HIGH_ALERT_DAYS) || (daysUntilDue != null && daysUntilDue <= 10)) {
    return { posture: "high_alert", gestationDay, daysUntilDue };
  }
  if ((gestationDay != null && gestationDay >= WATCH_CLOSELY_DAYS) || (daysUntilDue != null && daysUntilDue <= 30)) {
    return { posture: "watch_closely", gestationDay, daysUntilDue };
  }
  return { posture: "normal", gestationDay, daysUntilDue };
}

export function postureLabel(posture: FoalingPosture) {
  if (posture === "high_alert") return "HIGH ALERT";
  if (posture === "watch_closely") return "Watch closely";
  if (posture === "post_foaling") return "Post-foaling watch";
  return "Normal";
}

export function mareDueSummary(name: string, daysUntilDue: number | null, gestationDay: number | null) {
  const who = name.trim() || "Mare unassigned";
  if (gestationDay != null && daysUntilDue != null) {
    if (daysUntilDue > 1) return `${who}, Day ${gestationDay} of gestation, due in ${daysUntilDue} days`;
    if (daysUntilDue === 1) return `${who}, Day ${gestationDay} of gestation, due in 1 day`;
    if (daysUntilDue === 0) return `${who}, Day ${gestationDay} of gestation, due today`;
    return `${who}, Day ${gestationDay} of gestation, ${Math.abs(daysUntilDue)} days past due`;
  }
  if (daysUntilDue != null) {
    if (daysUntilDue > 1) return `${who}, due in ${daysUntilDue} days`;
    if (daysUntilDue === 1) return `${who}, due in 1 day`;
    if (daysUntilDue === 0) return `${who}, due today`;
    return `${who}, ${Math.abs(daysUntilDue)} days past due`;
  }
  return who;
}

const SENSITIVITY_RANK = { low: 0, med: 1, high: 2 } as const;

export function raiseSensitivity(
  current: CameraMonitoring,
  posture: FoalingPosture,
): { sensitivity: "low" | "med" | "high"; threshold: number; callOnWarning: boolean } {
  let sensitivity = current.sensitivity;
  let threshold = current.threshold;
  let callOnWarning = false;
  if (posture === "watch_closely" || posture === "post_foaling") {
    if (SENSITIVITY_RANK[sensitivity] < SENSITIVITY_RANK.high) sensitivity = "high";
    threshold = Math.min(threshold, 0.5);
    callOnWarning = true;
  }
  if (posture === "high_alert") {
    sensitivity = "high";
    threshold = Math.min(threshold, 0.35);
    callOnWarning = true;
  }
  if (SENSITIVITY_RANK[sensitivity] < SENSITIVITY_RANK[current.sensitivity]) sensitivity = current.sensitivity;
  if (threshold > current.threshold) threshold = current.threshold;
  return { sensitivity, threshold, callOnWarning };
}

export function resetBarnWatchMares() {
  assignments.clear();
  hydrated.clear();
}

export function getAssignment(barnId: string, cameraId: string) {
  return assignments.get(key(barnId, cameraId)) ?? null;
}

function remember(row: CameraMareAssignment) {
  assignments.set(key(row.barnId, row.cameraId), row);
  return row;
}

function fromDb(barnId: string, row: Record<string, unknown>): CameraMareAssignment {
  return {
    barnId,
    cameraId: String(row.camera_id ?? ""),
    memberHorseId: typeof row.member_horse_id === "string" ? row.member_horse_id : null,
    pregnancyId: typeof row.pregnancy_id === "string" ? row.pregnancy_id : null,
    mareName: typeof row.mare_name === "string" ? row.mare_name : "",
    stallionName: typeof row.stallion_name === "string" ? row.stallion_name : "",
    coverDate: dayStamp(row.cover_date),
    dueDate: dayStamp(row.due_date),
    postFoalingUntil: typeof row.post_foaling_until === "string" ? row.post_foaling_until : null,
    signs: asSigns(row.signs),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : new Date().toISOString(),
  };
}

async function persist(row: CameraMareAssignment) {
  const payload = {
    stable_id: row.barnId,
    camera_id: row.cameraId,
    member_horse_id: row.memberHorseId,
    pregnancy_id: row.pregnancyId,
    mare_name: row.mareName,
    stallion_name: row.stallionName,
    cover_date: row.coverDate,
    due_date: row.dueDate,
    post_foaling_until: row.postFoalingUntil,
    signs: row.signs,
    updated_at: row.updatedAt,
  };
  const saved = await supabase.from("barn_watch_camera_mares").upsert(payload, { onConflict: "stable_id,camera_id" });
  if (saved.error && !schemaMissing(saved.error)) {
    console.error("[barn-watch] mare assignment persist failed:", saved.error.message);
  }
}

export async function hydrateBarnWatchMares(barnId: string) {
  if (hydrated.has(barnId)) return;
  hydrated.add(barnId);
  const loaded = await supabase.from("barn_watch_camera_mares").select("*").eq("stable_id", barnId);
  if (!loaded.error) {
    for (const row of loaded.data ?? []) remember(fromDb(barnId, row as Record<string, unknown>));
  }
  await seedSupremeQ(barnId);
}

async function previousFoalings(barnId: string, horseId: string) {
  const foaled = await supabase
    .from("repro_pregnancies")
    .select("id,conception_date")
    .eq("stable_id", barnId)
    .eq("carrying_horse_id", horseId)
    .eq("status", "foaled")
    .limit(12);
  if (foaled.error) return [] as { foaledAt: string | null; foalSex: string; foalColor: string; gestationDays: number | null }[];
  const ids = (foaled.data ?? []).map((row) => String((row as { id?: string }).id ?? "")).filter(Boolean);
  const covers = new Map((foaled.data ?? []).map((row) => [String((row as { id?: string }).id ?? ""), dayStamp((row as { conception_date?: unknown }).conception_date)]));
  if (!ids.length) return [];
  const records = await supabase
    .from("repro_foaling_records")
    .select("pregnancy_id,foaled_at,foal_sex,foal_color")
    .eq("stable_id", barnId)
    .in("pregnancy_id", ids);
  if (records.error) return [];
  return (records.data ?? []).map((row) => {
    const pregnancyId = String((row as { pregnancy_id?: string }).pregnancy_id ?? "");
    const foaledAt = typeof (row as { foaled_at?: unknown }).foaled_at === "string" ? String((row as { foaled_at: string }).foaled_at) : null;
    const cover = covers.get(pregnancyId) ?? null;
    const foaledDay = dayStamp(foaledAt);
    return {
      foaledAt,
      foalSex: typeof (row as { foal_sex?: unknown }).foal_sex === "string" ? String((row as { foal_sex: string }).foal_sex) : "",
      foalColor: typeof (row as { foal_color?: unknown }).foal_color === "string" ? String((row as { foal_color: string }).foal_color) : "",
      gestationDays: cover && foaledDay ? daysBetween(cover, foaledDay) : null,
    };
  });
}

async function previousGestationLengths(barnId: string, horseId: string) {
  const foaled = await supabase
    .from("repro_pregnancies")
    .select("id,conception_date,expected_foaling_date,status")
    .eq("stable_id", barnId)
    .eq("carrying_horse_id", horseId)
    .eq("status", "foaled")
    .limit(12);
  if (foaled.error) return [] as number[];
  const lengths: number[] = [];
  const byPreg = new Map<string, string>();
  for (const row of foaled.data ?? []) {
    const id = String((row as { id?: string }).id ?? "");
    const cover = dayStamp((row as { conception_date?: unknown }).conception_date);
    if (id && cover) byPreg.set(id, cover);
    const due = dayStamp((row as { expected_foaling_date?: unknown }).expected_foaling_date);
    if (cover && due) lengths.push(daysBetween(cover, due));
  }
  if (!byPreg.size) return lengths;
  const records = await supabase
    .from("repro_foaling_records")
    .select("foaled_at,pregnancy_id")
    .eq("stable_id", barnId)
    .in("pregnancy_id", [...byPreg.keys()]);
  if (records.error) return lengths;
  const actual: number[] = [];
  for (const row of records.data ?? []) {
    const pregnancyId = String((row as { pregnancy_id?: string }).pregnancy_id ?? "");
    const cover = byPreg.get(pregnancyId);
    const foaledAt = dayStamp((row as { foaled_at?: unknown }).foaled_at);
    if (cover && foaledAt) actual.push(daysBetween(cover, foaledAt));
  }
  return actual.length ? actual : lengths;
}

async function loadPregnancy(barnId: string, pregnancyId: string) {
  const found = await supabase.from("repro_pregnancies").select("*").eq("stable_id", barnId).eq("id", pregnancyId).maybeSingle();
  if (found.error || !found.data) return null;
  return found.data as Record<string, unknown>;
}

async function activePregnancyForHorse(barnId: string, horseId: string) {
  const found = await supabase
    .from("repro_pregnancies")
    .select("*")
    .eq("stable_id", barnId)
    .eq("carrying_horse_id", horseId)
    .in("status", ["in_foal", "foal_watch"])
    .order("expected_foaling_date", { ascending: true })
    .limit(1);
  if (found.error) return null;
  return ((found.data ?? [])[0] as Record<string, unknown> | undefined) ?? null;
}

async function horseNameFor(barnId: string, horseId: string) {
  const horse = await supabase.from("member_horses").select("id,inventory").eq("stable_id", barnId).eq("id", horseId).maybeSingle();
  if (horse.error || !horse.data) return "";
  return horseName((horse.data as { inventory?: unknown }).inventory);
}

export async function listFoalingPicker(barnId: string): Promise<FoalingListMare[]> {
  const pregnancies = await supabase
    .from("repro_pregnancies")
    .select("*")
    .eq("stable_id", barnId)
    .in("status", ["in_foal", "foal_watch"])
    .order("expected_foaling_date", { ascending: true })
    .limit(300);
  const foaling: FoalingListMare[] = [];
  const seen = new Set<string>();
  if (!pregnancies.error) {
    const ids = [...new Set((pregnancies.data ?? []).map((row) => String((row as { carrying_horse_id?: string }).carrying_horse_id ?? "")).filter(Boolean))];
    const horses = ids.length
      ? await supabase.from("member_horses").select("id,inventory").eq("stable_id", barnId).in("id", ids)
      : { data: [], error: null };
    const names = new Map((horses.data ?? []).map((row) => [String((row as { id: string }).id), horseName((row as { inventory?: unknown }).inventory)]));
    for (const raw of pregnancies.data ?? []) {
      const row = raw as Record<string, unknown>;
      const horseId = String(row.carrying_horse_id ?? "");
      if (!horseId) continue;
      seen.add(horseId);
      const breedDates = Array.isArray(row.breed_dates) ? row.breed_dates : [];
      foaling.push({
        source: "foaling_list",
        memberHorseId: horseId,
        pregnancyId: String(row.id ?? ""),
        mareName: names.get(horseId) || "Mare",
        stallionName: typeof row.stallion_name === "string" ? row.stallion_name : "",
        coverDate: dayStamp(row.conception_date) ?? dayStamp(breedDates[0]),
        dueDate: dayStamp(row.expected_foaling_date),
        status: String(row.status ?? "in_foal"),
      });
    }
  }
  const barnHorses = await supabase.from("member_horses").select("id,inventory").eq("stable_id", barnId).limit(500);
  const rest: FoalingListMare[] = [];
  if (!barnHorses.error) {
    for (const raw of barnHorses.data ?? []) {
      const row = raw as { id: string; inventory?: unknown };
      if (seen.has(row.id)) continue;
      rest.push({
        source: "barn_horse",
        memberHorseId: row.id,
        pregnancyId: null,
        mareName: horseName(row.inventory),
        stallionName: "",
        coverDate: null,
        dueDate: null,
        status: "",
      });
    }
    rest.sort((a, b) => a.mareName.localeCompare(b.mareName));
  }
  return [...foaling, ...rest];
}

async function enrichFromFoalingList(row: CameraMareAssignment): Promise<CameraMareAssignment> {
  let pregnancy = row.pregnancyId ? await loadPregnancy(row.barnId, row.pregnancyId) : null;
  if (!pregnancy && row.memberHorseId) pregnancy = await activePregnancyForHorse(row.barnId, row.memberHorseId);
  if (!pregnancy) return row;
  const horseId = String(pregnancy.carrying_horse_id ?? row.memberHorseId ?? "");
  const name = horseId ? await horseNameFor(row.barnId, horseId) : row.mareName;
  const breedDates = Array.isArray(pregnancy.breed_dates) ? pregnancy.breed_dates : [];
  return {
    ...row,
    memberHorseId: horseId || row.memberHorseId,
    pregnancyId: String(pregnancy.id ?? row.pregnancyId ?? "") || row.pregnancyId,
    mareName: name || row.mareName,
    stallionName: (typeof pregnancy.stallion_name === "string" && pregnancy.stallion_name) || row.stallionName,
    coverDate: dayStamp(pregnancy.conception_date) ?? dayStamp(breedDates[0]) ?? row.coverDate,
    dueDate: dayStamp(pregnancy.expected_foaling_date) ?? row.dueDate,
  };
}

export async function mareWatchView(barnId: string, cameraId: string, cameraName: string, now = new Date()): Promise<MareWatchView | null> {
  await hydrateBarnWatchMares(barnId);
  const stored = getAssignment(barnId, cameraId);
  if (!stored) return null;
  const linked = await enrichFromFoalingList(stored);
  if (linked.pregnancyId !== stored.pregnancyId || linked.dueDate !== stored.dueDate || linked.mareName !== stored.mareName) {
    remember({ ...linked, updatedAt: stored.updatedAt });
  }
  const previous = linked.memberHorseId ? await previousGestationLengths(barnId, linked.memberHorseId) : [];
  const history = linked.memberHorseId ? await previousFoalings(barnId, linked.memberHorseId) : [];
  const expected = expectedGestationDays(previous);
  const dueWindowStart = linked.coverDate ? addDays(linked.coverDate, GESTATION_MIN_DAYS) : null;
  const dueWindowEnd = linked.coverDate ? addDays(linked.coverDate, GESTATION_MAX_DAYS) : null;
  const foalingRecordPath = linked.memberHorseId
    ? `/workspace/reproduction/mares/${linked.memberHorseId}`
    : linked.pregnancyId
      ? `/workspace/reproduction?tab=foaling&pregnancy=${linked.pregnancyId}`
      : null;
  const computed = computePosture({
    coverDate: linked.coverDate,
    dueDate: linked.dueDate,
    expectedGestationDays: expected,
    signs: linked.signs,
    postFoalingUntil: linked.postFoalingUntil,
    now,
  });
  const monitoring = getMonitoring(barnId, cameraId);
  const raised = raiseSensitivity(monitoring, computed.posture);
  return {
    ...linked,
    cameraName,
    mode: monitoring.mode,
    gestationDay: computed.gestationDay,
    daysUntilDue: computed.daysUntilDue,
    expectedGestationDays: expected,
    posture: computed.posture,
    postureLabel: postureLabel(computed.posture),
    summary: mareDueSummary(linked.mareName, computed.daysUntilDue, computed.gestationDay),
    callOnWarning: raised.callOnWarning,
    sensitivity: raised.sensitivity,
    threshold: raised.threshold,
    dueWindowStart,
    dueWindowEnd,
    previousFoalings: history,
    foalingRecordPath,
  };
}

export async function listFoalWatchMares(barnId: string, now = new Date()) {
  await hydrateBarnWatchMares(barnId);
  const cameras = camerasForBarn(barnId);
  const rows: MareWatchView[] = [];
  for (const camera of cameras) {
    const assigned = getAssignment(barnId, camera.id);
    if (getMonitoring(barnId, camera.id).mode !== "foaling" && !assigned) continue;
    const view = await mareWatchView(barnId, camera.id, camera.name, now);
    if (view) rows.push(view);
    else if (getMonitoring(barnId, camera.id).mode === "foaling") {
      rows.push({
        barnId,
        cameraId: camera.id,
        memberHorseId: null,
        pregnancyId: null,
        mareName: "",
        stallionName: "",
        coverDate: null,
        dueDate: null,
        postFoalingUntil: null,
        signs: {},
        updatedAt: new Date().toISOString(),
        cameraName: camera.name,
        mode: "foaling",
        gestationDay: null,
        daysUntilDue: null,
        expectedGestationDays: GESTATION_MEAN_DAYS,
        posture: "normal",
        postureLabel: "Normal",
        summary: `${camera.name}: mare unassigned`,
        callOnWarning: false,
        sensitivity: getMonitoring(barnId, camera.id).sensitivity,
        threshold: getMonitoring(barnId, camera.id).threshold,
        dueWindowStart: null,
        dueWindowEnd: null,
        previousFoalings: [],
        foalingRecordPath: "/workspace/reproduction?tab=foaling",
      });
    }
  }
  rows.sort((a, b) => {
    if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    if (a.dueDate) return -1;
    if (b.dueDate) return 1;
    return a.cameraName.localeCompare(b.cameraName);
  });
  return rows;
}

export async function assignCameraMare(
  barnId: string,
  cameraId: string,
  input: {
    memberHorseId?: string | null;
    pregnancyId?: string | null;
    mareName?: string | null;
    stallionName?: string | null;
    coverDate?: string | null;
    dueDate?: string | null;
  },
) {
  await hydrateBarnWatchMares(barnId);
  const current = getAssignment(barnId, cameraId);
  let next: CameraMareAssignment = {
    barnId,
    cameraId,
    memberHorseId: input.memberHorseId ?? current?.memberHorseId ?? null,
    pregnancyId: input.pregnancyId ?? current?.pregnancyId ?? null,
    mareName: (input.mareName ?? current?.mareName ?? "").trim().slice(0, 120),
    stallionName: (input.stallionName ?? current?.stallionName ?? "").trim().slice(0, 120),
    coverDate: dayStamp(input.coverDate) ?? current?.coverDate ?? null,
    dueDate: dayStamp(input.dueDate) ?? current?.dueDate ?? null,
    postFoalingUntil: current?.postFoalingUntil ?? null,
    signs: current?.signs ?? {},
    updatedAt: new Date().toISOString(),
  };
  next = await enrichFromFoalingList(next);
  if (!next.mareName && next.memberHorseId) next.mareName = await horseNameFor(barnId, next.memberHorseId);
  if (!next.dueDate && next.coverDate) next.dueDate = addDays(next.coverDate, GESTATION_MEAN_DAYS);
  remember(next);
  await persist(next);
  const monitoring = getMonitoring(barnId, cameraId);
  if (monitoring.mode !== "foaling") {
    setMonitoring(barnId, cameraId, { ...monitoring, mode: "foaling", watchdogEnabled: true });
  }
  return next;
}

export async function saveMareSigns(barnId: string, cameraId: string, signs: MareSigns, userId: string | null) {
  await hydrateBarnWatchMares(barnId);
  const current = getAssignment(barnId, cameraId);
  if (!current) return null;
  const merged: MareSigns = { ...current.signs, ...signs };
  const next = remember({ ...current, signs: merged, updatedAt: new Date().toISOString() });
  await persist(next);
  if (current.pregnancyId) {
    await supabase.from("repro_foal_watch_logs").insert({
      stable_id: barnId,
      pregnancy_id: current.pregnancyId,
      checked_at: new Date().toISOString(),
      checked_by: userId,
      udder_score: merged.udderScore ?? null,
      waxing: merged.waxing === true,
      milk_calcium_ppm: merged.milkCalciumPpm ?? null,
      milk_ph: merged.milkPh ?? null,
      tailhead_relaxation: merged.tailheadRelaxation ?? null,
      alert_level: signsRaiseHighAlert(merged) ? "imminent" : "watching",
      notes: "Barn Watch mare card",
    });
    if (signsRaiseHighAlert(merged)) {
      await supabase.from("repro_pregnancies").update({ status: "foal_watch", updated_at: new Date().toISOString() }).eq("id", current.pregnancyId);
    }
  }
  return next;
}

export async function markCameraFoaled(
  barnId: string,
  cameraId: string,
  input: { foaledAt?: string | null; foalSex?: string | null; foalColor?: string | null; notes?: string | null; keepPostFoalingWatch?: boolean },
  userId: string | null,
) {
  await hydrateBarnWatchMares(barnId);
  const current = getAssignment(barnId, cameraId);
  if (!current) return null;
  const foaledAt = input.foaledAt && !Number.isNaN(Date.parse(input.foaledAt)) ? new Date(input.foaledAt).toISOString() : new Date().toISOString();
  let foalingId: string | null = null;
  if (current.pregnancyId) {
    const saved = await supabase
      .from("repro_foaling_records")
      .upsert(
        {
          stable_id: barnId,
          pregnancy_id: current.pregnancyId,
          foaled_at: foaledAt,
          foal_sex: input.foalSex === "colt" || input.foalSex === "filly" ? input.foalSex : "",
          foal_color: (input.foalColor ?? "").slice(0, 40),
          foal_markings: "",
          vet_notes: (input.notes ?? "").slice(0, 4000),
          created_by: userId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "pregnancy_id" },
      )
      .select("id")
      .single();
    if (!saved.error && saved.data) foalingId = String((saved.data as { id: string }).id);
    await supabase.from("repro_pregnancies").update({ status: "foaled", updated_at: new Date().toISOString() }).eq("id", current.pregnancyId);
    if (current.memberHorseId) {
      await supabase.from("repro_mares").update({ reproductive_status: "foaled", updated_at: new Date().toISOString() }).eq("stable_id", barnId).eq("member_horse_id", current.memberHorseId);
    }
  }
  const keep = input.keepPostFoalingWatch !== false;
  const until = keep ? new Date(Date.now() + POST_FOALING_WATCH_HOURS * 60 * 60 * 1000).toISOString() : null;
  const next = remember({ ...current, postFoalingUntil: until, updatedAt: new Date().toISOString() });
  await persist(next);
  return { assignment: next, foalingId, foaledAt, keepPostFoalingWatch: keep, postFoalingUntil: until };
}

export async function clearCameraMare(barnId: string, cameraId: string) {
  await hydrateBarnWatchMares(barnId);
  assignments.delete(key(barnId, cameraId));
  const removed = await supabase.from("barn_watch_camera_mares").delete().eq("stable_id", barnId).eq("camera_id", cameraId);
  if (removed.error && !schemaMissing(removed.error)) {
    console.error("[barn-watch] mare assignment clear failed:", removed.error.message);
  }
}

export function isFoalingAlertType(type: string) {
  return FOALING_EVENT_TYPES.has(type);
}

export async function cameraProducesFoalingAlerts(barnId: string, cameraId: string) {
  await hydrateBarnWatchMares(barnId);
  const mode = getMonitoring(barnId, cameraId).mode;
  if (mode === "foaling") return true;
  return Boolean(getAssignment(barnId, cameraId));
}

export async function foalingAlertCopy(barnId: string, cameraId: string, cameraName: string, type: string, details: unknown) {
  const stall = cameraName || cameraId;
  const view = await mareWatchView(barnId, cameraId, stall);
  const mare = view?.mareName?.trim() || "";
  const who = mare ? `${mare} in ${stall}` : stall;
  const detail = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const seconds = Number(detail.seconds ?? detail.down_seconds ?? detail.duration_s);
  const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : Number(detail.minutes);
  if (type === "down_long" || type === "mare_down_prolonged") {
    if (Number.isFinite(minutes) && minutes > 0) return `${who} has been down ${minutes} minute${minutes === 1 ? "" : "s"}.`;
    return `${who} has been down.`;
  }
  if (type === "up_down") return `${who} is getting up and down.`;
  if (type === "restless") return `${who} is restless.`;
  if (type === "foaling" || type === "foaling_suspected") return `${who} may be foaling.`;
  if (type === "foal_watch_offline") return `Foal watch offline for ${who}.`;
  return `${who}: ${type}.`;
}

export async function foalingDeviceCameras(
  barnId: string,
  cameras: { id: string; name: string; mode: string; sensitivity: string; threshold: number; schedule: unknown; timezone: string; zones: unknown; eventTypes: string[]; watchdogEnabled: boolean; severityOverrides: unknown }[],
) {
  await hydrateBarnWatchMares(barnId);
  const out = [];
  for (const camera of cameras) {
    const watching = camera.mode === "foaling" || (await cameraProducesFoalingAlerts(barnId, camera.id));
    if (!watching) continue;
    const view = await mareWatchView(barnId, camera.id, camera.name);
    const monitoring = getMonitoring(barnId, camera.id);
    const posture = view?.posture ?? "normal";
    const raised = raiseSensitivity(monitoring, posture);
    out.push({
      ...camera,
      mareName: view?.mareName || null,
      pregnancyId: view?.pregnancyId || null,
      memberHorseId: view?.memberHorseId || null,
      dueDate: view?.dueDate || null,
      coverDate: view?.coverDate || null,
      stallionName: view?.stallionName || null,
      gestationDay: view?.gestationDay ?? null,
      daysUntilDue: view?.daysUntilDue ?? null,
      posture,
      postureLabel: view?.postureLabel ?? "Normal",
      sensitivity: raised.sensitivity,
      threshold: raised.threshold,
      callOnWarning: raised.callOnWarning,
      restlessCalls: posture === "high_alert" || posture === "watch_closely",
      upDownCalls: posture === "high_alert" || posture === "watch_closely",
    });
  }
  return out;
}

async function monitoringRowExists(barnId: string, cameraId: string) {
  const found = await supabase.from("barn_watch_monitoring").select("camera_id,mode").eq("stable_id", barnId).eq("camera_id", cameraId).maybeSingle();
  if (found.error || !found.data) return false;
  return true;
}

async function seedSupremeQ(barnId: string) {
  if (barnId !== SUPREME_Q_BARN_ID) return;
  const cameras = camerasForBarn(barnId);
  const stall1 = cameras.find((camera) => camera.id === "foalingstall1");
  const stall2 = cameras.find((camera) => camera.id === "foalingstall2");
  if (stall1 && !(await monitoringRowExists(barnId, "foalingstall1"))) {
    const current = getMonitoring(barnId, "foalingstall1");
    if (current.mode === "watch") setMonitoring(barnId, "foalingstall1", { ...current, mode: "foaling", watchdogEnabled: true });
  }
  if (stall2 && !(await monitoringRowExists(barnId, "foalingstall2"))) {
    const current = getMonitoring(barnId, "foalingstall2");
    if (current.mode !== "watch") setMonitoring(barnId, "foalingstall2", { ...defaultMonitoring("foalingstall2"), ...current, mode: "watch", watchdogEnabled: false });
    else setMonitoring(barnId, "foalingstall2", { ...current, mode: "watch" });
  }
  if (stall1 && !getAssignment(barnId, "foalingstall1")) {
    const picker = await listFoalingPicker(barnId);
    const truge = picker.find((row) => row.source === "foaling_list" && row.mareName.trim().toLowerCase() === "truge")
      ?? picker.find((row) => row.mareName.trim().toLowerCase() === "truge");
    if (truge) {
      await assignCameraMare(barnId, "foalingstall1", {
        memberHorseId: truge.memberHorseId,
        pregnancyId: truge.pregnancyId,
        mareName: truge.mareName,
        stallionName: truge.stallionName,
        coverDate: truge.coverDate,
        dueDate: truge.dueDate,
      });
    }
  }
}
