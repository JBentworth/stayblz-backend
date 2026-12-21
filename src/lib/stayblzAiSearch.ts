import { aiConnection } from "./stayblzAiEngine";

/**
 * Optional public web search for a race briefing.
 * Equibase is excluded. A timeout or a refused search leaves Stayblz DB facts in place.
 */

const SEARCH_TIMEOUT_MS = 6000;
const BLOCKED = ["equibase.com", "www.equibase.com"];

export type PublicRaceNotes = {
  used: boolean;
  notes: string | null;
  citations: string[];
  bloodstock: Record<string, Record<string, string>>;
};

function hostOf(baseUrl: string) {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function webSearchEnabled() {
  const flag = (process.env.STAYBLZ_AI_WEB_SEARCH ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  if (process.env.NODE_ENV === "test" && flag !== "on") return false;
  const connection = aiConnection();
  if (!connection) return false;
  const host = hostOf(connection.baseUrl);
  return host === "api.x.ai" || host.endsWith(".x.ai") || flag === "on";
}

function cleanNotes(value: string) {
  return value
    .replace(/https?:\/\/(?:www\.)?equibase\.com\S*/gi, "")
    .replace(/\bequibase\.com\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2500);
}

function blockedHost(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "equibase.com" || host.endsWith(".equibase.com");
  } catch {
    return true;
  }
}

function citationsFrom(body: Record<string, unknown>) {
  const raw = Array.isArray(body.citations) ? body.citations : [];
  const urls: string[] = [];
  for (const item of raw) {
    const url = typeof item === "string" ? item : item && typeof item === "object" ? String((item as { url?: unknown }).url ?? "") : "";
    if (!/^https:\/\//i.test(url) || blockedHost(url)) continue;
    if (!urls.includes(url)) urls.push(url.slice(0, 300));
    if (urls.length >= 8) break;
  }
  return urls;
}

function parseSearchJson(raw: string) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed) as { notes?: unknown; runners?: unknown };
    if (!parsed || typeof parsed !== "object") return null;
    const bloodstock: Record<string, Record<string, string>> = {};
    if (Array.isArray(parsed.runners)) {
      for (const item of parsed.runners) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const name = typeof row.horseName === "string" ? row.horseName.trim().toLowerCase() : "";
        if (!name) continue;
        const facts: Record<string, string> = {};
        for (const key of ["sireStudFee", "salesData", "blackTypeFamily", "highEarningFamily", "firstDamHistory", "secondDamHistory"]) {
          const value = typeof row[key] === "string" ? row[key].trim() : "";
          if (value) facts[key] = value.slice(0, 240);
        }
        bloodstock[name] = facts;
      }
    }
    return { notes: typeof parsed.notes === "string" ? parsed.notes : "", bloodstock };
  } catch {
    return null;
  }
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

export async function searchPublicRaceContext(input: {
  trackName: string;
  raceDate: string;
  raceNumber: number;
  horseNames: string[];
}): Promise<PublicRaceNotes> {
  if (!webSearchEnabled()) return { used: false, notes: null, citations: [], bloodstock: {} };
  const connection = aiConnection();
  if (!connection) return { used: false, notes: null, citations: [], bloodstock: {} };
  const horses = input.horseNames.slice(0, 12).join(", ");
  const prompt = [
    `Find public race and horse context for ${input.trackName} race ${input.raceNumber} on ${input.raceDate}.`,
    horses ? `Horses: ${horses}.` : "",
    "Look for recent workouts, trainer or jockey notes, past performances, stakes or black-type history, public sales history, published sire stud fees, and first-dam or second-dam records.",
    "Do not use equibase.com. Do not bypass a login, captcha, or robots restriction.",
    "If a number is not published on a public page you actually opened, leave it out.",
    "Return JSON only: { notes: string, runners: [{ horseName: string, sireStudFee: string, salesData: string, blackTypeFamily: string, highEarningFamily: string, firstDamHistory: string, secondDamHistory: string }] }.",
    "Use an empty string when a public page did not publish that fact. Do not invent earnings, sale prices, stud fees, or results.",
  ]
    .filter(Boolean)
    .join(" ");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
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
        input: prompt,
        tools: [{ type: "web_search", filters: { excluded_domains: BLOCKED } }],
      }),
    });
    if (!response.ok) return { used: false, notes: null, citations: [], bloodstock: {} };
    const body = (await response.json()) as Record<string, unknown>;
    const raw = outputText(body);
    const parsed = parseSearchJson(raw);
    const notes = cleanNotes(parsed?.notes || raw);
    if (!notes) return { used: false, notes: null, citations: [], bloodstock: {} };
    return { used: true, notes, citations: citationsFrom(body), bloodstock: parsed?.bloodstock ?? {} };
  } catch {
    return { used: false, notes: null, citations: [], bloodstock: {} };
  } finally {
    clearTimeout(timer);
  }
}
