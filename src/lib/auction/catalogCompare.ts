/**
 * Compare a horse's own catalog wording with a page built from other horses' pages.
 * A longer produce record or a sire paragraph that grew is an update, not a miss.
 */
import { buildOwnCatalog, completeFromFamily, type BuiltCatalog, type FamilySource } from "./catalogBuild";

export type SectionVerdict = "exact" | "updated" | "wrong" | "missing";

export function normalizeCatalogText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function sectionTexts(page: BuiltCatalog | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const section of page?.sections ?? []) {
    const text = normalizeCatalogText(section.text);
    if (text) out[section.id] = text;
  }
  return out;
}

function digitsToMark(value: string): string {
  return value.replace(/\$[\d,]+/g, "$#").replace(/\b\d[\d,]*/g, "#");
}

function sharedPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/** exact, updated (newer book, same family), wrong, or missing. An empty book section is not scored. */
function stripDamLead(value: string): string {
  return value.replace(/^(?:1st|2nd|3rd|4th) dam\s*/i, "");
}

export function scoreCatalogText(book: string, composed: string): SectionVerdict {
  const left = stripDamLead(normalizeCatalogText(book));
  const right = stripDamLead(normalizeCatalogText(composed));
  if (!left) return "exact";
  if (!right) return "missing";
  if (left === right) return "exact";
  if (digitsToMark(left) === digitsToMark(right)) return "updated";
  const short = left.length < right.length ? left : right;
  const long = left.length < right.length ? right : left;
  if (short.length >= 40 && long.includes(short)) return "updated";
  const prefix = sharedPrefix(left, right);
  if (prefix >= 80 && prefix / Math.min(left.length, right.length) >= 0.5) return "updated";
  const leftName = leadName(left);
  const rightName = leadName(right);
  if (leftName.length >= 3 && leftName === rightName) return "updated";
  return "wrong";
}

/** The stallion after "By", or the mare at the start of a dam line. */
function leadName(text: string): string {
  const cleaned = text.replace(/\s+si\s+\d{2,3}\b/gi, "");
  const stop = String.raw`(?:\s*\(|,|\.)`;
  const by = cleaned.match(new RegExp(`^by\\s+([a-z][a-z'’. -]{2,40}?)${stop}`, "i"));
  const raw = by?.[1] ?? cleaned.match(new RegExp(`^(?:(?:1st|2nd|3rd|4th)\\s+dam\\s+)?([a-z][a-z'’. -]{2,40}?)${stop}`, "i"))?.[1] ?? "";
  return raw.replace(/\s+/g, " ").trim().toLowerCase();
}

export function compareCatalogPages(book: BuiltCatalog, composed: BuiltCatalog | null): { id: string; verdict: SectionVerdict; book: string; composed: string }[] {
  const original = sectionTexts(book);
  const again = sectionTexts(composed);
  const ids = ["sire", "dam-1", "dam-2", "dam-3", "dam-4", "produce"].filter((id) => original[id]);
  return ids.map((id) => ({
    id,
    verdict: scoreCatalogText(original[id] ?? "", again[id] ?? ""),
    book: original[id] ?? "",
    composed: again[id] ?? "",
  }));
}

/**
 * Hide this horse's own catalog page and build one from relatives only.
 * A full sibling can supply every section. A maternal half supplies dam sections.
 * A paternal half supplies the sire paragraph. The dam's own page shifts dam sections up.
 */
export function composeFromRelatives(
  own: BuiltCatalog,
  family: FamilySource[],
  parents: { sire: string; dam: string; name?: string },
): BuiltCatalog {
  const ownUrls = new Set(own.sections.map((section) => section.source.sourceUrl).filter(Boolean));
  const others = family.filter((source) => source.sourceUrl && !ownUrls.has(source.sourceUrl));
  const skeleton = buildOwnCatalog(
    [`By ${parents.sire}`, "1st dam", `${parents.dam}.`].join("\n"),
    { name: parents.name || own.title || "", sourceUrl: "", fetchedAt: "", unnamed: !(parents.name || own.title) },
  );
  return completeFromFamily(skeleton, others);
}
