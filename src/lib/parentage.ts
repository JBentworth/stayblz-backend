import { namesMatch } from "./nominationEligibility";

/**
 * A parent name for the page. The stored value is left as the owner or a matcher wrote it.
 * A horse listed as its own sire or dam is not shown as parentage.
 */
export function parentForDisplay(horseName: string, parent: unknown): string {
  const value = typeof parent === "string" ? parent.trim() : "";
  if (!value || namesMatch(horseName, value)) return "";
  return value;
}

/** Drop sire or dam values that are the horse itself. Other fields are kept. */
export function withoutSelfParent(horseName: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  if (typeof out.sire === "string" && !parentForDisplay(horseName, out.sire)) delete out.sire;
  if (typeof out.dam === "string" && !parentForDisplay(horseName, out.dam)) delete out.dam;
  return out;
}

/**
 * A save that sends a blank sire or dam keeps an owner-entered self-reference.
 * The page hides it; the row is not rewritten to empty just because the page did.
 */
export function preserveEnteredParentage(
  horseName: string,
  stored: { sire?: string | null; dam?: string | null; dam_sire?: string | null },
  update: Record<string, unknown>,
) {
  for (const column of ["sire", "dam", "dam_sire"] as const) {
    if (!(column in update)) continue;
    const next = typeof update[column] === "string" ? update[column].trim() : "";
    const prev = typeof stored[column] === "string" ? stored[column].trim() : "";
    if (!next && prev && !parentForDisplay(horseName, prev)) update[column] = stored[column];
  }
}
