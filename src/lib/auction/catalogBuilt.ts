/**
 * The Stayblz catalog page for any horse: finds the sale page in the hip index, reads the official PDF, and builds the
 * page from its words (catalogBuild.ts).
 *
 * Nothing is trusted from the index alone. The printed page decides who the horse is:
 * - its own page: the printed name is the horse, or the page is unnamed and the sire, dam and foal year all match;
 * - otherwise a relative's page fills the parts it can, and the result is a suggestion ("Not verified");
 * - otherwise there is no page. An empty page is never returned.
 */
import { catalogSireDamBlocksOn } from "../features";
import { supabase } from "../supabase";
import { auctionNameKey, listedHorse, listedTitle } from "./facts";
import { asOfLabel, isCatalogDate } from "./catalogReconcile";
import { saleYearOf, sourceLine, type CatalogSourceLine } from "./catalogMatch";
import { headerFromPdfText } from "./catalogAccuracy";
import { applyBlackType, blockCatalog, buildOwnCatalog, catalogDate, catalogSort, completeFromFamily, fillCatalogGaps, orderSections, ownCatalogFrom, publishCatalog, rebuildCatalog, stripCatalogLead, type BuiltCatalog, type BuiltSection, type CatalogSale, type CatalogTextPage, type FamilySource, type OfficialLink } from "./catalogBuild";
import { CatalogFetchError, catalogGet } from "./http";
import { digitalEntryFrom, printedPagesFrom, type DigitalListing } from "./fasigDigital";
import { extractPdfText } from "./pdfText";
import { catalogFontSpans } from "./pdfEmphasis";

export type BuiltAsk = { name: string; sire: string; dam: string; year: number | null };

/** One horse the caller can pick. No pedigree. */
export type CatalogChoice = {
  name: string;
  sire: string;
  dam: string;
  foalYear: number | null;
  breed: "TB" | "QH";
  hipId: string;
};

/** Too many catalog pages are being read at once, or the sale company's site isn't answering. Try again. */
export class CatalogBusyError extends Error {
  constructor() {
    super("The sale catalogs are busy.");
    this.name = "CatalogBusyError";
  }
}

type HipRow = {
  house: string;
  sale_code: string;
  sale_name: string;
  sale_date: string | null;
  hip: string;
  sire: string;
  dam: string;
  foaling_year: number | null;
  consignor: string;
  catalog_url: string;
  registered_name?: string;
};

type Confidence = "High" | "Medium" | "Low";

/** Who the printed page says it is about. `name` is empty when the horse was sold unnamed. */
export type CatalogSubject = { hip: string; name: string; sire: string; dam: string; year: number | null; sex: string };

type HipPage = { subject: CatalogSubject; text: string; built: BuiltCatalog };

const ROW_COLS = "house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,consignor,catalog_url,registered_name";
/** Each read waits its turn behind the polite gap in http.ts, so one request reads only a few pages. */
const MAX_READS = 6;
const MAX_WAITING = 6;
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_MS = 60 * 60 * 1000;
/** The database is small. Past this many saved pages, old ones make room and new ones are read again next time. */
const MAX_SAVED = 3000;

const COLORS = "dark bay or brown|dark bay\\/br\\.?|dark bay|bay|brown|chestnut|gray or roan|grey or roan|gray|grey|roan|black|white|palomino|buckskin|dun";
const SEXES = "filly|colt|mare|gelding|ridgling|stallion|horse";
const COLOR_SEX = new RegExp(`\\b(?:${COLORS})\\b\\.?\\s+(${SEXES})\\b`, "i");
const ONLY_COLOR_SEX = new RegExp(`^(?:${COLORS})\\.?\\s+(?:${SEXES})\\s*\\.?$`, "i");
const MONTH = "January|February|March|April|May|June|July|August|September|October|November|December";
const DOTS = /\.{2,}|(?:\s\.){2,}/;

/** Reads the top of a thoroughbred catalog page. Null when the page doesn't say clearly which horse it is. */
export function catalogSubject(text: string): CatalogSubject | null {
  const printed = headerFromPdfText(text);
  if (!printed.hip || !printed.sire || !printed.dam) return null;
  const lines = text.split(/\n/).map((line) => line.replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim()).filter(Boolean);
  const by = lines.findIndex((line) => /^By [A-Z]/.test(line));
  const head = by >= 0 ? lines.slice(0, by) : lines;
  const chart = head.findIndex((line) => DOTS.test(line));
  // The eight great-grandparents sit right above the dotted chart. The line above them is the page's title.
  if (chart < 9) return null;
  const above = head.slice(0, chart - 8);
  let title = above[above.length - 1] ?? "";
  if (/\bfoaled\b/i.test(title)) title = above[above.length - 2] ?? "";
  const unnamed = ONLY_COLOR_SEX.test(title);
  if (!title || title.length > 40 || (!unnamed && /\b(consigned|agent|property of|hip no|barn \d)/i.test(title))) return null;
  const facts = head.join("\n");
  const year =
    facts.match(new RegExp(`\\bfoaled\\s+(?:(?:${MONTH})\\s+\\d{1,2},\\s+)?(\\d{4})\\b`, "i"))?.[1] ??
    facts.match(new RegExp(`\\b(?:${MONTH})\\s+\\d{1,2},\\s+(\\d{4})\\b`, "i"))?.[1];
  return {
    hip: printed.hip,
    name: unnamed ? "" : nameCase(title),
    sire: nameCase(printed.sire),
    dam: nameCase(printed.dam),
    year: year ? Number(year) : null,
    sex: facts.match(COLOR_SEX)?.[1]?.toLowerCase() ?? "",
  };
}

/** "GIRL WITH A DREAM" → "Girl With A Dream". A name already in mixed case is left as printed. */
function nameCase(value: string): string {
  if (/[a-z]/.test(value)) return value;
  return value.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (_all, before: string, letter: string) => before + letter.toUpperCase()).replace(/\(([a-z]{2,3})\)/gi, (code) => code.toUpperCase());
}

/**
 * Keeneland prints the mare's mating, her records and the eligibility lines between the sire and the 1st dam, and the
 * hip number at the very end. This puts the same lines in the order the builder reads. No word is changed or dropped,
 * except the hip number, which has its own place on the page. Other pages come back as they were.
 */
export function inReadingOrder(text: string): string {
  const lines = text.split(/\n/);
  const by = lines.findIndex((line) => /^\s*By\s+[A-Z]/.test(line));
  const dams = lines.findIndex((line, index) => index > by && /^\s*1st dam\s*$/i.test(line));
  if (by < 0 || dams < 0) return text;
  const parts = { sire: [] as string[], race: [] as string[], mated: [] as string[], produce: [] as string[], footer: [] as string[] };
  let part: keyof typeof parts = "sire";
  for (const raw of lines.slice(by, dams)) {
    const line = raw.trim();
    if (/^RACE RECORD:/.test(line)) part = "race";
    else if (/^PRODUCE RECORD:/.test(line)) part = "produce";
    else if (/^(?:Mated to|Not mated)\b/.test(line)) part = "mated";
    else if (/^(?:Racing prospect|Broodmare prospect|Racing or broodmare prospect|Stallion prospect|Foaled in|Engagements:|Accredited|Registered|Eligible|Nominated)\b/.test(line)) part = "footer";
    parts[part].push(line.replace(/^RACE RECORD:\s*/, "").replace(/^PRODUCE RECORD:\s*/, ""));
  }
  if (part === "sire") return text;
  const tail = lines.slice(dams).join("\n").replace(/\n\s*Barn\s*\n[^\n]*\n\s*Hip No\.?\s*\n\s*\d+[A-Za-z]?\s*$/i, "\n");
  const produce = [...parts.produce, ...parts.mated];
  return [
    ...lines.slice(0, by),
    ...parts.sire,
    tail.trimEnd(),
    ...(parts.race.length ? ["Race Record:", ...parts.race] : []),
    ...(produce.length ? ["Produce Record:", ...produce] : []),
    ...eligibility(parts.footer),
  ].join("\n");
}

