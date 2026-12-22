import { z } from "zod";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

/**
 * Gemini Google Search hip analysis. Off unless HIP_ANALYSIS_GEMINI is exactly "on".
 * Uses the same key and model as horse web search: GEMINI_API_KEY, then
 * GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. The key stays in the header.
 * A missing key, a failed call, or invalid JSON returns null so the on-file analysis can answer.
 */

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_USER_HOURLY_CAP = 12;
const MEMORY_CACHE_MAX = 400;

export type HipGeminiCitation = { label: string; url: string };

export type HipGeminiSaleRow = {
  horse: string;
  relation: string;
  sale: string;
  year: number | null;
  hip: string | null;
  price: string | null;
  buyer: string | null;
  rna: boolean;
  sourced: boolean;
  sourceUrl: string | null;
};

export type HipGeminiValue = {
  range: string;
  lowUsd: number | null;
  highUsd: number | null;
  confidence: "low" | "med" | "high";
  why: string[];
  label: string;
  text: string;
};

export type HipGeminiAnalysis = {
  pedigreeRundown: string;
  raceRecord: string;
  sireAndStudFee: string;
  damsBreakdown: string;
  familySalesHistory: HipGeminiSaleRow[];
  estimatedValue: HipGeminiValue;
  sources: HipGeminiCitation[];
  unsourced: string[];
  pedigreeSourced: boolean;
  raceRecordSourced: boolean;
  sireSourced: boolean;
  damsSourced: boolean;
  valueSourced: boolean;
  model: string;
};

export type HipGeminiFacts = {
  hipId: string | null;
  saleId: string | null;
  hipNumber: string | null;
  saleName: string | null;
  horseName: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  color: string | null;
  year: string | null;
  consignor: string | null;
  coveringSire: string | null;
  foalingDate: string | null;
  nominations: string | null;
  catalogExcerpt: string | null;
  studFeeOnFile: string | null;
  stallionName: string | null;
  stallionPlace: string | null;
  firstDamText: string | null;
  secondDamText: string | null;
  unracedOrYearling: boolean;
};

type MemoryEntry = { analysis: HipGeminiAnalysis; expires: number };
const memoryCache = new Map<string, MemoryEntry>();
const inflight = new Map<string, Promise<HipGeminiAnalysis | null>>();
const userHour = new Map<string, { hour: string; count: number }>();

/** Loose object check. Gemini field types are normalized in parseHipGeminiJson. */
export const hipGeminiSchema = z.record(z.string(), z.unknown());

export function hipAnalysisGeminiOn() {
  return (process.env.HIP_ANALYSIS_GEMINI ?? "").trim() === "on";
}

function geminiKey() {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  return key || null;
}

