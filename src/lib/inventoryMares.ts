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
  cover_image_id: string | null;
};

export function isMareSex(sex: string | null | undefined) {
  return FEMALE.has((sex ?? "").trim().toLowerCase());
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

export function toInventoryMare(row: InventoryHorseRow) {
  const sire = (row.sire ?? "").trim();
  const dam = (row.dam ?? "").trim();
  const pedigree: Record<string, string> = {};
  if (sire) pedigree.s = sire;
  if (dam) pedigree.d = dam;
  return {
    id: row.id,
    name: (row.name ?? "").trim(),
    breed: (row.breed ?? "").trim(),
    foaled: row.foaled_year ?? null,
    photo: row.cover_image_id ? `/api/community/media/horse/${row.cover_image_id}` : null,
    sire,
    dam,
    damSire: "",
    pedigree: Object.keys(pedigree).length ? pedigree : null,
    tests: null as Record<string, number> | null,
  };
}
