/**
 * A catalog page is shown or charged only when the parsed page is the same hip the index names
 * and every paragraph is text that was on the PDF.
 */
import { createHash } from "node:crypto";
import { auctionNameKey } from "./facts";
import type { CatalogPage } from "./catalogPage";

export const CATALOG_PARSER_VERSION = "catalog-1";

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

/** Identity printed on the catalog page itself, read from the text layer, not from the index. */
export function headerFromPdfText(text: string): HeaderFacts {
  const head = text.slice(0, 6000);
  const hip = (head.match(/Hip No\.?\s*(?:Barn\s+\S+\s+)?(\d{1,5}[A-Za-z]?)/i)?.[1] ?? "").toUpperCase();
  const sex = (head.match(/\b(Filly|Colt|Mare|Gelding|Ridgling|Stallion|Horse)\b/i)?.[1] ?? "").toLowerCase();
  const dated = head.match(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*(\d{4})\b/i);
  const sire = (head.match(/\nBy\s+([A-Z][A-Za-z0-9'’ .()-]{2,80}?)\s+\((\d{4})\)/)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const dam = (head.match(/\n(?:1st dam)\s*\n\s*([A-Z][A-Z0-9'’ .-]{2,80}?)\s*,\s*by\s+/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
  return { hip, sire, dam, sex, foalingYear: dated ? Number(dated[1]) : null };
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

function loose(text: string): string {
  return text
    .replace(/\u2019|\u0092/g, "'")
    .replace(/([A-Za-z])-\s+(?=[A-Za-z])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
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
  if ((page.paragraphs ?? []).some((paragraph) => paragraph.emphasis === "unknown" || paragraph.runs.some((run) => run.bold === null || run.emphasis === "unknown")))
    warnings.push("Font emphasis could not be read from the PDF.");
  const source = loose(pdfText);
  for (const paragraph of page.paragraphs ?? []) {
    const text = loose(paragraph.runs.map((run) => run.text).join(""));
    if (text.length < 2) continue;
    if (!source.includes(text)) warnings.push("A paragraph is not text from the PDF.");
  }
  return warnings.length ? { ok: false, warnings } : { ok: true };
}

/** Share of paragraph characters that appear, in order, in the PDF text. Passed pages are 100. */
export function textMatchPercent(page: CatalogPage, pdfText: string): number {
  const source = loose(pdfText);
  let total = 0;
  let matched = 0;
  for (const paragraph of page.paragraphs ?? []) {
    const text = loose(paragraph.runs.map((run) => run.text).join(""));
    if (!text) continue;
    total += text.length;
    if (source.includes(text)) matched += text.length;
  }
  if (!total) return 0;
  return Math.round((matched / total) * 1000) / 10;
}