function explicitGeminiModel() {
  const chosen = (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim();
  return chosen || null;
}

function geminiModel() {
  return explicitGeminiModel() || DEFAULT_GEMINI_MODEL;
}

function envNumber(name: string) {
  const text = (process.env[name] ?? "").trim();
  if (!text) return null;
  const raw = Number(text);
  return Number.isFinite(raw) ? raw : null;
}

function timeoutMs() {
  const raw = envNumber("HIP_ANALYSIS_GEMINI_TIMEOUT_MS");
  return raw != null && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function cacheTtlMs() {
  const raw = envNumber("HIP_ANALYSIS_CACHE_TTL_MS");
  return raw != null && raw >= 1_000 && raw <= 30 * 24 * 60 * 60 * 1000 ? raw : DEFAULT_CACHE_TTL_MS;
}

function userHourlyCap() {
  const raw = envNumber("HIP_ANALYSIS_GEMINI_USER_HOURLY_CAP");
  return raw != null && raw >= 0 && raw <= 200 ? raw : DEFAULT_USER_HOURLY_CAP;
}

function hourStamp(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 13);
}

export function hipGeminiCacheKey(facts: Pick<HipGeminiFacts, "hipId" | "saleId" | "hipNumber" | "sire" | "dam" | "horseName">) {
  if (facts.hipId) return `hip:v2:${facts.hipId}`;
  const bits = [facts.saleId ?? "", facts.hipNumber ?? "", facts.horseName ?? "", facts.sire ?? "", facts.dam ?? ""]
    .map((part) => part.trim().toLowerCase())
    .join("|");
  return `facts:v2:${bits}`.slice(0, 240);
}

export function completeHipGeminiAnalysis(analysis: HipGeminiAnalysis, facts: HipGeminiFacts): HipGeminiAnalysis {
  const haystack = [analysis.pedigreeRundown, analysis.raceRecord, analysis.sireAndStudFee, analysis.damsBreakdown, ...analysis.estimatedValue.why].join(" ");
  let sireAndStudFee = missingSection(analysis.sireAndStudFee) ? "" : analysis.sireAndStudFee;
  const onFileFee = facts.studFeeOnFile && !/not on file/i.test(facts.studFeeOnFile) ? facts.studFeeOnFile : null;
  if (onFileFee) {
    const name = facts.stallionName || facts.sire || "The sire";
    const place = facts.stallionPlace ? ` at ${facts.stallionPlace}` : "";
    const lead = `${name} stands${place} with a stud fee of ${onFileFee} on file in Stayblz.`;
    sireAndStudFee = sireAndStudFee && sireAndStudFee.includes(onFileFee) ? sireAndStudFee : [lead, sireAndStudFee].filter(Boolean).join(" ");
  } else if (!feeInText(sireAndStudFee)) {
    const found = feeInText(haystack);
    if (found) sireAndStudFee = `${facts.sire || "The sire"}: a published fee of ${found} appears in the sourced notes for this hip.${sireAndStudFee ? ` ${sireAndStudFee}` : ""}`;
  }
  if (!sireAndStudFee) sireAndStudFee = "Stud fee was not found.";

  let damsBreakdown = missingSection(analysis.damsBreakdown) ? "" : analysis.damsBreakdown;
  if (facts.firstDamText && !damsBreakdown.toLowerCase().includes(facts.firstDamText.slice(0, 32).toLowerCase())) {
    damsBreakdown = [damsBreakdown, `1st dam: ${clip(facts.firstDamText, 700)}`].filter(Boolean).join(" ");
  }
  if (facts.secondDamText && !damsBreakdown.toLowerCase().includes(facts.secondDamText.slice(0, 32).toLowerCase())) {
    damsBreakdown = [damsBreakdown, `2nd dam: ${clip(facts.secondDamText, 700)}`].filter(Boolean).join(" ");
  }
  if (!damsBreakdown) damsBreakdown = "1st and 2nd dam details were not found.";

  let raceRecord = missingSection(analysis.raceRecord) ? "" : analysis.raceRecord;
  if (youngHip(facts)) {
    const year = foalYear(facts);
    const lead = year ? `Unraced (${year} foal).` : "Unraced.";
    const highlights = [raceRecord, missingSection(analysis.damsBreakdown) ? "" : analysis.damsBreakdown]
      .filter((line) => line && !/^unraced/i.test(line) && !/not sourced/i.test(line));
    raceRecord = [lead, ...highlights].filter(Boolean).join(" ");
  } else if (!raceRecord) {
    raceRecord = "Race record was not found.";
  }

  const why = analysis.estimatedValue.why.map((line) => shortBullet(line, 180)).filter(Boolean).slice(0, 4);
  return {
    ...analysis,
    raceRecord,
    sireAndStudFee,
    damsBreakdown,
    estimatedValue: { ...analysis.estimatedValue, why: why.length ? why : analysis.estimatedValue.why.slice(0, 4) },
    sireSourced: analysis.sireSourced || Boolean(onFileFee) || Boolean(feeInText(sireAndStudFee)),
    damsSourced: analysis.damsSourced || Boolean(facts.firstDamText || facts.secondDamText),
    raceRecordSourced: analysis.raceRecordSourced || youngHip(facts),
  };
}

export function formatUsdRange(lowUsd: number | null, highUsd: number | null, fallback = "") {
  const compact = (value: number) => {
    const abs = Math.abs(value);
    if (abs >= 1_000_000) {
      const millions = value / 1_000_000;
      const text = Number.isInteger(millions) ? String(millions) : millions.toFixed(1).replace(/\.0$/, "");
      return `$${text}M`;
    }
    if (abs >= 1000) return `$${Math.round(value / 1000)}K`;
    return `$${Math.round(value).toLocaleString("en-US")}`;
  };
  if (lowUsd != null && highUsd != null && Number.isFinite(lowUsd) && Number.isFinite(highUsd)) {
    const low = Math.min(lowUsd, highUsd);
    const high = Math.max(lowUsd, highUsd);
    if (low === high) return compact(low);
    return `${compact(low)}–${compact(high)}`;
  }
  if (lowUsd != null && Number.isFinite(lowUsd)) return compact(lowUsd);
  if (highUsd != null && Number.isFinite(highUsd)) return compact(highUsd);
  const cleaned = fallback.replace(/\s+/g, " ").trim();
  if (cleaned && cleaned.length <= 24 && /\$/.test(cleaned) && !/[.]{2}|because|comparable/i.test(cleaned)) return cleaned;
  return "";
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[$,\s]/g, "").replace(/k$/i, "000").replace(/m$/i, "000000");
  const amount = Number(cleaned);
  return Number.isFinite(amount) ? amount : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLowerCase();
  if (raw === "true" || raw === "yes" || raw === "1") return true;
  if (raw === "false" || raw === "no" || raw === "0") return false;
  return undefined;
}

