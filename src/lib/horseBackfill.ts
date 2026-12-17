import { parentForDisplay } from "./parentage";

/**
 * A gallops link used to write the breed "Thoroughbred" over the owner's breed.
 * Restore Quarter Horse only when a Quarter Horse fact the sync does not write is still on the row:
 * ownership breed, an AQHA registry, or a confirmed Quarter Horse catalog hip.
 * A Thoroughbred the owner entered and then linked is left alone.
 */
export type BreedRow = {
  breed: string | null;
  formfav_code: string | null;
  ownership_breed: string | null;
  registry: string | null;
  qhCatalog: boolean;
};

export function quarterHorseOverwritten(row: BreedRow): boolean {
  if (row.formfav_code !== "gallops") return false;
  if ((row.breed ?? "").trim() !== "Thoroughbred") return false;
  return row.ownership_breed === "quarter_horse" || row.registry === "AQHA" || row.qhCatalog;
}

/** The stored dam is the horse's own name. An empty dam is not. */
export function damIsSelf(row: { name: string | null; dam: string | null }): boolean {
  const dam = typeof row.dam === "string" ? row.dam.trim() : "";
  if (!dam) return false;
  return parentForDisplay(row.name ?? "", dam) === "";
}
