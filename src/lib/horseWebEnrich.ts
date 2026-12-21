import { aiConnection } from "./stayblzAiEngine";
import { webSearchEnabled } from "./stayblzAiSearch";

/**
 * Live public web search for one horse profile.
 * Equibase public pages are allowed. A timeout, a missing key, or invalid JSON returns nothing.
 * Test mode stays offline unless STAYBLZ_AI_WEB_SEARCH is exactly on and fetch is mocked.
 */

const DEFAULT_TIMEOUT_MS = 12_000;

export type HorseWebQuery = {
  name: string;
  breed?: string | null;
  sire?: string | null;
  dam?: string | null;
  foalingYear?: number | null;
  sex?: string | null;
  color?: string | null;
};

export type HorseWebRace = {
  date: string | null;
  track: string | null;
  race: string | null;
  finish: number | null;
  speedFigure: string | null;
  chartUrl: string | null;
};

export type HorseWebLink = { label: string; url: string };

export type HorseWebProfile = {
  used: boolean;
  breed: string | null;
  sex: string | null;
  color: string | null;
  foalingDate: string | null;
  foalingYear: number | null;
  foaledIn: string | null;
  breeder: string | null;
  equibaseRefNo: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sireNotes: string | null;
  owner: string | null;
  trainer: string | null;
  jockey: string | null;
  careerStarts: number | null;
  careerWins: number | null;
  careerSeconds: number | null;
  careerThirds: number | null;
  careerEarnings: string | null;
  peakSpeedFigure: string | null;
  seasonSummary: string | null;
  raceHistory: HorseWebRace[];
  suggestedBio: string | null;
  referenceLinks: HorseWebLink[];
  sources: string[];
};

const EMPTY: HorseWebProfile = {
  used: false,
  breed: null,
  sex: null,
  color: null,
  foalingDate: null,
  foalingYear: null,
  foaledIn: null,
  breeder: null,
  equibaseRefNo: null,
  sire: null,
  dam: null,
  damSire: null,
  sireNotes: null,
  owner: null,
  trainer: null,
  jockey: null,
  careerStarts: null,
  careerWins: null,
  careerSeconds: null,
  careerThirds: null,
  careerEarnings: null,
  peakSpeedFigure: null,
  seasonSummary: null,
  raceHistory: [],
  suggestedBio: null,
  referenceLinks: [],
  sources: [],
};

function timeoutMs() {
  const raw = Number(process.env.HORSE_WEB_ENRICH_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 12_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function whole(value: unknown, max: number) {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : null;
  return n != null && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

function yearOf(value: unknown) {
  const year = whole(value, 2100);
  return year && year >= 1980 ? year : null;
}

function httpsUrl(value: unknown) {
  const url = text(value, 300);
  return url && /^https:\/\//i.test(url) ? url : null;
}

function outputText(body: Record<string, unknown>) {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text;
  const output = Array.isArray(body.output) ? body.output : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (typeof content === "string") parts.push(content);
    if (Array.isArray(content)) {
      for (const piece of content) {
        if (piece && typeof piece === "object" && typeof (piece as { text?: unknown }).text === "string") parts.push(String((piece as { text: string }).text));
      }
    }
  }
  return parts.join(" ").trim();
}

function parseJson(raw: string) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function raceOf(value: unknown): HorseWebRace | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const date = text(row.date, 10);
  const track = text(row.track, 80);
  const race = text(row.race ?? row.raceName, 120);
  const finish = whole(row.finish, 40);
  if (!date && !track && !race && finish == null) return null;
  return {
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : date,
    track,
    race,
    finish,
    speedFigure: text(row.speedFigure, 20),
    chartUrl: httpsUrl(row.chartUrl),
  };
}

function linksOf(value: unknown) {
  const links: HorseWebLink[] = [];
  if (!Array.isArray(value)) return links;
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const url = httpsUrl((item as { url?: unknown }).url);
    const label = text((item as { label?: unknown }).label, 80) || "Public page";
    if (!url || links.some((link) => link.url === url)) continue;
    links.push({ label, url });
    if (links.length >= 8) break;
  }
  return links;
}

