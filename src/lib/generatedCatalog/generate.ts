/**
 * Assemble a sale-book catalog page from an official printed page or from stored facts.
 * Official recreations keep the book's words, bold, indents, dam generations, and footer.
 * Generated pages use only stored, cited facts. Equibase is never fetched.
 */
import { applyBlackType, buildOwnCatalog, type BuiltCatalog, type BuiltLine } from "../auction/catalogBuild";
import { catalogSubject, inReadingOrder } from "../auction/catalogBuilt";
import { catalogFontSpans } from "../auction/pdfEmphasis";
import { extractPdfText } from "../auction/pdfText";
import { catalogBoldSpans } from "./fonts";
import { parseQhPage } from "../auction/qhParse";
import { buildQhOwn } from "../auction/qhPage";
import { isQhHouse } from "../auction/qhHouses";
import { blocksFromPrintedPdf, flattenBlocks, printedCatalogLines } from "./printed";
import {
  namesMatch,
  type CatalogLine,
  type CatalogPageKind,
  type CatalogSection,
  type CatalogSource,
  type GeneratedCatalogPage,
  type HorseIdentity,
} from "./model";

export type OfficialCatalogInput = {
  pdf?: Buffer | null;
  text?: string;
  identity: HorseIdentity;
  sourceUrl: string;
  sale: string;
  hip: string;
  house: string;
  saleDate?: string | null;
  consignor?: string;
  barn?: string;
};

export type CitedFact = { text: string; source: CatalogSource };

export type StoredDam = {
  generation: 1 | 2 | 3;
  name: string;
  by: string;
  record: string;
  produce: { text: string; source: CatalogSource }[];
  source: CatalogSource;
};

export type StoredCatalogFacts = {
  identity: HorseIdentity;
  sex: string;
  color: string;
  foaled: string;
  breed: string;
  sources: {
    identity: CatalogSource;
    pedigree: CatalogSource;
  };
  pedigree: { role: string; name: string; year: string; source: CatalogSource }[];
  sireParagraph: CitedFact | null;
  dams: StoredDam[];
  raceRecord: CitedFact | null;
  produceRecord: CitedFact | null;
  sale: { sale: string; hip: string; consignor: string; barn: string; source: CatalogSource } | null;
  footer: CitedFact[];
};

const dbSource = (table: string, label: string): CatalogSource => ({ kind: "database", label, url: null, table });

function officialSource(url: string, label: string): CatalogSource {
  return { kind: "official_catalog", label, url };
}

function lineFromBuilt(line: BuiltLine, source: CatalogSource, indent: number): CatalogLine {
  const spans = line.spans.length ? line.spans : [{ text: line.text, bold: false, italic: false }];
  return {
    text: line.text,
    kind: line.kind === "entry" ? "entry" : line.kind === "footer" ? "footer" : "lead",
    indent: line.kind === "entry" ? Math.max(indent, 1) : indent,
    spans: spans.map((span) => ({ text: span.text, bold: !!span.bold, italic: !!span.italic })),
    source,
  };
}

function sectionsFromBuilt(built: BuiltCatalog, source: CatalogSource): CatalogSection[] {
  return built.sections
    .filter((section) => section.text.trim() || section.lines.length)
    .map((section) => ({
      id: section.id,
      label: section.label,
      lines: (section.lines.length ? section.lines : [{ text: section.text, caps: false, kind: "lead" as const, spans: [] }]).map((line) =>
        lineFromBuilt(line, {
          kind: "official_catalog",
          label: section.source.citation || section.source.from || source.label,
          url: section.source.sourceUrl || source.url,
        }, section.id.startsWith("dam") ? 0 : 0),
      ),
    }));
}

