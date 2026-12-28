/** Placeholder foal names stay distinguishable on nomination lists and pay pages. */

const PLACEHOLDER = /^(pending|unnamed|tbd|n\/a|unknown)$/i;

export function horseDisplayName(horse: { name?: unknown; sire?: unknown; dam?: unknown; foaledYear?: unknown; foaled_year?: unknown }): string {
  const name = typeof horse.name === "string" ? horse.name.replace(/\s+/g, " ").trim() : "";
  if (name && !PLACEHOLDER.test(name)) return name;
  const sire = typeof horse.sire === "string" ? horse.sire.replace(/\s+/g, " ").trim() : "";
  const dam = typeof horse.dam === "string" ? horse.dam.replace(/\s+/g, " ").trim() : "";
  const yearRaw = horse.foaledYear ?? horse.foaled_year;
  const year = typeof yearRaw === "number" && Number.isInteger(yearRaw) ? String(yearRaw) : "";
  const parents = [sire, dam].filter(Boolean).join(" × ");
  if (parents && year) return `${name || "Pending"} (${parents}, ${year})`;
  if (parents) return `${name || "Pending"} (${parents})`;
  return name || "Pending";
}
