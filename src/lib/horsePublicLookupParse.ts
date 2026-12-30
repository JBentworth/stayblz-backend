/**
 * Parse and validate a public horse lookup. Unknown stays null. A fact without a
 * citation is dropped. Catalog URLs must be on a sale-house host. Equibase URLs
 * may be kept as citation links; this module never fetches them.
 */
import { auctionNameKey } from "./auction/facts";

export type LookupStatus = "found" | "partial" | "not_found" | "error" | "pending";

export type Citation = { label: string; url: string | null };

export type Cited<T> = { value: T | null; citations: Citation[] };

export type HorseLookupQuery = {
  name: string;
  sire?: string | null;
  dam?: string | null;
  damsire?: string | null;
  year?: number | null;
  sex?: string | null;
  color?: string | null;
  breed?: string | null;
};

export type CareerStartRow = {
  date: string;
  track: string;
  raceNumber: number;
  finish: number | null;
  raceType: string | null;
  citations: Citation[];
};

export type SeasonRow = {
  year: number;
  age: number | null;
  starts: number | null;
  wins: number | null;
  seconds: number | null;
  thirds: number | null;
  earningsCents: number | null;
  peakFigure: number | null;
  citations: Citation[];
};

export type StakesRow = {
  race: string;
  grade: string | null;
  track: string | null;
  date: string | null;
  finish: number | null;
  citations: Citation[];
};

export type SaleRow = {
  sale: string;
  year: number | null;
  hip: string | null;
  price: number | null;
  consignor: string | null;
  buyer: string | null;
  citations: Citation[];
};

export type ProduceRow = {
  name: string | null;
  sire: string | null;
  year: number | null;
  sex: string | null;
  note: string | null;
  citations: Citation[];
};

export type PedigreeNode = { role: string; name: string };

export type HorseLookupFacts = {
  identity: {
    name: string | null;
    sire: string | null;
    dam: string | null;
    damsire: string | null;
    foalDate: string | null;
    foalYear: number | null;
    sex: string | null;
    color: string | null;
    breeder: string | null;
    bredIn: string | null;
    registry: string | null;
    registrationNumber: string | null;
    citations: Citation[];
  };
  pedigree: {
    sire: string | null;
    dam: string | null;
    damsire: string | null;
    generations: PedigreeNode[];
    citations: Citation[];
  };
  sireDetails: {
    name: string | null;
    studFee: string | null;
    location: string | null;
    notableOffspring: string[];
    about: string | null;
    citations: Citation[];
  };
  produce: ProduceRow[];
  covering: { status: string | null; inFoalTo: string | null; coverDate: string | null; citations: Citation[] };
  trainers: Array<{ name: string; citations: Citation[] }>;
  racingOwners: Array<{ name: string; citations: Citation[] }>;
  about: { text: string | null; citations: Citation[] };
  photos: Array<{ url: string; sourceUrl: string; caption: string | null }>;
  career: {
    starts: number | null;
    wins: number | null;
    seconds: number | null;
    thirds: number | null;
    earningsCents: number | null;
    peakFigure: number | null;
    peakFigureSource: string | null;
    firstRaceYear: number | null;
    lastRaceYear: number | null;
    citations: Citation[];
  };
  seasons: SeasonRow[];
  starts: CareerStartRow[];
  stakes: StakesRow[];
  highlights: Array<{ text: string; citations: Citation[] }>;
  sales: SaleRow[];
  catalog: { url: string | null; sale: string | null; hip: string | null; book: number | null; session: number | null; citations: Citation[] };
  seasonMismatch: boolean;
};

export type ParsedLookup = {
  status: LookupStatus;
  reason: string | null;
  facts: HorseLookupFacts;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SALE_HOSTS = [
  "keeneland.com",
  "fasigtipton.com",
  "obscatalog.com",
  "obssales.com",
  "ocala-breeders.com",
  "breedersales.com",
];

export function emptyFacts(): HorseLookupFacts {
  return {
    identity: {
      name: null, sire: null, dam: null, damsire: null, foalDate: null, foalYear: null, sex: null, color: null,
      breeder: null, bredIn: null, registry: null, registrationNumber: null, citations: [],
    },
    pedigree: { sire: null, dam: null, damsire: null, generations: [], citations: [] },
    sireDetails: { name: null, studFee: null, location: null, notableOffspring: [], about: null, citations: [] },
    produce: [],
    covering: { status: null, inFoalTo: null, coverDate: null, citations: [] },
    trainers: [],
    racingOwners: [],
    about: { text: null, citations: [] },
    photos: [],
    career: {
      starts: null, wins: null, seconds: null, thirds: null, earningsCents: null, peakFigure: null,
      peakFigureSource: null, firstRaceYear: null, lastRaceYear: null, citations: [],
    },
    seasons: [],
    starts: [],
    stakes: [],
    highlights: [],
    sales: [],
    catalog: { url: null, sale: null, hip: null, book: null, session: null, citations: [] },
    seasonMismatch: false,
  };
}

export function stripCodeFences(text: string) {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/```(?:json|javascript|js)?\s*/gi, "")
    .replace(/```/g, "")
    .trim();
}

