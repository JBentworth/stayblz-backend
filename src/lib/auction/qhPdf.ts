/**
 * A Quarter Horse catalog page, read back from the sale PDF.
 * The printed chart puts each sire above his dam. Bold and black faces are the black type.
 */
import type { BuiltCatalog, BuiltSpan } from "./catalogBuild";
import { catalogFontSpans } from "./pdfEmphasis";
import { qhNameKey } from "./qhParse";

export type QhPlace = { name: string; y: number };
export type QhRun = { text: string; bold: boolean };
export type QhPdfPage = { places: QhPlace[]; runs: QhRun[] };

const PAIR_ROLES = [
  ["ss", "sd"],
  ["ds", "dd"],
  ["sss", "ssd"],
  ["sds", "sdd"],
  ["dss", "dsd"],
  ["dds", "ddd"],
] as const;

function tidy(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function sameName(a: string, b: string): boolean {
  const left = qhNameKey(a);
  return left.length > 1 && left === qhNameKey(b);
}

/** The higher printed name is the sire. A missing position leaves the pair as the text read it. */
export function orderQhBracket(bracket: BuiltCatalog["bracket"], places: QhPlace[]): BuiltCatalog["bracket"] {
  const yOf = (name: string) => places.find((place) => sameName(place.name, name))?.y;
  const next = bracket.map((row) => ({ ...row }));
  for (const [sireRole, damRole] of PAIR_ROLES) {
    const sire = next.find((row) => row.role === sireRole);
    const dam = next.find((row) => row.role === damRole);
    if (!sire || !dam) continue;
    const sireY = yOf(sire.name);
    const damY = yOf(dam.name);
    if (sireY == null || damY == null || sireY <= damY) continue;
    const name = sire.name;
    const year = sire.year;
    sire.name = dam.name;
    sire.year = dam.year;
    dam.name = name;
    dam.year = year;
  }
  return next;
}

function paintLine(text: string, runs: QhRun[]): BuiltSpan[] {
  const flat = tidy(text);
  const bold = new Array(flat.length).fill(false);
  for (const run of runs) {
    if (!run.bold) continue;
    const needle = tidy(run.text);
    if (needle.length < 2) continue;
    let from = 0;
    while (from < flat.length) {
      const at = flat.indexOf(needle, from);
      if (at < 0) break;
      for (let i = at; i < at + needle.length; i++) bold[i] = true;
      from = at + needle.length;
    }
  }
  if (!bold.some(Boolean)) return [{ text, bold: false, italic: false }];
  const spans: BuiltSpan[] = [];
  let start = 0;
  for (let i = 1; i <= flat.length; i++) {
    if (i < flat.length && bold[i] === bold[start]) continue;
    spans.push({ text: flat.slice(start, i), bold: bold[start] === true, italic: false });
    start = i;
  }
  return spans.filter((span) => span.text);
}

/** Put the PDF's own bold runs onto the page. The words stay the catalog text. */
export function paintQhBlackType(built: BuiltCatalog, runs: QhRun[]): BuiltCatalog {
  if (!runs.some((run) => run.bold)) return built;
  return {
    ...built,
    sections: built.sections.map((section) => ({
      ...section,
      lines: section.lines.map((line) => ({ ...line, spans: paintLine(line.text, runs) })),
    })),
    emphasisKnown: true,
    status: built.status === "blocked" ? built.status : "ok",
  };
}

type PdfItem = { str?: string; transform?: number[] };

async function pdfPages(pdf: Buffer): Promise<{ getPage: (n: number) => Promise<{ getTextContent: (options: object) => Promise<{ items: PdfItem[] }> }>; numPages: number }> {
  const pdfjs = require("pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js") as {
    getDocument: (data: Uint8Array) => { promise: Promise<{ getPage: (n: number) => Promise<{ getTextContent: (options: object) => Promise<{ items: PdfItem[] }> }>; numPages: number }> };
  };
  return pdfjs.getDocument(new Uint8Array(pdf)).promise;
}

async function pageItems(pdf: Buffer, pageNo: number): Promise<PdfItem[]> {
  const doc = await pdfPages(pdf);
  if (pageNo > doc.numPages) return [];
  const page = await doc.getPage(pageNo);
  const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: true });
  return content.items;
}

function itemPlaces(items: PdfItem[]): QhPlace[] {
  const places: QhPlace[] = [];
  let inChart = true;
  for (const item of items) {
    const text = tidy(item.str ?? "");
    if (/^By\s+[A-Z]/.test(text)) inChart = false;
    if (!inChart || !text || item.transform == null) continue;
    // PDF y grows upward. Store the distance from the top so the smaller value is the higher horse.
    const y = -item.transform[5]!;
    const names = text.replace(/[{}]/g, " ").match(/[A-Z][A-Za-z0-9'.’-]+(?:\s+[A-Za-z0-9'.’-]+){0,6}(?:\s+SI\s+\d{2,3}|\s+TB)?/g) ?? [];
    for (const name of names) {
      const clean = tidy(name);
      if (clean.length < 3 || places.some((place) => sameName(place.name, clean))) continue;
      places.push({ name: clean, y });
    }
  }
  return places;
}

/** One printed page: chart positions, and each text run with its font weight. */
export async function readQhPdfPage(pdf: Buffer, pageNo: number): Promise<QhPdfPage | null> {
  if (pageNo < 1 || pdf.subarray(0, 4).toString("latin1") !== "%PDF") return null;
  try {
    const items = await pageItems(pdf, pageNo);
    const pageText = tidy(items.map((item) => item.str ?? "").join(" "));
    const places = itemPlaces(items);
    const spans = await catalogFontSpans(pdf);
    const runs = (spans ?? [])
      .filter((span) => {
        const needle = tidy(span.text);
        return needle.length >= 2 && pageText.includes(needle);
      })
      .map((span) => ({ text: span.text, bold: span.bold }));
    if (!places.length && !runs.some((run) => run.bold)) return null;
    return { places, runs };
  } catch {
    return null;
  }
}

/** Find the printed page for this hip when the index has no page number. */
export async function findQhPdfPage(pdf: Buffer, hip: string, name: string): Promise<number> {
  try {
    const doc = await pdfPages(pdf);
    const hipNo = hip.replace(/^0+/, "");
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const items = await pageItems(pdf, pageNo);
      const text = items.map((item) => item.str ?? "").join(" ");
      if (!text.includes("1st dam")) continue;
      if (name && text.includes(name) && new RegExp(`\\b${hipNo}\\b`).test(text)) return pageNo;
    }
  } catch {
    return 0;
  }
  return 0;
}

export function applyQhPdfPage(built: BuiltCatalog, pdfPage: QhPdfPage): BuiltCatalog {
  const bracket = orderQhBracket(built.bracket, pdfPage.places);
  return paintQhBlackType({ ...built, bracket }, pdfPage.runs);
}