function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) return [value];
  const record = asRecord(value);
  return record ? Object.values(record) : [];
}

function asTextList(value: unknown, maxItems: number, maxLen: number) {
  return asList(value)
    .map((item) => clip(item, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function dollarsInText(text: string) {
  const found: number[] = [];
  const pattern = /\$\s*([0-9][0-9,]*(?:\.\d+)?)\s*([kKmM])?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    let amount = Number(match[1].replace(/,/g, ""));
    const suffix = (match[2] || "").toLowerCase();
    if (suffix === "k") amount *= 1000;
    if (suffix === "m") amount *= 1_000_000;
    if (Number.isFinite(amount) && amount > 0) found.push(amount);
  }
  return found;
}

function asYear(value: unknown): number | null {
  const amount = asNumber(value);
  if (amount == null) return null;
  const year = Math.round(amount);
  return year >= 1980 && year <= 2100 ? year : null;
}

function confidenceOf(value: unknown): "low" | "med" | "high" {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase();
  if (raw === "high") return "high";
  if (raw === "low") return "low";
  return "med";
}

function clip(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function sectionText(value: unknown, max: number): string {
  if (Array.isArray(value)) return clip(value.map((item) => sectionText(item, max)).filter(Boolean).join(" "), max);
  const record = asRecord(value);
  if (record) return clip(record.text ?? record.body ?? record.summary ?? record.rundown ?? record.record, max);
  return clip(value, max);
}

function missingSection(value: string) {
  const raw = value.replace(/\s+/g, " ").trim();
  if (!raw) return true;
  return /not sourced\.?$/i.test(raw) || /details were not sourced\.?$/i.test(raw);
}

function salePrice(value: unknown) {
  if (value == null || value === "") return null;
  const raw = clip(value, 40);
  if (!raw) return null;
  if (/^\$/.test(raw) || /rna/i.test(raw)) return raw;
  const amount = asNumber(raw);
  if (amount == null) return raw;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function shortBullet(value: string, max: number) {
  const text = clip(value, max + 40);
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > 40 ? cut.slice(0, space) : cut).trim();
}

function feeInText(text: string) {
  const labeled = text.match(/(?:stud\s+)?fee(?:\s+of)?\s*\$\s*[0-9][0-9,]*(?:\.\d+)?/i);
  const match = labeled?.[0].match(/\$\s*[0-9][0-9,]*(?:\.\d+)?/);
  return match ? match[0].replace(/\s+/g, "") : null;
}

function foalYear(facts: HipGeminiFacts) {
  return asYear(facts.year) ?? asYear((facts.foalingDate ?? "").slice(0, 4));
}

function youngHip(facts: HipGeminiFacts) {
  if (facts.unracedOrYearling) return true;
  const year = foalYear(facts);
  const now = new Date().getUTCFullYear();
  if (year != null && year >= now - 1) return true;
  return /\b(weanling|yearling|foal)\b/i.test(`${facts.sex ?? ""} ${facts.horseName ?? ""}`);
}

function httpsOnly(value: unknown) {
  const raw = clip(value, 500);
  if (!/^https:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function extractJson(raw: string) {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const tryParse = (text: string) => {
    try {
      const value = JSON.parse(text) as unknown;
      return asRecord(value);
    } catch {
      return null;
    }
  };
  const whole = tryParse(trimmed);
  if (whole) return whole;
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const ch = trimmed[index];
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
        if (depth === 0) {
          const parsed = tryParse(trimmed.slice(start, index + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }
  return null;
}

function groundingLinks(body: Record<string, unknown>): HipGeminiCitation[] {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [];
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return [];
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const links: HipGeminiCitation[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const record = chunk as Record<string, unknown>;
    const web = record.web && typeof record.web === "object" ? (record.web as Record<string, unknown>) : record;
    const url = httpsOnly(web.uri ?? web.url);
    if (!url || links.some((link) => link.url === url)) continue;
    links.push({ label: clip(web.title, 80) || "Source", url });
    if (links.length >= 12) break;
  }
  return links;
}

function geminiTexts(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [] as string[];
  const content = (first as { content?: unknown }).content;
  if (!content || typeof content !== "object") return [] as string[];
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return [] as string[];
  const texts: string[] = [];
  for (const part of parts) {
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      const piece = (part as { text: string }).text.trim();
      if (piece) texts.push(piece);
    }
  }
  return texts;
}

function markUnsourced(label: string, sourced: boolean, unsourced: string[]) {
  if (!sourced && !unsourced.includes(label)) unsourced.push(label);
}

/** Parse and normalize a Gemini hip analysis. Invalid JSON returns null. */
export function parseHipGeminiJson(raw: unknown, grounded: HipGeminiCitation[] = [], model = geminiModel()): HipGeminiAnalysis | null {
  const parsedUnknown = typeof raw === "string" ? extractJson(raw) : raw;
  const row = asRecord(parsedUnknown);
  if (!row) return null;
  const pedigreeRundown = sectionText(row.pedigreeRundown ?? row.pedigreePageRundown ?? row.pedigree, 4000);
  const raceRecord = sectionText(row.raceRecord, 4000);
  const sireAndStudFee = sectionText(row.sireAndStudFee ?? row.sireAndFee, 4000);
  const damsBreakdown = sectionText(row.damsBreakdown ?? row.dams, 4000);
  if (!pedigreeRundown && !raceRecord && !sireAndStudFee && !damsBreakdown) return null;

  const sources: HipGeminiCitation[] = [...grounded];
  for (const item of asList(row.sources)) {
    const record = asRecord(item);
    const citation =
      typeof item === "string"
        ? { label: "Source", url: item }
        : record
          ? {
              label: clip(record.label ?? record.title, 80) || "Source",
              url: String(record.url ?? record.uri ?? record.link ?? ""),
            }
          : null;
    if (!citation) continue;
    const url = httpsOnly(citation.url);
    if (!url || sources.some((have) => have.url === url)) continue;
    sources.push({ label: clip(citation.label, 80) || "Source", url });
    if (sources.length >= 12) break;
  }

  const familySalesHistory: HipGeminiSaleRow[] = [];
  for (const rawSale of asList(row.familySalesHistory ?? row.familySales ?? row.sales).slice(0, 24)) {
    const sale = asRecord(rawSale);
    if (!sale) continue;
    const horse = clip(sale.horse ?? sale.name, 80);
    const relation = clip(sale.relation ?? sale.relationship, 40) || "family";
    const saleName = clip(sale.sale ?? sale.saleName ?? sale.auction, 160);
    if (!horse || !saleName) continue;
    const sourceUrl = httpsOnly(sale.sourceUrl ?? sale.url ?? sale.uri);
    const sourced = asBool(sale.sourced) === true || !!sourceUrl;
    familySalesHistory.push({
      horse,
      relation,
      sale: saleName,
      year: asYear(sale.year),
      hip: sale.hip == null || sale.hip === "" ? null : clip(sale.hip, 12),
      price: salePrice(sale.price),
      buyer: sale.buyer ? clip(sale.buyer, 160) : null,
      rna: asBool(sale.rna) === true,
      sourced,
      sourceUrl,
    });
  }

  const valueRaw = row.estimatedValue ?? row.value;
  const valueObj = asRecord(valueRaw);
  const valueText = typeof valueRaw === "string" ? valueRaw : clip(valueObj?.range ?? valueObj?.text ?? valueObj?.estimate, 240);
  let lowUsd = asNumber(valueObj?.lowUsd ?? valueObj?.low ?? valueObj?.min);
  let highUsd = asNumber(valueObj?.highUsd ?? valueObj?.high ?? valueObj?.max);
  if (lowUsd == null || highUsd == null) {
    const found = dollarsInText([valueText, clip(valueObj?.range, 240), typeof valueRaw === "string" ? valueRaw : ""].join(" "));
    if (found.length >= 2) {
      lowUsd = lowUsd ?? Math.min(...found);
      highUsd = highUsd ?? Math.max(...found);
    } else if (found.length === 1) {
      lowUsd = lowUsd ?? found[0];
      highUsd = highUsd ?? found[0];
    }
  }
  const range = formatUsdRange(lowUsd, highUsd, valueText);
  const why = [...asTextList(valueObj?.why, 4, 220), ...asTextList(valueObj?.reasons, 4, 220), ...asTextList(row.estimatedValueWhy, 4, 220)]
    .map((line) => shortBullet(line, 180))
    .filter((line, index, all) => line && all.indexOf(line) === index)
    .slice(0, 4);
  if (!range && !why.length && !pedigreeRundown) return null;

  const unsourced = asTextList(row.unsourced, 16, 80);
  const pedigreeSourced = asBool(row.pedigreeSourced) ?? sources.length > 0;
  const raceRecordSourced = asBool(row.raceRecordSourced) ?? sources.length > 0;
  const sireSourced = asBool(row.sireSourced) ?? sources.length > 0;
  const damsSourced = asBool(row.damsSourced) ?? sources.length > 0;
  const valueSourced = asBool(row.valueSourced) ?? sources.length > 0;
  markUnsourced("Pedigree rundown", pedigreeSourced, unsourced);
  markUnsourced("Race record", raceRecordSourced, unsourced);
  markUnsourced("Sire and stud fee", sireSourced, unsourced);
  markUnsourced("1st and 2nd dam", damsSourced, unsourced);
  markUnsourced("Estimated value", valueSourced, unsourced);
  for (const sale of familySalesHistory) {
    if (!sale.sourced) markUnsourced(`${sale.horse} sale`, false, unsourced);
  }

  const confidence = confidenceOf(valueObj?.confidence ?? row.confidence);
  const headline = range || "No sourced range";
  return {
    pedigreeRundown: pedigreeRundown || "Pedigree details were not found.",
    raceRecord: raceRecord || "",
    sireAndStudFee: sireAndStudFee || "",
    damsBreakdown: damsBreakdown || "",
    familySalesHistory,
    estimatedValue: {
      range: headline,
      lowUsd,
      highUsd,
      confidence,
      why: why.length ? why : ["The estimate is limited to the sources found for this hip."],
      label: "AI valuation estimate",
      text: headline,
    },
    sources,
    unsourced,
    pedigreeSourced,
    raceRecordSourced,
    sireSourced,
    damsSourced,
    valueSourced,
    model,
  };
}

export function hipGeminiPrompt(facts: HipGeminiFacts) {
  const lines = [
    "Research this auction hip with Google Search and return JSON only.",
    "Use public pages: auction houses, catalog PDFs, BloodHorse, Racing Post, stallion farms, Equibase public pages, PedigreeQuery.",
    "Do not bypass a login, captcha, or robots restriction.",
    "Copy a sale price, buyer, stud fee, race record, or nomination only when a page you found published it.",
    "If a fact is not on a page you found, leave it empty or say it was not found. Never present a guess as fact.",
    "Mark unsourced items in unsourced and set sourced false on any sale row that has no URL.",
    facts.hipNumber ? `Hip: ${facts.hipNumber}.` : "",
    facts.saleName ? `Sale: ${facts.saleName}.` : "",
    facts.horseName ? `Horse: ${facts.horseName}.` : "",
    facts.year ? `Year: ${facts.year}.` : "",
    facts.color ? `Color: ${facts.color}.` : "",
    facts.sex ? `Sex: ${facts.sex}.` : "",
    facts.sire ? `Sire: ${facts.sire}.` : "",
    facts.dam ? `Dam: ${facts.dam}.` : "",
    facts.damSire ? `Broodmare sire: ${facts.damSire}.` : "",
    facts.consignor ? `Consignor: ${facts.consignor}.` : "",
    facts.coveringSire ? `Covering sire: ${facts.coveringSire}.` : "",
    facts.foalingDate ? `Foaling date: ${facts.foalingDate}.` : "",
    facts.nominations ? `Nominations on the catalog page: ${facts.nominations}.` : "",
    facts.studFeeOnFile ? `Stayblz stallion fee on file: ${facts.studFeeOnFile}.` : "",
    facts.catalogExcerpt ? `Catalog page excerpt: ${facts.catalogExcerpt.slice(0, 3500)}` : "",
    "Find: the horse; the sire's current stud fee and recent yearling or weanling averages; the female family's commercial sales (dam, 2nd dam, siblings, half-siblings, notable produce) with sale name, year, hip, price, buyer when published, and RNA; race records of the dam, 2nd dam, and notable siblings with starts, wins, earnings, and black type; an estimated auction value range from comparable sales of the sire's offspring at the same sale or tier, the family's black type, and page strength.",
    "Every section is required: pedigreeRundown, raceRecord, sireAndStudFee, and damsBreakdown must each be a non-empty string.",
    "If this hip is a weanling or yearling, raceRecord must start with 'Unraced (YEAR foal)' and then give the dam's and notable siblings' race highlights.",
    "sireAndStudFee must include the published stud fee when a page or the Stayblz fee on file has it.",
    "damsBreakdown must include the dam's race record when found, plus 2nd dam produce.",
    "If a section truly has no published fact, write one clear sentence that the fact was not found. Do not leave a section empty.",
    "JSON keys: pedigreeRundown, raceRecord, sireAndStudFee, damsBreakdown, familySalesHistory, estimatedValue, sources, unsourced, pedigreeSourced, raceRecordSourced, sireSourced, damsSourced, valueSourced.",
    "familySalesHistory is [{ horse, relation, sale, year, hip, price, buyer, rna, sourced, sourceUrl }].",
    "estimatedValue is { lowUsd, highUsd, range, confidence, why }. range is a short headline such as $150K–$250K. confidence is low, med, or high. why is 3 to 4 short bullets.",
    "sources is [{ label, url }] with https URLs only.",
  ];
  return lines.filter(Boolean).join(" ");
}

function memoryGet(key: string) {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    memoryCache.delete(key);
    return null;
  }
  return hit.analysis;
}

function memorySet(key: string, analysis: HipGeminiAnalysis) {
  memoryCache.set(key, { analysis, expires: Date.now() + cacheTtlMs() });
  while (memoryCache.size > MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest == null) break;
    memoryCache.delete(oldest);
  }
}

async function dbGet(key: string): Promise<HipGeminiAnalysis | null> {
  const { data, error } = await supabase.from("hip_ai_analysis").select("payload,expires_at,model").eq("cache_key", key).maybeSingle();
  if (error) {
    if (!schemaMissing(error)) warnOnce("hip-ai-cache-read", "[hip-ai] the analysis cache could not be read.");
    return null;
  }
  if (!data) return null;
  const expires = Date.parse(String((data as { expires_at?: string }).expires_at ?? ""));
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  return parseHipGeminiJson((data as { payload?: unknown }).payload, [], clip((data as { model?: unknown }).model, 80) || geminiModel());
}

function filled(analysis: HipGeminiAnalysis, facts: HipGeminiFacts) {
  return completeHipGeminiAnalysis(analysis, facts);
}

async function dbSet(key: string, facts: HipGeminiFacts, analysis: HipGeminiAnalysis) {
  const expires = new Date(Date.now() + cacheTtlMs()).toISOString();
  const uuid = (value: string | null) => (value && /^[0-9a-f-]{36}$/i.test(value) ? value : null);
  const { error } = await supabase.from("hip_ai_analysis").upsert(
    {
      cache_key: key,
      hip_id: uuid(facts.hipId),
      sale_id: uuid(facts.saleId),
      hip: facts.hipNumber,
      payload: analysis,
      model: analysis.model,
      expires_at: expires,
    },
    { onConflict: "cache_key" },
  );
  if (error && !schemaMissing(error)) warnOnce("hip-ai-cache-write", "[hip-ai] the analysis cache could not be saved.");
}

export async function readHipGeminiCache(facts: HipGeminiFacts): Promise<HipGeminiAnalysis | null> {
  const key = hipGeminiCacheKey(facts);
  const memory = memoryGet(key);
  if (memory) return memory;
  const stored = await dbGet(key);
  if (stored) {
    const analysis = filled(stored, facts);
    memorySet(key, analysis);
    return analysis;
  }
  return stored;
}

export async function writeHipGeminiCache(facts: HipGeminiFacts, analysis: HipGeminiAnalysis) {
  const key = hipGeminiCacheKey(facts);
  memorySet(key, analysis);
  await dbSet(key, facts, analysis);
}

export function clearHipGeminiMemoryCache() {
  memoryCache.clear();
  inflight.clear();
  userHour.clear();
}

export function takeHipGeminiUserSlot(userId: string) {
  const cap = userHourlyCap();
  if (cap <= 0) return false;
  const hour = hourStamp();
  const current = userHour.get(userId);
  if (!current || current.hour !== hour) {
    userHour.set(userId, { hour, count: 1 });
    return true;
  }
  if (current.count >= cap) return false;
  current.count += 1;
  return true;
}

async function callGemini(model: string, prompt: string, signal: AbortSignal, key: string) {
  const endpoint = new URL(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`);
  const response = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
      "User-Agent": "StayblzAI/1.0",
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
    }),
  });
  if (!response.ok) {
    console.warn(`[hip-ai] Gemini search returned HTTP ${response.status} for ${model}`);
    return { status: response.status, analysis: null as HipGeminiAnalysis | null, inputTokens: 0, outputTokens: 0 };
  }
  const body = (await response.json()) as Record<string, unknown>;
  const grounded = groundingLinks(body);
  const texts = geminiTexts(body);
  let analysis: HipGeminiAnalysis | null = null;
  for (const piece of [texts.join("\n"), ...texts]) {
    analysis = parseHipGeminiJson(piece, grounded, model);
    if (analysis) break;
  }
  if (!analysis) {
    const joined = texts.join("\n");
    console.warn(`[hip-ai] Gemini analysis was not usable for ${model} (${joined.length} chars, json ${extractJson(joined) ? "yes" : "no"})`);
  }
  const usage = body.usageMetadata && typeof body.usageMetadata === "object" ? (body.usageMetadata as Record<string, unknown>) : {};
  return {
    status: response.status,
    analysis,
    inputTokens: Number(usage.promptTokenCount ?? 0) || 0,
    outputTokens: Number(usage.candidatesTokenCount ?? 0) || 0,
  };
}

export async function researchHipWithGemini(facts: HipGeminiFacts): Promise<{ analysis: HipGeminiAnalysis; inputTokens: number; outputTokens: number } | null> {
  const key = geminiKey();
  if (!key) return null;
  const cacheKey = hipGeminiCacheKey(facts);
  const running = inflight.get(cacheKey);
  if (running) {
    const analysis = await running;
    return analysis ? { analysis, inputTokens: 0, outputTokens: 0 } : null;
  }
  let tokens = { inputTokens: 0, outputTokens: 0 };
  const job = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const prompt = hipGeminiPrompt(facts);
      const model = geminiModel();
      const first = await callGemini(model, prompt, controller.signal, key);
      tokens = { inputTokens: first.inputTokens, outputTokens: first.outputTokens };
      if (first.analysis) {
        const analysis = filled(first.analysis, facts);
        await writeHipGeminiCache(facts, analysis);
        return analysis;
      }
      if (first.status === 404 && !explicitGeminiModel() && model !== GEMINI_NOT_FOUND_FALLBACK) {
        const second = await callGemini(GEMINI_NOT_FOUND_FALLBACK, prompt, controller.signal, key);
        tokens = { inputTokens: second.inputTokens, outputTokens: second.outputTokens };
        if (second.analysis) {
          const analysis = filled(second.analysis, facts);
          await writeHipGeminiCache(facts, analysis);
          return analysis;
        }
      }
      return null;
    } catch (error) {
      const aborted = !!error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
      console.warn(aborted ? "[hip-ai] Gemini search timed out" : "[hip-ai] Gemini search failed");
      return null;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, job);
  const analysis = await job;
  return analysis ? { analysis, ...tokens } : null;
}