function printedSaleBits(text: string, input: OfficialCatalogInput) {
  const consignor = input.consignor || text.match(/Consigned by\s+([^\n]+)/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
  const barn =
    input.barn ||
    text.match(/\nBarn\s*\n\s*([0-9]{1,4}(?:\s*&\s*[0-9]{1,4})*)/i)?.[1]?.replace(/\s+/g, " ").trim() ||
    text.match(/Hip No\.?\s*Barn\s+([0-9]{1,4}(?:\s*&\s*[0-9]{1,4})*)/i)?.[1]?.replace(/\s+/g, "") ||
    "";
  const hip = input.hip || text.match(/Hip No\.?\s*(\d{1,5}[A-Za-z]?)/i)?.[1] || "";
  return { consignor, barn, hip };
}

function footerLines(built: BuiltCatalog, input: OfficialCatalogInput, source: CatalogSource, printedText: string): CatalogLine[] {
  const bits = printedSaleBits(printedText, input);
  const lines: CatalogLine[] = [];
  const printed = [...(built.header.printed ?? [])];
  if (bits.consignor) printed.unshift(`Consigned by ${bits.consignor}`);
  for (const section of built.sections) {
    if (section.id !== "footer") continue;
    for (const line of section.lines) if (line.text.trim()) printed.push(line.text);
  }
  for (const match of printedText.matchAll(/^(?:Breeders['’] Cup nominated\.?|KTDF\.?|\(KTDF\)\.?|Foaled in [^\n]+|Engagements:[^\n]+|ENGAGEMENTS:[^\n]+|Accredited[^\n]+|Registered[^\n]+|Embryo transfer\.?)/gim)) {
    printed.push(match[0].replace(/\s+/g, " ").trim());
  }
  if (bits.barn) printed.push(`Barn ${bits.barn}`);
  if (bits.hip) printed.push(`Hip No. ${bits.hip}`);
  const seen = new Set<string>();
  for (const text of printed.filter(Boolean)) {
    const key = text.replace(/\s+/g, " ").trim();
    if (!key || seen.has(key.toLowerCase())) continue;
    seen.add(key.toLowerCase());
    lines.push({
      text: key,
      kind: "footer",
      indent: 0,
      spans: [{ text: key, bold: false, italic: false }],
      source,
    });
  }
  return lines;
}

function identityFromBuilt(built: BuiltCatalog, fallback: HorseIdentity, printedYear: number | null): HorseIdentity {
  const year = printedYear ?? (built.header.foaled && /^\d{4}$/.test(built.header.foaled) ? Number(built.header.foaled) : fallback.foalYear);
  const sire = built.bracket.find((row) => row.role === "sire")?.name || fallback.sire;
  const dam = built.bracket.find((row) => row.role === "dam")?.name || fallback.dam;
  return {
    name: built.header.name || built.title || fallback.name,
    sire,
    dam,
    foalYear: year,
  };
}

function pageFromBuilt(
  built: BuiltCatalog,
  input: OfficialCatalogInput,
  printedText: string,
  printedYear: number | null,
  emphasisKnown: boolean,
): GeneratedCatalogPage {
  const source = officialSource(input.sourceUrl, `${input.sale || "Sale catalog"} · Hip ${input.hip}`);
  const sections = sectionsFromBuilt(built, source).filter((section) => section.id !== "footer");
  const footer = footerLines(built, input, source, printedText);
  if (footer.length) sections.push({ id: "footer", label: "Footer", lines: footer });
  const sale = built.sales[0];
  const bits = printedSaleBits(printedText, input);
  const identity = identityFromBuilt(built, input.identity, printedYear);
  if (!identity.name || /^(agent|dark bay|bay|chestnut|gray|grey|colt|filly|mare)\b/i.test(identity.name)) {
    identity.name = input.identity.name || identity.name;
  }
  return {
    kind: "official_recreation",
    identity,
    header: {
      name: identity.name || built.header.name || built.title,
      sex: built.header.sex,
      color: built.header.color,
      foaled: built.header.foaled,
      consignor: sale?.consignor || bits.consignor,
      sale: sale?.sale || input.sale,
      hip: bits.hip || sale?.hip || input.hip,
      barn: bits.barn,
      printed: built.header.printed ?? [],
    },
    bracket: built.bracket,
    blocks: sections,
    sections,
    printedLines: printedCatalogLines(printedText),
    officialUrl: input.sourceUrl,
    printedText,
    emphasisKnown,
  };
}

/** Recreate the printed sale-book page. Words are not rewritten. */
export async function recreateOfficialCatalogPage(input: OfficialCatalogInput): Promise<GeneratedCatalogPage | null> {
  if (!input.sourceUrl.startsWith("https://")) return null;
  let text = (input.text ?? "").replace(/\u0000/g, "");
  const pdf = input.pdf && input.pdf.subarray(0, 4).toString("latin1") === "%PDF" ? input.pdf : null;
  if (!text && pdf) text = await extractPdfText(pdf, 500_000);
  if (!text.trim()) return null;

  const qh = isQhHouse(input.house) || /\bSI\s+\d{2,3}\b/.test(text);
  let built: BuiltCatalog | null = null;
  let printedYear: number | null = input.identity.foalYear;
  if (qh) {
    const parsed = parseQhPage(text);
    if (!parsed) return null;
    built = buildQhOwn({
      breed: "QH",
      house: (isQhHouse(input.house) ? input.house : "heritage") as "heritage",
      saleCode: "catalog",
      saleName: input.sale,
      saleYear: input.saleDate ? Number(String(input.saleDate).slice(0, 4)) : new Date().getUTCFullYear(),
      saleDate: input.saleDate ?? null,
      sourceUrl: input.sourceUrl,
      fetchedAt: new Date().toISOString(),
      ...parsed,
    });
    printedYear = parsed.foalingYear ?? printedYear;
    built.header.name = parsed.name || built.header.name;
    built.bracket = [
      { role: "sire", name: parsed.sire, year: "" },
      { role: "dam", name: parsed.dam, year: "" },
      ...built.bracket.filter((row) => row.role !== "sire" && row.role !== "dam"),
    ];
  } else {
    const ordered = inReadingOrder(text);
    const subject = catalogSubject(text) ?? catalogSubject(ordered);
    built = buildOwnCatalog(
      ordered,
      {
        name: subject?.name || input.identity.name,
        sourceUrl: input.sourceUrl,
        fetchedAt: input.saleDate ? `${String(input.saleDate).slice(0, 10)}T00:00:00.000Z` : new Date().toISOString(),
        citation: `${input.sale || "Sale catalog"} · Hip ${input.hip}`,
        sale: {
          sale: input.sale,
          hip: input.hip,
          date: input.saleDate ? String(input.saleDate).slice(0, 10) : "",
          price: "",
          buyer: "",
          consignor: input.consignor || "",
          inFoalTo: "",
          sourceUrl: input.sourceUrl,
          fetchedAt: new Date().toISOString(),
        },
      },
      pdf && ordered === text ? pdf : undefined,
    );
    if (subject) {
      printedYear = subject.year ?? printedYear;
      built.header.name = subject.name || input.identity.name || built.header.name;
      built.header.sex = subject.sex || built.header.sex;
      built.header.foaled = subject.year ? String(subject.year) : built.header.foaled;
      if (!built.bracket.find((row) => row.role === "sire")?.name) {
        built.bracket = [
          { role: "sire", name: subject.sire, year: "" },
          { role: "dam", name: subject.dam, year: "" },
          ...built.bracket,
        ];
      }
    }
  }

  const fonts = pdf ? ((await catalogBoldSpans(pdf).catch(() => null)) ?? (await catalogFontSpans(pdf).catch(() => null))) : null;
  built = applyBlackType(built, fonts);
  const source = officialSource(input.sourceUrl, `${input.sale || "Sale catalog"} · Hip ${input.hip}`);
  const parsed = await blocksFromPrintedPdf(text, pdf, source);
  const page = pageFromBuilt(built, input, text, printedYear, parsed.emphasisKnown || (built.emphasisKnown === true && built.status !== "emphasis-unknown"));
  page.blocks = parsed.blocks;
  page.sections = parsed.blocks;
  page.printedLines = parsed.printedLines;
  page.printedText = parsed.printedLines.join("\n");
  return page;
}

function textLine(text: string, source: CatalogSource, kind: CatalogLine["kind"] = "lead", indent = 0, bold = false): CatalogLine {
  return {
    text,
    kind,
    indent,
    spans: [{ text, bold, italic: false }],
    source,
  };
}

/** Build a sale-book page from stored facts only. Missing facts stay missing. */
export function generateFromStoredFacts(facts: StoredCatalogFacts): GeneratedCatalogPage {
  const sections: CatalogSection[] = [];
  const headerLines: CatalogLine[] = [];
  const title = [facts.color, facts.sex].filter(Boolean).join(" ");
  if (facts.identity.name) headerLines.push(textLine(facts.identity.name, facts.sources.identity, "header"));
  if (title) headerLines.push(textLine(`${title}${facts.identity.foalYear ? `; foaled ${facts.identity.foalYear}` : ""}`, facts.sources.identity, "header"));
  if (facts.sale?.consignor) headerLines.push(textLine(`Consigned by ${facts.sale.consignor}`, facts.sale.source, "header"));
  if (headerLines.length) sections.push({ id: "header", label: "Header", lines: headerLines });

  const bracket = facts.pedigree
    .filter((row) => row.name.trim())
    .map((row) => ({ role: row.role, name: row.name, year: row.year }));
  if (!bracket.find((row) => row.role === "sire") && facts.identity.sire) bracket.unshift({ role: "sire", name: facts.identity.sire, year: "" });
  if (!bracket.find((row) => row.role === "dam") && facts.identity.dam) bracket.push({ role: "dam", name: facts.identity.dam, year: "" });
  if (bracket.length) {
    sections.push({
      id: "pedigree",
      label: "Pedigree",
      lines: bracket.map((row) => textLine(row.name, facts.sources.pedigree, "bracket")),
    });
  }

  if (facts.sireParagraph?.text.trim()) {
    const sireLines = facts.sireParagraph.text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
    sections.push({
      id: "sire",
      label: "Sire",
      lines: sireLines.map((line) => textLine(line, facts.sireParagraph!.source, "lead", 0, true)),
    });
  }

  if (facts.raceRecord?.text.trim()) {
    sections.push({
      id: "race",
      label: "Race Record",
      lines: [textLine(`Race Record: ${facts.raceRecord.text}`, facts.raceRecord.source)],
    });
  }
  if (facts.produceRecord?.text.trim()) {
    sections.push({
      id: "produce",
      label: "Produce Record",
      lines: [textLine(`Produce Record: ${facts.produceRecord.text}`, facts.produceRecord.source)],
    });
  }

  for (const dam of facts.dams) {
    const id = `dam-${dam.generation}`;
    const label = dam.generation === 1 ? "1st dam" : dam.generation === 2 ? "2nd dam" : "3rd dam";
    const lead = [dam.name, dam.by ? `by ${dam.by}` : "", dam.record].filter(Boolean).join(". ").replace(/\.\./g, ".");
    const lines: CatalogLine[] = [];
    if (lead.trim()) lines.push(textLine(lead, dam.source));
    for (const foal of dam.produce) {
      if (!foal.text.trim()) continue;
      lines.push(textLine(foal.text, foal.source, "entry", 1, false));
    }
    if (lines.length) sections.push({ id, label, lines });
  }

  const footer: CatalogLine[] = facts.footer.filter((row) => row.text.trim()).map((row) => textLine(row.text, row.source, "footer"));
  if (facts.sale?.hip) footer.push(textLine(`Hip No. ${facts.sale.hip}`, facts.sale.source, "footer"));
  if (facts.sale?.barn) footer.push(textLine(`Barn ${facts.sale.barn}`, facts.sale.source, "footer"));
  if (footer.length) sections.push({ id: "footer", label: "Footer", lines: footer });

  return {
    kind: "stayblz_generated",
    identity: facts.identity,
    header: {
      name: facts.identity.name,
      sex: facts.sex,
      color: facts.color,
      foaled: facts.foaled || (facts.identity.foalYear ? String(facts.identity.foalYear) : ""),
      consignor: facts.sale?.consignor ?? "",
      sale: facts.sale?.sale ?? "",
      hip: facts.sale?.hip ?? "",
      barn: facts.sale?.barn ?? "",
      printed: headerLines.map((line) => line.text),
    },
    bracket,
    blocks: sections,
    sections,
    printedLines: flattenBlocks(sections),
    officialUrl: facts.sale?.source.url ?? null,
    printedText: flattenBlocks(sections).join("\n"),
    emphasisKnown: true,
  };
}

export function officialIdentityConflict(page: GeneratedCatalogPage, expected: HorseIdentity): boolean {
  if (expected.sire && page.identity.sire && !namesMatch(page.identity.sire, expected.sire)) return true;
  if (expected.dam && page.identity.dam && !namesMatch(page.identity.dam, expected.dam)) return true;
  if (expected.foalYear != null && page.identity.foalYear != null && page.identity.foalYear !== expected.foalYear) return true;
  if (expected.name && page.identity.name && !/^unnamed\b/i.test(expected.name) && !namesMatch(page.identity.name, expected.name)) {
    const unnamedPage = /^(dark bay|bay|chestnut|gray|grey|colt|filly)/i.test(page.identity.name);
    return !unnamedPage;
  }
  return false;
}

export function databaseSource(table: string, label: string): CatalogSource {
  return dbSource(table, label);
}

export type { CatalogPageKind };
