/**
 * A Quarter Horse catalog page in the same shape as a Thoroughbred page:
 * bracket, sire paragraph, and dam sections with one foal per line.
 * Printed capitals, speed index, and ROM are not rewritten.
 * A rebuilt page is used only when the horse's own page is missing.
 */
import { buildOwnCatalog, catalogParts, normalizeCatalogText, rebuildCatalog, type BuiltCatalog, type BuiltLine, type CatalogAsk, type CatalogSale, type CatalogTextPage, type OfficialLink } from "./catalogBuild";
import { qhNameKey, type QhEntry } from "./qhParse";
import { QH_SUGGESTED } from "./qhHouses";

/** Same fields as a Thoroughbred blocked page's `official` links. */
export type QhConflictSource = OfficialLink;

export type QhConflict = { name: string; sources: QhConflictSource[] };

export type QhResolution =
  | { status: "found"; page: BuiltCatalog }
  | { status: "suggested"; page: BuiltCatalog }
  | { status: "conflict"; conflict: QhConflict }
  | { status: "missing" };

const DAM_LABEL = /^(?:1st dam|2nd dam|3rd dam|4th dam)\s+/i;

export function buildQhOwn(entry: QhEntry, sale?: CatalogSale | null): BuiltCatalog {
  const text = entry.text;
  const page = buildOwnCatalog(text, {
    name: entry.namedOnPage ? entry.name : entry.name,
    sourceUrl: entry.sourceUrl,
    fetchedAt: entry.fetchedAt,
    unnamed: !entry.namedOnPage,
    sale: sale ?? null,
    citation: `${entry.saleName} · Hip ${entry.hip}`,
    color: entry.color,
  });
  page.bracket = qhBracket(text);
  page.header.name = entry.name;
  page.header.sex = entry.sex || page.header.sex;
  page.header.color = entry.color || page.header.color;
  page.header.foaled = entry.foalingYear ? String(entry.foalingYear) : page.header.foaled;
  const foaling = qhFoalingTitle(text);
  if (foaling) page.header.bookTitle = foaling;
  page.header.printed = (page.header.printed ?? []).filter((line) => !line.includes("{") && line.length < 60);
  const fourth = fourthDam(text);
  if (fourth) {
    const third = page.sections.find((section) => section.id === "dam-3");
    if (third && third.text.includes(fourth)) {
      third.text = third.text.slice(0, third.text.indexOf(fourth)).trim();
      third.lines = qhDamLines(third.text);
    }
    if (!page.sections.some((section) => section.id === "dam-4")) {
      page.sections.push(sectionFrom("dam-4", "4th dam", fourth, entry));
    }
  }
  const seen = new Set<string>();
  page.sections = page.sections.filter((section) => {
    if (seen.has(section.id)) return false;
    seen.add(section.id);
    return true;
  });
  for (const section of page.sections) {
    const cut = section.text.search(/\bENGAGEMENTS:|\bPAGE\s+\d+\b|QData Custom Catalogs/i);
    if (cut > 0) section.text = section.text.slice(0, cut).trim();
    if (section.id.startsWith("dam") && section.text) section.lines = qhDamLines(section.text);
    // The horse's own name is already the page title. It is not a source line under each dam.
    if (qhNameKey(section.source.from) && qhNameKey(section.source.from) === qhNameKey(entry.name)) section.source.from = "";
    // The sale and hip are already on the page. Repeating them under each dam is not part of the dam.
    const citation = (section.source.citation || "").trim();
    if (citation && section.text.startsWith(citation)) {
      section.text = section.text.slice(citation.length).trim();
      if (section.id.startsWith("dam") && section.text) section.lines = qhDamLines(section.text);
    }
    section.source.from = "";
    section.source.citation = "";
  }
  page.sectionSources = page.sections.map((section) => ({
    section: section.label,
    relative: `${entry.saleName} · Hip ${entry.hip}`,
    sourceUrl: section.source.sourceUrl,
  }));
  page.sales = sale ? [sale] : [];
  return page;
}

