/**
 * Breeding facts from a Fasig-Tipton Digital entry.
 * Only fields the source actually printed are kept. A missing field stays missing.
 */
import { catalogGet } from "./http";

export type CatalogProduceFact = {
  year: string;
  sex: string;
  sire: string;
  status: string;
};

export type CatalogBreedingStatus = {
  coveringSire: string;
  lastCoverDate: string;
  pregnancyStatus: string;
  estimatedDueDate: string;
  estimatedDueWindowStart: string;
  estimatedDueWindowEnd: string;
  produce: CatalogProduceFact[];
  produceNotes: string[];
  asOf: string;
  source: string;
  officialUrl: string;
  hip: string;
};

const GESTATION_DAYS = 340;
const WINDOW_EARLY = 330;
const WINDOW_LATE = 350;

export function catalogBreedingStatusOn() {
  return (process.env.FEATURE_CATALOG_BREEDING_STATUS ?? "").trim().toLowerCase() === "on";
}

export function addDays(day: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return "";
  return new Date(Date.UTC(+match[1], +match[2] - 1, +match[3] + days)).toISOString().slice(0, 10);
}

export function breedingFromDigitalBody(
  body: string,
  source: { sale: string; hip: string; officialUrl: string; asOf?: string },
): CatalogBreedingStatus | null {
  const json = pageJson(body);
  const listing = (json?.props?.listing ?? json?.listing) as Record<string, unknown> | undefined;
  if (!listing || typeof listing !== "object") return null;
  const meta = listing.meta && typeof listing.meta === "object" && !Array.isArray(listing.meta) ? (listing.meta as Record<string, unknown>) : {};
  const produce = record(meta.broodmare_produce) ?? record(listing.broodmare_produce);
  const text = plain(listing.description || meta.description || "");
  const coveringSire = clean(produce?.covering_sire) || coveringFrom(text);
  const lastCoverDate = day(produce?.last_service_date) || lastMated(text) || lastMated(body);
  const pregnancyStatus = statusLabel(clean(produce?.last_breeding_status) || statusFrom(text));
  const produceRows = produceFacts(produce);
  const produceNotes = produceNotesFrom(text);
  if (!coveringSire && !lastCoverDate && !pregnancyStatus && !produceRows.length && !produceNotes.length) return null;
  const estimatedDueDate = lastCoverDate ? addDays(lastCoverDate, GESTATION_DAYS) : "";
  const hip = clean(listing.lot_number) || source.hip;
  const asOf = day(source.asOf) || day(listing.end_time) || "";
  return {
    coveringSire,
    lastCoverDate,
    pregnancyStatus,
    estimatedDueDate,
    estimatedDueWindowStart: lastCoverDate ? addDays(lastCoverDate, WINDOW_EARLY) : "",
    estimatedDueWindowEnd: lastCoverDate ? addDays(lastCoverDate, WINDOW_LATE) : "",
    produce: produceRows,
    produceNotes,
    asOf,
    source: source.sale ? `Fasig-Tipton, Hip ${hip}` : `Hip ${hip}`,
    officialUrl: source.officialUrl,
    hip,
  };
}

const breedingCache = new Map<string, { at: number; value: CatalogBreedingStatus | null }>();

export async function breedingFromCatalogUrl(
  url: string,
  source: { sale: string; hip: string; officialUrl: string; asOf?: string },
): Promise<CatalogBreedingStatus | null> {
  if (!fasigDigitalUrl(url)) return null;
  const cached = breedingCache.get(url);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
  const file = await catalogGet(url, 15_000);
  if (file.status !== 200) return null;
  const value = breedingFromDigitalBody(file.body.toString("utf8"), source);
  breedingCache.set(url, { at: Date.now(), value });
  return value;
}

function produceFacts(produce: Record<string, unknown> | null): CatalogProduceFact[] {
  if (!produce) return [];
  const rows: CatalogProduceFact[] = [];
  for (const year of ["y1", "y2"] as const) {
    const sex = clean(produce[`produce_${year}_sex`]);
    const sire = clean(produce[`produce_${year}_sire`]);
    const status = clean(produce[`produce_${year}_final_status`]);
    if (!sex && !sire && !status) continue;
    rows.push({ year, sex, sire, status });
  }
  return rows;
}

function produceNotesFrom(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !/[<>]/.test(line))
    .filter((line) => /\b(\d+(st|nd|rd|th) foal|produce record|yearling)\b/i.test(line) && !/^in foal\b/i.test(line) && !/^a yearling\.?$/i.test(line));
}

function statusLabel(value: string): string {
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (raw === "pregnant" || raw === "in foal" || raw === "in_foal") return "Pregnant";
  if (raw === "not pregnant" || raw === "open" || raw === "barren") return "Not pregnant";
  return value.trim();
}

function statusFrom(text: string): string {
  if (/\bbelieved to be pregnant\b|\bin foal\b|\bpregnant\b/i.test(text)) return "pregnant";
  if (/\bnot pregnant\b|\bnot in foal\b/i.test(text)) return "not pregnant";
  return "";
}

function coveringFrom(text: string): string {
  const match = text.match(/in foal\b.{0,80}?\bto\s+(?:promising young sire\s+)?([A-Za-z][A-Za-z'’ .-]{1,40})/i);
  return match?.[1]?.replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim() ?? "";
}

function lastMated(text: string): string {
  const match = text.match(/\blast mated\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/i);
  if (!match) return "";
  const month = ["january","february","march","april","may","june","july","august","september","october","november","december"].indexOf(match[1].toLowerCase()) + 1;
  if (month < 1) return "";
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(match[2]).padStart(2, "0")}`;
}

function pageJson(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  const attr = body.match(/data-page="([^"]+)"/);
  if (!attr) return null;
  try {
    return JSON.parse(attr[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));

  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function day(value: unknown): string {
  const raw = clean(value);
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso?.[1] ?? "";
}

function fasigDigitalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "digital.fasigtipton.com";
  } catch {
    return false;
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x0*3c;/gi, "<")
    .replace(/&#x0*3e;/gi, ">")
    .replace(/&#0*60;/g, "<")
    .replace(/&#0*62;/g, ">")
    .replace(/&amp;/gi, "&");
}

function plain(value: unknown): string {
  let text = String(value ?? "");
  for (let pass = 0; pass < 8; pass++) {
    let next = decodeEntities(text)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n");
    for (let strip = 0; strip < 8; strip++) {
      const stripped = next.replace(/<[^>]*>/g, "");
      if (stripped === next) break;
      next = stripped;
    }
    if (next === text) break;
    text = next;
  }
  return text
    .replace(/[<>]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
