/**
 * A Stayblz catalog page is rebuilt from catalog words. The auction house's page image is never the page.
 * A section's text is a slice of the source, with line breaks and hyphenation joined. Words are not rewritten.
 * Sales stay off the pedigree. Bold spans come from the PDF's own font names, one span at a time.
 */
import { catalogDrawnLines, catalogParagraphsFromPdf, type CatalogRun } from "./pdfEmphasis";
import { asOfLabel, crossCheckSection, isCatalogDate, sectionCompareKey, textIsPrefix, type SectionSourceRef } from "./catalogReconcile";

export type SourceMark = {
  sourceUrl: string;
  fetchedAt: string;
  from: string;
  citation: string;
  /** Catalog date of this section, `YYYY-MM-DD`, `YYYY-MM`, or `Month YYYY`. */
  date?: string;
};

export type PageStatus = "ok" | "emphasis-unknown" | "blocked";

export type OfficialLink = { url: string; sale: string; hip: string };

export const EMPHASIS_UNKNOWN_NOTE = "Black type not verified, see official catalog.";

/** One stretch of a line. Bold and italic come from that stretch's font, not from the words. */
export type BuiltSpan = { text: string; bold: boolean; italic: boolean };

/** `lead` is flush (the sire, a dam's own record, a race year, a produce year). `entry` is one offspring under a dam. */
export type BuiltLine = { text: string; caps: boolean; kind: "lead" | "entry" | "footer"; spans: BuiltSpan[] };

export type BuiltSection = {
  id: string;
  label: string;
  /** Source slice, including its printed label. */
  text: string;
  /** Display lines. Joined with a space, they equal `text` once the printed label is removed. */
  lines: BuiltLine[];
  /** Set when a relative's page cannot supply this section. */
  missing: string;
  /** Catalog date of the section that won. Empty until a sale date is known. */
  asOf: string;
  /** "current as of October 15, 2024". */
  asOfLabel?: string;
  /** Every catalog date kept when a newer book only added produce or earnings. */
  dates?: string[];
  source: SourceMark;
};

export type CatalogSale = {
  sale: string;
  hip: string;
  date: string;
  price: string;
  buyer: string;
  consignor: string;
  inFoalTo: string;
  sourceUrl: string;
  fetchedAt: string;
};

export type BuiltCatalog = {
  identity: "exact" | "suggested";
  note: string;
  title: string;
  header: {
    name: string;
    sex: string;
    color: string;
    foaled: string;
    state: string;
    printed: string[];
    /** The book's own title line when it is not the registered name, such as "Dark Bay or Brown Colt". */
    bookTitle: string;
    /** AQHA number printed under the name. */
    registration: string;
    breed: "TB" | "QH";
    source: SourceMark;
  };
  bracket: { role: string; name: string; year: string }[];
  sections: BuiltSection[];
  sectionSources: { section: string; relative: string; sourceUrl: string }[];
  sales: CatalogSale[];
  /** ok, a visible emphasis note, or blocked with the official link only. */
  status?: PageStatus;
  emphasisKnown?: boolean;
  /** False when emphasis is unread, the page is blocked, or a catalog date is missing. */
  chargeable?: boolean;
  /** Why a blocked page shows no pedigree. Empty when the page is shown. */
  blockedReason?: "" | "conflict" | "undated" | "shifted-index";
  official?: OfficialLink[];
  /** Server bookkeeping. The page the buyer sees uses status, note, and emphasisKnown. */
  internal?: { blackType?: "unknown" };
};

export type CatalogAsk = { name: string; sire: string; dam: string; year: number | null; sex?: string; color?: string };

export type CatalogTextPage = {
  name: string;
  sire: string;
  dam: string;
  year: number | null;
  namedOnPage: boolean;
  relation: "self" | "full_sibling" | "maternal_half" | "paternal_half" | "dam";
  text: string;
  sourceUrl: string;
  fetchedAt: string;
  citation?: string;
  /** Catalog or sale date, when the caller knows it. A fetch time is not a catalog date. */
  catalogDate?: string;
};