const PARENT_ROLES = ["sire", "dam"] as const;
const GRAND_ROLES = ["ss", "sd", "ds", "dd"] as const;
const GREAT_ROLES = ["sss", "ssd", "sds", "sdd", "dss", "dsd", "dds", "ddd"] as const;
const MONTH = "January|February|March|April|May|June|July|August|September|October|November|December";
const SEX = "Filly|Colt|Mare|Gelding|Horse|Ridgling";

/** The foaling line only. Pedigree names that were read onto that line stay out of the subtitle. */
export function qhFoalingTitle(text: string): string {
  for (const line of text.split(/\n/)) {
    const tidy = line.replace(/\s+/g, " ").trim();
    const found = tidy.match(new RegExp(`^(?:${MONTH})\\s+\\d{1,2},\\s+\\d{4}\\s+(?:[A-Za-z]+\\s+){0,3}(?:${SEX})\\b`, "i"));
    if (found) return found[0];
  }
  return "";
}

function cleanHorse(value: string): string {
  return value.replace(/[{}]/g, " ").replace(/\s+/g, " ").replace(/\s+\(\d{4}\)$/, "").trim();
}

type ChartPiece = { col: number; text: string; brace: boolean; line: number };
type ChartToken = { col: number; name: string; brace: boolean; line: number };

/** A brace in these books is sometimes a look-alike. Treat each one as the chart brace. */
function chartLine(line: string): string {
  return line.replace(/[\u007B\uFF5B\u23A7\u23A8\u23A9\u2774\uFE5B]/g, "{");
}

/** Two horses can land in one slot when the gap between them is narrow. Each speed index ends one horse. */
function splitHorses(text: string): string[] {
  const parts = text.match(/[A-Z0-9][A-Za-z0-9'.’ -]*?\s+SI\s+\d{2,3}(?=\s+[A-Z0-9]|$)/g);
  if (parts && parts.length >= 2 && parts.join(" ").replace(/\s+/g, " ") === text.replace(/\s+/g, " ")) {
    return parts.map((part) => cleanHorse(part)).filter(Boolean);
  }
  return text ? [text] : [];
}

/** One layout line can hold a parent, a grandparent, and a great-grandparent. A brace or a wide gap starts the next horse. Two spaces can sit inside a name. */
function chartPieces(line: string, lineNo: number): ChartPiece[] {
  const out: ChartPiece[] = [];
  const raw = chartLine(line);
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && raw[i] === " ") i++;
    if (i >= raw.length) break;
    let brace = false;
    if (raw[i] === "{") {
      brace = true;
      i++;
      while (i < raw.length && raw[i] === " ") i++;
    }
    const start = i;
    while (i < raw.length && raw[i] !== "{") {
      if (raw[i] === " " && raw[i + 1] === " " && raw[i + 2] === " ") break;
      i++;
    }
    const text = cleanHorse(raw.slice(start, i));
    for (const name of splitHorses(text)) out.push({ col: start, text: name, brace, line: lineNo });
  }
  return out;
}

/**
 * Put the sire above the dam in one pair.
 * Heritage charts print the sire's sire on the sire's own line.
 * When the dam is the one on that line, the sire was already read first.
 * A leading brace on its own line is the dam, read before the sire.
 */
function orderPair(pair: ChartToken[], childLine: number): ChartToken[] {
  if (pair.length < 2) return pair;
  if (pair[0]!.line === childLine || pair[1]!.line === childLine) return pair;
  if (pair[0]!.brace && !pair[1]!.brace) return [pair[1]!, pair[0]!];
  return pair;
}

/** Heritage charts read the sire's dam before the sire's sire when neither is on the sire's line. */
function orderSireParents(pair: ChartToken[], childLine: number): ChartToken[] {
  const ordered = orderPair(pair, childLine);
  if (ordered.length < 2) return ordered;
  if (ordered[0]!.line === childLine || ordered[1]!.line === childLine) return ordered;
  if (ordered[0]!.brace || ordered[1]!.brace) return ordered;
  return [ordered[1]!, ordered[0]!];
}

