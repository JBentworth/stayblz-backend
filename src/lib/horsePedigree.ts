/**
 * Sire, dam, and dam's sire for horse cards. JSON uses sire, dam, and damSire.
 * Marketplace listings keep broodmareSire as well, because that is the stored catalog name.
 */
import { parentForDisplay } from "./parentage";
import { supabase } from "./supabase";

export type HorsePedigree = { sire: string; dam: string; damSire: string };

const text = (value: unknown, max = 120) => {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
};

export function pedigreeOf(row: Record<string, unknown> | null | undefined, horseName = ""): HorsePedigree {
  const src = row ?? {};
  const name = horseName || text(src.name ?? src.horseName ?? src.horse_name ?? src.displayName);
  return {
    sire: parentForDisplay(name, src.sire ?? src.sireName ?? src.sire_name),
    dam: parentForDisplay(name, src.dam ?? src.damName ?? src.dam_name),
    damSire: parentForDisplay(name, src.damSire ?? src.dam_sire ?? src.damsire ?? src.broodmareSire ?? src.broodmare_sire),
  };
}

export function withPedigree<T extends Record<string, unknown>>(horse: T, extra?: Record<string, unknown> | null): T & HorsePedigree {
  const name = text(horse.name ?? horse.horseName ?? horse.horse_name ?? horse.displayName);
  const own = pedigreeOf(horse, name);
  const more = extra ? pedigreeOf(extra, name) : { sire: "", dam: "", damSire: "" };
  return {
    ...horse,
    sire: own.sire || more.sire,
    dam: own.dam || more.dam,
    damSire: own.damSire || more.damSire,
  };
}

export function inventoryPedigree(inventory: unknown): HorsePedigree {
  const row = inventory && typeof inventory === "object" ? (inventory as Record<string, unknown>) : {};
  const trainer = row.trainer && typeof row.trainer === "object" ? (row.trainer as Record<string, unknown>) : {};
  return pedigreeOf(
    {
      name: row.horseName ?? row.name,
      sire: row.sire || trainer.sire,
      dam: row.dam || trainer.dam,
      damSire: row.damSire || trainer.damSire || row.dam_sire || trainer.dam_sire,
    },
    text(row.horseName ?? row.name),
  );
}

async function rowsById(table: "owner_horses" | "racing_horses", ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, HorsePedigree>();
  if (!unique.length) return map;
  const { data, error } = await supabase.from(table).select("id,name,sire,dam,dam_sire").in("id", unique).limit(unique.length);
  if (error || !data) return map;
  for (const row of data) map.set(String(row.id), pedigreeOf(row as Record<string, unknown>, text(row.name)));
  return map;
}

export const ownerPedigreeById = (ids: string[]) => rowsById("owner_horses", ids);
export const racingPedigreeById = (ids: string[]) => rowsById("racing_horses", ids);

/** Fill sire/dam/damSire on community horse chips from one owner_horses read. */
export async function fillOwnerHorsePedigree<T extends { id?: unknown }>(horses: T[]): Promise<(T & HorsePedigree)[]> {
  const found = await ownerPedigreeById(horses.map((horse) => String(horse.id ?? "")).filter(Boolean));
  return horses.map((horse) => withPedigree(horse as T & Record<string, unknown>, found.get(String(horse.id ?? "")) ?? null));
}

/** Fill damSire on racing search hits. The RPC already returns sire and dam. */
export async function fillRacingHorsePedigree<T extends { id?: unknown }>(horses: T[]): Promise<(T & HorsePedigree)[]> {
  const found = await racingPedigreeById(horses.map((horse) => String(horse.id ?? "")).filter(Boolean));
  return horses.map((horse) => withPedigree(horse as T & Record<string, unknown>, found.get(String(horse.id ?? "")) ?? null));
}
