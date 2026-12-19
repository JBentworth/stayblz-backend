/** Female horses the caller owns or co-owns, shaped for the mating check. Read only. */

const FEMALE = new Set(["filly", "mare", "female"]);

export type InventoryHorseRow = {
  id: string;
  name: string | null;
  breed: string | null;
  sex: string | null;
  foaled_year: number | null;
  sire: string | null;
  dam: string | null;
  dam_sire?: string | null;
  cover_image_id: string | null;
};

export function isMareSex(sex: string | null | undefined) {
  return FEMALE.has((sex ?? "").trim().toLowerCase());
}

/** Blank names and catalog placeholders such as "Pending" are not picker rows. */
export function isPlaceholderHorseName(name: string | null | undefined) {
  const folded = (name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  return !folded || folded === "pending" || folded === "name pending" || folded === "unnamed" || folded === "tbd";
}

export function foldPickerName(name: string | null | undefined) {
  return (name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** One row per horse. Co-ownership can list the same id twice. */
export function uniqueById<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const id = (row.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

/** One row per id, then one row per folded name. */
export function uniqueByIdAndName<T extends { id: string; name?: string | null }>(rows: T[]): T[] {
  const seenId = new Set<string>();
  const seenName = new Set<string>();
  const out: T[] = [];
  for (const row of uniqueById(rows)) {
    const name = foldPickerName(row.name);
    if (!name || isPlaceholderHorseName(row.name) || seenName.has(name) || seenId.has(row.id)) continue;
    seenId.add(row.id);
    seenName.add(name);
    out.push(row);
  }
  return out;
}

export function toInventoryMare(row: InventoryHorseRow) {
  const sire = (row.sire ?? "").trim();
  const dam = (row.dam ?? "").trim();
  const damSire = (row.dam_sire ?? "").trim();
  const pedigree: Record<string, string> = {};
  if (sire) pedigree.s = sire;
  if (dam) pedigree.d = dam;
  if (damSire) pedigree.ds = damSire;
  return {
    id: row.id,
    name: (row.name ?? "").trim(),
    breed: (row.breed ?? "").trim(),
    foaled: row.foaled_year ?? null,
    photo: row.cover_image_id ? `/api/community/media/horse/${row.cover_image_id}` : null,
    sire,
    dam,
    damSire,
    pedigree: Object.keys(pedigree).length ? pedigree : null,
    tests: null as Record<string, number> | null,
  };
}