function namesAfterSex(line: string): string[] {
  const tidy = line.replace(/\s+/g, " ").trim();
  const rest = tidy.replace(new RegExp(`^(?:${MONTH})\\s+\\d{1,2},\\s+\\d{4}\\s+(?:[A-Za-z]+\\s+){0,3}(?:${SEX})\\b`, "i"), "").trim();
  if (!rest || rest === tidy) return [];
  const names = rest.replace(/[{}]/g, " ").match(/[A-Z][A-Za-z0-9'.’ -]*?(?:\s+SI\s+\d{2,3}|\s+TB)(?=\s+[A-Z]|$)/g) ?? [];
  return names.map((name) => cleanHorse(name)).filter(Boolean);
}

function sameHorse(a: string, b: string): boolean {
  const key = qhNameKey(a);
  return key.length > 1 && key === qhNameKey(b);
}

function chartColumns(text: string, subject: string): { parents: string[]; grands: string[]; greats: string[]; damYear: string } {
  const lines = text.split(/\n/);
  const tokens: ChartToken[] = [];
  const glued: string[] = [];
  let damYear = "";
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo]!;
    if (/^\s*By\s+[A-Z]/.test(line)) break;
    if (/hip no|consigned by/i.test(line)) continue;
    if (/^\s*\d{1,4}\s+\S.*\s+\d{1,4}\s*$/.test(line)) continue;
    if (new RegExp(`^(?:${MONTH})\\s+\\d{1,2},\\s+\\d{4}\\b`, "i").test(line.replace(/\s+/g, " ").trim())) {
      glued.push(...namesAfterSex(line));
      continue;
    }
    for (const piece of chartPieces(line, lineNo)) {
      if (/^\(\d{4}\)$/.test(piece.text)) {
        damYear = piece.text.slice(1, -1);
        continue;
      }
      if (/^\d{1,8}$/.test(piece.text)) continue;
      if (!/[A-Za-z]{2}/.test(piece.text)) continue;
      if (subject && sameHorse(piece.text, subject)) continue;
      tokens.push({ col: piece.col, name: piece.text, brace: piece.brace, line: piece.line });
    }
  }
  const cols = [...new Set(tokens.map((token) => token.col))].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const col of cols) {
    const last = groups[groups.length - 1];
    if (last && col - last[last.length - 1]! <= 10) last.push(col);
    else groups.push([col]);
  }
  const namesIn = (group: number[]) => tokens.filter((token) => group.includes(token.col));
  const clusters = groups.map(namesIn).filter((names) => names.length > 0);
  // Left to right: parents, grandparents, great-grandparents. A leftover subject column is only one name.
  const useful = clusters.filter((names) => names.length >= 2);
  const parentTokens = (useful[0] ?? []).slice(0, 2);
  const parents = parentTokens.map((token) => token.name);
  const grandTokens = (useful[1] ?? []).slice(0, 4);
  const sireLine = parentTokens[0]?.line ?? -1;
  const damLine = parentTokens[1]?.line ?? -1;
  const orderedGrands = [
    ...orderSireParents(grandTokens.slice(0, 2), sireLine),
    ...orderPair(grandTokens.slice(2, 4), damLine),
  ];
  const grands = orderedGrands.map((token) => token.name);
  const greatTokens = (useful[2] ?? []).slice(0, 8);
  // The first great-grandparent pair is sometimes read dam first. A leading brace marks that dam.
  if (greatTokens.length >= 2 && greatTokens[0]!.brace && !greatTokens[1]!.brace) {
    const dam = greatTokens[0]!;
    greatTokens[0] = greatTokens[1]!;
    greatTokens[1] = dam;
  }
  const greats = greatTokens.map((token) => token.name);
  const missing = glued.filter((name) => !greats.some((row) => sameHorse(row, name)));
  return { parents, grands, greats: [...missing, ...greats].slice(0, 8), damYear };
}

