/**
 * Family sections copied from catalog PDFs. Header fields and the provenance line are the only
 * words Stayblz writes. A section that is not dated, or that two catalogs disagree on, is not shown.
 */
import { createHash } from "node:crypto";
import { auctionNameKey } from "./facts";

export type SectionRole = "sire" | "own" | "1st" | "2nd" | "3rd";

export type SectionSource = {
  sale: string;
  hip: string;
  sha256: string;
  date: string;
  url: string;
};

export type FamilySection = {
  role: SectionRole;
  text: string;
  asOf: string;
  asOfLabel: string;
  provenance: SectionSource;
  /** Both catalog dates when a newer book only added produce or earnings. */
  dates: string[];
  independentSources: number;
  crossChecked: boolean;
};

export type BuiltCatalogPage = {
  source: "sibling" | "dam" | "shift";
  label: string;
  asOf: string;
  asOfLabel: string;
  header: { name: string; sex: string; year: number | null; sire: string; dam: string };
  sections: FamilySection[];
  official: { url: string; sale: string; hip: string }[];
  chargeable: boolean;
  emphasisKnown: boolean;
  note: string | null;
};

export type BlockedCatalogPage = {
  blocked: true;
  reason: "conflict" | "undated" | "ambiguous-dam" | "no-source";
  official: { url: string; sale: string; hip: string }[];
};

