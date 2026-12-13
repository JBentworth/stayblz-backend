/**
 * The catalog sheet a buyer sees. Family words stay the PDF's words.
 * Bold and capitals come from the PDF's fonts. If those fonts cannot be read, the sheet is plain
 * and points at the official catalog.
 */
import type { CatalogParagraph } from "./pdfEmphasis";
import type { BuiltCatalogPage } from "./catalogFamily";

export type SheetSpan = { text: string; bold: boolean; caps: boolean };
export type SheetBlock = { role: string; spans: SheetSpan[] };

export type CatalogSheet = {
  emphasisKnown: boolean;
  officialUrl: string;
  note: string | null;
  blocks: SheetBlock[];
};

type Mark = { ch: string; bold: boolean; caps: boolean };

export function catalogSheet(page: BuiltCatalogPage, paragraphs: CatalogParagraph[] | null, officialUrl: string): CatalogSheet {
  const known = !!paragraphs?.some((paragraph) => paragraph.runs.some((run) => run.bold !== null));
  const tape = known && paragraphs ? tapeOf(paragraphs) : [];
  let aligned = known;
  const blocks: SheetBlock[] = [
    { role: "logo", spans: [{ text: "Stayblz", bold: true, caps: false }] },
    { role: "label", spans: [{ text: page.label, bold: false, caps: false }] },
    { role: "asof", spans: [{ text: page.asOfLabel, bold: false, caps: false }] },
    { role: "title", spans: [{ text: page.header.name, bold: true, caps: true }] },
    {
      role: "meta",
      spans: [{ text: [page.header.year, page.header.sex].filter(Boolean).join(" "), bold: false, caps: false }],
    },
    { role: "by", spans: [{ text: page.header.sire ? `By ${page.header.sire}` : "", bold: true, caps: false }] },
    { role: "out", spans: [{ text: page.header.dam ? `Out of ${page.header.dam}` : "", bold: false, caps: false }] },
    { role: "pedigree", spans: pedigreeSpans(page) },
  ];
  for (const section of page.sections) {
    if (section.role === "sire" && page.header.sire && !section.text.toLowerCase().includes(page.header.sire.toLowerCase().slice(0, 8))) continue;
    const painted = paintText(section.text, tape);
    if (known && !painted.matched) aligned = false;
    blocks.push({
      role: section.role,
      spans: known && painted.matched ? painted.spans : [{ text: section.text, bold: false, caps: false }],
    });
    blocks.push({ role: "asof", spans: [{ text: section.asOfLabel, bold: false, caps: false }] });
  }
  const emphasisKnown = known && aligned;
  if (!emphasisKnown) {
    blocks.push({
      role: "note",
      spans: [{ text: `Black type not verified, see official catalog. ${officialUrl}`, bold: false, caps: false }],
    });
  }
  return { emphasisKnown, officialUrl, note: emphasisKnown ? null : "Black type not verified, see official catalog.", blocks };
}

function pedigreeSpans(page: BuiltCatalogPage): SheetSpan[] {
  const first = page.sections.find((section) => section.role === "1st");
  const second = page.sections.find((section) => section.role === "2nd");
  const damBy = first?.text.match(/,\s*by\s+([^.\n]+)/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const secondName = second?.text.match(/(?:1st|2nd|3rd)\s+dam\s+([^,\n]+)/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const lines = [
    page.header.sire ? `Sire  ${page.header.sire}` : "",
    page.header.name,
    page.header.dam ? `Dam  ${page.header.dam}` : "",
    damBy ? `Dam's sire  ${damBy}` : "",
    secondName ? `2nd dam  ${secondName}` : "",
  ].filter(Boolean);
  return [{ text: lines.join("\n"), bold: false, caps: false }];
}

function tapeOf(paragraphs: CatalogParagraph[]): Mark[] {
  const tape: Mark[] = [];
  for (const paragraph of paragraphs) {
    for (const run of paragraph.runs) {
      const caps = run.caps && run.bold === true;
      const bold = run.bold === true;
      for (const ch of run.text) tape.push({ ch, bold, caps });
    }
    tape.push({ ch: "\n", bold: false, caps: false });
  }
  return tape;
}

export function paintText(text: string, tape: Mark[]): { spans: SheetSpan[]; matched: boolean } {
  if (!tape.length) return { spans: [{ text, bold: false, caps: false }], matched: false };
  const bits: Array<{ key: string; bold: boolean; caps: boolean }> = [];
  let current = "";
  let bold = false;
  let caps = false;
  const flush = () => {
    const key = current.replace(/[^a-z0-9]+/gi, "").toLowerCase();
    if (key) bits.push({ key, bold, caps });
    current = "";
  };
  for (const mark of tape) {
    if (/\s/.test(mark.ch)) {
      flush();
      continue;
    }
    if (current && (mark.bold !== bold || mark.caps !== caps)) flush();
    bold = mark.bold;
    caps = mark.caps;
    current += mark.ch;
  }
  flush();
  const parts = text.split(/(\s+)/);
  const spans: SheetSpan[] = [];
  let cursor = 0;
  let looked = 0;
  let hit = 0;
  for (const part of parts) {
    const key = part.replace(/[^a-z0-9]+/gi, "").toLowerCase();
    if (key.length < 3) {
      pushSpan(spans, part, false, false);
      continue;
    }
    looked += 1;
    let found = -1;
    for (let i = cursor; i < bits.length; i++) {
      if (bits[i]!.key === key || (key.length >= 4 && bits[i]!.key.includes(key))) {
        found = i;
        break;
      }
    }
    const style = found >= 0 ? bits[found]! : null;
    if (style) {
      hit += 1;
      cursor = found + 1;
    }
    pushSpan(spans, part, !!style?.bold, !!style?.caps);
  }
  return { spans, matched: looked > 0 && hit / looked >= 0.6 };
}

function pushSpan(spans: SheetSpan[], text: string, bold: boolean, caps: boolean) {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && last.bold === bold && last.caps === caps) last.text += text;
  else spans.push({ text, bold, caps });
}