function proseSlots(text: string): Record<string, string> {
  const flat = normalizeCatalogText(text);
  const sire = flat.match(/\bBy\s+(.+?)\s+\(\d{4}\)/)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const dam = flat.match(/\b1st dam\s+([^,]+),\s+by\s+([^.]{2,80})/i);
  const second = flat.match(/\b2nd dam\s+([^,]+),\s+by\s+/i);
  const third = flat.match(/\b3rd dam\s+([^,]+),\s+by\s+/i);
  return {
    sire,
    dam: dam?.[1]?.replace(/\s+/g, " ").trim() ?? "",
    ds: dam?.[2]?.replace(/\s+/g, " ").trim() ?? "",
    dd: second?.[1]?.replace(/\s+/g, " ").trim() ?? "",
    ddd: third?.[1]?.replace(/\s+/g, " ").trim() ?? "",
  };
}

export function qhBracket(text: string): { role: string; name: string; year: string }[] {
  const subject = text.split(/\n/).map((line) => line.match(/^\s*(\d{1,4})\s+(\S.*?)\s+\1\s*$/)?.[2]?.replace(/\s+SI(?:\s+\d{2,3})?$/i, "").trim() ?? "").find(Boolean) ?? "";
  const chart = chartColumns(text, subject);
  const prose = proseSlots(text);
  const named: Record<string, string> = { ...prose };
  PARENT_ROLES.forEach((role, index) => { if (chart.parents[index]) named[role] = chart.parents[index]!; });
  GRAND_ROLES.forEach((role, index) => { if (chart.grands[index]) named[role] = chart.grands[index]!; });
  GREAT_ROLES.forEach((role, index) => { if (chart.greats[index]) named[role] = chart.greats[index]!; });
  // The dam paragraph names the dam's sire and the second dam. Use that when the chart read those two the other way round.
  if (prose.ds && named.dd && sameHorse(named.dd, prose.ds) && !sameHorse(named.ds ?? "", prose.ds)) {
    const swapped = named.ds ?? "";
    named.ds = named.dd;
    if (swapped) named.dd = swapped;
    else if (prose.dd) named.dd = prose.dd;
  }
  const rows: { role: string; name: string; year: string }[] = [];
  for (const role of [...PARENT_ROLES, ...GRAND_ROLES, ...GREAT_ROLES]) {
    const name = (named[role] ?? "").trim();
    if (!name) continue;
    rows.push({ role, name, year: role === "dam" ? chart.damYear : "" });
  }
  return rows;
}

export function qhDamLines(text: string): BuiltLine[] {
  const body = text.replace(DAM_LABEL, "").replace(/\s+/g, " ").trim();
  if (!body) return [];
  const starts = foalStarts(body);
  const parts: string[] = [];
  let cursor = 0;
  for (const at of starts) {
    if (at <= cursor) continue;
    parts.push(body.slice(cursor, at).trim());
    cursor = at;
  }
  parts.push(body.slice(cursor).trim());
  return parts.filter(Boolean).map((line, index) => ({
    text: line,
    caps: lineIsBlackType(line),
    kind: index === 0 ? "lead" as const : "entry" as const,
    spans: [{ text: line, bold: false, italic: false }],
  }));
}

