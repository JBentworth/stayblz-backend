/**
 * Open one indexed hip. The accuracy gate runs before the page is returned or a card is captured.
 */
import { parseCatalogPage, type CatalogPage, type CatalogSource } from "./catalogPage";
import { unknownCatalogParagraphs, withPdfEmphasis } from "./pdfEmphasis";
import { extractPdfText } from "./pdfText";
import { accuracyGate, CATALOG_PARSER_VERSION, emphasisKnown, sourceChecksum, textMatchPercent, type IndexFacts } from "./catalogAccuracy";
import type { ListedHip } from "./hipCrawl";

export type PreparedPage =
  | { ok: true; page: CatalogPage; sha256: string; parserVersion: string; textMatch: number; emphasisKnown: boolean }
  | { ok: false; warnings: string[]; sha256: string };

export async function prepareCatalogPdf(body: Buffer, index: IndexFacts, source: CatalogSource, officialUrl: string): Promise<PreparedPage> {
  const sha256 = sourceChecksum(body);
  const pdfText = await extractPdfText(body);
  const page = parseCatalogPage(pdfText, source, officialUrl);
  if (!page) return { ok: false, warnings: ["The catalog page could not be read."], sha256 };
  withPdfEmphasis(page, body);
  let gate = accuracyGate(page, pdfText, index);
  if (!gate.ok) {
    page.paragraphs = unknownCatalogParagraphs(page);
    gate = accuracyGate(page, pdfText, index);
  }
  if (!gate.ok) return { ok: false, warnings: gate.warnings, sha256 };
  return { ok: true, page, sha256, parserVersion: CATALOG_PARSER_VERSION, textMatch: textMatchPercent(page, pdfText), emphasisKnown: emphasisKnown(page) };
}

export function indexFacts(row: ListedHip): IndexFacts {
  return { hip: row.hip.toUpperCase(), sire: row.sire, dam: row.dam, sex: row.sex.toLowerCase(), foalingYear: row.foalingYear };
}

export function previewOf(row: { saleName: string; hip: string; sire: string; dam: string; foalingYear: number | null; catalogUrl: string }) {
  return {
    preview: true as const,
    sale: row.saleName,
    hip: row.hip,
    sire: row.sire,
    dam: row.dam,
    foalingYear: row.foalingYear,
    officialUrl: row.catalogUrl,
  };
}