export type CatalogText = {
  sale: string;
  hip: string;
  url: string;
  sha256: string;
  /** ISO date, or YYYY-MM when the catalog only prints a month. */
  date: string;
  text: string;
  emphasisKnown: boolean;
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Compare catalog text after collapsing whitespace, including line breaks. The words themselves stay. */
export function whitespaceNorm(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

/** Horse names compared without a Quarter Horse speed index or a country tag. */
export function pedigreeNameKey(name: string): string {
  const stripped = name.replace(/\bSI\s*\d{2,3}\b/gi, " ").replace(/\(\d{4}\)/g, " ").replace(/\b(TB|QH)\b/gi, " ");
  return auctionNameKey(stripped);
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The catalog's data date. QData 8/2025 is August 2025.
 * A foaling date on the header is not a catalog date.
 */
export function catalogDate(text: string): string {
  const qdata = text.match(/QData(?:\s+Custom\s+Catalogs)?\s+(\d{1,2})\/(\d{4})/i);
  if (qdata) return `${qdata[2]}-${qdata[1]!.padStart(2, "0")}`;
  const printed = text.match(/current as of\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:\d{1,2},?\s+)?(20\d{2})/i);
  if (!printed) return "";
  const month = String(MONTHS.findIndex((item) => item.toLowerCase() === printed[1]!.toLowerCase()) + 1).padStart(2, "0");
  return `${printed[2]}-${month}`;
}

export function asOfLabel(date: string): string {
  const month = date.match(/^(20\d{2})-(\d{2})/);
  if (!month) return "";
  const name = MONTHS[Number(month[2]) - 1];
  if (!name) return "";
  const day = date.match(/^(20\d{2})-(\d{2})-(\d{2})$/);
  if (day) return `current as of ${name} ${Number(day[3])}, ${day[1]}`;
  return `current as of ${name} ${month[1]}`;
}

export type FamilyBlocks = {
  sire: string;
  first: string;
  second: string;
  third: string;
};

/** The sire paragraph and the three dam sections, sliced from the page. Nothing is rewritten. */
export function familyBlocks(text: string): FamilyBlocks {
  const by = text.search(/\n\s*By\s+[A-Z0-9]/);
  const firstAt = markerAt(text, "1st");
  const secondAt = markerAt(text, "2nd");
  const thirdAt = markerAt(text, "3rd");
  const tail = tailAt(text, Math.max(firstAt, secondAt, thirdAt, by));
  return {
    sire: sliceBetween(text, by, firstAt > by ? firstAt : tail),
    first: sliceBetween(text, firstAt, nextStop(secondAt, thirdAt, tail)),
    second: sliceBetween(text, secondAt, nextStop(thirdAt, tail)),
    third: sliceBetween(text, thirdAt, tail),
  };
}

function markerAt(text: string, label: string): number {
  const found = text.search(new RegExp(`\\n\\s*${label} dam\\b`, "i"));
  return found;
}

function tailAt(text: string, from: number): number {
  if (from < 0) return text.length;
  const rest = text.slice(from).search(/\n\s*(?:ENGAGEMENTS|Engagements|Breeders' Cup nominated|PAGE\s+\d+|Barn\s*\n|Embryo transfer\b|QData\b|Accredited\s)/i);
  return rest < 0 ? text.length : from + rest;
}

function nextStop(...points: number[]): number {
  const found = points.filter((point) => point >= 0);
  return found.length ? Math.min(...found) : -1;
}

function sliceBetween(text: string, start: number, end: number): string {
  if (start < 0) return "";
  const stop = end > start ? end : text.length;
  return text.slice(start, stop).trim();
}

export type DamIdentity = { name: string; year: number | null; by: string; secondDam: string };

/** Who the 1st dam is, from the page. Year comes from the pedigree lines or the dam paragraph. */
export function damIdentity(text: string): DamIdentity | null {
  const blocks = familyBlocks(text);
  const head = blocks.first.match(/1st dam\s+(.+?),\s+by\s+([^.\n]+)/i);
  if (!head) return null;
  const name = head[1]!.replace(/\s+/g, " ").trim();
  const by = head[2]!.replace(/\s+/g, " ").trim();
  const year = yearOf(text, name);
  const second = blocks.second.match(/2nd dam\s+([^,\n]+)/i);
  return { name, year, by, secondDam: (second?.[1] ?? "").replace(/\s+/g, " ").trim() };
}

function yearOf(text: string, name: string): number | null {
  const key = pedigreeNameKey(name);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (pedigreeNameKey(lines[i] ?? "") !== key) continue;
    const window = lines.slice(i, i + 3).join(" ");
    const year = window.match(/\((20\d{2}|19\d{2})\)/);
    if (year) return Number(year[1]);
  }
  const inline = text.match(new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\((20\\d{2}|19\\d{2})\\)`, "i"));
  return inline ? Number(inline[1]) : null;
}

export type Reconcile = { kind: "same" } | { kind: "newer-adds"; dates: string[] } | { kind: "conflict" };

/**
 * Two wordings of one section. A newer catalog may add produce or raise earnings.
 * Any other change is a conflict.
 */
/**
 * Words used to compare two catalogs. Line wrap, a hyphen split across a line, catalog
 * abbreviations, and page footers do not count. Dollar amounts are kept unless foldMoney is set.
 */
export function sectionCompareKey(text: string, foldMoney = false): string {
  let value = text.replace(/\u00a0/g, " ");
  value = value.replace(/([A-Za-z0-9])-\s+([A-Za-z])/g, "$1$2");
  value = value.replace(/([A-Za-z0-9])-([A-Za-z0-9])/g, "$1$2");
  value = value.replace(/\b(?:embryo transfer|qdata(?:\s+custom\s+catalogs)?\s+\d{1,2}\/\d{4}|accredited\s+[a-z .'-]{2,40}-bred)\b\.?/gi, " ");
  value = value.replace(/\bFut\./gi, "Futurity");
  value = value.replace(/\bInv\./gi, "Invitational");
  value = value.replace(/\bJuv\./gi, "Juvenile");
  value = value.replace(/\bMem\./gi, "Memorial");
  value = value.replace(/\bChamp\./gi, "Championship");
  value = value.replace(/\bFnl\./gi, "finalist");
  value = value.replace(/\bChlg\./gi, "challenge");
  if (foldMoney) value = value.replace(/\$[0-9][0-9,]*/g, " ");
  value = value.replace(/\bdam of \d+ foals?\b/gi, "dam of N foals");
  value = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  value = value.replace(/\b(fnl|fut|si)(?=[a-z])/g, "$1 ");
  value = value
    .split(" ")
    .flatMap((token) => {
      if (token === "fut") return ["futurity"];
      if (token === "fnl") return ["finalist"];
      if (token === "chlg") return ["challenge"];
      if (token === "juv") return ["juvenile"];
      if (token === "qual") return ["qualified"];
      if (token === "okbred") return ["oklahoma", "bred"];
      if (token === "nm") return ["new", "mexico"];
      if (token === "okla") return ["oklahoma"];
      return [token];
    })
    .join(" ");
  return value.replace(/\s+/g, " ").trim();
}

function sameBag(left: string, right: string): boolean {
  const a = left.split(" ").filter(Boolean).sort();
  const b = right.split(" ").filter(Boolean).sort();
  return a.length === b.length && a.every((token, index) => token === b[index]);
}

function isTokenPrefix(shorter: string[], longer: string[]): boolean {
  if (!shorter.length || shorter.length >= longer.length) return false;
  return shorter.every((token, index) => token === longer[index]);
}

export function reconcileSections(older: { text: string; date: string }, newer: { text: string; date: string }): Reconcile {
  const olderKey = sectionCompareKey(older.text);
  const newerKey = sectionCompareKey(newer.text);
  if (olderKey === newerKey || sameBag(olderKey, newerKey)) return { kind: "same" };
  const olderMoney = sectionCompareKey(older.text, true);
  const newerMoney = sectionCompareKey(newer.text, true);
  if (olderMoney === newerMoney || sameBag(olderMoney, newerMoney)) {
    return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
  }
  if (olderMoney.replace(/ /g, "") === newerMoney.replace(/ /g, "")) return { kind: "same" };
  const olderTokens = olderMoney.split(" ").filter(Boolean);
  const newerTokens = newerMoney.split(" ").filter(Boolean);
  if (isTokenPrefix(olderTokens, newerTokens) || isTokenPrefix(newerTokens, olderTokens)) {
    return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
  }
  const aligned = alignTokens(olderTokens, newerTokens);
  if (aligned === "conflict") return { kind: "conflict" };
  if (aligned === "same") return { kind: "same" };
  return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
}

const FUNCTION_WORD = new Set(["in", "the", "a", "an", "of", "and", "to"]);

function alignTokens(older: string[], newer: string[]): "same" | "adds" | "conflict" {
  let at = 0;
  const extra: string[] = [];
  for (const token of older) {
    while (at < newer.length && newer[at] !== token) {
      extra.push(newer[at]!);
      at += 1;
    }
    if (at >= newer.length) return "conflict";
    at += 1;
  }
  extra.push(...newer.slice(at));
  if (!extra.length) return "same";
  if (extra.every((token) => FUNCTION_WORD.has(token))) return "same";
  return "adds";
}

function uniqueDates(...dates: string[]): string[] {
  return [...new Set(dates.filter(Boolean))];
}

export type SectionVerdict = {
  ok: boolean;
  text: string;
  dates: string[];
  independentSources: number;
  crossChecked: boolean;
  provenance: SectionSource;
};

/** When two or more catalogs have the section, they must agree or the newer one may only add produce or earnings. */
export function crossCheckSection(copies: { text: string; source: SectionSource }[]): SectionVerdict | { conflict: true; official: SectionSource[] } {
  const usable = copies.filter((copy) => copy.text.trim());
  if (!usable.length) return { conflict: true, official: [] };
  const ordered = [...usable].sort((a, b) => a.source.date.localeCompare(b.source.date));
  let winner = ordered[0]!;
  const dates = [winner.source.date];
  for (const next of ordered.slice(1)) {
    const older = winner.source.date <= next.source.date ? winner : next;
    const newer = older === winner ? next : winner;
    const result = reconcileSections({ text: older.text, date: older.source.date }, { text: newer.text, date: newer.source.date });
    if (result.kind === "conflict") return { conflict: true, official: ordered.map((copy) => copy.source) };
    const olderLen = sectionCompareKey(older.text, true).length;
    const newerLen = sectionCompareKey(newer.text, true).length;
    winner = newerLen >= olderLen ? newer : older;
    if (result.kind === "newer-adds") dates.push(...result.dates);
    else dates.push(next.source.date);
  }
  const distinct = new Set(ordered.map((copy) => whitespaceNorm(copy.text)));
  return {
    ok: true,
    text: winner.text.trim(),
    dates: uniqueDates(...dates),
    independentSources: ordered.length,
    crossChecked: ordered.length >= 2 && distinct.size === 1,
    provenance: winner.source,
  };
}

export type HorseHeader = { name: string; sex: string; year: number | null; sire: string; dam: string };

/**
 * A page for the dam, built by moving each family section up one generation.
 * Her foals stay as the produce under her own record. The sire paragraph is copied only when a sire page is supplied.
 */
export function shiftUpPage(foal: CatalogText, horse: HorseHeader, sirePage: CatalogText | null): BuiltCatalogPage | BlockedCatalogPage {
  return buildShift([foal], horse, sirePage ? [sirePage] : []);
}

export function buildShift(foals: CatalogText[], horse: HorseHeader, sirePages: CatalogText[]): BuiltCatalogPage | BlockedCatalogPage {
  const matching = foals.filter((page) => {
    const dam = damIdentity(page.text);
    if (!dam) return false;
    if (pedigreeNameKey(dam.name) !== pedigreeNameKey(horse.name)) return false;
    if (horse.sire && pedigreeNameKey(dam.by) !== pedigreeNameKey(horse.sire)) return false;
    if (horse.year && dam.year && dam.year !== horse.year) return false;
    return true;
  });
  if (!matching.length) return { blocked: true, reason: "no-source", official: foals.map(officialOf) };
  if (horse.dam) {
    const seconds = matching.map((page) => damIdentity(page.text)?.secondDam ?? "").map(pedigreeNameKey).filter(Boolean);
    if (seconds.length && seconds.every((name) => name !== pedigreeNameKey(horse.dam))) {
      return { blocked: true, reason: "ambiguous-dam", official: matching.map(officialOf) };
    }
  }
  if (ambiguousDams(matching, horse)) return { blocked: true, reason: "ambiguous-dam", official: matching.map(officialOf) };
  return assemble("shift", horse, matching, sirePages, (blocks) => ({
    own: blocks.first,
    "1st": blocks.second,
    "2nd": blocks.third,
    "3rd": "",
  }));
}

/**
 * The dam's own catalog page, shifted so her family is this horse's second dam.
 * Her 1st-dam section is copied verbatim into the second-dam slot. Her race record is not invented.
 */
export function buildFromDam(pages: CatalogText[], horse: HorseHeader, sirePages: CatalogText[]): BuiltCatalogPage | BlockedCatalogPage {
  const matching = pages.filter((page) => pedigreeNameKey(pageSubject(page.text)) === pedigreeNameKey(horse.dam));
  if (!matching.length) return { blocked: true, reason: "no-source", official: pages.map(officialOf) };
  return assemble("dam", horse, matching, sirePages, (blocks) => ({
    own: "",
    "1st": "",
    "2nd": blocks.first,
    "3rd": blocks.second,
  }));
}

function pageSubject(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const hip = lines.findIndex((line) => /^hip no\.?$/i.test(line) || /^hip no\b/i.test(line));
  const window = lines.slice(Math.max(0, hip), hip + 8);
  const named = window.find((line) => /^[A-Z][A-Za-z0-9'’ .'-]{2,40}$/.test(line) && !/hip no|consigned|sorrel|bay|gray|chestnut|brown|black|colt|filly|gelding|mare|horse/i.test(line));
  return named ?? "";
}

/** A sibling's page: same dam family, this horse's header, sire paragraph from the sire's newest catalog page. */
export function buildSibling(pages: CatalogText[], horse: HorseHeader, sirePages: CatalogText[]): BuiltCatalogPage | BlockedCatalogPage {
  const matching = pages.filter((page) => {
    const dam = damIdentity(page.text);
    return !!dam && pedigreeNameKey(dam.name) === pedigreeNameKey(horse.dam);
  });
  if (!matching.length) return { blocked: true, reason: "no-source", official: [] };
  if (ambiguousDams(matching, { ...horse, name: horse.dam, sire: "", dam: "" })) {
    return { blocked: true, reason: "ambiguous-dam", official: matching.map(officialOf) };
  }
  return assemble("sibling", horse, matching, sirePages, (blocks) => ({
    own: "",
    "1st": blocks.first,
    "2nd": blocks.second,
    "3rd": blocks.third,
  }));
}

function ambiguousDams(pages: CatalogText[], horse: HorseHeader): boolean {
  const ids = pages.map((page) => damIdentity(page.text)).filter((item): item is DamIdentity => !!item);
  const keys = new Set(ids.map((item) => `${item.year ?? ""}|${pedigreeNameKey(item.by)}`));
  if (keys.size <= 1) return false;
  const seconds = new Set(ids.map((item) => pedigreeNameKey(item.secondDam)).filter(Boolean));
  if (horse.dam && seconds.size === 1 && seconds.has(pedigreeNameKey(horse.dam))) return false;
  if (seconds.size === 1 && ids.every((item) => pedigreeNameKey(item.secondDam))) return false;
  return true;
}

function assemble(
  source: BuiltCatalogPage["source"],
  horse: HorseHeader,
  pages: CatalogText[],
  sirePages: CatalogText[],
  pick: (blocks: FamilyBlocks) => Record<"own" | "1st" | "2nd" | "3rd", string>,
): BuiltCatalogPage | BlockedCatalogPage {
  const roles: Array<"own" | "1st" | "2nd" | "3rd"> = ["own", "1st", "2nd", "3rd"];
  const sections: FamilySection[] = [];
  for (const role of roles) {
    const copies = pages
      .map((page) => ({ text: pick(familyBlocks(page.text))[role], source: sourceOf(page) }))
      .filter((copy) => copy.text.trim());
    if (!copies.length) continue;
    if (copies.some((copy) => !copy.source.date)) return { blocked: true, reason: "undated", official: pages.map(officialOf) };
    const verdict = crossCheckSection(copies);
    if ("conflict" in verdict) return { blocked: true, reason: "conflict", official: pages.map(officialOf) };
    sections.push({
      role,
      text: relabelGeneration(verdict.text, role),
      asOf: verdict.provenance.date,
      asOfLabel: asOfLabel(verdict.provenance.date),
      provenance: verdict.provenance,
      dates: verdict.dates,
      independentSources: verdict.independentSources,
      crossChecked: verdict.crossChecked,
    });
  }
  const sireCopies = sirePages
    .map((page) => ({ text: familyBlocks(page.text).sire, source: sourceOf(page) }))
    .filter((copy) => copy.text.trim() && copy.source.date);
  if (sireCopies.length) {
    const verdict = crossCheckSection(sireCopies);
    if (!("conflict" in verdict)) {
      sections.unshift({
        role: "sire",
        text: verdict.text,
        asOf: verdict.provenance.date,
        asOfLabel: asOfLabel(verdict.provenance.date),
        provenance: verdict.provenance,
        dates: verdict.dates,
        independentSources: verdict.independentSources,
        crossChecked: verdict.crossChecked,
      });
    }
  }
  if (!sections.length) return { blocked: true, reason: "no-source", official: pages.map(officialOf) };
  const asOf = sections.map((section) => section.asOf).sort().at(-1) ?? "";
  if (!asOf) return { blocked: true, reason: "undated", official: pages.map(officialOf) };
  const sales = [...new Set(pages.map((page) => page.sale))];
  const emphasisKnown = pages.every((page) => page.emphasisKnown);
  return {
    source,
    label: `Stayblz catalog page · built from ${sales.join("; ")} catalogs, updated ${asOf}`,
    asOf,
    asOfLabel: asOfLabel(asOf),
    header: horse,
    sections,
    official: pages.map(officialOf),
    chargeable: emphasisKnown && sections.every((section) => section.asOfLabel.startsWith("current as of ")),
    emphasisKnown,
    note: emphasisKnown ? null : "Black type not verified, see official catalog.",
  };
}

function sourceOf(page: CatalogText): SectionSource {
  return { sale: page.sale, hip: page.hip, sha256: page.sha256, date: page.date || catalogDate(page.text), url: page.url };
}

function officialOf(page: CatalogText): { url: string; sale: string; hip: string } {
  return { url: page.url, sale: page.sale, hip: page.hip };
}

/** The dam heading matches this horse. The rest of the paragraph stays as printed. */
export function relabelGeneration(text: string, role: "own" | "1st" | "2nd" | "3rd" | "sire"): string {
  if (role === "sire" || role === "own") return text.replace(/^\s*(?:1st|2nd|3rd)\s+dam\s+/i, "").trim();
  return text.replace(/^\s*(?:1st|2nd|3rd)\s+dam\s*/i, `${role} dam `);
}

export function isBlocked(page: BuiltCatalogPage | BlockedCatalogPage): page is BlockedCatalogPage {
  return "blocked" in page;
}

/** Family sections that appear in two or more catalogs. The rate is conflicts divided by sections compared. */
export function conflictRate(pages: CatalogText[]): { compared: number; conflicts: number; rate: number } {
  const groups = new Map<string, CatalogText[]>();
  for (const page of pages) {
    const dam = damIdentity(page.text);
    if (!dam) continue;
    const key = `${pedigreeNameKey(dam.name)}|${dam.year ?? ""}|${pedigreeNameKey(dam.by)}`;
    groups.set(key, [...(groups.get(key) ?? []), page]);
  }
  let compared = 0;
  let conflicts = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const blocks = group.map((page) => familyBlocks(page.text));
    for (const role of ["first", "second", "third"] as const) {
      const copies = group
        .map((page, index) => ({ text: blocks[index]![role], source: sourceOf(page) }))
        .filter((copy) => copy.text.trim() && copy.source.date);
      if (copies.length < 2) continue;
      compared += 1;
      if ("conflict" in crossCheckSection(copies)) conflicts += 1;
    }
  }
  return { compared, conflicts, rate: compared ? conflicts / compared : 0 };
}

export function reviewHtml(page: BuiltCatalogPage, imageFile: string): string {
  const sections = page.sections
    .map((section) => `<h2>${section.role}</h2><p>${section.asOfLabel}</p><pre>${escapeHtml(section.text)}</pre>`)
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(page.header.name)}</title></head><body><h1>${escapeHtml(page.header.name)}</h1><p>${escapeHtml(page.label)}</p><p>${escapeHtml(page.asOfLabel)}</p><img alt="Source catalog page" src="${escapeHtml(imageFile)}">${sections}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