function foalStarts(body: string): number[] {
  const starts: number[] = [];
  const covered: { from: number; to: number }[] = [];
  const paren = /\((?:[cfghrs]\.\s+by\s+[A-Za-z][^)]{0,80}|[A-Z][A-Za-z0-9' .’-]{1,60})\)[.,]/g;
  let match: RegExpExecArray | null;
  while ((match = paren.exec(body))) {
    const head = body.slice(0, match.index);
    const name = head.match(/([A-Z][A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,8})\s*$/);
    const at = name ? match.index - name[0].length : match.index;
    if (at > 0 && /\s/.test(body[at - 1] ?? "")) {
      starts.push(at);
      covered.push({ from: at, to: match.index + match[0].length });
    }
  }
  const bare = /(?:^|\s)([A-Z]{2,}(?:\s+[A-Z][A-Za-z0-9'’.-]*){0,6}\s+SI\s+\d{2,3})\./g;
  while ((match = bare.exec(body))) {
    const at = match.index + (match[0].startsWith(" ") ? 1 : 0);
    if (at <= 0 || !/\s/.test(body[at - 1] ?? "") || covered.some((span) => at > span.from && at < span.to)) continue;
    starts.push(at);
  }
  return [...new Set(starts)].sort((a, b) => a - b);
}

function lineIsBlackType(line: string): boolean {
  const named = line.match(/^([A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+)*)\s+(?:SI\s+\d{2,3}\b|,|\()/)?.[1] ?? "";
  const words = named.split(/\s+/).filter((word) => /[A-Za-z]/.test(word) && word.toUpperCase() !== "SI");
  const long = words.filter((word) => word.replace(/[^A-Za-z]/g, "").length >= 2);
  return long.length > 0 && long.every((word) => word === word.toUpperCase());
}

function fourthDam(text: string): string {
  const flat = normalizeCatalogText(text);
  const at = flat.toLowerCase().indexOf("4th dam");
  if (at < 0) return "";
  const rest = flat.slice(at);
  const stop = rest.search(/\bENGAGEMENTS:|\bPAGE\s+\d+\b|QData Custom Catalogs/i);
  return (stop < 0 ? rest : rest.slice(0, stop)).trim();
}

function sectionFrom(id: string, label: string, text: string, entry: QhEntry) {
  return {
    id,
    label,
    text,
    lines: qhDamLines(text),
    missing: "",
    asOf: "",
    source: {
      sourceUrl: entry.sourceUrl,
      fetchedAt: entry.fetchedAt,
      from: entry.name,
      citation: `${entry.saleName} · Hip ${entry.hip}`,
    },
  };
}

/** Two sources that name the same horse and disagree on sire, dam, or foaling year. */
export function qhConflict(askName: string, entries: QhEntry[]): QhConflict | null {
  const key = qhNameKey(askName);
  if (!key) return null;
  const named = entries.filter((entry) => entry.namedOnPage && qhNameKey(entry.name) === key);
  if (named.length < 2) return null;
  const base = named[0]!;
  const different = named.some((entry) => {
    const sire = qhNameKey(entry.sire) && qhNameKey(base.sire) && qhNameKey(entry.sire) !== qhNameKey(base.sire);
    const dam = qhNameKey(entry.dam) && qhNameKey(base.dam) && qhNameKey(entry.dam) !== qhNameKey(base.dam);
    const year = entry.foalingYear != null && base.foalingYear != null && entry.foalingYear !== base.foalingYear;
    return sire || dam || year;
  });
  if (!different) return null;
  return {
    name: askName,
    sources: named.map((entry) => ({
      url: entry.sourceUrl,
      sale: entry.saleName,
      hip: entry.hip,
    })),
  };
}

export function resolveQh(ask: CatalogAsk, entries: QhEntry[], sale?: CatalogSale | null): QhResolution {
  const conflict = ask.name ? qhConflict(ask.name, entries) : null;
  if (conflict) return { status: "conflict", conflict };
  const exact = entries.find((entry) => exactEntry(ask, entry));
  if (exact) return { status: "found", page: buildQhOwn(exact, sale) };
  const pages = relativePages(ask, entries);
  if (!pages.length) return { status: "missing" };
  const rebuilt = rebuildCatalog(ask, pages, sale);
  if (!rebuilt) return { status: "missing" };
  rebuilt.identity = "suggested";
  rebuilt.note = QH_SUGGESTED;
  refreshFirstDam(rebuilt, ask, entries);
  for (const section of rebuilt.sections) {
    if (section.id.startsWith("dam") && section.text) section.lines = qhDamLines(section.text);
  }
  return { status: "suggested", page: rebuilt };
}

function exactEntry(ask: CatalogAsk, entry: QhEntry): boolean {
  if (!entry.namedOnPage || !ask.name) return false;
  if (qhNameKey(entry.name) !== qhNameKey(ask.name)) return false;
  if (ask.sire && qhNameKey(entry.sire) !== qhNameKey(ask.sire)) return false;
  if (ask.dam && qhNameKey(entry.dam) !== qhNameKey(ask.dam)) return false;
  if (ask.year != null && entry.foalingYear != null && ask.year !== entry.foalingYear) return false;
  return true;
}

function relativePages(ask: CatalogAsk, entries: QhEntry[]): CatalogTextPage[] {
  const tagged = entries
    .map((entry) => ({ entry, relation: relationOf(ask, entry) }))
    .filter((row): row is { entry: QhEntry; relation: CatalogTextPage["relation"] } => !!row.relation);
  const newest = (relation: CatalogTextPage["relation"]) =>
    tagged
      .filter((row) => row.relation === relation)
      .sort((a, b) => b.entry.fetchedAt.localeCompare(a.entry.fetchedAt))[0]?.entry;
  const picked = [newest("full_sibling"), newest("maternal_half"), newest("paternal_half"), newest("dam")].filter((entry): entry is QhEntry => !!entry);
  return picked.map((entry) => ({
    name: entry.name,
    sire: entry.sire,
    dam: entry.dam,
    year: entry.foalingYear,
    namedOnPage: entry.namedOnPage,
    relation: relationOf(ask, entry)!,
    text: entry.text,
    sourceUrl: entry.sourceUrl,
    fetchedAt: entry.fetchedAt,
    citation: `${entry.saleName} · Hip ${entry.hip}`,
  }));
}

function relationOf(ask: CatalogAsk, entry: QhEntry): CatalogTextPage["relation"] | null {
  if (exactEntry(ask, entry)) return null;
  const sameSire = !!qhNameKey(ask.sire) && qhNameKey(ask.sire) === qhNameKey(entry.sire);
  const sameDam = !!qhNameKey(ask.dam) && qhNameKey(ask.dam) === qhNameKey(entry.dam);
  if (sameSire && sameDam) return "full_sibling";
  if (sameDam && !sameSire) return "maternal_half";
  if (sameSire && !sameDam) return "paternal_half";
  if (qhNameKey(entry.name) && qhNameKey(entry.name) === qhNameKey(ask.dam)) return "dam";
  return null;
}

/** The 1st dam produce record comes from the newest catalog that prints that mare as 1st dam. */
function refreshFirstDam(page: BuiltCatalog, ask: CatalogAsk, entries: QhEntry[]) {
  const damKey = qhNameKey(ask.dam);
  if (!damKey) return;
  const newest = entries
    .filter((entry) => qhNameKey(entry.dam) === damKey)
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0];
  if (!newest) return;
  const fresh = catalogParts(newest.text).dams.find((row) => row.generation === 1);
  if (!fresh?.text) return;
  const next = {
    id: "dam-1",
    label: "1st dam",
    text: fresh.text,
    lines: qhDamLines(fresh.text),
    missing: "",
    asOf: "",
    source: {
      sourceUrl: newest.sourceUrl,
      fetchedAt: newest.fetchedAt,
      from: `${newest.name} · newest produce record`,
      citation: `${newest.saleName} · Hip ${newest.hip}`,
    },
  };
  const index = page.sections.findIndex((section) => section.id === "dam-1");
  if (index >= 0) page.sections[index] = next;
  else page.sections.unshift(next);
  const listed = page.sectionSources.find((row) => row.section === "1st dam");
  if (listed) {
    listed.relative = next.source.from;
    listed.sourceUrl = newest.sourceUrl;
  } else {
    page.sectionSources.unshift({ section: "1st dam", relative: next.source.from, sourceUrl: newest.sourceUrl });
  }
}

export function pageMatchesSource(page: BuiltCatalog, source: string): string {
  const flat = normalizeCatalogText(source);
  for (const section of page.sections) {
    if (section.missing || !section.text) continue;
    if (!flat.includes(section.text)) return `${section.id} is not a slice of the source`;
    const body = section.text.replace(DAM_LABEL, "").replace(/\s+/g, " ").trim();
    const joined = section.lines.map((line) => line.text).join(" ").replace(/\s+/g, " ").trim();
    if (joined !== body) return `${section.id} lines do not join to the source text`;
  }
  return "";
}
