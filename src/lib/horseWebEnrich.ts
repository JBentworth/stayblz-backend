import { aiConnection } from "./stayblzAiEngine";
import { webSearchEnabled } from "./stayblzAiSearch";

/**
 * Live public web search for one horse profile.
 * Gemini Google Search grounding runs first when GEMINI_API_KEY is set.
 * xAI live web_search is the fallback. Equibase public pages are allowed.
 * A timeout, a missing key, or invalid JSON returns nothing.
 * Test mode stays offline unless STAYBLZ_AI_WEB_SEARCH is exactly on and fetch is mocked.
 */

const DEFAULT_TIMEOUT_MS = 25_000;
const GEMINI_HOST = "https://generativelanguage.googleapis.com";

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
  searchSource: "gemini" | "xai" | null;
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
  searchSource: null,
};

function timeoutMs() {
  const raw = Number(process.env.HORSE_WEB_ENRICH_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function searchAllowed() {
  const flag = (process.env.STAYBLZ_AI_WEB_SEARCH ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  if (process.env.NODE_ENV === "test" && flag !== "on") return false;
  return true;
}

function geminiKey() {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  return key || null;
}

function geminiModel() {
  return (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "gemini-2.5-flash").trim() || "gemini-2.5-flash";
}

function xaiWebModel(model: string) {
  const chosen = (process.env.STAYBLZ_AI_WEB_SEARCH_MODEL ?? "").trim();
  if (chosen) return chosen;
  return model.startsWith("grok-3") ? "grok-4-fast-non-reasoning" : model;
}

function warnStatus(provider: string, status: number) {
  console.warn(`[horse-web] ${provider} search returned HTTP ${status}`);
}

function aborted(error: unknown) {
  return !!error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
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
    searchSource: null,
  };
}

function mergeLinks(primary: HorseWebLink[], extra: HorseWebLink[]) {
  const links = [...primary];
  for (const link of extra) {
    if (links.some((have) => have.url === link.url)) continue;
    links.push(link);
    if (links.length >= 8) break;
  }
  return links;
}

function profileUseful(profile: HorseWebProfile) {
  if (profile.referenceLinks.length || profile.raceHistory.length || profile.suggestedBio) return true;
  const values = [
    profile.breed, profile.sex, profile.color, profile.foalingDate, profile.foaledIn, profile.breeder, profile.equibaseRefNo,
    profile.sire, profile.dam, profile.damSire, profile.sireNotes, profile.owner, profile.trainer, profile.jockey,
    profile.careerEarnings, profile.peakSpeedFigure, profile.seasonSummary,
  ];
  if (values.some((value) => !!value)) return true;
  return profile.foalingYear != null || profile.careerStarts != null || profile.careerWins != null || profile.careerSeconds != null || profile.careerThirds != null;
}

function groundingLinks(body: Record<string, unknown>) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = candidates[0];
  if (!first || typeof first !== "object") return [] as HorseWebLink[];
  const meta = (first as { groundingMetadata?: unknown }).groundingMetadata;
  if (!meta || typeof meta !== "object") return [] as HorseWebLink[];
  const chunks = (meta as { groundingChunks?: unknown }).groundingChunks;
  if (!Array.isArray(chunks)) return [] as HorseWebLink[];
  const links: HorseWebLink[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const record = chunk as Record<string, unknown>;
    const web = record.web && typeof record.web === "object" ? (record.web as Record<string, unknown>) : record;
    const url = httpsUrl(web.uri ?? web.url);
    if (!url || links.some((link) => link.url === url)) continue;
    links.push({ label: text(web.title, 80) || "Public page", url });
    if (links.length >= 8) break;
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

function noteSource(profile: HorseWebProfile, source: "gemini" | "xai", note: string) {
  profile.searchSource = source;
  profile.used = true;
  if (note && !profile.sources.includes(note)) profile.sources = [...profile.sources, note].slice(0, 8);
  return profile;
}

function promptFor(query: HorseWebQuery, name: string) {
  return [
    `Find the public profile for the racehorse named ${name}.`,
    query.breed ? `Breed: ${query.breed}.` : "",
    query.sire ? `Sire: ${query.sire}.` : "",
    query.dam ? `Dam: ${query.dam}.` : "",
    query.foalingYear ? `Foaling year: ${query.foalingYear}.` : "",
    query.sex ? `Sex: ${query.sex}.` : "",
    query.color ? `Color: ${query.color}.` : "",
    "Search the open web, including Equibase, AQHA, The Jockey Club, PedigreeQuery, BloodHorse, stud farm pages, auction catalogs, race charts, and news.",
    "Use public pages only. Do not bypass a login, captcha, or robots restriction.",
    "Return JSON only with these keys: breed, sex, color, foalingDate, foalingYear, foaledIn, breeder, equibaseRefNo, sire, dam, damSire, sireNotes, owner, trainer, jockey, careerStarts, careerWins, careerSeconds, careerThirds, careerEarnings, peakSpeedFigure, seasonSummary, raceHistory, suggestedBio, referenceLinks, sources.",
    "raceHistory is [{ date, track, race, finish, speedFigure, chartUrl }]. referenceLinks is [{ label, url }].",
    "Copy a fact only when a public page you actually found published it. Leave every unknown field null or empty. Do not invent a pedigree, a result, earnings, a speed figure, or a URL.",
  ]
    .filter(Boolean)
    .join(" ");
}

function profileFromModel(raw: string, grounded: HorseWebLink[]) {
  const pieces = raw ? [raw] : [];
  let parsed: HorseWebProfile | null = null;
  for (const piece of pieces) {
    const next = parseHorseWebProfile(piece);
    if (next && profileUseful(next)) {
      parsed = next;
      break;
    }
    parsed = parsed ?? next;
  }
  if (!parsed && !grounded.length) return null;
  const profile = parsed ?? { ...EMPTY, used: true };
  profile.referenceLinks = mergeLinks(profile.referenceLinks, grounded);
  const titles = grounded.map((link) => link.label).filter((label) => label && label !== "Public page");
  profile.sources = [...new Set([...profile.sources, ...titles])].slice(0, 8);
  return profileUseful(profile) ? profile : null;
}

async function searchGemini(prompt: string, signal: AbortSignal): Promise<HorseWebProfile> {
  const key = geminiKey();
  if (!key) return EMPTY;
  const endpoint = new URL(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(geminiModel())}:generateContent`);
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
    warnStatus("Gemini", response.status);
    return EMPTY;
  }
  const body = (await response.json()) as Record<string, unknown>;
  const texts = geminiTexts(body);
  let profile = profileFromModel(texts.join("\n"), groundingLinks(body));
  if (!profile) {
    for (const piece of texts) {
      profile = profileFromModel(piece, groundingLinks(body));
      if (profile) break;
    }
  }
  return profile ? noteSource(profile, "gemini", "Google Search") : EMPTY;
}

async function searchXai(prompt: string, signal: AbortSignal): Promise<HorseWebProfile> {
  if (!webSearchEnabled()) return EMPTY;
  const connection = aiConnection();
  if (!connection) return EMPTY;
  const response = await fetch(`${connection.baseUrl}/responses`, {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${connection.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "StayblzAI/1.0",
    },
    body: JSON.stringify({
      model: xaiWebModel(connection.model),
      input: prompt,
      tools: [{ type: "web_search" }],
    }),
  });
  if (!response.ok) {
    warnStatus("xAI", response.status);
    return EMPTY;
  }
  const body = (await response.json()) as Record<string, unknown>;
  const profile = profileFromModel(outputText(body), []);
  return profile ? noteSource(profile, "xai", "xAI web search") : EMPTY;
}

/** Search public pages for one horse. Unknown stays empty. Gemini first, then xAI. */
export async function searchPublicHorseProfile(query: HorseWebQuery): Promise<HorseWebProfile> {
  const name = text(query.name, 80);
  if (!name || !searchAllowed()) return EMPTY;
  if (!geminiKey() && !webSearchEnabled()) return EMPTY;
  const prompt = promptFor(query, name);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    if (geminiKey()) {
      try {
        const gemini = await searchGemini(prompt, controller.signal);
        if (gemini.used) return gemini;
      } catch (error) {
        if (aborted(error)) return EMPTY;
      }
    }
    return await searchXai(prompt, controller.signal);
  } catch {
    return EMPTY;
  } finally {
    clearTimeout(timer);
  }
}
