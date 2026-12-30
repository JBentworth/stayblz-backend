/**
 * Printed catalog lines and the structured blocks a frontend needs to redraw the page.
 * Words stay as extracted. Line breaks, indent, and bold spans are kept.
 */
import { catalogDrawnLines } from "../auction/pdfEmphasis";
import { catalogBoldSpans } from "./fonts";
import type { CatalogLine, CatalogSection, CatalogSource, CatalogSpan } from "./model";

export type PrintedLine = {
  text: string;
  indent: number;
  spans: CatalogSpan[];
};

export type LineDiff = {
  differences: number;
  missing: string[];
  extra: string[];
  changed: { index: number; printed: string; generated: string }[];
};

const DAM = /^(1st|2nd|3rd|4th)\s+dam\b/i;
const COVERING = /^(Not mated|Mated to|Barren|Not bred)\b/i;
const FOOTER = /^(Barn\b|Hip No\.?|Breeders['’] Cup|KTDF|\(KTDF\)|Foaled in |Engagements:|ENGAGEMENTS:|Accredited\b|Registered (?:New York|Texas|Florida|in)\b|Embryo transfer|Nominated\b|Eligible\b|Conceived\b|PAGE\s+\d+|QData\b)/i;
const PRODUCE_START = /^(?:\d{4}\b|unnamed\b)/i;

export function canonicalLine(text: string): string {
  return text.replace(/\u0000/g, "").replace(/\u00a0/g, " ").replace(/[ \t]+$/g, "").replace(/^[ \t]+/g, "");
}

/** Non-empty lines from the printed PDF text, in reading order. */
export function printedCatalogLines(text: string): string[] {
  return text
    .replace(/\u0000/g, "")
    .replace(/\f/g, "\n")
    .split(/\n/)
    .map(canonicalLine)
    .filter((line) => line.length > 0);
}

export function lineDiff(generated: string[], printed: string[]): LineDiff {
  const missing: string[] = [];
  const extra: string[] = [];
  const changed: LineDiff["changed"] = [];
  const max = Math.max(generated.length, printed.length);
  for (let i = 0; i < max; i++) {
    const left = generated[i];
    const right = printed[i];
    if (left == null && right != null) missing.push(right);
    else if (right == null && left != null) extra.push(left);
    else if (left !== right) changed.push({ index: i, printed: right ?? "", generated: left ?? "" });
  }
  return { differences: missing.length + extra.length + changed.length, missing, extra, changed };
}

export function flattenBlocks(blocks: CatalogSection[]): string[] {
  return blocks.flatMap((block) => block.lines.map((line) => canonicalLine(line.text))).filter(Boolean);
}

function indentFromX(x: number | undefined, baseX: number, previous: number, continuation: boolean): number {
  if (continuation) return previous;
  if (x == null) return 0;
  const delta = x - baseX;
  if (delta < 8) return 0;
  if (delta < 20) return 1;
  if (delta < 32) return 2;
  return 3;
}

function paintLine(text: string, spans: { text: string; bold: boolean }[] | null, forceBold: boolean): CatalogSpan[] {
  if (forceBold) return [{ text, bold: true, italic: false }];
  if (!spans?.length) return [{ text, bold: false, italic: false }];
  const hay = spans.map((span) => span.text).join("");
  const at = hay.indexOf(text.trim());
  if (at < 0) {
    const bold = spans.some((span) => span.bold && text.includes(span.text.trim()) && span.text.trim().length >= 3);
    return [{ text, bold, italic: false }];
  }
  const out: CatalogSpan[] = [];
  let cursor = 0;
  let offset = 0;
  for (const span of spans) {
    const next = offset + span.text.length;
    if (next <= at) {
      offset = next;
      continue;
    }
    if (offset >= at + text.trim().length) break;
    const start = Math.max(0, at - offset);
    const end = Math.min(span.text.length, at + text.trim().length - offset);
    const piece = span.text.slice(start, end);
    if (piece) {
      const last = out[out.length - 1];
      if (last && last.bold === span.bold) last.text += piece;
      else out.push({ text: piece, bold: span.bold, italic: false });
      cursor += piece.length;
    }
    offset = next;
  }
  if (!out.length) return [{ text, bold: false, italic: false }];
  if (out.map((span) => span.text).join("") !== text && out.map((span) => span.text).join("").trim() === text.trim()) {
    return out;
  }
  return out.length ? out : [{ text, bold: false, italic: false }];
}

function damId(line: string): string | null {
  if (!DAM.test(line)) return null;
  if (/^1st/i.test(line)) return "dam-1";
  if (/^2nd/i.test(line)) return "dam-2";
  if (/^3rd/i.test(line)) return "dam-3";
  return "dam-4";
}

function blockId(line: string, current: string, seenDam: boolean, seenSire: boolean): string {
  if (/^By [A-Z]/.test(line)) return "sire";
  const dam = damId(line);
  if (dam) return dam;
  if (/^RACE RECORD:/i.test(line)) return "race";
  if (/^PRODUCE RECORD:/i.test(line)) return "produce";
  if (COVERING.test(line)) return "covering";
  // Hip and barn at the top of a Fasig page are the header. The same words at the end are the footer.
  if (!seenSire && (/^Hip No/i.test(line) || /^Barn\b/i.test(line) || /^\d{1,5}[A-Za-z]?$/.test(line))) return "header";
  if ((seenDam || seenSire) && FOOTER.test(line)) return "footer";
  if (current === "footer" && !DAM.test(line) && !/^By [A-Z]/.test(line) && !/^RACE RECORD:/i.test(line) && !/^PRODUCE RECORD:/i.test(line)) {
    // Stay in the footer only while the printed line is still a footer line.
    if (FOOTER.test(line) || /^(Barn|Hip No\.?|\d{1,5}[A-Za-z]?|[0-9]+(?:\s*&\s*[0-9]+)*)$/i.test(line)) return "footer";
  }
  if (!seenSire) {
    if (current === "header" && (/^\d{4}$/.test(line) || /\bfoaled\b/i.test(line) || /Colt|Filly|Mare|Gelding|Horse|Ridgling/i.test(line) || /^Consigned by/i.test(line) || /^PAGE\s+\d+/i.test(line))) {
      return "header";
    }
    if (/^[A-Z0-9{(]/.test(line) || /^\(\d{4}\)$/.test(line)) return current === "header" && /^Consigned by/i.test(line) ? "header" : "pedigree";
  }
  return current || "header";
}

function labelOf(id: string): string {
  if (id === "header") return "Header";
  if (id === "pedigree") return "Pedigree";
  if (id === "sire") return "Sire";
  if (id === "covering") return "Covering";
  if (id === "race") return "Race Record";
  if (id === "produce") return "Produce Record";
  if (id === "dam-1") return "1st dam";
  if (id === "dam-2") return "2nd dam";
  if (id === "dam-3") return "3rd dam";
  if (id === "dam-4") return "4th dam";
  if (id === "footer") return "Footer";
  return id;
}

function lineKind(id: string, text: string, indent: number): CatalogLine["kind"] {
  if (id === "footer") return "footer";
  if (id === "header") return "header";
  if (id === "pedigree") return "bracket";
  if (id.startsWith("dam") && indent > 0 && !DAM.test(text)) return "entry";
  if ((id === "produce" || id === "race") && PRODUCE_START.test(text)) return "entry";
  return "lead";
}

/** Group every printed line into sale-book blocks without dropping or rewriting a line. */
export async function blocksFromPrintedPdf(
  text: string,
  pdf: Buffer | null,
  source: CatalogSource,
): Promise<{ blocks: CatalogSection[]; printedLines: string[]; emphasisKnown: boolean }> {
  const printedLines = printedCatalogLines(text);
  const drawn = pdf ? catalogDrawnLines(pdf) : [];
  const bodyXs = drawn.filter((row) => /^(By |1st dam|2nd dam|RACE RECORD|PRODUCE RECORD)/i.test(canonicalLine(row.text))).map((row) => row.x);
  const baseX = bodyXs.length ? Math.min(...bodyXs) : 36;
  const fonts = pdf ? await catalogBoldSpans(pdf).catch(() => null) : null;
  const used = new Set<number>();
  const blocks: CatalogSection[] = [];
  let current = "header";
  let previousIndent = 0;
  let previousText = "";
  let seenDam = false;
  let seenSire = false;

  const push = (id: string, line: CatalogLine) => {
    const last = blocks[blocks.length - 1];
    if (!last || last.id !== id) blocks.push({ id, label: labelOf(id), lines: [line] });
    else last.lines.push(line);
  };

  for (const raw of printedLines) {
    const next = blockId(raw, current, seenDam, seenSire);
    current = next;
    if (current === "sire") seenSire = true;
    if (current.startsWith("dam")) seenDam = true;
    const drawnIndex = drawn.findIndex((row, index) => !used.has(index) && canonicalLine(row.text) === raw);
    if (drawnIndex >= 0) used.add(drawnIndex);
    const continuation = previousText.endsWith("-") || previousText.endsWith(",") || previousText.endsWith(";") || /including--$|winners--$|incl\.--$/.test(previousText);
    const indent = indentFromX(drawnIndex >= 0 ? drawn[drawnIndex]!.x : undefined, baseX, previousIndent, continuation && previousIndent > 0);
    const kind = lineKind(current, raw, indent);
    const forceBold = current === "sire";
    const spans = paintLine(raw, fonts, forceBold);
    push(current, { text: raw, kind, indent: kind === "entry" || continuation ? Math.max(indent, continuation ? previousIndent : indent) : indent, spans, source });
    previousIndent = indent;
    previousText = raw;
  }

  return { blocks, printedLines, emphasisKnown: !!fonts?.some((span) => span.bold) };
}