/** The builder finds the footer by its first known line, so that line goes first. */
function eligibility(lines: string[]): string[] {
  const known = lines.findIndex((line) => /^(?:Foaled in|Engagements:|Accredited|Registered) /.test(`${line} `));
  return known > 0 ? [...lines.slice(known), ...lines.slice(0, known)] : lines;
}

function same(left: string, right: string): boolean {
  const key = auctionNameKey(left);
  return !!key && key === auctionNameKey(right);
}

/**
 * Keeneland's mixed-sale list puts "Name, year" in the sire column and the sire in the dam column.
 * A link made from such a row asks for the same thing, so both are put right here.
 */
const SHIFTED = /^(.+), ((?:19|20)\d{2})$/;

/** A search result for an unnamed hip is titled "Sire – Dam, 2022". That is the hip, not a horse's name. */
function hipTitle(ask: BuiltAsk): boolean {
  const key = (value: string) => auctionNameKey(value.replace(/\([A-Za-z]{2,3}\)/g, " "));
  const name = key(ask.name);
  const pair = `${key(ask.sire)} ${key(ask.dam)}`;
  return !!ask.sire && !!ask.dam && (name === pair || name.startsWith(`${pair} `));
}

export async function findBuiltCatalog(raw: BuiltAsk): Promise<BuiltCatalog | null> {
  let ask = raw;
  const shifted = raw.sire.match(SHIFTED);
  if (shifted) {
    if (/^unnamed$/i.test(shifted[1]!)) return null;
    ask = { name: shifted[1]!, sire: raw.dam, dam: "", year: Number(shifted[2]) };
  }
  const wantsHip = !shifted && hipTitle(ask);
  const reads = { left: MAX_READS };

  const own = [...(wantsHip ? [] : await rowsByName(ask)), ...(ask.sire && ask.dam ? await rowsByParents(ask) : [])];
  for (const row of nearestYear(own, ask.year).slice(0, 4)) {
    const saved = await savedPage(storedKey(row));
    if (!saved || Date.now() - saved.at >= FRESH_MS || thinCatalog(saved.page)) continue;
    if (!savedPageFits(saved.page, row, ask)) continue;
    return scoredOwn(applyHorseName(saved.page.built, row));
  }
  const siblings: { row: HipRow; page: HipPage }[] = [];
  let busy: CatalogBusyError | null = null;
  for (const row of nearestYear(own, ask.year)) {
    const page = await readHip(row, reads).catch((error: unknown) => {
      if (!(error instanceof CatalogBusyError)) throw error;
      busy = error;
      return null;
    });
    if (!page) continue;
    const { subject } = page;
    if (ask.sire && !same(subject.sire, ask.sire)) continue;
    if (ask.dam && !same(subject.dam, ask.dam)) continue;
    const yearFits = ask.year == null || subject.year == null || subject.year === ask.year;
    if (wantsHip) {
      if (yearFits) return scoredOwn(ownPage(page, row, hipName(subject), ""));
      continue;
    }
    if (subject.name && same(subject.name, ask.name)) {
      if (yearFits) return scoredOwn(ownPage(page, row, ask.name, ""));
      continue;
    }
    const indexedName = (row.registered_name || "").trim();
    if (!subject.name && indexedName && same(indexedName, ask.name) && same(subject.sire, row.sire) && (!row.dam || same(subject.dam, row.dam)) && yearFits) {
      return scoredOwn(ownPage(page, row, ask.name, "Sold unnamed. The sale index names this horse."));
    }
    if (!ask.sire || !ask.dam) continue;
    if (!subject.name && ask.year != null && subject.year === ask.year)
      return scoredOwn(ownPage(page, row, ask.name, "Sold unnamed. Matched by sire, dam and foal year."));
    // The same parents and year under another name is a different record of the same foal. It proves nothing here.
    if (subject.name && ask.year != null && subject.year === ask.year) continue;
    siblings.push({ row, page });
  }
  // The horse's own page may be the one that didn't answer, so don't offer a relative's page instead.
  if (busy) throw busy;
  // A row that still has no dam must not be filled in from the sire column or from another horse.
  if (own.length && own.every((row) => indexDamLost(row))) return blockedIndex(ask, own);
  if (wantsHip) return null;
  if (!ask.sire || !ask.dam) {
    if (!catalogSireDamBlocksOn()) return null;
    const parents = await parentsForName(ask.name);
    if (!parents) return null;
    ask = { ...ask, sire: parents.sire, dam: parents.dam, year: ask.year ?? parents.year };
  }

  const relatives: CatalogTextPage[] = [];
  let disagree = "";
  if (siblings[0] && relativeFits(siblings[0].page.subject, ask, "full_sibling")) {
    relatives.push(relative(siblings[0].page, siblings[0].row, "full_sibling"));
  } else {
    if (ask.dam) {
      const halves = await readableRelatives(await rowsByDam(ask), reads, (subject) => same(subject.dam, ask.dam) && !same(subject.sire, ask.sire));
      const second = halves.map((half) => half.page.built.bracket.find((entry) => entry.role === "ds")?.name || "").filter(Boolean);
      const secondKeys = [...new Set(second.map((name) => auctionNameKey(name)).filter(Boolean))];
      if (secondKeys.length > 1) disagree = "Sources disagree on the dam.";
      else if (halves[0] && relativeFits(halves[0].page.subject, ask, "maternal_half")) relatives.push(relative(halves[0].page, halves[0].row, "maternal_half"));
    }
    const paternal = await firstReadable(await rowsBySire(ask), reads, (subject) => same(subject.sire, ask.sire) && (!ask.dam || !same(subject.dam, ask.dam)));
    if (paternal && relativeFits(paternal.page.subject, ask, "paternal_half")) relatives.push(relative(paternal.page, paternal.row, "paternal_half"));
  }
  if (disagree && !relatives.some((page) => page.relation === "paternal_half" || page.relation === "full_sibling")) return null;
  if (disagree) {
    const kept = relatives.filter((page) => page.relation !== "maternal_half");
    relatives.length = 0;
    relatives.push(...kept);
  }
  if (!relatives.length) return null;
  // The relative's page never says it is this horse, so the result stays "suggested".
  const pages = relatives.map((page) => ({ ...page, namedOnPage: true }));
  let rebuilt = rebuildCatalog({ name: ask.name, sire: ask.sire, dam: ask.dam, year: ask.year }, pages);
  if (!rebuilt || rebuilt.identity !== "suggested" || !rebuilt.sections.some((section) => section.text)) {
    const damOnly = pages.filter((page) => page.relation === "maternal_half" || page.relation === "full_sibling" || page.relation === "dam");
    const sireOnly = pages.filter((page) => page.relation === "paternal_half" || page.relation === "full_sibling");
    rebuilt = (damOnly.length ? rebuildCatalog({ name: ask.name, sire: ask.sire, dam: ask.dam, year: ask.year }, damOnly) : null)
      ?? (sireOnly.length ? rebuildCatalog({ name: ask.name, sire: ask.sire, dam: ask.dam, year: ask.year }, sireOnly) : null);
  }
  if (!rebuilt || rebuilt.identity !== "suggested" || !rebuilt.sections.some((section) => section.text)) return null;
  if (!blocksBelong(rebuilt, ask, relatives)) return null;
  const sibling = relatives[0]!;
  const shared = sibling.relation === "paternal_half" ? `same sire ${ask.sire}` : `same dam ${ask.dam}`;
  rebuilt.note = `Built from a sibling's catalog page: ${sibling.name}, ${shared}.`;
  if (siblings[0] && ask.year == null) rebuilt.note = `${rebuilt.note} The foal year is missing, so this may be this horse's own sale page or a full brother's or sister's.`;
  const checked = relatives.every((page) => relativeFits({ sire: page.sire, dam: page.dam, name: page.name, hip: "", year: page.year, sex: "" }, ask, page.relation === "full_sibling" || page.relation === "maternal_half" || page.relation === "paternal_half" ? page.relation : "maternal_half"));
  const level: Confidence = disagree || !checked || ask.year == null ? "Low" : "Medium";
  const reason = disagree || (level === "Low" && ask.year == null ? "The foal year is missing." : "Built from a sibling's catalog page.");
  return withConfidence(withPlainNote(rebuilt), level, reason);
}