export function repairJsonText(text: string) {
  return text
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");
}

function firstBalancedObject(text: string): string | null {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let index = start; index < text.length; index += 1) {
      const ch = text[index];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(start, index + 1);
      }
    }
  }
  return null;
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = repairJsonText(stripCodeFences(raw));
  const tryParse = (text: string) => {
    try {
      const parsed = JSON.parse(repairJsonText(text)) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const balanced = firstBalancedObject(trimmed);
  if (balanced) {
    const found = tryParse(balanced);
    if (found) return found;
  }
  return null;
}

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function whole(value: unknown, max: number) {
  const n = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value) : null;
  return n != null && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

function yearOf(value: unknown) {
  const year = whole(value, 2100);
  return year && year >= 1980 ? year : null;
}

function moneyCents(value: unknown, alreadyCents = false) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return alreadyCents ? Math.round(value) : Math.round(value * 100);
  }
  const raw = text(value, 40);
  if (!raw) return null;
  const n = Number(raw.replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0) return null;
  return alreadyCents ? Math.round(n) : Math.round(n * 100);
}

export function httpsUrl(value: unknown) {
  const url = text(value, 500);
  if (!url || !/^https:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function equibaseUrl(url: string | null | undefined) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "equibase.com" || host.endsWith(".equibase.com");
  } catch {
    return false;
  }
}

export function saleHouseHost(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return SALE_HOSTS.some((root) => host === root || host.endsWith(`.${root}`));
  } catch {
    return false;
  }
}

export function allowedCatalogUrl(value: unknown) {
  const url = httpsUrl(value);
  return url && saleHouseHost(url) ? url : null;
}

function citationsOf(value: unknown, fallback: Citation[] = []): Citation[] {
  const out: Citation[] = [];
  const push = (label: unknown, url: unknown) => {
    const href = httpsUrl(url);
    const name = text(label, 80) || (href ? "Public page" : null);
    if (!name && !href) return;
    if (out.some((row) => row.url === href && row.label === (name || "Public page"))) return;
    out.push({ label: name || "Public page", url: href });
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") push(item, item.startsWith("https://") ? item : null);
      else if (item && typeof item === "object") {
        const row = item as Record<string, unknown>;
        push(row.label ?? row.title ?? row.source, row.url ?? row.uri);
      }
    }
  }
  return out.length ? out.slice(0, 8) : fallback.slice(0, 8);
}

function citedText(row: Record<string, unknown>, key: string, max: number, fallback: Citation[]) {
  const value = text(row[key], max);
  if (!value) return { value: null as string | null, citations: [] as Citation[] };
  const citations = citationsOf(row[`${key}Citations`] ?? row.citations, fallback);
  if (!citations.length) return { value: null, citations: [] };
  return { value, citations };
}

function namesMatch(left: string | null | undefined, right: string | null | undefined) {
  const a = auctionNameKey(left ?? "");
  const b = auctionNameKey(right ?? "");
  return !!a && !!b && a === b;
}

