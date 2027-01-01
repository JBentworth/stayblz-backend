import type { Request } from "express";
import { presentTrainer } from "./inventoryTrainer";
import { inventoryPedigree } from "./horsePedigree";
import { barnTrainingStatus } from "./barnStatus";
import { isUuid, type StableRequest } from "../middleware/stable";
import { supabase } from "./supabase";
import { racingAge, utahToday } from "./appTime";
export const scope = (req: Request) => req as StableRequest;
// Preserve PostgreSQL's microseconds; converting through Date would truncate
// the cursor and skip messages sharing the same millisecond.
export function messageCursor(value: unknown) {
  if (typeof value !== "string") return null;
  const parts = value.split("|");
  if (parts.length !== 2) return null;
  const [time, id] = parts;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(time) ||
    !Number.isFinite(Date.parse(time)) ||
    !isUuid(id)
  ) return null;
  return { time, id };
}
export function text(value: unknown, max: number, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    throw new Error("invalid_input");
  return value.trim();
}
function number(value: unknown, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  )
    throw new Error("invalid_input");
  return value;
}
export class HorseInputError extends Error {}
const blankHorseField = (value: unknown) => value === undefined || value === null || value === "";
function horseText(value: unknown, max: number, label: string, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) throw new HorseInputError(`Enter the ${label}.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HorseInputError(`The ${label} can be up to ${max} characters.`);
  return trimmed;
}
function horseNumber(value: unknown, min: number, max: number, label: string, fallback: number) {
  // Live Add a horse sends "" for a blank age or saddlecloth on a client's horse.
  if (blankHorseField(value)) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
    throw new HorseInputError(`Enter a valid ${label}.`);
  return value;
}
export function horseInput(value: Record<string, unknown>) {
  const date = horseText(
    value.acquiredAt,
    10,
    "acquired date",
    utahToday(),
  );
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw new HorseInputError("Enter a valid acquired date.");
  // Whose horse it is (boss, 2026-11-29: "label a horse in the stable as a client's horse"). Older clients that don't
  // send it save the stable's own horse.
  const ownership = value.ownership === undefined ? "stable" : value.ownership;
  if (ownership !== "stable" && ownership !== "client") throw new HorseInputError("Choose whose horse this is.");
  const rawClient = value.clientName;
  if (rawClient !== undefined && rawClient !== null && typeof rawClient !== "string") throw new HorseInputError("Enter the client's name.");
  // A blank (or spaces-only) client name just means "not added yet".
  const clientName = ownership === "client" && typeof rawClient === "string" && rawClient.trim() ? horseText(rawClient, 120, "client's name") : "";
  // The client can also be someone on the team (user, 2026-12-01). The route checks membership and sets the name.
  const rawUser = value.clientUserId;
  if (rawUser !== undefined && rawUser !== null && rawUser !== "" && !isUuid(rawUser)) throw new HorseInputError("Choose someone on this team.");
  const clientUserId = ownership === "client" && typeof rawUser === "string" && isUuid(rawUser) ? rawUser.toLowerCase() : null;
  const rawBilling = value.billingClientId;
  if (rawBilling !== undefined && rawBilling !== null && rawBilling !== "" && !isUuid(rawBilling)) throw new HorseInputError("Choose a Barn Office client.");
  const billingClientId = typeof rawBilling === "string" && isUuid(rawBilling) ? rawBilling.toLowerCase() : rawBilling === undefined ? undefined : null;
  return {
    horseName: horseText(value.horseName, 120, "horse name"),
    breed: horseText(value.breed, 80, "breed"),
    age: horseNumber(value.age, 0, 50, "age", 0),
    sex: horseText(value.sex, 30, "sex", "Not recorded"),
    status: horseText(value.status, 40, "status", "Active"),
    ownership,
    clientName,
    clientUserId,
    billingClientId,
    stable: horseText(value.stable, 100, "barn or location label", "Stable"),
    valueUsd: horseNumber(value.valueUsd, 0, 1e12, "estimated value", 0),
    acquiredAt: date,
    saddlecloth: horseNumber(value.saddlecloth, 0, 99, "saddlecloth", 0),
    silksColor: "#365b43",
    coatColor: "#704a32",
    maneColor: "#2f261e",
    blaze: false,
  };
}
export function trackingInput(value: Record<string, unknown>) {
  const allowed = [
    "Race ready",
    "In training",
    "Recovering",
    "Entered",
    "Resting",
  ];
  const status = text(value.status, 40, "Resting");
  if (!allowed.includes(status)) throw new Error("invalid_input");
  const field = (v: unknown, max: number) => (v === "" ? "" : text(v, max, ""));
  return {
    status,
    condition: number(value.condition, 0, 100, 0),
    trainer: field(value.trainer, 120),
    jockey: field(value.jockey, 120),
    form: field(value.form, 80),
    lastWorkout: field(value.lastWorkout, 200),
    nextRace:
      value.nextRace === null ||
      value.nextRace === "" ||
      value.nextRace === undefined
        ? null
        : text(value.nextRace, 200),
    location: field(value.location, 120),
  };
}
/**
 * A stable horse's details as the browser sees them. Its photo (`inventory.photo` = storage path, type, version) only
 * goes out as `photoVersion`: the picture is read from /api/inventory-photos/:id/:version. Rows saved before
 * 2026-11-30 have no ownership: they're the stable's own horses.
 */
function shownInventory(inventory: any) {
  const { photo, trainer, ...rest } = inventory ?? {};
  const details = presentTrainer(trainer);
  const pedigree = inventoryPedigree(inventory);
  const foalYear = typeof rest.foalYear === "number" ? rest.foalYear : typeof rest.foaledYear === "number" ? rest.foaledYear : null;
  const computedAge = racingAge(foalYear);
  return {
    ...rest,
    ...(computedAge != null ? { age: computedAge, foalYear } : {}),
    ownership: rest.ownership === "client" ? "client" : "stable",
    clientName: rest.ownership === "client" && typeof rest.clientName === "string" ? rest.clientName : "",
    clientUserId: rest.ownership === "client" && isUuid(rest.clientUserId) ? rest.clientUserId : null,
    billingClientId: isUuid(rest.billingClientId) ? rest.billingClientId : null,
    photoVersion: typeof photo?.version === "string" ? photo.version : null,
    sire: pedigree.sire,
    dam: pedigree.dam,
    damSire: pedigree.damSire,
    ...(Object.keys(details).length ? { trainer: details } : {}),
  };
}
export const inventoryRecord = (row: any) => {
  const shown = shownInventory(row.inventory);
  const status = barnTrainingStatus(row.inventory, row.tracking);
  return { id: row.id, ...shown, status, trainingStatus: status };
};

type ClientShown = { clientUserId: string | null; clientName: string };
/**
 * A client linked to a team member shows that member's current name. Someone who has left the team is shown by the
 * name saved with the horse, no longer linked. If the team can't be read, the records go out as saved: the list never
 * fails because of this lookup.
 */
export async function withClientMembers<T extends ClientShown>(stableId: string, records: T[]): Promise<T[]> {
  if (!records.some((r) => r.clientUserId)) return records;
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("user_id,display_name")
    .eq("stable_id", stableId);
  if (error || !Array.isArray(data)) return records;
  const names = new Map(data.map((m: any) => [m.user_id as string, m.display_name as string]));
  return records.map((r) => {
    if (!r.clientUserId) return r;
    const name = names.get(r.clientUserId);
    return name === undefined ? { ...r, clientUserId: null } : { ...r, clientName: name };
  });
}
/** The team member a client horse is linked to, or null when they aren't on this stable's team. */
export async function teamMember(stableId: string, userId: string) {
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("user_id,display_name")
    .eq("stable_id", stableId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.user_id as string, displayName: data.display_name as string } : null;
}
export const trackerRecord = (row: any) => {
  const status = barnTrainingStatus(row.inventory, row.tracking);
  return {
    id: row.id,
    ...shownInventory(row.inventory),
    ...row.tracking,
    status,
    trainingStatus: status,
    name: row.inventory.horseName,
  };
};
export const postRecord = (row: any) => ({
  id: row.id,
  author: row.author,
  role: row.role,
  body: row.body,
  createdAt: row.created_at,
});
export function participantIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 29 || !value.every(isUuid))
    throw new Error("invalid_input");
  return [...new Set(value)];
}