function scoredOwn(page: BuiltCatalog): BuiltCatalog {
  const plain = withPlainNote(page);
  if (plain.status === "emphasis-unknown" || plain.emphasisKnown === false) return withConfidence(plain, "Medium", "Black type was not verified.");
  return withConfidence(plain, "High", "This horse's own catalog page.");
}

function withConfidence(page: BuiltCatalog, confidence: Confidence, confidenceReason: string): BuiltCatalog {
  return { ...page, confidence, confidenceReason };
}

function savedPageFits(page: HipPage, row: HipRow, ask: BuiltAsk): boolean {
  const subject = page.subject;
  if (ask.sire && subject.sire && !same(subject.sire, ask.sire)) return false;
  if (ask.dam && subject.dam && !same(subject.dam, ask.dam)) return false;
  if (subject.name && ask.name && !same(subject.name, ask.name) && !(row.registered_name && same(row.registered_name, ask.name))) return false;
  return true;
}

function relativeFits(subject: CatalogSubject, ask: BuiltAsk, relation: "full_sibling" | "maternal_half" | "paternal_half"): boolean {
  if (!ask.sire || !ask.dam) return false;
  if (relation === "full_sibling") return same(subject.sire, ask.sire) && same(subject.dam, ask.dam);
  if (relation === "maternal_half") return same(subject.dam, ask.dam) && !same(subject.sire, ask.sire);
  return same(subject.sire, ask.sire) && !same(subject.dam, ask.dam);
}

/** Copied blocks must name the shared parent. A sibling's race record is never copied. */
function blocksBelong(page: BuiltCatalog, ask: BuiltAsk, relatives: CatalogTextPage[]): boolean {
  const sire = page.sections.find((section) => section.id === "sire" && section.text);
  if (sire && ask.sire && !auctionNameKey(sire.text).includes(auctionNameKey(ask.sire))) return false;
  const dam = page.sections.find((section) => section.id === "dam-1" && section.text);
  if (dam && ask.dam && !auctionNameKey(dam.text).includes(auctionNameKey(ask.dam))) return false;
  return relatives.every((relative) => relative.relation !== "paternal_half" || !page.sections.some((section) => section.id.startsWith("dam-") && section.source.sourceUrl === relative.sourceUrl && section.text));
}

async function parentsForName(name: string): Promise<{ sire: string; dam: string; year: number | null } | null> {
  const found = await supabase.from("racing_horses").select("name,sire,dam,foaled_year").ilike("name", name).limit(8);
  if (found.error || !found.data) return null;
  const matches = found.data.filter((row) => same(String(row.name ?? ""), name) && String(row.sire ?? "").trim() && String(row.dam ?? "").trim());
  const pairs = new Map<string, { sire: string; dam: string; year: number | null }>();
  for (const row of matches) {
    const sire = String(row.sire).trim();
    const dam = String(row.dam).trim();
    pairs.set(`${auctionNameKey(sire)}|${auctionNameKey(dam)}`, { sire, dam, year: typeof row.foaled_year === "number" ? row.foaled_year : null });
  }
  if (pairs.size !== 1) return null;
  return [...pairs.values()][0] ?? null;
}

/** Dates, the page status, and the emphasis note. A blocked page stays official links only. */
function withPlainNote(page: BuiltCatalog): BuiltCatalog {
  return publishCatalog(page);
}

/** Keeneland mixed-sale rows still stored as "Name, year" | sire, with the dam lost. */
function indexDamLost(row: { sire: string; dam: string; registered_name?: string | null }): boolean {
  const fixed = listedHorse(row);
  return fixed !== row && !fixed.dam.trim();
}

function blockedIndex(ask: BuiltAsk, rows: HipRow[]): BuiltCatalog {
  const first = rows[0];
  const base = buildOwnCatalog(ask.name || "Catalog", {
    name: ask.name,
    sourceUrl: first?.catalog_url || "",
    fetchedAt: new Date().toISOString(),
  });
  const official: OfficialLink[] = rows
    .filter((row) => row.catalog_url.startsWith("http"))
    .map((row) => ({ url: row.catalog_url, sale: row.sale_name, hip: row.hip }));
  return publishCatalog(blockCatalog(base, "shifted-index", official));
}

function hipName(subject: CatalogSubject): string {
  return subject.name || `${subject.sire} – ${subject.dam}${subject.sex ? ` ${subject.sex}` : ""}${subject.year ? `, ${subject.year}` : ""}`;
}

function citation(row: HipRow): string {
  return `${row.sale_name || "Sale catalog"} · Hip ${row.hip}`;
}

function ownPage(page: HipPage, row: HipRow, name: string, note: string): BuiltCatalog {
  const { built } = page;
  const carried = built.sales[0];
  const fetchedAt = carried?.fetchedAt || built.header.source.fetchedAt;
  const sale = saleOf(row, fetchedAt);
  if (carried?.sourceUrl?.startsWith("https://")) {
    sale.price = carried.price;
    sale.buyer = carried.buyer;
    sale.consignor = carried.consignor || sale.consignor;
    sale.inFoalTo = carried.inFoalTo;
    sale.sourceUrl = carried.sourceUrl;
    sale.hip = carried.hip || sale.hip;
    sale.sale = carried.sale || sale.sale;
  }
  return withPlainNote({
    ...built,
    identity: "exact",
    note: note || built.note,
    title: name,
    header: { ...built.header, name, source: { ...built.header.source, from: name, sourceUrl: sale.sourceUrl } },
    sections: built.sections.map((section) => ({ ...section, source: { ...section.source, from: name, sourceUrl: sale.sourceUrl } })),
    sectionSources: built.sectionSources.map((source) => ({ ...source, relative: name, sourceUrl: sale.sourceUrl })),
    sales: [sale],
  });
}