function closeName(left: string | null | undefined, right: string | null | undefined) {
  const a = auctionNameKey(left ?? "");
  const b = auctionNameKey(right ?? "");
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

export function identityMatches(query: HorseLookupQuery, facts: HorseLookupFacts) {
  if (query.name && facts.identity.name && !closeName(query.name, facts.identity.name)) return false;
  if (query.sire && facts.identity.sire && !namesMatch(query.sire, facts.identity.sire) && !closeName(query.sire, facts.identity.sire)) return false;
  if (query.dam && facts.identity.dam && !namesMatch(query.dam, facts.identity.dam) && !closeName(query.dam, facts.identity.dam)) return false;
  if (query.year && facts.identity.foalYear && query.year !== facts.identity.foalYear) return false;
  if (query.name && !facts.identity.name) return false;
  return true;
}

function seasonSum(rows: SeasonRow[], key: "starts" | "wins" | "seconds" | "thirds") {
  if (!rows.length || rows.some((row) => row[key] == null)) return null;
  return rows.reduce((sum, row) => sum + (row[key] ?? 0), 0);
}

export function applySeasonCheck(facts: HorseLookupFacts): HorseLookupFacts {
  const starts = seasonSum(facts.seasons, "starts");
  const wins = seasonSum(facts.seasons, "wins");
  const seconds = seasonSum(facts.seasons, "seconds");
  const thirds = seasonSum(facts.seasons, "thirds");
  const mismatch =
    (starts != null && facts.career.starts != null && starts !== facts.career.starts) ||
    (wins != null && facts.career.wins != null && wins !== facts.career.wins) ||
    (seconds != null && facts.career.seconds != null && seconds !== facts.career.seconds) ||
    (thirds != null && facts.career.thirds != null && thirds !== facts.career.thirds);
  return { ...facts, seasonMismatch: mismatch, seasons: mismatch ? facts.seasons : facts.seasons };
}

function rowCitations(row: Record<string, unknown>, fallback: Citation[]) {
  return citationsOf(row.citations ?? row.sources ?? row.sourceUrl, fallback);
}

export function parseLookupJson(raw: string, grounding: Citation[] = []): HorseLookupFacts | null {
  const parsed = extractJsonObject(raw);
  if (!parsed) return null;
  const fallback = citationsOf(parsed.citations ?? parsed.sources, grounding);
  const identityIn = parsed.identity && typeof parsed.identity === "object" ? (parsed.identity as Record<string, unknown>) : parsed;
  const facts = emptyFacts();
  const identityCitations = citationsOf(identityIn.citations, fallback);
  const take = (key: string, max: number) => citedText(identityIn, key, max, identityCitations).value;
  facts.identity = {
    name: take("name", 80),
    sire: take("sire", 80),
    dam: take("dam", 80),
    damsire: take("damsire", 80) ?? take("damSire", 80),
    foalDate: (() => {
      const day = take("foalDate", 10) ?? take("foalingDate", 10);
      return day && DAY.test(day) ? day : null;
    })(),
    foalYear: yearOf(identityIn.foalYear ?? identityIn.foalingYear ?? identityIn.year),
    sex: take("sex", 40),
    color: take("color", 40),
    breeder: take("breeder", 80),
    bredIn: take("bredIn", 40) ?? take("foaledIn", 40) ?? take("stateBred", 40),
    registry: take("registry", 40),
    registrationNumber: take("registrationNumber", 40),
    citations: identityCitations,
  };
  if (!identityCitations.length) {
    facts.identity = { ...emptyFacts().identity, name: text(identityIn.name, 80) };
  }

  const pedigreeIn = parsed.pedigree && typeof parsed.pedigree === "object" ? (parsed.pedigree as Record<string, unknown>) : {};
  const generations = Array.isArray(pedigreeIn.generations) ? pedigreeIn.generations : [];
  facts.pedigree = {
    sire: text(pedigreeIn.sire, 80) ?? facts.identity.sire,
    dam: text(pedigreeIn.dam, 80) ?? facts.identity.dam,
    damsire: text(pedigreeIn.damsire ?? pedigreeIn.damSire, 80) ?? facts.identity.damsire,
    generations: generations.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const role = text((item as { role?: unknown }).role, 40);
      const name = text((item as { name?: unknown }).name, 80);
      return role && name ? [{ role, name }] : [];
    }).slice(0, 16),
    citations: citationsOf(pedigreeIn.citations, fallback),
  };

  const sireIn = parsed.sireDetails && typeof parsed.sireDetails === "object"
    ? (parsed.sireDetails as Record<string, unknown>)
    : parsed.sire && typeof parsed.sire === "object"
      ? (parsed.sire as Record<string, unknown>)
      : {};
  facts.sireDetails = {
    name: text(sireIn.name, 80) ?? facts.identity.sire,
    studFee: text(sireIn.studFee, 40),
    location: text(sireIn.location, 80),
    notableOffspring: Array.isArray(sireIn.notableOffspring)
      ? sireIn.notableOffspring.map((item) => text(item, 80)).filter((item): item is string => !!item).slice(0, 12)
      : [],
    about: text(sireIn.about, 600),
    citations: citationsOf(sireIn.citations, fallback),
  };
  if ((facts.sireDetails.studFee || facts.sireDetails.about) && !facts.sireDetails.citations.length) {
    facts.sireDetails.studFee = null;
    facts.sireDetails.about = null;
  }

  facts.produce = (Array.isArray(parsed.produce) ? parsed.produce : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const citations = rowCitations(row, fallback);
    if (!citations.length) return [];
    return [{
      name: text(row.name, 80),
      sire: text(row.sire, 80),
      year: yearOf(row.year),
      sex: text(row.sex, 20),
      note: text(row.note, 160),
      citations,
    }];
  }).slice(0, 30);

  const coveringIn = parsed.covering && typeof parsed.covering === "object" ? (parsed.covering as Record<string, unknown>) : {};
  facts.covering = {
    status: text(coveringIn.status, 40),
    inFoalTo: text(coveringIn.inFoalTo, 80),
    coverDate: (() => {
      const day = text(coveringIn.coverDate, 10);
      return day && DAY.test(day) ? day : null;
    })(),
    citations: citationsOf(coveringIn.citations, fallback),
  };

  const named = (value: unknown) => (Array.isArray(value) ? value : []).flatMap((item) => {
    if (typeof item === "string") {
      const name = text(item, 80);
      return name && fallback.length ? [{ name, citations: fallback }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const name = text((item as { name?: unknown }).name, 80);
    const citations = rowCitations(item as Record<string, unknown>, fallback);
    return name && citations.length ? [{ name, citations }] : [];
  }).slice(0, 8);
  facts.trainers = named(parsed.trainers ?? parsed.trainerHistory);
  facts.racingOwners = named(parsed.racingOwners ?? parsed.owners);

  const aboutIn = parsed.about && typeof parsed.about === "object" ? (parsed.about as Record<string, unknown>) : { text: parsed.about };
  const aboutText = text(aboutIn.text ?? aboutIn.paragraph, 1200);
  const aboutCitations = citationsOf(aboutIn.citations, fallback);
  facts.about = aboutText && aboutCitations.length ? { text: aboutText, citations: aboutCitations } : { text: null, citations: [] };

  facts.photos = (Array.isArray(parsed.photos) ? parsed.photos : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const url = allowedCatalogUrl((item as { url?: unknown }).url);
    const sourceUrl = allowedCatalogUrl((item as { sourceUrl?: unknown }).sourceUrl) ?? url;
    if (!url || !sourceUrl) return [];
    return [{ url, sourceUrl, caption: text((item as { caption?: unknown }).caption, 120) }];
  }).slice(0, 4);

  const careerIn = parsed.career && typeof parsed.career === "object" ? (parsed.career as Record<string, unknown>) : parsed;
  const careerCitations = citationsOf(careerIn.citations, fallback);
  facts.career = {
    starts: careerCitations.length ? whole(careerIn.starts ?? careerIn.careerStarts, 500) : null,
    wins: careerCitations.length ? whole(careerIn.wins ?? careerIn.careerWins, 500) : null,
    seconds: careerCitations.length ? whole(careerIn.seconds ?? careerIn.careerSeconds, 500) : null,
    thirds: careerCitations.length ? whole(careerIn.thirds ?? careerIn.careerThirds, 500) : null,
    earningsCents: careerCitations.length
      ? (careerIn.earningsCents != null ? moneyCents(careerIn.earningsCents, true) : moneyCents(careerIn.earnings ?? careerIn.careerEarnings))
      : null,
    peakFigure: careerCitations.length ? whole(careerIn.peakFigure ?? careerIn.peakSpeedFigure, 200) : null,
    peakFigureSource: careerCitations.length ? text(careerIn.peakFigureSource ?? careerIn.peakSpeedFigureSource, 80) : null,
    firstRaceYear: careerCitations.length ? yearOf(careerIn.firstRaceYear) : null,
    lastRaceYear: careerCitations.length ? yearOf(careerIn.lastRaceYear) : null,
    citations: careerCitations,
  };

  facts.seasons = (Array.isArray(parsed.seasons) ? parsed.seasons : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const year = yearOf(row.year);
    const citations = rowCitations(row, fallback);
    if (!year || !citations.length) return [];
    return [{
      year,
      age: whole(row.age, 30),
      starts: whole(row.starts, 100),
      wins: whole(row.wins, 100),
      seconds: whole(row.seconds ?? row.places, 100),
      thirds: whole(row.thirds ?? row.shows, 100),
      earningsCents: row.earningsCents != null ? moneyCents(row.earningsCents, true) : moneyCents(row.earnings),
      peakFigure: whole(row.peakFigure ?? row.figure, 200),
      citations,
    }];
  }).slice(0, 20);

  facts.starts = (Array.isArray(parsed.starts) ? parsed.starts : Array.isArray(parsed.raceStarts) ? parsed.raceStarts : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const date = text(row.date ?? row.raceDate, 10);
    const track = text(row.track ?? row.trackName, 120);
    const raceNumber = whole(row.raceNumber ?? row.race, 30);
    const citations = rowCitations(row, []).filter((citation) => citation.url && !equibaseUrl(citation.url));
    if (!date || !DAY.test(date) || !track || !raceNumber || raceNumber < 1 || !citations.length) return [];
    return [{
      date,
      track,
      raceNumber,
      finish: whole(row.finish ?? row.finishPosition, 40),
      raceType: text(row.raceType ?? row.type, 120),
      citations,
    }];
  }).slice(0, 500);

  facts.stakes = (Array.isArray(parsed.stakes) ? parsed.stakes : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const race = text(row.race ?? row.name, 120);
    const citations = rowCitations(row, fallback);
    if (!race || !citations.length) return [];
    const date = text(row.date, 10);
    return [{
      race,
      grade: text(row.grade ?? row.listed, 40),
      track: text(row.track, 80),
      date: date && DAY.test(date) ? date : null,
      finish: whole(row.finish, 30),
      citations,
    }];
  }).slice(0, 20);

  facts.highlights = (Array.isArray(parsed.highlights) ? parsed.highlights : []).flatMap((item) => {
    if (typeof item === "string") {
      const line = text(item, 400);
      return line && fallback.length ? [{ text: line, citations: fallback }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const line = text((item as { text?: unknown }).text, 400);
    const citations = rowCitations(item as Record<string, unknown>, fallback);
    return line && citations.length ? [{ text: line, citations }] : [];
  }).slice(0, 12);

  facts.sales = (Array.isArray(parsed.sales) ? parsed.sales : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const sale = text(row.sale ?? row.name, 160);
    const citations = rowCitations(row, fallback);
    if (!sale || !citations.length) return [];
    return [{
      sale,
      year: yearOf(row.year),
      hip: text(row.hip, 12),
      price: (() => {
        if (typeof row.price === "number" && Number.isFinite(row.price) && row.price >= 0) return row.price;
        const raw = text(row.price, 40);
        if (!raw) return null;
        const n = Number(raw.replace(/[$,\s]/g, ""));
        return Number.isFinite(n) && n >= 0 ? n : null;
      })(),
      consignor: text(row.consignor, 160),
      buyer: text(row.buyer, 160),
      citations,
    }];
  }).slice(0, 20);

  const catalogIn = parsed.catalog && typeof parsed.catalog === "object" ? (parsed.catalog as Record<string, unknown>) : {};
  const catalogUrl = allowedCatalogUrl(catalogIn.url ?? parsed.catalogUrl);
  facts.catalog = {
    url: catalogUrl,
    sale: catalogUrl ? text(catalogIn.sale, 160) : null,
    hip: catalogUrl ? text(catalogIn.hip, 12) : null,
    book: catalogUrl ? whole(catalogIn.book, 20) : null,
    session: catalogUrl ? whole(catalogIn.session, 20) : null,
    citations: catalogUrl ? citationsOf(catalogIn.citations, fallback) : [],
  };

  return applySeasonCheck(facts);
}