export function parseHorseWebProfile(raw: string): HorseWebProfile | null {
  const parsed = parseJson(raw);
  if (!parsed) return null;
  const races = Array.isArray(parsed.raceHistory) ? parsed.raceHistory.map(raceOf).filter((row): row is HorseWebRace => !!row).slice(0, 20) : [];
  const links = linksOf(parsed.referenceLinks);
  const sources = Array.isArray(parsed.sources)
    ? parsed.sources.map((item) => text(item, 80)).filter((item): item is string => !!item).slice(0, 8)
    : [];
  return {
    used: true,
    breed: text(parsed.breed, 60),
    sex: text(parsed.sex, 40),
    color: text(parsed.color, 40),
    foalingDate: text(parsed.foalingDate, 10),
    foalingYear: yearOf(parsed.foalingYear ?? parsed.foaledYear),
    foaledIn: text(parsed.foaledIn, 80),
    breeder: text(parsed.breeder, 80),
    equibaseRefNo: text(parsed.equibaseRefNo, 40),
    sire: text(parsed.sire, 80),
    dam: text(parsed.dam, 80),
    damSire: text(parsed.damSire ?? parsed.damsire, 80),
    sireNotes: text(parsed.sireNotes, 240),
    owner: text(parsed.owner, 80),
    trainer: text(parsed.trainer, 80),
    jockey: text(parsed.jockey, 80),
    careerStarts: whole(parsed.careerStarts, 500),
    careerWins: whole(parsed.careerWins, 500),
    careerSeconds: whole(parsed.careerSeconds, 500),
    careerThirds: whole(parsed.careerThirds, 500),
    careerEarnings: text(parsed.careerEarnings, 40),
    peakSpeedFigure: text(parsed.peakSpeedFigure, 20),
    seasonSummary: text(parsed.seasonSummary, 240),
    raceHistory: races,
    suggestedBio: text(parsed.suggestedBio, 1200),
    referenceLinks: links,
    sources: sources.length ? sources : links.map((link) => link.label),
  };
}

/** Search public pages for one horse. Unknown stays empty. */
export async function searchPublicHorseProfile(query: HorseWebQuery): Promise<HorseWebProfile> {
  const name = text(query.name, 80);
  if (!name || !webSearchEnabled()) return EMPTY;
  const connection = aiConnection();
  if (!connection) return EMPTY;
  const bits = [
    `Find the public profile for the racehorse named ${name}.`,
    query.breed ? `Breed: ${query.breed}.` : "",
    query.sire ? `Sire: ${query.sire}.` : "",
    query.dam ? `Dam: ${query.dam}.` : "",
    query.foalingYear ? `Foaling year: ${query.foalingYear}.` : "",
    query.sex ? `Sex: ${query.sex}.` : "",
    query.color ? `Color: ${query.color}.` : "",
    "Use public pages only, including Equibase public horse profiles, race charts, stud farm pages, AQHA or Jockey Club pages, sale pages, and racing sites.",
    "Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with these keys: breed, sex, color, foalingDate, foalingYear, foaledIn, breeder, equibaseRefNo, sire, dam, damSire, sireNotes, owner, trainer, jockey, careerStarts, careerWins, careerSeconds, careerThirds, careerEarnings, peakSpeedFigure, seasonSummary, raceHistory, suggestedBio, referenceLinks, sources.",
    "raceHistory is [{ date, track, race, finish, speedFigure, chartUrl }]. referenceLinks is [{ label, url }].",
    "Copy a fact only when a public page you actually found published it. Leave every unknown field null or empty. Do not invent a pedigree, a result, earnings, a speed figure, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const response = await fetch(`${connection.baseUrl}/responses`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        model: connection.model,
        input: bits,
        tools: [{ type: "web_search" }],
      }),
    });
    if (!response.ok) return EMPTY;
    const body = (await response.json()) as Record<string, unknown>;
    return parseHorseWebProfile(outputText(body)) ?? EMPTY;
  } catch {
    return EMPTY;
  } finally {
    clearTimeout(timer);
  }
}