/** What the index knows about the sale. Price and buyer aren't in the catalog, so they stay blank. */
function saleOf(row: HipRow, fetchedAt: string): CatalogSale {
  return {
    sale: row.sale_name,
    hip: row.hip,
    date: catalogDate(row),
    price: "",
    buyer: "",
    consignor: row.consignor,
    inFoalTo: "",
    sourceUrl: row.catalog_url,
    fetchedAt,
  };
}

function relative(page: HipPage, row: HipRow, relation: CatalogTextPage["relation"]): CatalogTextPage {
  return {
    name: hipName(page.subject),
    sire: page.subject.sire,
    dam: page.subject.dam,
    year: page.subject.year,
    namedOnPage: true,
    relation,
    text: page.text,
    sourceUrl: row.catalog_url,
    fetchedAt: page.built.header.source.fetchedAt,
    citation: citation(row),
    catalogDate: catalogDate(row),
  };
}

async function firstReadable(rows: HipRow[], reads: { left: number }, fits: (subject: CatalogSubject) => boolean) {
  for (const row of rows.slice(0, 2)) {
    const page = await readHip(row, reads);
    if (page && fits(page.subject)) return { row, page };
  }
  return null;
}

async function readableRelatives(rows: HipRow[], reads: { left: number }, fits: (subject: CatalogSubject) => boolean) {
  const found: { row: HipRow; page: HipPage }[] = [];
  for (const row of rows.slice(0, 4)) {
    const page = await readHip(row, reads);
    if (page && fits(page.subject)) found.push({ row, page });
  }
  return found;
}

// ————— The hip index —————

/** Thoroughbred hips only. Quarter Horse books have their own switch. */
function hips() {
  return supabase.from("auction_hip_index").select(ROW_COLS).eq("breed", "TB");
}