export function factsUseful(facts: HorseLookupFacts) {
  return !!(
    facts.identity.sire || facts.identity.dam || facts.career.starts != null || facts.sales.length || facts.catalog.url ||
    facts.produce.length || facts.about.text || facts.seasons.length || facts.starts.length
  );
}

export function lookupStatus(facts: HorseLookupFacts, matched: boolean): { status: LookupStatus; reason: string | null } {
  if (!matched) return { status: "not_found", reason: "identity_mismatch" };
  if (!factsUseful(facts)) return { status: "not_found", reason: "no_cited_facts" };
  const career = facts.career.starts != null;
  const sales = facts.sales.length > 0;
  const catalog = !!facts.catalog.url;
  if (career && (sales || catalog) && facts.identity.sire && facts.identity.dam) return { status: "found", reason: null };
  return { status: "partial", reason: "some_fields_unknown" };
}

export function mergeGrounding(facts: HorseLookupFacts, grounding: Citation[]): HorseLookupFacts {
  if (!grounding.length) return facts;
  const add = (citations: Citation[]) => (citations.length ? citations : grounding.slice(0, 4));
  return {
    ...facts,
    identity: { ...facts.identity, citations: add(facts.identity.citations) },
    career: { ...facts.career, citations: facts.career.starts != null ? add(facts.career.citations) : facts.career.citations },
  };
}
