/**
 * A catalog page is shown or charged only when the parsed page is the same hip the index names
 * and every paragraph is text that was on the PDF.
 */
import { createHash } from "node:crypto";
import { auctionNameKey } from "./facts";
import type { CatalogPage } from "./catalogPage";

export const CATALOG_PARSER_VERSION = "catalog-2";

export type HeaderFacts = {
  hip: string;
  sire: string;
  dam: string;
  sex: string;
  foalingYear: number | null;
};

export type IndexFacts = HeaderFacts;

export type GateResult = { ok: true } | { ok: false; warnings: string[] };

export function sourceChecksum(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

const MONTH = "January|February|March|April|May|June|July|August|September|October|November|December";

/** The foaling year printed on the page. A breeding date (bred to, last service) is not a foal year. */
export function foalingYearOf(text: string): number | null {
  const foaled = text.match(new RegExp(`\\bfoaled\\s+(?:(?:${MONTH})\\s+\\d{1,2},\\s+)?(\\d{4})\\b`, "i"));
  if (foaled) return Number(foaled[1]);
  const withoutBreeding = text.replace(/\b(?:bred to|in foal to|last service|believed in foal|not pregnant|barren)[^\n]*/gi, " ");
  const dated = withoutBreeding.match(new RegExp(`\\b(?:${MONTH})\\s+\\d{1,2},\\s*(\\d{4})\\b`, "i"));
  if (dated) return Number(dated[1]);
  return null;
}

/** Identity printed on the catalog page itself, read from the text layer, not from the index. */
export function headerFromPdfText(text: string): HeaderFacts {
  const head = text.slice(0, 8000);
  const beforeBy = head.split(/\nBy [A-Z]/)[0] ?? head;
  const hip = (head.match(/Hip No\.?\s*(?:Barn\s+\S+\s+)?(\d{1,5}[A-Za-z]?)/i)?.[1] ?? "").toUpperCase();
  const sex = (
    beforeBy.match(/\b(?:Bay|Brown|Chestnut|Gray|Grey|Roan|Black|Sorrel|Palomino|Buckskin|Dun)\b[^\n]{0,40}\b(Filly|Colt|Mare|Gelding|Ridgling|Stallion)\b/i)?.[1]
    ?? beforeBy.match(/\b(Filly|Colt|Mare|Gelding|Ridgling|Stallion)\b/i)?.[1]
    ?? ""
  ).toLowerCase();
  const sire = (head.match(/\n\s*By\s+([A-Z][A-Za-z0-9'’ .()-]{2,80}?)\s*\((\d{4})\)/)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const dam = (head.match(/\n(?:1st dam)\s*\n\s*([A-Z][A-Z0-9'’ .()-]{2,80}?)\s*,\s*by\s+/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
  return { hip, sire, dam, sex, foalingYear: foalingYearOf(beforeBy) };
}

export function factsFromPage(page: CatalogPage): HeaderFacts {
  const year = page.foalingDate ? Number(page.foalingDate.slice(0, 4)) : null;
  return {
    hip: (page.hip ?? "").toUpperCase(),
    sire: page.pedigree?.sire?.name ?? "",
    dam: page.pedigree?.dam?.name ?? "",
    sex: (page.sex ?? "").toLowerCase(),
    foalingYear: Number.isInteger(year) ? year : null,
  };
}

function sameName(a: string, b: string): boolean {
  return auctionNameKey(a) !== "" && auctionNameKey(a) === auctionNameKey(b);
}

function words(text: string): string[] {
  return text
    .replace(/\u2019|\u0092/g, "'")
    .replace(/([A-Za-z])-\s*(?=[A-Za-z])/g, "$1")
    .replace(/,-\s*(?=\d)/g, ",")
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter((word) => word.length >= 4);
}

/** Every significant word of the paragraph appears, in order, in the PDF text. */
function wordsInOrder(paragraph: string, sourceWords: string[]): boolean {
  const need = words(paragraph);
  if (!need.length) return true;
  let at = 0;
  for (const word of sourceWords) {
    if (word === need[at]) at += 1;
    if (at === need.length) return true;
  }
  return false;
}

export function accuracyGate(page: CatalogPage, pdfText: string, index: IndexFacts): GateResult {
  const warnings: string[] = [];
  const header = headerFromPdfText(pdfText);
  const parsed = factsFromPage(page);
  if (!pdfText.trim()) warnings.push("The PDF has no text layer.");
  if (!header.hip || !parsed.hip || header.hip !== parsed.hip || header.hip !== index.hip.toUpperCase())
    warnings.push("Hip number does not match the index and the PDF header.");
  if (!sameName(header.sire, parsed.sire) || !sameName(header.sire, index.sire)) warnings.push("Sire does not match the index and the PDF header.");
  if (!sameName(header.dam, parsed.dam) || !sameName(header.dam, index.dam)) warnings.push("Dam does not match the index and the PDF header.");
  if (!header.sex || header.sex !== parsed.sex || header.sex !== index.sex.toLowerCase())
    warnings.push("Sex does not match the index and the PDF header.");
  if (header.foalingYear == null || header.foalingYear !== parsed.foalingYear || header.foalingYear !== index.foalingYear)
    warnings.push("Foaling year does not match the index and the PDF header.");
  const generations = new Set((page.dams ?? []).filter((dam) => dam.name.trim()).map((dam) => dam.generation));
  if (!generations.has(1) || !generations.has(2)) warnings.push("The page is missing the first or second dam.");
  const sourceWords = words(pdfText);
  for (const paragraph of page.paragraphs ?? []) {
    const text = paragraph.runs.map((run) => run.text).join("");
    if (words(text).length < 2) continue;
    if (!wordsInOrder(text, sourceWords)) warnings.push("A paragraph is not text from the PDF.");
  }
  return warnings.length ? { ok: false, warnings } : { ok: true };
}

/** True when every run's bold flag came from the PDF's own font. Unknown pages are never charged. */
export function emphasisKnown(page: CatalogPage): boolean {
  const paragraphs = page.paragraphs ?? [];
  if (!paragraphs.length) return false;
  return paragraphs.every(
    (paragraph) => paragraph.emphasis !== "unknown" && paragraph.runs.every((run) => run.bold !== null && run.emphasis !== "unknown"),
  );
}

export const BLACK_TYPE_NOTE = "Black type not verified, see official catalog.";

/** Share of paragraph characters that appear, in order, in the PDF text. Passed pages are 100. */
export function textMatchPercent(page: CatalogPage, pdfText: string): number {
  const sourceWords = words(pdfText);
  let total = 0;
  let matched = 0;
  for (const paragraph of page.paragraphs ?? []) {
    const need = words(paragraph.runs.map((run) => run.text).join(""));
    if (!need.length) continue;
    total += need.length;
    let at = 0;
    for (const word of sourceWords) {
      if (word === need[at]) at += 1;
      if (at === need.length) break;
    }
    matched += at;
  }
  if (!total) return 0;
  return Math.round((matched / total) * 1000) / 10;
}