async function rows(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<HipRow[]> {
  const found = await query;
  if (found.error) throw new Error("The hip index could not be read.");
  return (found.data ?? []) as HipRow[];
}

type ChoiceRow = {
  id: string;
  registered_name?: string | null;
  sire: string;
  dam: string;
  foaling_year: number | null;
  breed?: string | null;
  sale_date?: string | null;
  catalog_url?: string | null;
};

/** Horses that share a name, one row per sire, dam, and foal year. No catalog file is read. */
export function choicesFromRows(rows: ChoiceRow[], ask: { sire?: string; dam?: string; year?: number | null } = {}): CatalogChoice[] {
  const groups = new Map<string, { row: ChoiceRow; horse: ReturnType<typeof listedHorse<ChoiceRow>> }>();
  for (const row of rows) {
    if (!row.id) continue;
    const horse = listedHorse(row);
    if (ask.sire && auctionNameKey(horse.sire) !== auctionNameKey(ask.sire)) continue;
    if (ask.dam && auctionNameKey(horse.dam) !== auctionNameKey(ask.dam)) continue;
    if (ask.year != null && horse.foaling_year != null && horse.foaling_year !== ask.year) continue;
    const breed = row.breed === "QH" ? "QH" : "TB";
    const key = [breed, auctionNameKey(horse.sire), auctionNameKey(horse.dam), horse.foaling_year ?? ""].join("|");
    const have = groups.get(key);
    if (!have || preferChoice(row, have.row)) groups.set(key, { row, horse });
  }
  return [...groups.values()].map(({ row, horse }) => ({
    name: horse.registered_name?.trim() || listedTitle(horse),
    sire: horse.sire,
    dam: horse.dam,
    foalYear: horse.foaling_year ?? null,
    breed: row.breed === "QH" ? "QH" : "TB",
    hipId: row.id,
  }));
}

function preferChoice(next: ChoiceRow, current: ChoiceRow): boolean {
  const nextUrl = (next.catalog_url ?? "").startsWith("https://");
  const currentUrl = (current.catalog_url ?? "").startsWith("https://");
  if (nextUrl !== currentUrl) return nextUrl;
  return String(next.sale_date ?? "") > String(current.sale_date ?? "");
}

const CHOICE_COLS = "id,registered_name,sire,dam,foaling_year,breed,sale_date,catalog_url,hip,house";

/** Index rows for this name. A shifted Keeneland row is included and read the right way round. */
export async function catalogChoices(name: string, ask: { sire?: string; dam?: string; year?: number | null; breed?: string } = {}): Promise<CatalogChoice[]> {
  const key = auctionNameKey(name);
  if (key.length < 2) return [];
  const years = ask.year ? [`${key} ${ask.year}`] : recentYears().map((year) => `${key} ${year}`);
  let namedQuery = supabase.from("auction_hip_index").select(CHOICE_COLS).eq("name_key", key).limit(40);
  if (ask.breed === "QH" || ask.breed === "TB") namedQuery = namedQuery.eq("breed", ask.breed);
  const [named, listed] = await Promise.all([
    namedQuery,
    ask.breed === "QH"
      ? Promise.resolve({ data: [], error: null })
      : supabase.from("auction_hip_index").select(CHOICE_COLS).eq("house", "keeneland").in("sire_key", years).limit(40),
  ]);
  if (named.error || listed.error) throw new Error("The hip index could not be read.");
  const rows = choicesFromRows([...(named.data ?? []), ...(listed.data ?? [])] as ChoiceRow[], ask);
  return ask.breed === "QH" || ask.breed === "TB" ? rows.filter((row) => row.breed === ask.breed) : rows;
}

export async function hipChoiceRow(id: string): Promise<(ChoiceRow & HipRow) | null> {
  const found = await supabase.from("auction_hip_index").select(`${ROW_COLS},id,breed,registered_name,name_key`).eq("id", id).maybeSingle();
  if (found.error) throw new Error("The hip index could not be read.");
  return (found.data as (ChoiceRow & HipRow) | null) ?? null;
}

async function rowsByName(ask: BuiltAsk): Promise<HipRow[]> {
  const key = auctionNameKey(ask.name);
  if (key.length < 2) return [];
  const years = ask.year ? [`${key} ${ask.year}`] : recentYears().map((year) => `${key} ${year}`);
  const [named, listed, registered] = await Promise.all([
    rows(hips().eq("name_key", key).limit(10)),
    rows(hips().eq("house", "keeneland").in("sire_key", years).limit(10)),
    rows(hips().ilike("registered_name", ask.name).limit(10)),
  ]);
  return [...named, ...listed, ...registered.filter((row) => same(row.registered_name || "", ask.name))];
}

function recentYears(): number[] {
  const now = new Date().getUTCFullYear();
  return Array.from({ length: 30 }, (_, index) => now - index);
}

const rowsByParents = (ask: BuiltAsk) => rows(hips().eq("sire_key", auctionNameKey(ask.sire)).eq("dam_key", auctionNameKey(ask.dam)).limit(20));
const rowsByDam = (ask: BuiltAsk) => rows(hips().eq("dam_key", auctionNameKey(ask.dam)).neq("sire_key", auctionNameKey(ask.sire)).order("foaling_year", { ascending: false, nullsFirst: false }).limit(5));
const rowsBySire = (ask: BuiltAsk) => rows(hips().eq("sire_key", auctionNameKey(ask.sire)).order("foaling_year", { ascending: false, nullsFirst: false }).limit(5));

/** The asked foal year first, then pages whose year only the PDF knows, then the closest years. */
function nearestYear(list: HipRow[], year: number | null): HipRow[] {
  const unique = [...new Map(list.map((row) => [pageKey(row), row])).values()];
  const rank = (row: HipRow) => (row.foaling_year == null ? 0.5 : year == null ? 1 - row.foaling_year / 10_000 : Math.abs(row.foaling_year - year));
  // The yearling sale is the year after the foal was born. A later sale of the same foal waits behind it.
  const yearling = (row: HipRow) => {
    const saleYear = saleYearOf(row.catalog_url, row.sale_date, row.foaling_year);
    return year != null && saleYear === year + 1 ? 0 : 1;
  };
  return unique.sort((a, b) => rank(a) - rank(b) || yearling(a) - yearling(b) || a.hip.localeCompare(b.hip));
}

export function provenanceOf(page: BuiltCatalog, sale?: { sale: string; hip: string; date: string; sourceUrl: string; fetchedAt: string } | null): CatalogSourceLine {
  const book = sale ?? page.sales[0];
  return sourceLine({
    url: book?.sourceUrl || page.header.source.sourceUrl,
    sale: book?.sale || page.header.source.citation,
    hip: book?.hip || "",
    saleDate: book?.date || null,
    fetchedAt: book?.fetchedAt || page.header.source.fetchedAt,
  });
}

// ————— One hip's page: saved copy, else the official PDF —————

const misses = new Map<string, number>();
const inFlight = new Map<string, Promise<HipPage | null>>();

function pageKey(row: HipRow): string {
  return `hip:v3:${row.house}:${row.sale_code}:${row.hip}`.slice(0, 200);
}

async function readHip(row: HipRow, reads: { left: number }): Promise<HipPage | null> {
  if (!row.catalog_url.startsWith("https://")) return null;
  const key = pageKey(row);
  const saved = await savedPage(key);
  if (saved && Date.now() - saved.at < FRESH_MS && !thinCatalog(saved.page)) return saved.page;
  if ((misses.get(key) ?? 0) > Date.now()) return saved?.page ?? null;
  if (reads.left <= 0) return saved?.page ?? null;
  reads.left -= 1;
  let job = inFlight.get(key);
  if (!job) {
    if (inFlight.size >= MAX_WAITING) {
      if (saved) return saved.page;
      throw new CatalogBusyError();
    }
    job = fetchHip(row, key).finally(() => inFlight.delete(key));
    inFlight.set(key, job);
  }
  try {
    return (await job) ?? saved?.page ?? null;
  } catch (error) {
    if (saved) return saved.page;
    throw error;
  }
}

/**
 * Our catalog page for this hip. A saved page is returned as it was stored.
 * The sale company's file is read only while the page is being generated, then the official URL stays a source link.
 */
function storedKey(row: Pick<HipRow, "house" | "sale_code" | "hip">): string {
  return `stayblz:v12:${row.house}:${row.sale_code}:${row.hip}`.slice(0, 200);
}

/** A named horse keeps that name. An unnamed yearling page says so, instead of titling itself by the parents. */
export function applyHorseName(built: BuiltCatalog, row: { registered_name?: string }): BuiltCatalog {
  const name = row.registered_name?.trim() ?? "";
  if (name.length < 2) return built;
  if (auctionNameKey(built.title) === auctionNameKey(name)) return built;
  return {
    ...built,
    title: name,
    note: built.note || "Sold as an unnamed yearling",
    header: { ...built.header, name },
  };
}

function thinCatalog(page: HipPage): boolean {
  const sire = page.built.sections.find((section) => section.id === "sire");
  return !sire || sire.text.trim().length < 40;
}

const pageMemory = new Map<string, { at: number; built: BuiltCatalog }>();
/** The API server is small and the index has 72,000 hips. Older pages are read from catalog_built_pages again. */
export const PAGES_IN_MEMORY = 200;

/** Keeps the pages opened last: a Map lists its keys in the order they were added. */
export function rememberPage(key: string, page: { at: number; built: BuiltCatalog }): number {
  pageMemory.delete(key);
  pageMemory.set(key, page);
  for (const oldest of pageMemory.keys()) {
    if (pageMemory.size <= PAGES_IN_MEMORY) break;
    pageMemory.delete(oldest);
  }
  return pageMemory.size;
}
const pageBuilds = new Map<string, Promise<BuiltCatalog>>();

export async function serveStoredCatalog(row: HipRow & { id?: string; sire_key?: string; dam_key?: string; registered_name?: string }): Promise<BuiltCatalog> {
  const key = storedKey(row);
  const remembered = pageMemory.get(key);
  if (remembered && Date.now() - remembered.at < FRESH_MS) {
    rememberPage(key, remembered);
    return remembered.built;
  }
  const pending = pageBuilds.get(key);
  if (pending) return pending;
  const job = buildStoredCatalog(row, key).finally(() => pageBuilds.delete(key));
  pageBuilds.set(key, job);
  return job;
}

/** The row with its real parents. A swapped row has lost the dam, so the printed page names her. */
function withParents<T extends HipRow & { sire_key?: string; dam_key?: string }>(row: T, subject?: CatalogSubject): T {
  const horse = listedHorse(row);
  if (horse === row) return row;
  const dam = horse.dam || subject?.dam || "";
  return { ...horse, dam, sire_key: auctionNameKey(horse.sire), dam_key: auctionNameKey(dam) };
}

async function buildStoredCatalog(listed: HipRow & { id?: string; sire_key?: string; dam_key?: string; registered_name?: string }, key: string): Promise<BuiltCatalog> {
  const saved = await savedPage(key);
  if (saved && Date.now() - saved.at < FRESH_MS && saved.page.built.sections.some((section) => section.text) && !thinCatalog(saved.page)) {
    const ready = orderCatalog(applyHorseName(saved.page.built, listedHorse(listed)));
    rememberPage(key, { at: saved.at, built: ready });
    return ready;
  }
  const own = await fetchHip(listed, key).catch((error: unknown) => {
    if (error instanceof CatalogBusyError) throw error;
    return null;
  });
  // Family and other sales are looked up by the parents, so a swapped row must be put right first.
  const row = withParents(listed, own?.subject);
  if (indexDamLost(listed) && !own?.subject.dam) {
    const horse = listedHorse(listed);
    const blocked = blockedIndex(
      { name: horse.registered_name || listedTitle(horse), sire: horse.sire, dam: horse.dam, year: horse.foaling_year },
      [listed],
    );
    rememberPage(key, { at: Date.now(), built: blocked });
    const stored: HipPage = {
      subject: { hip: listed.hip, name: listed.registered_name || "", sire: row.sire, dam: "", year: listed.foaling_year, sex: "" },
      text: "",
      built: blocked,
    };
    await savePage(key, stored).catch(() => undefined);
    return blocked;
  }
  let built = own?.built ?? skeleton(row);
  const ownComplete = !thinCatalog({ subject: { hip: row.hip, name: row.registered_name || "", sire: row.sire, dam: row.dam, year: row.foaling_year, sex: "" }, text: "", built })
    && built.sections.some((section) => section.id === "dam-1" && section.text.trim().length > 40);
  if (row.sire && row.dam && !ownComplete) {
    const family = await familySources(row);
    if (family.length) built = completeFromFamily(built, family);
  }
  built = applyHorseName(await withSales(built, row, row.foaling_year ?? own?.subject.year ?? null), row);
  built = stampBookDate(built, row);
  built = stampConsignor(built, own?.text ?? "");
  built = orderCatalog(built);
  built = publishCatalog(built);
  rememberPage(key, { at: Date.now(), built });
  const stored: HipPage = own
    ? { ...own, built }
    : {
        subject: { hip: row.hip, name: row.registered_name || "", sire: row.sire, dam: row.dam, year: row.foaling_year, sex: "" },
        text: "",
        built,
      };
  await savePage(key, stored).catch(() => undefined);
  return built;
}

const ensuring = new Set<string>();

/** Starts generation when a search has already named this hip. Does not wait, and does not open the sale file if the page is already stored. */
export function ensureStoredCatalogById(id: string): void {
  if (!id || ensuring.has(id)) return;
  ensuring.add(id);
  void supabase
    .from("auction_hip_index")
    .select("id,house,sale_code,sale_name,sale_date,hip,sire,dam,sire_key,dam_key,foaling_year,consignor,catalog_url,registered_name")
    .eq("id", id)
    .maybeSingle()
    .then((found) => (found.data ? serveStoredCatalog(found.data as HipRow & { id: string; sire_key: string; dam_key: string; registered_name: string }) : undefined))
    .then(
      () => ensuring.delete(id),
      () => ensuring.delete(id),
    );
}

async function familySources(row: HipRow & { sire_key?: string; dam_key?: string; registered_name?: string }): Promise<FamilySource[]> {
  const sireKey = row.sire_key || auctionNameKey(row.sire);
  const damKey = row.dam_key || auctionNameKey(row.dam);
  const cols = "house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,consignor,catalog_url,registered_name,sire_key,dam_key,name_key";
  const [byDam, bySire, byName] = await Promise.all([
    supabase.from("auction_hip_index").select(cols).eq("breed", "TB").eq("dam_key", damKey).limit(12),
    supabase.from("auction_hip_index").select(cols).eq("breed", "TB").eq("sire_key", sireKey).ilike("sale_name", "%earling%").limit(8),
    supabase.from("auction_hip_index").select(cols).eq("breed", "TB").eq("name_key", damKey).limit(4),
  ]);
  const candidates = [...(byDam.data ?? []), ...(bySire.data ?? []), ...(byName.data ?? [])] as (HipRow & { sire_key?: string; dam_key?: string; name_key?: string; registered_name?: string })[];
  const seen = new Set<string>();
  const picked: { row: HipRow & { registered_name?: string }; relation: FamilySource["relation"] }[] = [];
  const dated = (candidate: { catalog_url: string; sale_date: string | null; sale_name: string; foaling_year: number | null }) => catalogSort(candidate);
  const ranked = [...candidates].sort((a, b) => dated(b).localeCompare(dated(a)));
  const take = (relation: FamilySource["relation"], match: (candidate: (typeof ranked)[number]) => boolean, limit: number) => {
    let left = limit;
    for (const candidate of ranked) {
      if (left <= 0) break;
      if (!candidate.catalog_url?.startsWith("https://") || candidate.catalog_url === row.catalog_url) continue;
      if (seen.has(candidate.catalog_url) || !match(candidate)) continue;
      seen.add(candidate.catalog_url);
      picked.push({ row: candidate, relation });
      left -= 1;
    }
  };
  take("full_sibling", (candidate) => auctionNameKey(candidate.sire) === sireKey && auctionNameKey(candidate.dam) === damKey, 1);
  take("maternal_half", (candidate) => auctionNameKey(candidate.dam) === damKey && auctionNameKey(candidate.sire) !== sireKey, 2);
  take("dam", (candidate) => auctionNameKey(candidate.registered_name || candidate.name_key || "") === damKey, 1);
  take("sire_book", (candidate) => auctionNameKey(candidate.sire) === sireKey && /yearling/i.test(candidate.sale_name) && !/obscatalog\.com/i.test(candidate.catalog_url), 1);
  const sources: FamilySource[] = [];
  const fetched = await Promise.all(picked.map(async (item) => {
    const page = await fetchHip(item.row, pageKey(item.row)).catch(() => null);
    return page ? familySource(item.row, item.relation, page, catalogDate(item.row)) : null;
  }));
  for (const source of fetched) if (source) sources.push(source);
  const secondDam = sources.find((source) => source.relation === "maternal_half" || source.relation === "full_sibling")?.bracket.find((entry) => entry.role === "dd")?.name ?? "";
  const hasThird = sources.some((source) => source.sections.some((section) => section.id === "dam-3" && section.text.trim().length > 40));
  if (secondDam && !hasThird) {
    const found = await supabase.from("auction_hip_index").select(cols).eq("breed", "TB").eq("dam_key", auctionNameKey(secondDam)).limit(4);
    for (const candidate of (found.data ?? []) as HipRow[]) {
      if (!candidate.catalog_url?.startsWith("https://") || candidate.catalog_url === row.catalog_url) continue;
      if (sources.some((source) => source.sourceUrl === candidate.catalog_url)) continue;
      const page = await fetchHip(candidate, pageKey(candidate)).catch(() => null);
      if (!page) continue;
      sources.push(familySource(candidate, "second_dam_foal", page, catalogDate(candidate)));
      break;
    }
  }
  const stillThin = !sources.some((source) => source.sections.some((section) => section.id === "dam-3" && section.text.trim().length > 40));
  const thirdDam = sources.find((source) => source.relation === "maternal_half" || source.relation === "full_sibling" || source.relation === "second_dam_foal")?.bracket.find((entry) => entry.role === "ddd")?.name ?? "";
  if (thirdDam && stillThin) {
    const found = await supabase.from("auction_hip_index").select(cols).eq("breed", "TB").eq("dam_key", auctionNameKey(thirdDam)).limit(4);
    for (const candidate of (found.data ?? []) as HipRow[]) {
      if (!candidate.catalog_url?.startsWith("https://") || candidate.catalog_url === row.catalog_url) continue;
      if (sources.some((source) => source.sourceUrl === candidate.catalog_url)) continue;
      const page = await fetchHip(candidate, pageKey(candidate)).catch(() => null);
      if (!page) continue;
      sources.push(familySource(candidate, "third_dam_foal", page, catalogDate(candidate)));
      break;
    }
  }
  return sources;
}

function familySource(row: HipRow, relation: FamilySource["relation"], page: HipPage, when: string): FamilySource {
  return {
    relation,
    name: page.subject.name || listedTitle(listedHorse({ ...row, foaling_year: null })),
    sire: page.subject.sire || row.sire,
    dam: page.subject.dam || row.dam,
    sourceUrl: row.catalog_url,
    sourceDate: when,
    sortDate: catalogSort(row),
    sale: row.sale_name,
    hip: row.hip,
    foalingYear: row.foaling_year,
    sections: page.built.sections,
    bracket: page.built.bracket,
  };
}

function presentSection(section: BuiltSection): BuiltSection {
  const text = stripCatalogLead(section.label, section.text);
  if (text === section.text) return section;
  return {
    ...section,
    text,
    lines: section.lines.map((line) => ({
      ...line,
      text: stripCatalogLead(section.label, line.text),
      spans: line.spans.map((span, index) => index === 0 ? { ...span, text: stripCatalogLead(section.label, span.text) } : span),
    })),
  };
}

function orderCatalog(built: BuiltCatalog): BuiltCatalog {
  const sections = orderSections(built.sections).map(presentSection);
  return {
    ...built,
    sections,
    sectionSources: sections.map((section) => ({
      section: section.label,
      relative: section.source.from,
      sourceUrl: section.source.sourceUrl,
    })),
  };
}

/** Sections that still come from this hip say so. A relative's section keeps its own label. */
function stampBookDate(built: BuiltCatalog, row: HipRow & { registered_name?: string }): BuiltCatalog {
  const when = catalogDate(row);
  const name = row.registered_name?.trim() || built.title;
  const from = ownCatalogFrom(name, row);
  const shown = /^\d{4}-\d{2}-\d{2}/.test(when) ? `${when.slice(0, 10)}T00:00:00.000Z` : when;
  const sections = built.sections.map((section) => {
    if (section.source.sourceUrl && row.catalog_url && section.source.sourceUrl !== row.catalog_url) return section;
    const dated = isCatalogDate(when) ? when : section.asOf;
    return {
      ...section,
      asOf: dated,
      asOfLabel: dated ? asOfLabel(dated) : section.asOfLabel,
      dates: section.dates?.length ? section.dates : dated ? [dated] : [],
      source: { ...section.source, from, ...(shown ? { fetchedAt: shown } : {}), ...(dated ? { date: dated } : {}), citation: section.source.citation || from },
    };
  });
  return orderCatalog({ ...built, sections });
}

function stampConsignor(built: BuiltCatalog, text: string): BuiltCatalog {
  const sale = built.sales[0];
  if (!sale || sale.consignor.trim()) return built;
  const named = text.match(/Consigned by\s+([^\n]+)/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  if (!named) return built;
  return { ...built, sales: [{ ...sale, consignor: named }, ...built.sales.slice(1)] };
}

/** Keeneland's September books list yearlings without their foal year: they were born the year before. */
function foalYearOf(row: { house: string; sale_code: string; foaling_year: number | null }): number | null {
  if (row.foaling_year != null) return row.foaling_year;
  const september = row.house === "keeneland" ? row.sale_code.match(/^k2(\d{2})$/) : null;
  return september ? 1999 + Number(september[1]) : null;
}

/** The same horse's other sales. The same parents alone could be a brother or sister, so the foal year has to match too. */
async function withSales(built: BuiltCatalog, row: HipRow & { sire_key?: string; dam_key?: string }, printedYear: number | null): Promise<BuiltCatalog> {
  const own = built.sales[0] ?? saleOf(row, built.header.source.fetchedAt);
  const year = printedYear ?? foalYearOf(row);
  if (!row.sire_key || !row.dam_key || year == null) return { ...built, sales: built.sales.length ? built.sales : [own] };
  const found = await supabase
    .from("auction_hip_index")
    .select("house,sale_code,sale_name,hip,sale_date,consignor,catalog_url,foaling_year")
    .eq("breed", "TB")
    .eq("sire_key", row.sire_key)
    .eq("dam_key", row.dam_key)
    .limit(24);
  const rest = (found.data ?? [])
    .filter((sale) => sale.catalog_url && sale.catalog_url !== own.sourceUrl && sale.catalog_url !== row.catalog_url && foalYearOf(sale) === year)
    .slice(0, 8)
    .map((sale) => ({
      sale: String(sale.sale_name ?? ""),
      hip: String(sale.hip ?? ""),
      date: catalogDate({ sale_date: sale.sale_date ? String(sale.sale_date) : null, sale_name: String(sale.sale_name ?? ""), catalog_url: String(sale.catalog_url ?? "") }),
      price: "",
      buyer: "",
      consignor: String(sale.consignor ?? ""),
      inFoalTo: "",
      sourceUrl: String(sale.catalog_url),
      fetchedAt: own.fetchedAt,
    }));
  return { ...built, sales: [own, ...rest] };
}

function skeleton(row: HipRow & { registered_name?: string }): BuiltCatalog {
  const fetchedAt = new Date().toISOString();
  const name = row.dam ? row.registered_name || `${row.sire} – ${row.dam}` : listedTitle(row);
  return buildOwnCatalog(
    [name, `By ${row.sire.toUpperCase()}`, ...(row.dam ? ["1st dam", `${row.dam.toUpperCase()}.`] : [])].filter(Boolean).join("\n"),
    { name: row.registered_name || "", unnamed: !row.registered_name, sourceUrl: row.catalog_url, fetchedAt, sale: saleOf(row, fetchedAt) },
  );
}

/** The horse's own catalog page, for a hip the index already names. Null when that file cannot be read. */
export async function loadOwnCatalogPage(row: HipRow & { id?: string }): Promise<Record<string, unknown> | null> {
  const page = await fetchHip(row, pageKey(row));
  if (!page) return null;
  const built = page.built;
  return {
    id: row.id || row.catalog_url,
    title: built.title || page.subject.name || `Hip ${row.hip}`,
    hip: page.subject.hip || row.hip,
    sire: page.subject.sire,
    dam: page.subject.dam,
    identity: "exact",
    note: built.note,
    sales: built.sales,
    built,
    officialCatalogUrl: row.catalog_url,
  };
}

/** The indexed OBS link is `2023/maroverl/85.pdf`. The file that exists is `mar/2023/85.PDF`. */
function obsCatalogPdf(url: string): string | null {
  const match = url.match(/obscatalog\.com\/(\d{4})\/([a-z]+)overl\/(\d+)\.pdf/i);
  if (!match) return null;
  return `https://obscatalog.com/${match[2]}/${match[1]}/${match[3]}.PDF`;
}

async function fetchHip(row: HipRow, key: string): Promise<HipPage | null> {
  let body: Buffer;
  try {
    let file = await catalogGet(row.catalog_url, 15_000);
    if (file.status !== 200) {
      const alt = obsCatalogPdf(row.catalog_url);
      file = alt ? await catalogGet(alt, 15_000) : file;
    }
    if (file.status !== 200) return miss(key);
    body = file.body;
  } catch (error) {
    if (error instanceof CatalogFetchError && /will fetch|too large|not a URL/.test(error.message)) return miss(key);
    throw new CatalogBusyError();
  }
  const pdf = body.subarray(0, 4).toString("latin1") === "%PDF";
  let page: HipPage | null = null;
  try {
    if (pdf) {
      const text = await extractPdfText(body, 500_000);
      page = pageFromPdf(text, body, row) ?? pageFromPrinted(text, row);
    } else {
      const listing = digitalEntryFrom(body.toString("utf8"));
      page = listing ? pageFromListing(listing, row) : null;
    }
  } catch {
    page = null;
  }
  if (!page) return miss(key);
  const items = pdf ? await catalogFontSpans(body).catch(() => null) : null;
  page = { ...page, built: applyBlackType(page.built, items) };
  await savePage(key, page).catch(() => undefined);
  return page;
}

function pageFromListing(listing: DigitalListing, row: HipRow): HipPage | null {
  if (!same(listing.sire, row.sire) || !same(listing.dam, row.dam)) return null;
  const year = listing.year ?? row.foaling_year;
  const fetchedAt = new Date().toISOString();
  const lines = listing.callout.split("\n").map((line) => line.trim()).filter(Boolean);
  const aboutSire = new RegExp(`^by\\s+${listing.sire.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const sireLines: string[] = [];
  const damLines: string[] = [];
  for (const line of lines) {
    if (!damLines.length && aboutSire.test(line)) sireLines.push(line.replace(aboutSire, "").replace(/^[,:\s]+/, ""));
    else damLines.push(line);
  }
  const damBy = listing.sireOfDam ? `, by ${listing.sireOfDam}` : "";
  const text = [
    listing.name,
    [listing.color, listing.sex].filter(Boolean).join(" "),
    year ? `foaled ${year}` : "",
    ...(sireLines.length ? sireLines : [`By ${listing.sire.toUpperCase()}`]),
    "1st dam",
    `${listing.dam.toUpperCase()}${damBy}.`,
    ...damLines,
  ].filter(Boolean).join("\n");
  const sale: CatalogSale = {
    sale: row.sale_name,
    hip: listing.hip || row.hip,
    date: catalogDate(row),
    price: listing.price,
    buyer: listing.buyer,
    consignor: listing.seller || row.consignor,
    inFoalTo: listing.coveringSire,
    sourceUrl: row.catalog_url,
    fetchedAt,
  };
  const built = buildOwnCatalog(text, {
    name: listing.name,
    sourceUrl: row.catalog_url,
    fetchedAt,
    sale,
    citation: `${row.sale_name || "Fasig-Tipton Digital"} · Hip ${listing.hip || row.hip}`,
  });
  return {
    subject: { hip: listing.hip || row.hip, name: listing.name, sire: listing.sire, dam: listing.dam, year, sex: listing.sex },
    text,
    built,
  };
}

/** A one-hip PDF whose chart the older reader skips. The words still have to name this sire and dam. */
function pageFromPrinted(text: string, row: HipRow): HipPage | null {
  const pages = printedPagesFrom(text);
  const hip = row.hip.replace(/^0+/, "") || row.hip;
  const printed = pages.find((page) => page.hip === hip || page.hip === row.hip) ?? (pages.length === 1 ? pages[0] : undefined);
  if (!printed || !same(printed.sire, row.sire) || !same(printed.dam, row.dam)) return null;
  const fetchedAt = new Date().toISOString();
  const built = buildOwnCatalog(text, {
    name: printed.name,
    unnamed: !printed.namedOnPage,
    sourceUrl: row.catalog_url,
    fetchedAt,
    sale: {
      sale: row.sale_name,
      hip: printed.hip,
      date: catalogDate(row),
      price: "",
      buyer: "",
      consignor: printed.consignor || row.consignor,
      inFoalTo: "",
      sourceUrl: row.catalog_url,
      fetchedAt,
    },
    citation: `${row.sale_name || "Sale catalog"} · Hip ${printed.hip}`,
  });
  const has = (id: string) => built.sections.some((section) => section.id === id && section.text);
  if (!has("sire") || !has("dam-1")) return null;
  return {
    subject: { hip: printed.hip, name: printed.name, sire: printed.sire, dam: printed.dam, year: printed.year, sex: printed.sex },
    text,
    built,
  };
}

/** The page is used only when it is the hip the index names, and it has a sire paragraph and a first dam. */
export function pageFromPdf(text: string, pdf: Buffer, row: Pick<HipRow, "hip" | "sire" | "dam" | "sale_name" | "catalog_url"> & Partial<HipRow>): HipPage | null {
  const subject = catalogSubject(text);
  if (!subject || subject.hip !== row.hip.toUpperCase()) return null;
  const shifted = row.sire.match(SHIFTED);
  if (shifted) {
    // The dam column on these rows is the sire. The printed page has to name the dam itself.
    if (!same(subject.sire, row.dam) || !subject.dam.trim()) return null;
  } else if (!same(subject.sire, row.sire) || !same(subject.dam, row.dam)) return null;
  const ordered = inReadingOrder(text);
  // The PDF's own font runs are in the printed order, so they are used only when that is the reading order.
  const built = buildOwnCatalog(ordered, { name: hipName(subject), sourceUrl: row.catalog_url, fetchedAt: new Date().toISOString(), citation: `${row.sale_name || "Sale catalog"} · Hip ${row.hip}` }, ordered === text ? pdf : undefined);
  const has = (id: string) => built.sections.some((section) => section.id === id && section.text);
  if (!has("sire") || !has("dam-1")) return null;
  const chart = (role: string) => built.bracket.find((entry) => entry.role === role)?.name ?? "";
  // A chart whose parents aren't this horse's was read wrong. No chart is better than a wrong one.
  if (!same(chart("sire"), subject.sire) || !same(chart("dam"), subject.dam)) built.bracket = [];
  built.header.sex = subject.sex;
  built.header.foaled = subject.year ? String(subject.year) : "";
  // A six-digit number in a thoroughbred PDF is the printer's, not a registration.
  built.header.registration = "";
  if (subject.year && built.header.printed.length && !built.header.printed.some((line) => line.includes(String(subject.year))))
    built.header.printed = [...built.header.printed, `foaled ${subject.year}`];
  return { subject, text: ordered, built };
}

function miss(key: string): null {
  if (misses.size > 2000) misses.clear();
  misses.set(key, Date.now() + MISS_MS);
  return null;
}

/** Tests start without remembered misses. */
export function forgetCatalogMisses() {
  misses.clear();
}

async function savedPage(key: string): Promise<{ at: number; page: HipPage } | null> {
  const found = await supabase.from("catalog_built_pages").select("payload,fetched_at").eq("query_key", key).maybeSingle();
  if (found.error || !found.data) return null;
  const payload = found.data.payload as Partial<HipPage> | null;
  const at = new Date(found.data.fetched_at).getTime();
  if (!payload?.subject || !payload.built || typeof payload.text !== "string" || !Number.isFinite(at)) return null;
  return { at, page: payload as HipPage };
}

async function savePage(key: string, page: HipPage): Promise<void> {
  if (Buffer.byteLength(JSON.stringify(page)) > 400_000) return;
  const { count, error } = await supabase.from("catalog_built_pages").select("query_key", { count: "exact", head: true });
  if (error) return;
  if ((count ?? 0) >= MAX_SAVED) {
    await supabase.from("catalog_built_pages").delete().lt("fetched_at", new Date(Date.now() - STALE_MS).toISOString());
    return;
  }
  await supabase.from("catalog_built_pages").upsert({ query_key: key, identity: "exact", payload: page, fetched_at: new Date().toISOString() }, { onConflict: "query_key" });
}