const MARKS = ["1st dam", "2nd dam", "3rd dam", "4th dam", "Race Record:", "Produce Record:"] as const;
/** The printed capital matters: "Dam of 6 registered foals" belongs to the dam, "Registered Texas-bred" is the footer. */
const FOOTER_AT = /Breeders['’] Cup nominated|KTDF\.|(?:Engagements|ENGAGEMENTS):|\b(?:Accredited|ACCREDITED|Foaled in|FOALED IN|Registered|REGISTERED|Conceived|CONCEIVED) |(?:Embryo transfer|EMBRYO TRANSFER)\b/;

/**
 * Join a hyphen that exists only because a PDF text run wrapped onto the next line.
 * "Rancho Ber-\nnardo" becomes "Rancho Bernardo". A hyphen that is part of the word stays.
 * A line break between two real words becomes one space.
 */
export function normalizeCatalogText(text: string): string {
  return text
    .replace(/\u0000/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    // "2-" + "year-old" and "Half-" + "sister" keep their hyphen. "$641,-" + "700" is one amount, $641,700.
    .replace(/([\d)]|\b(?:[Hh]alf|[Tt]hree-quarter))-\r?\n\s*(?=[a-z])/g, "$1-")
    .replace(/,-\r?\n\s*(?=\d{3}\b)/g, ",")
    .replace(/S\.-\r?\n\s*(?=R\b)/g, "S.-")
    .replace(/-\r?\n\s*(?=[a-z])/g, "")
    .replace(/[ \t]*\r?\n[ \t]*/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

type Parts = {
  header: string;
  sire: string;
  dams: { generation: 1 | 2 | 3 | 4; text: string }[];
  race: string;
  produce: string;
  footer: string;
};

export function catalogParts(text: string): Parts {
  const flat = normalizeCatalogText(text);
  const cuts: { key: string; at: number }[] = [];
  for (const key of MARKS) {
    const at = flat.toLowerCase().indexOf(key.toLowerCase());
    if (at >= 0) cuts.push({ key, at });
  }
  cuts.sort((a, b) => a.at - b.at);
  const byAt = flat.search(/\bBy [A-Z]/);
  const header = flat.slice(0, byAt >= 0 ? byAt : cuts[0]?.at ?? flat.length).trim();
  const sireEnd = cuts.find((cut) => cut.key.endsWith("dam"))?.at ?? flat.length;
  const sire = byAt >= 0 ? flat.slice(byAt, sireEnd).trim() : "";
  const dams: Parts["dams"] = [];
  const footerAt = flat.search(FOOTER_AT);
  const slice = (at: number) => {
    const nextCut = cuts.find((cut) => cut.at > at)?.at ?? flat.length;
    const end = footerAt > at ? Math.min(nextCut, footerAt) : nextCut;
    return flat.slice(at, end).trim();
  };
  for (const generation of [1, 2, 3, 4] as const) {
    const key = damLabel(generation);
    const start = cuts.find((cut) => cut.key.toLowerCase() === key.toLowerCase());
    if (!start) continue;
    dams.push({ generation, text: slice(start.at) });
  }
  const raceAt = cuts.find((cut) => cut.key === "Race Record:");
  const produceAt = cuts.find((cut) => cut.key === "Produce Record:");
  const race = raceAt ? slice(raceAt.at) : "";
  const produce = produceAt ? slice(produceAt.at).replace(/\s+\d{1,2}-\d{2}\s*$/, "").trim() : "";
  const footer = footerAt >= 0 ? flat.slice(footerAt).replace(/\s+\d{1,2}-\d{2}\s*$/, "").replace(/\s+QData\b[\s\S]*$/, "").trim() : "";
  return { header, sire, dams, race, produce, footer };
}

export function buildOwnCatalog(
  text: string,
  meta: { name: string; sourceUrl: string; fetchedAt: string; unnamed?: boolean; sale?: CatalogSale | null; citation?: string; color?: string },
  pdf?: Buffer,
): BuiltCatalog {
  const parts = catalogParts(text);
  const from = meta.unnamed ? "This yearling page" : meta.name || "This catalog page";
  const source = mark(meta.sourceUrl, meta.fetchedAt, from, meta.citation || "");
  const headerBits = headerFacts(parts.header, meta.name);
  const fromPdf = pdf ? sectionsFromPdf(pdf, source) : null;
  const sections = orderSections(fromPdf ?? sectionsFromParts(parts, source));
  return {
    identity: "exact",
    note: meta.unnamed ? "Sold as an unnamed yearling" : "",
    title: meta.name || headerBits.name,
    header: {
      ...headerBits,
      name: meta.name || headerBits.name,
      color: meta.color || headerBits.color,
      printed: printedSubject(text),
      bookTitle: bookTitleOf(text, meta.name || headerBits.name),
      registration: registrationOf(pdf),
      breed: /\bSI\s+\d+\b/.test(text) ? "QH" : "TB",
      source,
    },
    bracket: withDamYear(bracketNames(text).length >= 6 ? bracketNames(text) : bracketFromPage(pdf, text), text),
    sections,
    sectionSources: sections.map((section) => ({ section: section.label, relative: from, sourceUrl: meta.sourceUrl })),
    sales: meta.sale ? [meta.sale] : [],
  };
}

/** Drop a leading "1st dam" when the section label already says that. */
export function stripCatalogLead(label: string, text: string): string {
  const body = text.replace(/^(?:1st|2nd|3rd|4th)\s+dam\s+/i, "");
  const lead = label.trim();
  if (!lead) return body.trim();
  const escaped = lead.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body.replace(new RegExp(`^${escaped}\\s+`, "i"), "").trim();
}

/** The hip viewer's sire paragraph and dam sections, taken from the generated page. */
export function pedigreeFrom(built: Pick<BuiltCatalog, "sections">): {
  sireParagraph: string;
  dams: { label: string; paragraphs: { indentLevel: number; runs: { text: string; bold: boolean }[] }[]; sourceUrl: string }[];
} {
  const section = (id: string) => built.sections.find((row) => row.id === id && row.text.trim());
  const sire = section("sire");
  const dams = ["dam-1", "dam-2", "dam-3", "dam-4"].flatMap((id) => {
    const row = section(id);
    if (!row) return [];
    const runs = runsOf(row);
    if (!runs.length) return [];
    return [{
      label: row.label,
      paragraphs: [{ indentLevel: 0, runs }],
      sourceUrl: row.source.sourceUrl,
    }];
  });
  return { sireParagraph: sire?.text ?? "", dams };
}

function runsOf(section: BuiltSection): { text: string; bold: boolean }[] {
  const runs: { text: string; bold: boolean }[] = [];
  const bold = section.id === "sire";
  for (const line of section.lines) {
    if (runs.length && line.text) runs.push({ text: " ", bold: false });
    const spans = line.spans.length ? line.spans : [{ text: line.text, bold: false, italic: false }];
    for (const span of spans) if (span.text) runs.push({ text: span.text, bold: bold || span.bold });
  }
  if (!runs.length && section.text) runs.push({ text: section.text, bold });
  if (runs[0]) runs[0] = { ...runs[0], text: stripCatalogLead(section.label, runs[0].text) };
  return runs.filter((run) => run.text);
}

/**
 * Bold spans come from the PDF's font weight. When that weight cannot be read, every span stays plain.
 * All-caps names are not black type. The page then carries a visible note and is never charged.
 * A sire paragraph whose own font is bold stays bold.
 */
export function applyBlackType(built: BuiltCatalog, items: { text: string; bold: boolean }[] | null): BuiltCatalog {
  const needles = [...new Set((items ?? []).filter((item) => item.bold && item.text.trim().length >= 3).map((item) => item.text))];
  const fonts = needles.length > 0;
  const sections = built.sections.map((section) => {
    if (!fonts) return plainSection(section);
    if (section.id === "sire") return forceBold(section);
    if (!section.id.startsWith("dam")) return section;
    return paintNeedles(section, needles);
  });
  const note = built.note.split(EMPHASIS_UNKNOWN_NOTE).join("").replace(/\s{2,}/g, " ").trim();
  return {
    ...built,
    note: fonts ? note : [note, EMPHASIS_UNKNOWN_NOTE].filter(Boolean).join(" "),
    sections,
    status: fonts ? "ok" : "emphasis-unknown",
    emphasisKnown: fonts,
    chargeable: fonts && built.status !== "blocked",
    internal: fonts ? undefined : { blackType: "unknown" },
  };
}

function plainSection(section: BuiltSection): BuiltSection {
  const lines = (section.lines.length ? section.lines : [{ text: section.text, caps: false, kind: "lead" as const, spans: [] }]).map((line) => ({
    ...line,
    spans: [{ text: line.text, bold: false, italic: false }],
  }));
  return { ...section, lines };
}

function forceBold(section: BuiltSection): BuiltSection {
  const lines = (section.lines.length ? section.lines : [{ text: section.text, caps: true, kind: "lead" as const, spans: [] }]).map((line) => ({
    ...line,
    spans: [{ text: line.text, bold: true, italic: false }],
  }));
  return { ...section, lines };
}

function paintNeedles(section: BuiltSection, needles: string[], flag = ""): BuiltSection {
  const lines = section.lines.map((line) => {
    const spans = splitBold(line.text, needles);
    return spans.length ? { ...line, spans } : line;
  });
  const from = flag && !section.source.from.includes(flag) ? [section.source.from, flag].filter(Boolean).join(" · ") : section.source.from;
  return { ...section, lines, source: { ...section.source, from } };
}

function splitBold(text: string, needles: string[]): BuiltSpan[] {
  const sorted = [...new Set(needles.filter((needle) => needle.trim().length >= 3))].sort((a, b) => b.length - a.length);
  const spans: BuiltSpan[] = [];
  let index = 0;
  while (index < text.length) {
    const found = sorted.find((needle) => text.startsWith(needle, index));
    if (found) {
      spans.push({ text: found, bold: true, italic: false });
      index += found.length;
      continue;
    }
    let next = text.length;
    for (const needle of sorted) {
      const at = text.indexOf(needle, index);
      if (at >= 0 && at < next) next = at;
    }
    spans.push({ text: text.slice(index, next), bold: false, italic: false });
    index = next;
  }
  return spans.filter((span) => span.text);
}

export function rebuildCatalog(ask: CatalogAsk, pages: CatalogTextPage[], sale?: CatalogSale | null): BuiltCatalog | null {
  const own = pages.find((page) => page.relation === "self" || (page.namedOnPage && namesMatch(page.name, ask.name)));
  if (own) return buildOwnCatalog(own.text, { name: ask.name || own.name, sourceUrl: own.sourceUrl, fetchedAt: own.fetchedAt, sale });
  const unnamed = pages.find((page) => !page.namedOnPage && namesMatch(page.sire, ask.sire) && namesMatch(page.dam, ask.dam) && (ask.year == null || page.year == null || page.year === ask.year));
  if (unnamed) {
    return buildOwnCatalog(unnamed.text, { name: ask.name, sourceUrl: unnamed.sourceUrl, fetchedAt: unnamed.fetchedAt, unnamed: true, sale });
  }
  const full = pages.find((page) => page.relation === "full_sibling");
  const maternal = pages.find((page) => page.relation === "maternal_half");
  const paternal = pages.find((page) => page.relation === "paternal_half");
  const dam = pages.find((page) => page.relation === "dam");
  if (!full && !maternal && !paternal && !dam) return null;
  const sections: BuiltSection[] = [];
  const sectionSources: BuiltCatalog["sectionSources"] = [];
  const take = (page: CatalogTextPage, ids: string[]) => {
    const parts = catalogParts(page.text);
    const mark = sourceMark(page, `${page.name} · ${relativeLabel(page.relation)}`);
    for (const section of sectionsFromParts(parts, mark)) {
      if (!ids.includes(section.id)) continue;
      sections.push(section);
      sectionSources.push({ section: section.label, relative: mark.from, sourceUrl: page.sourceUrl });
    }
    return parts;
  };
  let bracket: BuiltCatalog["bracket"] = [];
  if (full) {
    take(full, ["sire", "dam-1", "dam-2", "dam-3"]);
    bracket = bracketNames(full.text);
  } else {
    if (paternal) {
      take(paternal, ["sire"]);
      bracket = bracketNames(paternal.text).filter((row) => row.role.startsWith("sire"));
    }
    if (maternal) take(maternal, ["dam-1", "dam-2", "dam-3"]);
    if (dam) {
      const parts = catalogParts(dam.text);
      const mark = sourceMark(dam, `${dam.name} · dam's page`);
      for (const row of parts.dams) {
        const generation = (row.generation + 1) as 2 | 3 | 4 | 5;
        if (generation > 4) continue;
        const label = damLabel(generation);
        sections.push(section(`dam-${generation}`, label, row.text.replace(/^(1st|2nd|3rd) dam/i, label), mark));
        sectionSources.push({ section: label, relative: mark.from, sourceUrl: dam.sourceUrl });
      }
      const first = `1st dam ${dam.name}${dam.sire ? `, by ${dam.sire}` : ""}.`;
      sections.unshift(section("dam-1", "1st dam", first, mark));
      sectionSources.unshift({ section: "1st dam", relative: `${dam.name} · moved up from her own page`, sourceUrl: dam.sourceUrl });
    }
  }
  const produce = sections.find((row) => row.id === "dam-1");
  if (produce && ask.name && !produce.text.toLowerCase().includes(ask.name.toLowerCase())) {
    const added = `${ask.name}${ask.sire ? ` (by ${ask.sire})` : ""}.`;
    produce.text = `${produce.text} ${added}`.trim();
    produce.lines = linesFor(produce.id, produce.text);
    const listed = sectionSources.find((row) => row.section === produce.label);
    if (listed) listed.relative = `${listed.relative}; ${ask.name} added so the produce record includes this horse`;
  }
  for (const row of sections) {
    if (row.id === "dam-1" && row.source.fetchedAt.startsWith("2011")) row.asOf = "2011 source";
  }
  const newer = pages
    .filter((page) => page.fetchedAt > (full?.fetchedAt || maternal?.fetchedAt || paternal?.fetchedAt || dam?.fetchedAt || ""))
    .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  for (const page of newer) {
    const fresh = catalogParts(page.text).dams.find((row) => row.generation === 1);
    if (!fresh) continue;
    const next = section("dam-1", "1st dam", fresh.text, sourceMark(page, `${page.name} · newer produce`));
    const index = sections.findIndex((row) => row.id === "dam-1");
    const current = index >= 0 ? sections[index] : undefined;
    const agreed = agreeSection(
      current,
      next,
      catalogDay(current?.source.date || current?.asOf || "") || catalogDay(current?.source.fetchedAt || ""),
      catalogDay(page.catalogDate || "") || catalogDay(page.fetchedAt),
    );
    if ("block" in agreed) {
      return blockCatalog(
        {
          identity: "suggested",
          note: "",
          title: ask.name,
          header: {
            name: ask.name,
            sex: ask.sex || "",
            color: ask.color || "",
            foaled: ask.year ? String(ask.year) : "",
            state: "",
            printed: [],
            bookTitle: "",
            registration: "",
            breed: "TB",
            source: sourceMark(full || maternal || paternal || dam, "Rebuilt from a relative"),
          },
          bracket: [],
          sections: [],
          sectionSources: [],
          sales: sale ? [sale] : [],
        },
        agreed.block,
        pages.map((item) => ({ url: item.sourceUrl, sale: item.citation || item.name, hip: "" })),
      );
    }
    if (index >= 0) sections[index] = agreed.section;
    else sections.push(agreed.section);
    const listed = sectionSources.find((row) => row.section === "1st dam");
    if (listed) {
      listed.relative = `${page.name} · newer produce`;
      listed.sourceUrl = page.sourceUrl;
    }
  }
  noteMissing(sections, sectionSources, "race", "Not available from relatives. A relative's race record is not this horse's.");
  noteMissing(sections, sectionSources, "produce", "Not available from relatives. No relative's page prints this horse's produce record.");
  const headerPage = full || maternal || paternal || dam;
  return {
    identity: "suggested",
    note: "",
    title: ask.name,
    header: {
      name: ask.name,
      sex: ask.sex || "",
      color: ask.color || "",
      foaled: ask.year ? String(ask.year) : "",
      state: "",
      printed: [],
      bookTitle: "",
      registration: "",
      breed: "TB",
      source: sourceMark(headerPage, "Rebuilt from a relative"),
    },
    bracket: bracket.map((row) => ({ ...row, year: row.year || "" })),
    sections,
    sectionSources,
    sales: sale ? [sale] : [],
  };
}

export type FamilySource = {
  relation: "full_sibling" | "maternal_half" | "paternal_half" | "dam" | "sire_book" | "second_dam_foal" | "third_dam_foal";
  name: string;
  sire: string;
  dam: string;
  sourceUrl: string;
  /** The date a reader should see: a sale day, or a catalog date such as `March 2023`. Never empty when the book has a year. */
  sourceDate: string;
  /** `YYYY-MM-DD` or `YYYY-MM`, used only to pick the newer book. */
  sortDate?: string;
  sale: string;
  hip: string;
  foalingYear: number | null;
  sections: BuiltSection[];
  bracket: BuiltCatalog["bracket"];
};

const BOOK_ORDER = ["sire", "dam-1", "dam-2", "dam-3", "dam-4", "race", "produce", "footer"];

/** Sire, then 1st dam through 4th dam, no matter which source arrived first. */
export function orderSections<T extends { id: string }>(sections: T[]): T[] {
  return [...sections].sort((a, b) => {
    const left = BOOK_ORDER.indexOf(a.id);
    const right = BOOK_ORDER.indexOf(b.id);
    return (left < 0 ? 99 : left) - (right < 0 ? 99 : right);
  });
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_INDEX: Record<string, string> = {
  jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June",
  jul: "July", aug: "August", sep: "September", oct: "October", nov: "November", dec: "December",
};
const KEENELAND_MONTH: Record<string, string> = { "2": "September", "3": "November", "4": "January", "6": "April" };

/** The catalog or sale date. A fetched timestamp is not used. */
export function catalogDate(row: { sale_date?: string | null; sale_name?: string; catalog_url?: string; foaling_year?: number | null }): string {
  const filed = row.sale_date ? String(row.sale_date).slice(0, 10) : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(filed)) return filed;
  const fasig = (row.catalog_url ?? "").match(/\/catalogs\/(20\d{2})\/(\d{2})(\d{2})\//);
  if (fasig) {
    const month = Number(fasig[2]);
    const day = Number(fasig[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${fasig[1]}-${fasig[2]}-${fasig[3]}`;
  }
  const code = `${row.catalog_url ?? ""} ${row.sale_name ?? ""}`.match(/\bk([2346])(\d{2})\b/i);
  if (code) {
    const month = KEENELAND_MONTH[code[1]];
    const year = 2000 + Number(code[2]);
    if (month && year >= 2000 && year <= 2099) return `${month} ${year}`;
  }
  const blob = `${row.sale_name ?? ""} ${row.catalog_url ?? ""}`;
  const month = blob.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*/i);
  const year = blob.match(/20\d{2}/)?.[0];
  if (month && year) return `${MONTH_INDEX[month[1].slice(0, 3).toLowerCase()] ?? ""} ${year}`.trim();
  if (year) return year;
  return row.foaling_year ? String(row.foaling_year) : "";
}

/** `YYYY-MM-DD` or `YYYY-MM` so a March 2023 book sorts before an October 2024 book. */
export function catalogSort(row: { sale_date?: string | null; sale_name?: string; catalog_url?: string; foaling_year?: number | null }): string {
  const shown = catalogDate(row);
  if (/^\d{4}-\d{2}-\d{2}/.test(shown)) return shown.slice(0, 10);
  const named = shown.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})$/);
  if (named) return `${named[2]}-${String(MONTH_NAMES.indexOf(named[1]) + 1).padStart(2, "0")}`;
  return shown;
}

const TRAILING_DATE = /\s*·\s*(?:\d{4}-\d{2}-\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2}|20\d{2})\s*$/;

/** The sale date stays on fetchedAt. The label the page prints does not repeat it. */
export function sourceLabel(value: string): string {
  let next = value.split(EMPHASIS_UNKNOWN_NOTE).join("");
  while (TRAILING_DATE.test(next)) next = next.replace(TRAILING_DATE, "");
  return next.replace(/\s*·\s*$/, "").replace(/\s{2,}/g, " ").trim();
}

/** A section taken from this hip's own book, not from a relative. The sale date is not in this line. */
export function ownCatalogFrom(name: string, row: { sale_name?: string; hip?: string; sale_date?: string | null; catalog_url?: string; foaling_year?: number | null }): string {
  const book = [prettySale(row.sale_name || ""), row.hip ? `Hip ${row.hip}` : ""].filter(Boolean).join(" ");
  return sourceLabel([name, "own catalog page", book].filter(Boolean).join(" · "));
}

const BRACKET_ROLES = ["sire", "ss", "sss", "ssd", "sd", "sds", "sdd", "dam", "ds", "dss", "dsd", "dd", "dds", "ddd"];
const SIRE_ROLES = new Set(["sire", "ss", "sss", "ssd", "sd", "sds", "sdd"]);

/**
 * A full printed page. The horse's own words stay. A thin sire line is replaced by the newest
 * yearling book of that sire. A maternal half or full sibling supplies the dam sections, and the
 * newest of those refreshes the 1st dam's produce record. The dam's own page moves each dam
 * section up one generation. A paternal half never supplies a dam section.
 */
export function completeFromFamily(page: BuiltCatalog, family: FamilySource[]): BuiltCatalog {
  const sections = page.sections.map((section) => ({ ...section }));
  const put = (section: BuiltSection) => {
    const index = sections.findIndex((row) => row.id === section.id);
    if (index >= 0) sections[index] = section;
    else sections.push(section);
  };
  const have = (id: string) => sections.some((row) => row.id === id && row.text.trim().length > 40);
  const newest = (relations: FamilySource["relation"][]) =>
    family.filter((row) => relations.includes(row.relation)).sort((a, b) => sortableDate(b).localeCompare(sortableDate(a)));
  const copy = (source: FamilySource, section: BuiltSection, id: string, label: string): BuiltSection => {
    const text = id === section.id ? section.text : section.text.replace(/^(?:1st|2nd|3rd|4th) dam/i, label);
    const mark = familyMark(source);
    const when = mark.date || "";
    return {
      ...section,
      id,
      label,
      text,
      lines: section.lines.length && id === section.id ? section.lines : [{ text, caps: false, kind: "lead", spans: [{ text, bold: false, italic: false }] }],
      source: mark,
      missing: "",
      asOf: when,
      asOfLabel: when ? asOfLabel(when) : "",
      dates: when ? [when] : [],
    };
  };
  if (!have("sire")) {
    for (const source of newest(["sire_book", "paternal_half", "full_sibling"])) {
      const section = source.sections.find((row) => row.id === "sire" && row.text.trim().length > 40);
      if (!section) continue;
      put(copy(source, section, "sire", "Sire"));
      break;
    }
  }
  const printedProduce = (section: BuiltSection | undefined) => !!section && /dam of \d|registered foals/i.test(section.text);
  const ownDam = sections.find((row) => row.id === "dam-1");
  for (const source of newest(["full_sibling", "maternal_half"])) {
    const section = source.sections.find((row) => row.id === "dam-1" && printedProduce(row));
    if (!section) continue;
    if (printedProduce(ownDam) && sortableDate(source) < (ownDam?.source.fetchedAt ?? "")) continue;
    put(copy(source, section, "dam-1", "1st dam"));
    break;
  }
  for (const id of ["dam-2", "dam-3"] as const) {
    if (have(id)) continue;
    const label = id === "dam-2" ? "2nd dam" : "3rd dam";
    let placed = false;
    for (const source of newest(["full_sibling", "maternal_half"])) {
      const section = source.sections.find((row) => row.id === id && row.text.trim().length > 40);
      if (!section) continue;
      put(copy(source, section, id, label));
      placed = true;
      break;
    }
    if (placed) continue;
    const damPage = newest(["dam"])[0];
    const shifted = id === "dam-2" ? "dam-1" : "dam-2";
    const section = damPage?.sections.find((row) => row.id === shifted && row.text.trim().length > 20);
    if (damPage && section) put(copy(damPage, section, id, label));
  }
  for (const [fromId, id, label] of [["dam-2", "dam-3", "3rd dam"], ["dam-3", "dam-4", "4th dam"]] as const) {
    if (sections.some((row) => row.id === id && row.text.trim().length > 40)) continue;
    for (const source of newest(["second_dam_foal"])) {
      const section = source.sections.find((row) => row.id === fromId && row.text.trim().length > 20);
      if (!section) continue;
      put(copy(source, section, id, label));
      break;
    }
  }
  if (!sections.some((row) => row.id === "dam-3" && row.text.trim().length > 40)) {
    for (const source of newest(["third_dam_foal"])) {
      const section = source.sections.find((row) => row.id === "dam-1" && row.text.trim().length > 20);
      if (!section) continue;
      put(copy(source, section, "dam-3", "3rd dam"));
      break;
    }
  }
  if (!sections.some((row) => row.id === "dam-3" && row.text.trim())) {
    const chart = newest(["full_sibling", "maternal_half", "dam"])[0];
    const named = chart?.bracket.find((row) => row.role === "ddd" && row.name.trim());
    if (chart && named) {
      const text = named.name.trim();
      put({
        id: "dam-3",
        label: "3rd dam",
        text,
        lines: [{ text, caps: false, kind: "lead", spans: [{ text, bold: false, italic: false }] }],
        source: familyMark(chart, "pedigree chart"),
        missing: "",
        asOf: "",
      });
    }
  }
  const ordered = orderSections(sections).map((section) => {
    const text = stripCatalogLead(section.label, section.text);
    return text === section.text ? section : { ...section, text };
  });
  const audited = auditFamily(page, ordered, family);
  if ("block" in audited) return blockCatalog(page, audited.block, audited.official);
  const bracket = mergeBracket(page.bracket, { ...page, sections: audited.sections }, family);
  return {
    ...page,
    sections: audited.sections,
    bracket,
    sectionSources: audited.sections.map((section) => ({
      section: section.label,
      relative: section.source.from,
      sourceUrl: section.source.sourceUrl,
    })),
  };
}

const BLOCK_NOTE: Record<"conflict" | "undated" | "shifted-index", string> = {
  conflict: "Two catalogs disagree on this page. See the official catalog.",
  undated: "This page has no catalog date. See the official catalog.",
  "shifted-index": "This catalog listing does not name the dam. See the official catalog.",
};

/** A page that must not show pedigree text. The official catalog links are the whole answer. */
export function blockCatalog(page: BuiltCatalog, reason: "conflict" | "undated" | "shifted-index", official: OfficialLink[]): BuiltCatalog {
  const links = official.filter((link) => link.url.startsWith("https://") || link.url.startsWith("http://"));
  return {
    ...page,
    status: "blocked",
    emphasisKnown: false,
    chargeable: false,
    blockedReason: reason,
    note: BLOCK_NOTE[reason],
    official: links,
    sections: [],
    sectionSources: [],
    bracket: [],
  };
}

function catalogDay(value: string): string {
  const date = value.trim();
  if (isCatalogDate(date)) return date;
  const day = date.slice(0, 10);
  return isCatalogDate(day) && !date.includes("T") ? day : "";
}

function withSectionDates(section: BuiltSection, dates: string[], asOf: string): BuiltSection {
  const when = asOf && isCatalogDate(asOf) ? asOf : dates.find((date) => isCatalogDate(date)) || "";
  const kept = [...new Set(dates.filter((date) => isCatalogDate(date)))];
  return {
    ...section,
    asOf: when,
    asOfLabel: when ? asOfLabel(when) : "",
    dates: kept.length ? kept : when ? [when] : [],
    source: { ...section.source, ...(when ? { date: when } : {}) },
  };
}

function agreeSection(
  current: BuiltSection | undefined,
  incoming: BuiltSection,
  currentDate: string,
  incomingDate: string,
): { section: BuiltSection } | { block: "conflict" | "undated" } {
  if (!current?.text.trim()) return { section: withSectionDates(incoming, incomingDate ? [incomingDate] : [], incomingDate) };
  const dated = [
    currentDate ? { text: current.text, source: { sale: "", hip: "", date: currentDate, url: current.source.sourceUrl } } : null,
    incomingDate ? { text: incoming.text, source: { sale: "", hip: "", date: incomingDate, url: incoming.source.sourceUrl } } : null,
  ].filter((copy): copy is { text: string; source: SectionSourceRef } => !!copy);
  const undated = [!currentDate ? current.text : "", !incomingDate ? incoming.text : ""].filter(Boolean);
  if (dated.length >= 2) {
    const verdict = crossCheckSection(dated);
    if ("conflict" in verdict) return { block: "conflict" };
    if (undated.some((text) => !textIsPrefix(text, verdict.text))) return { block: "undated" };
    const chosen = sectionCompareKey(incoming.text) === sectionCompareKey(verdict.text) ? incoming : current;
    return { section: withSectionDates({ ...chosen, text: verdict.text }, verdict.dates, verdict.provenance.date) };
  }
  if (dated.length === 1) {
    const datedText = currentDate ? current.text : incoming.text;
    const datedSection = currentDate ? current : incoming;
    const datedValue = currentDate || incomingDate;
    if (undated.some((text) => sectionCompareKey(text, true).length > sectionCompareKey(datedText, true).length)) return { block: "undated" };
    if (undated.some((text) => !textIsPrefix(text, datedText))) return { block: "undated" };
    return { section: withSectionDates(datedSection, [datedValue], datedValue) };
  }
  if (textIsPrefix(current.text, incoming.text) || textIsPrefix(incoming.text, current.text)) {
    const chosen = sectionCompareKey(incoming.text, true).length >= sectionCompareKey(current.text, true).length ? incoming : current;
    return { section: chosen };
  }
  return { block: "undated" };
}

type Covered = { text: string; date: string; url: string; sale: string; hip: string };

/** Every catalog that prints this section. A paternal half sibling never covers a dam section. */
function copiesFor(id: string, page: BuiltCatalog, family: FamilySource[]): Covered[] {
  const own = page.sections.find((section) => section.id === id && section.text.trim().length > 20);
  const copies: Covered[] = [];
  if (own) copies.push({ text: own.text, date: catalogDay(own.asOf || own.source.date || ""), url: own.source.sourceUrl, sale: "", hip: "" });
  const label = id === "sire" ? "Sire" : id === "dam-1" ? "1st dam" : id === "dam-2" ? "2nd dam" : id === "dam-3" ? "3rd dam" : "4th dam";
  for (const source of family) {
    const fromId = sourceSectionId(source.relation, id);
    if (!fromId) continue;
    const section = source.sections.find((row) => row.id === fromId && row.text.trim().length > 20);
    if (!section) continue;
    const text = fromId === id ? section.text : section.text.replace(/^(?:1st|2nd|3rd|4th) dam/i, label);
    const when = catalogDay(source.sourceDate) || catalogDay(source.sortDate || "");
    copies.push({ text, date: when, url: source.sourceUrl, sale: source.sale, hip: source.hip });
  }
  return copies;
}

function sourceSectionId(relation: FamilySource["relation"], id: string): string {
  if (id === "sire") return relation === "sire_book" || relation === "paternal_half" || relation === "full_sibling" ? "sire" : "";
  if (relation === "paternal_half" || relation === "sire_book") return "";
  if (relation === "full_sibling" || relation === "maternal_half") return id;
  if (relation === "dam") {
    if (id === "dam-2") return "dam-1";
    if (id === "dam-3") return "dam-2";
    if (id === "dam-4") return "dam-3";
    return "";
  }
  if (relation === "second_dam_foal") {
    if (id === "dam-3") return "dam-2";
    if (id === "dam-4") return "dam-3";
    return "";
  }
  if (relation === "third_dam_foal") return id === "dam-3" ? "dam-1" : "";
  return "";
}

function auditFamily(
  page: BuiltCatalog,
  sections: BuiltSection[],
  family: FamilySource[],
): { sections: BuiltSection[] } | { block: "conflict" | "undated"; official: OfficialLink[] } {
  const official = officialLinks(page, family);
  const next = sections.map((section) => ({ ...section }));
  for (const id of ["sire", "dam-1", "dam-2", "dam-3", "dam-4"]) {
    const copies = dedupeCopies(copiesFor(id, page, family));
    if (copies.length < 2) continue;
    const own = page.sections.find((section) => section.id === id && section.text.trim().length > 20);
    // A relative may add produce. It must not hide this hip's own catalog when the books differ.
    if (own) continue;
    const dated = copies.filter((copy) => copy.date);
    const undated = copies.filter((copy) => !copy.date);
    if (dated.length >= 2) {
      const verdict = crossCheckSection(dated.map((copy) => ({ text: copy.text, source: { sale: copy.sale, hip: copy.hip, date: copy.date, url: copy.url } })));
      if ("conflict" in verdict) return { block: "conflict", official };
      if (undated.some((copy) => !textIsPrefix(copy.text, verdict.text))) return { block: "undated", official };
      const index = next.findIndex((section) => section.id === id);
      if (index >= 0) {
        const winner = dated.find((copy) => sectionCompareKey(copy.text) === sectionCompareKey(verdict.text)) ?? dated[dated.length - 1]!;
        const placed = next[index]!;
        next[index] = withSectionDates({
          ...placed,
          text: verdict.text,
          lines: placed.text === verdict.text ? placed.lines : linesFor(id, verdict.text),
          source: { ...placed.source, sourceUrl: winner.url || placed.source.sourceUrl },
        }, verdict.dates, verdict.provenance.date);
      }
      continue;
    }
    if (dated.length === 1) {
      const winner = dated[0]!;
      if (undated.some((copy) => sectionCompareKey(copy.text, true).length > sectionCompareKey(winner.text, true).length)) return { block: "undated", official };
      if (undated.some((copy) => !textIsPrefix(copy.text, winner.text))) return { block: "undated", official };
      continue;
    }
    const first = sectionCompareKey(copies[0]!.text);
    if (copies.some((copy) => sectionCompareKey(copy.text) !== first && !textIsPrefix(copy.text, copies[0]!.text) && !textIsPrefix(copies[0]!.text, copy.text))) {
      return { block: "undated", official };
    }
  }
  return { sections: next };
}

function dedupeCopies(copies: Covered[]): Covered[] {
  const seen = new Set<string>();
  const out: Covered[] = [];
  for (const copy of copies) {
    const key = `${copy.url}|${sectionCompareKey(copy.text)}|${copy.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(copy);
  }
  return out;
}

function officialLinks(page: BuiltCatalog, family: FamilySource[]): OfficialLink[] {
  const links: OfficialLink[] = [];
  for (const sale of page.sales) if (sale.sourceUrl) links.push({ url: sale.sourceUrl, sale: sale.sale, hip: sale.hip });
  if (page.header.source.sourceUrl) links.push({ url: page.header.source.sourceUrl, sale: page.header.source.citation, hip: "" });
  for (const source of family) links.push({ url: source.sourceUrl, sale: source.sale, hip: source.hip });
  const seen = new Set<string>();
  return links.filter((link) => {
    if (!link.url.startsWith("http") || seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
}

function familyMark(source: FamilySource, note = ""): SourceMark {
  const parents = source.sire && source.dam ? `${source.sire} – ${source.dam}` : "";
  const damBit = source.dam.toLowerCase().slice(0, 8);
  const titled = parents && damBit && !source.name.toLowerCase().includes(damBit) ? `${source.name} (${parents})` : source.name || parents;
  const who = source.foalingYear ? `${titled}, ${source.foalingYear}` : titled;
  const relation = source.relation === "maternal_half"
    ? "maternal half sibling"
    : source.relation === "full_sibling"
      ? "full sibling"
      : source.relation === "dam"
        ? "dam's page"
        : source.relation === "sire_book"
          ? "sire's yearling page"
          : source.relation === "second_dam_foal"
            ? "2nd dam's foal"
            : source.relation === "third_dam_foal"
              ? "3rd dam's foal"
              : "paternal half sibling";
  const book = [prettySale(source.sale), source.hip ? `Hip ${source.hip}` : ""].filter(Boolean).join(" ");
  const from = sourceLabel([who, note, relation, book].filter(Boolean).join(" · "));
  const sort = sortableDate(source);
  const day = /^\d{4}-\d{2}-\d{2}/.test(sort) ? `${sort.slice(0, 10)}T00:00:00.000Z` : source.sourceDate;
  const date = catalogDay(source.sourceDate) || catalogDay(sort);
  return { sourceUrl: source.sourceUrl, fetchedAt: day, from, citation: from, ...(date ? { date } : {}) };
}

function prettySale(name: string): string {
  const obs = name.match(/^OBS\s+(20\d{2})\s+([A-Za-z]+)$/);
  if (obs) return `OBS ${MONTH_INDEX[obs[2].slice(0, 3).toLowerCase()] ?? obs[2]} ${obs[1]}`;
  const keeneland = name.match(/^Keeneland\s+k([2346])(\d{2})$/i);
  if (keeneland) {
    const month = KEENELAND_MONTH[keeneland[1]];
    return month ? `Keeneland ${month} ${2000 + Number(keeneland[2])}` : name;
  }
  return name;
}

function sortableDate(source: FamilySource): string {
  if (source.sortDate) return source.sortDate;
  const iso = source.sourceDate.match(/^(20\d{2}(?:-\d{2}){0,2})/);
  if (iso) return iso[1];
  const named = source.sourceDate.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})$/);
  if (!named) return source.sourceDate;
  const month = String(MONTH_NAMES.indexOf(named[1]) + 1).padStart(2, "0");
  return `${named[2]}-${month}`;
}

function mergeBracket(own: BuiltCatalog["bracket"], page: BuiltCatalog, family: FamilySource[]): BuiltCatalog["bracket"] {
  const byRole = new Map(own.map((row) => [row.role, row]));
  const sireName = page.sections.find((row) => row.id === "sire")?.text.match(/\bBy\s+([A-Za-z'’ .-]+?)(?:\s+\(|,|\.)/)?.[1] ?? "";
  const damName = page.sections.find((row) => row.id === "dam-1")?.text.match(/\b(?:1st dam\s+)?([A-Z][A-Za-z'’ .-]+?)\s*,\s*by\b/)?.[1] ?? "";
  const fits = (source: FamilySource, role: "sire" | "dam", name: string) => {
    const row = source.bracket.find((item) => item.role === role);
    if (!row || !name) return source.bracket.some((item) => item.role === role);
    return row.name.toLowerCase().includes(name.toLowerCase().slice(0, 6));
  };
  const sireBook = family.filter((row) => row.relation === "sire_book" || row.relation === "paternal_half" || row.relation === "full_sibling").sort((a, b) => b.sourceDate.localeCompare(a.sourceDate)).find((row) => fits(row, "sire", sireName));
  const damBook = family.filter((row) => row.relation === "full_sibling" || row.relation === "maternal_half" || row.relation === "dam").sort((a, b) => b.sourceDate.localeCompare(a.sourceDate)).find((row) => fits(row, "dam", damName));
  for (const role of BRACKET_ROLES) {
    const book = SIRE_ROLES.has(role) ? sireBook : damBook;
    const row = book?.bracket.find((item) => item.role === role && item.name);
    if (row) byRole.set(role, row);
  }
  return BRACKET_ROLES.map((role) => byRole.get(role)).filter((row): row is BuiltCatalog["bracket"][number] => !!row?.name);
}

/**
 * Sections the horse's own page does not have. A paternal half sibling can add only the sire.
 * A maternal half sibling can add only dam sections. Each added section keeps that relative's source.
 */
export function fillCatalogGaps(page: BuiltCatalog, relatives: CatalogTextPage[]): BuiltCatalog {
  const present = (id: string) =>
    page.sections.some((section) => section.id === id && section.text && !section.missing) ||
    added.some((section) => section.id === id && section.text);
  const added: BuiltSection[] = [];
  const notes: BuiltCatalog["sectionSources"] = [];
  const wanted = ["sire", "dam-1", "dam-2", "dam-3", "produce", "race"];
  for (const relative of relatives) {
    let ids = wanted.filter((id) => !present(id));
    if (relative.relation === "paternal_half") ids = ids.filter((id) => id === "sire");
    if (relative.relation === "maternal_half" || relative.relation === "dam") ids = ids.filter((id) => id.startsWith("dam") || id === "produce");
    if (!ids.length) continue;
    const mark = sourceMark(relative, `${relative.name} · ${relativeLabel(relative.relation)}`);
    for (const section of sectionsFromParts(catalogParts(relative.text), mark)) {
      if (!ids.includes(section.id) || present(section.id)) continue;
      added.push(section);
      notes.push({ section: section.label, relative: mark.from, sourceUrl: relative.sourceUrl });
    }
  }
  if (!added.length) return page;
  return { ...page, sections: [...page.sections, ...added], sectionSources: [...page.sectionSources, ...notes] };
}

function damLabel(generation: number): string {
  const suffix = generation === 1 ? "st" : generation === 2 ? "nd" : generation === 3 ? "rd" : "th";
  return `${generation}${suffix} dam`;
}

function sectionsFromParts(parts: Parts, source: SourceMark): BuiltSection[] {
  const sections: BuiltSection[] = [];
  if (parts.sire) sections.push(section("sire", "Sire", parts.sire, source));
  for (const dam of parts.dams) {
    sections.push(section(`dam-${dam.generation}`, damLabel(dam.generation), dam.text, source));
  }
  if (parts.race) sections.push(section("race", "Race record", parts.race, source));
  if (parts.produce) sections.push(section("produce", "Produce record", parts.produce, source));
  if (parts.footer) sections.push(section("footer", "Eligibility", parts.footer, source));
  return sections;
}

function section(id: string, label: string, text: string, source: SourceMark, missing = "", asOf = ""): BuiltSection {
  return { id, label, text, lines: linesFor(id, text), missing, asOf, source };
}

function mark(sourceUrl: string, fetchedAt: string, from: string, citation: string): SourceMark {
  return { sourceUrl, fetchedAt, from, citation };
}

function sourceMark(page: { sourceUrl: string; fetchedAt: string; citation?: string; catalogDate?: string } | undefined, from: string): SourceMark {
  const date = catalogDay(page?.catalogDate || "");
  return { ...mark(page?.sourceUrl || "", page?.fetchedAt || "", from, page?.citation || ""), ...(date ? { date } : {}) };
}

function noteMissing(sections: BuiltSection[], sources: BuiltCatalog["sectionSources"], id: string, reason: string) {
  if (sections.some((row) => row.id === id)) return;
  const label = id === "race" ? "Race record" : "Produce record";
  sections.push(section(id, label, "", mark("", "", "", ""), reason));
  sources.push({ section: label, relative: reason, sourceUrl: "" });
}

const PRINTED_LABEL = /^(?:1st dam|2nd dam|3rd dam|4th dam|Race Record:|Produce Record:)\s+/i;

function linesFor(id: string, text: string): BuiltLine[] {
  const body = text.replace(PRINTED_LABEL, "").trim();
  if (!body) return [];
  if (id.startsWith("dam")) return splitDam(body);
  if (id === "footer") {
    return body.split(/(?<=\.)\s+/).map((text) => text.trim()).filter(Boolean).map((text) => ({ text, caps: false, kind: "footer" as const, spans: [{ text, bold: false, italic: false }] }));
  }
  if (id === "race") return leadIn("Race Record:", [lead(body)]);
  if (id === "produce") return leadIn("Produce Record:", produceLines(body));
  return [lead(body, lineCaps(body))];
}

function lead(text: string, caps = false): BuiltLine {
  return { text, caps, kind: "lead", spans: [{ text, bold: false, italic: false }] };
}

function entry(text: string, caps: boolean): BuiltLine {
  return { text, caps, kind: "entry", spans: [{ text, bold: false, italic: false }] };
}

/** The book prints "Race Record:" and "Produce Record:" in bold at the start of the paragraph. */
function leadIn(label: string, lines: BuiltLine[]): BuiltLine[] {
  if (!lines.length) return lines;
  const [first, ...rest] = lines;
  if (!first) return lines;
  return [{
    ...first,
    text: `${label} ${first.text}`,
    spans: [{ text: `${label} `, bold: true, italic: false }, ...first.spans],
  }, ...rest];
}

function splitOn(body: string, re: RegExp): BuiltLine[] {
  return body.split(re).map((text) => lead(text)).filter((row) => row.text);
}

function foalNameStart(head: string): number {
  let i = head.length;
  while (i > 0 && head[i - 1] === " ") i--;
  while (i > 0) {
    const ch = head[i - 1];
    if (/[A-Za-z'’\s]/.test(ch)) {
      i--;
      continue;
    }
    // "J. B." and "MR. COMMONS" are part of the name. Any other full stop ends the sentence before it.
    const initial = ch === "." && /(?:^|\s)(?:[A-Z]|MRS?|MS|DR|ST|Mrs?|Ms|Dr|St)\.$/.test(head.slice(Math.max(0, i - 5), i));
    if (initial) {
      i--;
      continue;
    }
    break;
  }
  while (i < head.length && head[i] === " ") i++;
  return i;
}

function splitDam(body: string): BuiltLine[] {
  const starts = new Set<number>();
  const mark = (index: number) => {
    const at = foalNameStart(body.slice(0, index));
    if (at <= 0 || at >= index) return;
    const name = body.slice(at, index);
    if (/^by\s/i.test(name) || /\bby\s+$/i.test(body.slice(0, at))) return;
    starts.add(at);
  };
  // A new foal starts at a name, then "(" and "by". Sex may be "c." or "c,", or absent: "Anonymity (by Tapit)".
  // Nested parentheses such as "(IRE)" must not hide the opening "(c, by".
  const paren = /\((?:[cfghr][.,]\s*)?by\b/g;
  const plain = /\.\s+(?:Winner|Unraced|Unplaced|Stakes|Black type|\d+\s+wins)/g;
  let match: RegExpExecArray | null;
  while ((match = paren.exec(body))) mark(match.index);
  while ((match = plain.exec(body))) mark(match.index);
  const ordered = [...starts].sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;
  for (const at of ordered) {
    if (at <= cursor) continue;
    parts.push(body.slice(cursor, at));
    cursor = at;
  }
  parts.push(body.slice(cursor));
  return parts.map((raw) => raw.trim()).filter(Boolean).map((text, index) => (index === 0 ? lead(text, lineCaps(text)) : entry(text, lineCaps(text))));
}

function produceLines(body: string): BuiltLine[] {
  const parts = body.split(/(?<=\.)\s+(?=\d{4}\s)/);
  const lines: BuiltLine[] = [];
  for (const part of parts) {
    const note = part.match(/^(.*?\.)\s+(Not mated\.)$/);
    if (note) {
      lines.push(lead(note[1].trim()));
      lines.push(lead(note[2]));
    } else if (part.trim()) lines.push(lead(part.trim()));
  }
  return lines;
}

function lineCaps(text: string): boolean {
  const name = text.match(/^([A-Z][A-Z'’]+(?:\s+[A-Z][A-Z'’]+)*)/)?.[1] ?? "";
  return name.replace(/[^A-Z]/g, "").length >= 3;
}

function headerFacts(header: string, fallbackName: string): { name: string; sex: string; color: string; foaled: string; state: string } {
  const color = header.match(/\b(Chestnut|Dark Bay or Brown|Dark Bay\/Br\.|Bay|Gray|Grey|Black|Brown)\b/i)?.[1] ?? "";
  const sex = header.match(/\b(mare|filly|colt|gelding|horse|ridgling)\b/i)?.[1]?.toLowerCase() ?? "";
  const foaled = header.match(/\bfoaled\s+(\d{4})\b/i)?.[1] ?? header.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+(\d{4})\b/)?.[2] ?? "";
  const state = header.match(/\bfoaled\s+(?:in\s+)?([A-Z]{2})\b/)?.[1] ?? "";
  const named = header.split(/\bBy [A-Z]/)[0] ?? header;
  const nameLine = named.match(/\b([A-Z][A-Za-z' .-]{2,40})\s+(?:Chestnut|Dark Bay|Bay|Gray|Black|Brown)\b/);
  return { name: nameLine?.[1]?.trim() || fallbackName, sex, color, foaled, state };
}

function bracketNames(text: string): { role: string; name: string; year: string }[] {
  const lines = text.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const clean = (line: string) => line.replace(/[’‘]/g, "'").replace(/(?:\s*\.)+\s*$/g, "").replace(/\s+\(\d{4}\)$/, "").trim();
  const dotted = lines.filter((line) => /\.{2,}/.test(line) || /(?:\s\.){2,}/.test(line)).map(clean);
  const chart = (dotted.length > 6 ? dotted.slice(0, -1) : dotted).slice(-6);
  const close = ["ss", "sd", "ds", "dd", "sire", "dam"];
  const greatRoles = ["sss", "ssd", "sds", "sdd", "dss", "dsd", "dds", "ddd"];
  if (chart.length >= 6) {
    const firstDot = lines.findIndex((line) => /\.{2,}/.test(line) || /(?:\s\.){2,}/.test(line));
    const before = lines.slice(0, Math.max(0, firstDot)).map(clean).filter((line) => /^[A-Z]/.test(line) && line.length < 40 && !/hip|consign|wednesday|chestnut|foaled|dark bay|barn|mare|colt|filly|gelding/i.test(line));
    // The eight great-grandparents are the eight lines right above the chart. A name such as "Chestnut Lady" stays in,
    // because dropping one line would move every other horse to the wrong place.
    const above = lines.slice(Math.max(0, firstDot - 8), Math.max(0, firstDot)).map(clean);
    const greats = above.length === 8 && above.every((line) => /^[A-Z]/.test(line) && line.length < 40 && !/^(?:hip no|consigned|property of|barn\b)|\bfoaled\b/i.test(line)) ? above : before.slice(-8);
    return [
      ...greats.map((name, index) => ({ role: greatRoles[index] ?? "family", name, year: "" })),
      ...chart.map((name, index) => ({ role: close[index] ?? "family", name, year: "" })),
    ];
  }
  const foaled = lines.findIndex((line) => /^foaled\b/i.test(line));
  const nested = ["sire", "ss", "sss", "ssd", "sd", "sds", "sdd", "dam", "ds", "dss", "dsd", "dd", "dds", "ddd"];
  const names = (foaled >= 0 ? lines.slice(foaled + 1) : []).map(clean).filter((line) => /^[A-Z][A-Za-z' .()-]{1,40}$/.test(line) && !/foaled|colt|filly|mare/i.test(line));
  if (names.length >= 14) return names.slice(0, 14).map((name, index) => ({ role: nested[index] ?? "family", name, year: "" }));
  return chart.map((name, index) => ({ role: close[index] ?? "family", name, year: "" }));
}

function bracketFromPage(pdf: Buffer | undefined, text: string): { role: string; name: string; year: string }[] {
  const dotted = bracketNames(text);
  if (!pdf || dotted.length >= 6) return dotted;
  const drawn = catalogDrawnLines(pdf);
  const by = drawn.findIndex((line) => /^By [A-Z]/.test(line.text.trim()));
  const head = (by >= 0 ? drawn.slice(0, by) : drawn).map((line) => ({
    x: line.x,
    y: line.y,
    text: line.text.replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim(),
  })).filter((line) => /[A-Za-z]{3}/.test(line.text) && !/^(hip no|consigned|page)\b/i.test(line.text) && !/colt|filly|mare|gelding/i.test(line.text));
  if (head.length < 8) return dotted;
  const buckets: { x: number; rows: typeof head }[] = [];
  for (const row of [...head].sort((a, b) => a.x - b.x)) {
    const last = buckets[buckets.length - 1];
    if (last && row.x - last.x < 30) last.rows.push(row);
    else buckets.push({ x: row.x, rows: [row] });
  }
  for (const bucket of buckets) bucket.rows.sort((a, b) => b.y - a.y);
  const named = buckets.filter((bucket) => bucket.rows.some((row) => /\bSI\s+\d+/i.test(row.text) || /\(/.test(row.text)));
  if (named.length < 3) return dotted;
  const [inner, middle, outer] = named.slice(-3);
  const clean = (value: string) => value.replace(/\\0{1,3}/g, "").replace(/[\u0000-\u001f^]+/g, "").replace(/\s+/g, " ").replace(/\s+\(\d{4}\)$/, "").trim();
  const at = (rows: { text: string }[] | undefined, index: number) => clean(rows?.[index]?.text ?? "");
  const outerRows = outer?.rows ?? [];
  if ((middle?.rows.length ?? 0) < 4 || outerRows.length < 8 || (inner?.rows.length ?? 0) < 2) return dotted;
  // Top branch is the sire, bottom branch is the dam. The outside column is the next generation.
  const roles = [
    ["sire", at(inner?.rows, 0)],
    ["dam", at(inner?.rows, 1)],
    ["ss", at(middle?.rows, 0)],
    ["sd", at(middle?.rows, 1)],
    ["ds", at(middle?.rows, 2)],
    ["dd", at(middle?.rows, 3)],
    ["sss", at(outer?.rows, 0)],
    ["ssd", at(outer?.rows, 1)],
    ["sds", at(outer?.rows, 2)],
    ["sdd", at(outer?.rows, 3)],
    ["dss", at(outer?.rows, 4)],
    ["dsd", at(outer?.rows, 5)],
    ["dds", at(outer?.rows, 6)],
    ["ddd", at(outer?.rows, 7)],
  ] as const;
  if (roles.some(([, name]) => !name)) return dotted;
  return roles.map(([role, name]) => ({ role, name, year: "" }));
}

function withDamYear(rows: { role: string; name: string; year: string }[], text: string) {
  const year = text.split(/\n/).map((line) => line.trim()).find((line) => /^\(\d{4}\)$/.test(line))?.slice(1, -1) ?? "";
  if (!year) return rows;
  return rows.map((row) => (row.role === "dam" ? { ...row, year } : row));
}

function bookTitleOf(text: string, name: string): string {
  const lines = text.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const sex = /\b(colt|filly|mare|gelding|horse|ridgling)\b/i;
  const color = /\b(bay|chestnut|gray|grey|brown|black|sorrel|roan|buckskin|palomino|grullo|dark)\b/i;
  const month = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/;
  let titled = "";
  let dated = "";
  for (const line of lines) {
    if (/^By [A-Z]/.test(line)) break;
    const tidy = line.replace(/\s{2,}/g, " ").replace(/\s+\.$/, ".").trim();
    if (month.test(tidy) && sex.test(tidy) && color.test(tidy)) dated = tidy;
    else if (sex.test(tidy) && color.test(tidy) && !/\//.test(tidy) && !/;/.test(tidy) && tidy.length < 48) titled = tidy;
  }
  const pick = titled || dated;
  if (!pick || pick.toLowerCase() === name.toLowerCase()) return "";
  return pick;
}

function registrationOf(pdf: Buffer | undefined): string {
  if (!pdf) return "";
  const drawn = catalogDrawnLines(pdf);
  const by = drawn.findIndex((line) => /^By [A-Z]/.test(line.text.trim()));
  const head = drawn.slice(0, by < 0 ? drawn.length : by);
  const hit = head.find((line) => /^\d{6,8}$/.test(line.text.replace(/[^\d]/g, "")) && line.text.replace(/[^\d]/g, "").length >= 6 && line.text.trim().length <= 10);
  return hit ? hit.text.replace(/\D/g, "") : "";
}

function foaledLine(text: string): string {
  const line = text.split(/\n/).map((row) => row.trim()).find((row) => /^foaled\s+\d{4}\b/i.test(row));
  return line ? line.replace(/\s{2,}/g, " ") : "";
}

function printedSubject(text: string): string[] {
  const lines = text.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const sexLines: string[] = [];
  const dates: string[] = [];
  const sex = /\b(colt|filly|mare|gelding|horse|ridgling)\b/i;
  const color = /\b(bay|chestnut|gray|grey|brown|black|sorrel|roan|buckskin|palomino|grullo|dark)\b/i;
  const month = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/;
  for (const line of lines) {
    if (/^By [A-Z]/.test(line)) break;
    if (month.test(line) && line.length < 60) dates.push(line.replace(/\s{2,}/g, " "));
    else if (sex.test(line) && color.test(line) && line.length < 60) sexLines.push(line.replace(/\s+\.$/, ".").replace(/\s+\./g, ".").replace(/\s{2,}/g, " ").trim());
  }
  const sexLine = sexLines.find((line) => /\//.test(line) || /\bBr\./.test(line)) ?? sexLines[0] ?? "";
  const foaled = foaledLine(text);
  return [sexLine, ...dates, foaled].filter(Boolean);
}

function sectionsFromPdf(pdf: Buffer, source: SourceMark): BuiltSection[] | null {
  const parsed = catalogParagraphsFromPdf(pdf);
  if (!parsed?.known || parsed.paragraphs.length === 0) return null;
  const sections: BuiltSection[] = [];
  const list = parsed.paragraphs;
  let i = 0;
  while (i < list.length) {
    const paragraph = list[i]!;
    if (paragraph.kind === "sire") {
      const runs: CatalogRun[] = [];
      while (i < list.length && list[i]!.kind === "sire") runs.push(...list[i]!.runs), i++;
      const line = lineFromRuns(runs, "lead");
      sections.push(ready("sire", "Sire", [line], line.text, source));
      continue;
    }
    const label = runsText(paragraph.runs).replace(/\s+/g, " ").trim().match(/^(1st|2nd|3rd|4th) dam\b/i);
    if (label && paragraph.kind === "damHeading") {
      i++;
      const lines: BuiltLine[] = [];
      const rest = stripLeadingLabel(paragraph.runs, label[0]);
      if (rest.length) lines.push(lineFromRuns(rest, "lead"));
      while (i < list.length && (list[i]!.kind === "damHeading" || list[i]!.kind === "dam")) {
        if (/^(1st|2nd|3rd|4th) dam\b/i.test(runsText(list[i]!.runs).replace(/\s+/g, " ").trim())) break;
        const line = lineFromRuns(list[i]!.runs, "lead");
        if (!lines.length) lines.push(line);
        else appendLine(lines[0]!, line);
        i++;
      }
      while (i < list.length && list[i]!.kind === "produce") {
        lines.push(lineFromRuns(list[i]!.runs, "entry"));
        i++;
      }
      const generation = label[0].startsWith("1") ? 1 : label[0].startsWith("2") ? 2 : label[0].startsWith("3") ? 3 : 4;
      const body = lines.map((line) => line.text).join(" ");
      sections.push(ready(`dam-${generation}`, label[0], lines, `${label[0]} ${body}`, source));
      continue;
    }
    if (paragraph.kind === "race") {
      let merged: BuiltLine | null = null;
      while (i < list.length && list[i]!.kind === "race") {
        const line = lineFromRuns(list[i]!.runs, "lead");
        if (!merged) merged = line;
        else appendLine(merged, line);
        i++;
      }
      if (merged) sections.push(ready("race", "Race record", [merged], merged.text, source));
      continue;
    }
    if (paragraph.kind === "record") {
      const lines: BuiltLine[] = [];
      while (i < list.length && list[i]!.kind === "record") {
        lines.push(lineFromRuns(list[i]!.runs, "lead"));
        i++;
      }
      if (lines.length > 1 && /^Produce Record:\s*$/i.test(lines[0]?.text ?? "")) {
        const label = lines.shift()!;
        lines[0]!.text = `${label.text.replace(/\s+$/, "")} ${lines[0]!.text}`;
        lines[0]!.spans = [...label.spans, ...lines[0]!.spans];
      }
      sections.push(ready("produce", "Produce record", lines, lines.map((line) => line.text).join(" "), source));
      continue;
    }
    if (paragraph.kind === "footer") {
      const lines: BuiltLine[] = [];
      while (i < list.length && list[i]!.kind === "footer") {
        lines.push(lineFromRuns(list[i]!.runs, "footer"));
        i++;
      }
      sections.push(ready("footer", "Eligibility", lines, lines.map((line) => line.text).join(" "), source));
      continue;
    }
    i++;
  }
  return sections.length ? sections : null;
}

function stripLeadingLabel(runs: CatalogRun[], label: string): CatalogRun[] {
  const out: CatalogRun[] = [];
  let pending = label;
  for (const run of runs) {
    if (!pending) {
      out.push(run);
      continue;
    }
    const flat = run.text.replace(/\s+/g, " ");
    if (pending.startsWith(flat.trim()) || flat.trim().startsWith(pending)) {
      const rest = flat.replace(/^\s*/, "").slice(pending.length).replace(/^\s+/, "");
      pending = flat.trim().startsWith(pending) ? "" : pending.slice(flat.trim().length).trim();
      if (rest) out.push({ ...run, text: rest });
      continue;
    }
    pending = "";
    out.push(run);
  }
  return out;
}

function runsText(runs: CatalogRun[]): string {
  return runs.map((run) => run.text).join("");
}

function tidyCatalog(text: string): string {
  return text.replace(/\u0000/g, "").replace(/\u0092/g, "'").replace(/\u0096/g, "–").replace(/\u0097/g, "—").replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
}

function lineFromRuns(runs: CatalogRun[], kind: BuiltLine["kind"]): BuiltLine {
  const spans: BuiltSpan[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const bold = run.bold === true;
    const italic = run.italic === true;
    const text = tidyCatalog(run.text);
    const last = spans[spans.length - 1];
    if (last && last.bold === bold && last.italic === italic) last.text += text;
    else spans.push({ text, bold, italic });
  }
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index]!;
    const next = spans[index + 1];
    // "$74,-250" is $74,250 wrapped onto the next line.
    span.text = span.text.replace(/ +([,.;:])/g, "$1").replace(/(\d,)-\s?(?=\d{3}\b)/g, "$1");
    if (next && /^[,.;:]/.test(next.text)) span.text = span.text.replace(/ +$/, "");
  }
  const text = spans.map((span) => span.text).join("").replace(/[ \t]{2,}/g, " ").replace(/ +([,.;:])/g, "$1").trim();
  const named = spans.find((span) => /[A-Za-z]{3,}/.test(span.text));
  const letters = named?.text.replace(/[^A-Za-z]/g, "") ?? "";
  const caps = !!named && named.bold && letters.length >= 3 && letters === letters.toUpperCase();
  return { text, caps, kind, spans };
}

function appendLine(target: BuiltLine, extra: BuiltLine) {
  const punct = /^[,.;:]/.test(extra.text);
  if (punct) {
    const last = target.spans[target.spans.length - 1];
    if (last) last.text = last.text.replace(/ +$/, "");
  }
  const glue = punct ? "" : " ";
  target.spans = [...target.spans, ...(glue ? [{ text: glue, bold: false, italic: false }] : []), ...extra.spans];
  target.text = target.spans.map((span) => span.text).join("").replace(/ +([,.;:])/g, "$1").replace(/[ \t]{2,}/g, " ").trim();
  target.caps = target.caps || extra.caps;
}

function stripPrinted(line: BuiltLine, label: RegExp): BuiltLine {
  if (!line.spans.length || !label.test(line.spans[0]!.text)) return line;
  const text = line.spans[0]!.text.replace(label, "");
  const spans = text ? [{ ...line.spans[0]!, text }, ...line.spans.slice(1)] : line.spans.slice(1);
  return { ...line, text: line.text.replace(label, "").trim(), spans };
}

function ready(id: string, label: string, lines: BuiltLine[], text: string, source: SourceMark): BuiltSection {
  return { id, label, text, lines, missing: "", asOf: "", source };
}

function namesMatch(left: string, right: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return !!fold(left) && fold(left) === fold(right);
}

function relativeLabel(relation: CatalogTextPage["relation"]): string {
  if (relation === "full_sibling") return "full sibling";
  if (relation === "maternal_half") return "maternal half sibling";
  if (relation === "paternal_half") return "paternal half sibling";
  if (relation === "dam") return "dam's page";
  return "this horse's page";
}

function sectionCatalogDate(page: BuiltCatalog, section: BuiltSection): string {
  const direct = catalogDay(section.asOf || "") || catalogDay(section.source.date || "");
  if (direct) return direct;
  const sale = page.sales.find((row) => row.sourceUrl && row.sourceUrl === section.source.sourceUrl);
  if (sale && catalogDay(sale.date)) return catalogDay(sale.date);
  return catalogDay(section.source.fetchedAt || "");
}

/**
 * The payload the catalog page returns. Every shown section carries its source and a current-as-of date.
 * A section with no catalog date, or a page whose emphasis was not read, is not charged.
 */
export function publishCatalog(page: BuiltCatalog): BuiltCatalog {
  if (page.status === "blocked") {
    return {
      ...page,
      sections: [],
      sectionSources: [],
      bracket: [],
      emphasisKnown: false,
      chargeable: false,
      official: page.official ?? [],
      blockedReason: page.blockedReason || "conflict",
    };
  }
  const sections = page.sections.map((section) => {
    const date = sectionCatalogDate(page, section);
    const dates = [...new Set([...(section.dates ?? []), date].filter((item) => isCatalogDate(item)))];
    return {
      ...section,
      asOf: date,
      asOfLabel: date ? asOfLabel(date) : "",
      dates,
      source: { ...section.source, ...(date ? { date } : {}) },
    };
  });
  const shown = sections.filter((section) => (section.id === "sire" || section.id.startsWith("dam-")) && section.text.trim() && !section.missing);
  if (shown.some((section) => !section.asOf)) {
    return blockCatalog({ ...page, sections }, "undated", page.official?.length ? page.official : officialLinks(page, []));
  }
  const unknown = page.status === "emphasis-unknown" || page.emphasisKnown === false || page.note.includes(EMPHASIS_UNKNOWN_NOTE);
  const note = unknown && !page.note.includes(EMPHASIS_UNKNOWN_NOTE) ? [page.note, EMPHASIS_UNKNOWN_NOTE].filter(Boolean).join(" ") : page.note;
  return {
    ...page,
    sections,
    sectionSources: sections.map((section) => ({ section: section.label, relative: section.source.from, sourceUrl: section.source.sourceUrl })),
    status: unknown ? "emphasis-unknown" : "ok",
    emphasisKnown: !unknown,
    chargeable: !unknown,
    blockedReason: "",
    note,
    official: page.official?.length ? page.official : officialLinks({ ...page, sections }, []),
  };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The review sheet is the page the API returns: status, provenance, and bold only where the PDF font was bold. */
export function reviewHtml(page: BuiltCatalog): string {
  const published = publishCatalog(page);
  const official = (published.official ?? []).map((link) => `<li><a href="${escapeHtml(link.url)}">${escapeHtml([link.sale, link.hip ? `Hip ${link.hip}` : ""].filter(Boolean).join(" · ") || link.url)}</a></li>`).join("");
  if (published.status === "blocked") {
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(published.title)}</title></head><body><p>Stayblz</p><h1>${escapeHtml(published.title)}</h1><p data-status="blocked">${escapeHtml(published.note)}</p><ul>${official}</ul></body></html>`;
  }
  const sections = published.sections.map((section) => {
    const body = section.lines.map((line) => line.spans.map((span) => span.bold ? `<strong>${escapeHtml(span.text)}</strong>` : escapeHtml(span.text)).join("")).join("<br>");
    const when = section.asOfLabel || section.asOf || "";
    const from = section.source.from || section.source.citation || "";
    return `<section data-section="${escapeHtml(section.id)}"><h2>${escapeHtml(section.label)}</h2><p>${escapeHtml(when)}</p><p>${escapeHtml(from)}</p><p>${body}</p></section>`;
  }).join("\n");
  const note = published.note ? `<p data-note="true">${escapeHtml(published.note)}</p>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(published.title)}</title></head><body><p>Stayblz</p><h1>${escapeHtml(published.title)}</h1><p data-status="${escapeHtml(published.status || "ok")}">${escapeHtml(published.status || "ok")}</p>${note}${sections}<ul>${official}</ul></body></html>`;
}
