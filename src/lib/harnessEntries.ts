/**
 * Harness entries for Meadowlands and Woodbine Mohawk Park.
 * Meadowlands: the entries page, then the free program PDFs on the download-programs page.
 * Mohawk: the free-program list and each day's PDF.
 * One failed page or PDF returns no card for that track. Equibase is never requested.
 */
import { extractPdfText } from "./auction/pdfText";
import { htmlRows } from "./htmlScan";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 20_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;

export interface HarnessRunner {
  number: number;
  name: string;
  driver: string | null;
  trainer: string | null;
  morningLine: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  age: number | null;
}

export interface HarnessRace {
  number: number;
  name: string | null;
  distance: string | null;
  raceClass: string | null;
  conditions: string | null;
  purse: number | null;
  startTime: string | null;
  runners: HarnessRunner[];
}

export function setHarnessEntriesFetch(fn: Fetcher | null) {
  fetcher = fn;
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function allowed(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "equibase.com" || host.endsWith(".equibase.com")) return false;
  if (host === "playmeadowlands.com" || host === "www.playmeadowlands.com") {
    return (
      parsed.pathname === "/race-day-information/entries/" ||
      parsed.pathname === "/download-programs/" ||
      /^\/wp-content\/uploads\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+\.pdf$/.test(parsed.pathname)
    );
  }
  if (host === "woodbine.com" || host === "www.woodbine.com") {
    return parsed.pathname === "/mohawk/free-programs/" || /^\/wp-content\/uploads\/pdfs\/free_programs\/Free_Program_WOH_\d{4}-\d{2}-\d{2}\.pdf$/.test(parsed.pathname);
  }
  return false;
}

async function pull(url: string): Promise<Buffer | null> {
  if (!allowed(url)) return null;
  const read = fetcher ?? (process.env.NODE_ENV === "test" ? null : fetch);
  if (!read) return null;
  try {
    const res = await read(url, {
      headers: { "User-Agent": UA, Accept: "text/html,application/pdf" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (res.status >= 300 && res.status < 400) return null;
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

function decode(value: string) {
  return value.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
}

function money(value: string | undefined) {
  if (!value) return null;
  const n = Number(value.replace(/[$,]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function sexOf(code: string | undefined) {
  const value = (code ?? "").toLowerCase();
  if (value === "g") return "gelding";
  if (value === "f") return "filly";
  if (value === "m") return "mare";
  if (value === "c") return "colt";
  if (value === "h") return "horse";
  if (value === "r") return "ridgling";
  return null;
}

/** The card date is the "Racing Entries for …" line. The page header date is the day the page was opened. */
function meadowlandsEntriesDate(html: string) {
  const text = decode(html);
  const listed = text.match(
    /Racing Entries for\s+[A-Za-z]+,\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})/i,
  );
  if (listed) return isoDate(listed[1], listed[2], listed[3]);
  const dateText = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/i);
  return dateText ? isoDate(dateText[1], dateText[2], dateText[3]) : null;
}

/** Meadowlands entries HTML. An empty "not posted" page returns no races. */
export function parseMeadowlandsEntries(html: string): { date: string | null; races: HarnessRace[] } {
  if (/haven.?t been posted|not posted yet/i.test(html)) return { date: null, races: [] };
  const date = meadowlandsEntriesDate(html);
  const races: HarnessRace[] = [];
  const blocks = html.split(/accordion-item/i).slice(1);
  const source = blocks.length ? blocks : [html];
  for (const block of source) {
    const heading = decode(block.match(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i)?.[1] ?? block.slice(0, 400));
    const number = Number(heading.match(/\brace\s*(\d{1,2})\b/i)?.[1] ?? heading.match(/^(\d{1,2})\b/)?.[1]);
    if (!Number.isInteger(number) || number < 1 || number > 20) continue;
    const runners: HarnessRunner[] = [];
    for (const row of htmlRows(block)) {
      const cells = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => decode(cell[1]));
      if (cells.length < 2 || /^pp$/i.test(cells[0]) || /^horse$/i.test(cells[1] ?? "")) continue;
      const numberCell = cells.find((cell) => /^\d{1,2}$/.test(cell));
      const name = cells.find((cell, index) => index > 0 && /[A-Za-z]/.test(cell) && !/^\d/.test(cell) && !/driver|trainer|horse/i.test(cell));
      if (!name) continue;
      const nameAt = cells.indexOf(name);
      runners.push({
        number: numberCell ? Number(numberCell) : runners.length + 1,
        name,
        driver: cells[nameAt + 1] && !/^\d/.test(cells[nameAt + 1]) ? cells[nameAt + 1] : null,
        trainer: cells[nameAt + 2] && !/^\d/.test(cells[nameAt + 2]) ? cells[nameAt + 2] : null,
        morningLine: cells.find((cell) => /^\d{1,3}\s*[-/]\s*\d{1,2}$/.test(cell)) ?? null,
        sire: null,
        dam: null,
        damSire: null,
        sex: null,
        age: null,
      });
    }
    if (!runners.length) continue;
    races.push({
      number,
      name: heading || null,
      distance: heading.match(/\b\d(?:\s+\d\/\d)?\s*miles?\b/i)?.[0] ?? null,
      raceClass: heading.match(/\b(pace|trot)\b/i)?.[1] ?? null,
      conditions: heading || null,
      purse: money(heading.match(/\$[\d,]+/)?.[0]),
      startTime: heading.match(/\b\d{1,2}:\d{2}\s*[AP]M\b/i)?.[0] ?? null,
      runners,
    });
  }
  return { date, races };
}

function isoDate(month: string, day: string, year: string) {
  const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const index = months.indexOf(month.toLowerCase());
  if (index < 0) return null;
  return `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** Program PDF links from the Meadowlands download page. */
export function parseMeadowlandsPrograms(html: string): Array<{ date: string; url: string }> {
  const found: Array<{ date: string; url: string }> = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/href="(https:\/\/playmeadowlands\.com\/wp-content\/uploads\/\d{4}\/\d{2}\/[^"]+\.pdf)"/gi)) {
    const url = match[1];
    if (seen.has(url) || /calendar|stakes|floorplan|simo/i.test(url)) continue;
    const nearby = html.slice(Math.max(0, (match.index ?? 0) - 80), (match.index ?? 0) + 220);
    const label = nearby.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})\b/i);
    const file = url.match(/dec(\d{1,2})/i) ?? url.match(/(\d{4})(\d{2})(\d{2})/);
    let date: string | null = null;
    if (label) {
      const months: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
      const year = url.match(/\/(20\d{2})\//)?.[1] ?? "2026";
      date = `${year}-${months[label[1].slice(0, 3).toLowerCase()]}-${label[2].padStart(2, "0")}`;
    } else if (file && file.length === 4) date = `${file[1]}-${file[2]}-${file[3]}`;
    if (!date || !DAY.test(date)) continue;
    seen.add(url);
    found.push({ date, url });
  }
  return found;
}

/** Meadowlands TrackMaster program text. */
export function parseMeadowlandsProgram(text: string): { date: string | null; races: HarnessRace[] } {
  const dateMatch = text.match(/MEADOWLANDS\s*-\s*[A-Z]+,\s*([A-Z]+)\s+(\d{1,2}),\s*(\d{4})/i);
  const date = dateMatch ? isoDate(dateMatch[1], dateMatch[2], dateMatch[3]) : null;
  const races: HarnessRace[] = [];
  const marks = [...text.matchAll(/Race\s+(\d{1,2})\s+-\s+Page/gi)];
  for (let i = 0; i < marks.length; i++) {
    const number = Number(marks[i][1]);
    const slice = text.slice(Math.max(0, (marks[i].index ?? 0) - 240), marks[i + 1]?.index ?? text.length);
    if (races.some((race) => race.number === number)) continue;
    const runners: HarnessRunner[] = [];
    const lines = slice.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (let lineAt = 0; lineAt < lines.length; lineAt++) {
      const pedigree = lines[lineAt].match(/^([a-z]{1,3})\s+([cfgmhr])\s+(\d{1,2})\s+(.+?)-(.+?)-(.+)$/i);
      if (!pedigree) continue;
      const name = (lines[lineAt + 1] ?? "").replace(/[^A-Za-z0-9' .-]+$/g, "").trim();
      if (!name || /^(POWER|PACE|Driver)/i.test(name)) continue;
      const before = lines.slice(Math.max(0, lineAt - 8), lineAt);
      const ml = [...before].reverse().find((line) => /^\d{1,3}\/\d{1,2}$/.test(line)) ?? null;
      const driverLine = lines.slice(lineAt + 1, lineAt + 16).find((line) => /\(\*St\s+\d+/i.test(line)) ?? "";
      const driver = driverLine.match(/^([A-Z][A-Z .'-]+?)\s+[a-z]/)?.[1]?.trim() ?? null;
      runners.push({
        number: runners.length + 1,
        name,
        driver,
        trainer: driver,
        morningLine: ml,
        sire: pedigree[4].replace(/\([^)]*\)/g, "").replace(/\[[^\]]*\]/g, "").trim(),
        dam: pedigree[5].replace(/\([^)]*\)/g, "").trim(),
        damSire: pedigree[6].replace(/\([^)]*\)/g, "").trim(),
        sex: sexOf(pedigree[2]),
        age: Number(pedigree[3]),
      });
    }
    if (!runners.length) continue;
    races.push({
      number,
      name: slice.match(/\b(PACE|TROT)\b/)?.[1] ?? null,
      distance: slice.match(/\b\d\s*MILE\b/i)?.[0] ?? "1 mile",
      raceClass: slice.match(/\b(PACE|TROT)\b/)?.[1] ?? null,
      conditions: slice.match(/PURSE\s*\$[\d,]+[^\n]*/i)?.[0] ?? null,
      purse: money(slice.match(/PURSE\s*\$([\d,]+)/i)?.[1]),
      startTime: slice.match(/POST\s*-\s*(\d{1,2}:\d{2})/i)?.[1] ?? null,
      runners,
    });
  }
  return { date, races };
}

/** Mohawk free-program PDF links from the free-programs page. */
export function parseMohawkIndex(html: string): Array<{ date: string; url: string }> {
  const found: Array<{ date: string; url: string }> = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/Free_Program_WOH_(\d{4}-\d{2}-\d{2})\.pdf/gi)) {
    const date = match[1];
    if (!DAY.test(date) || seen.has(date)) continue;
    seen.add(date);
    found.push({ date, url: `https://woodbine.com/wp-content/uploads/pdfs/free_programs/Free_Program_WOH_${date}.pdf` });
  }
  return found.sort((a, b) => a.date.localeCompare(b.date));
}

function listedName(raw: string, names: Set<string> | undefined) {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!names?.size) return name.replace(/\s+[FL]$/i, "").trim();
  if (names.has(name)) return name;
  const trimmed = name.replace(/[FLN]$/i, "").trim();
  if (names.has(trimmed)) return trimmed;
  return name;
}

/** Woodbine Mohawk free-program text. */
export function parseMohawkProgram(text: string): { date: string | null; postTime: string | null; races: HarnessRace[] } {
  const dateMatch = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})/i);
  const date = dateMatch ? isoDate(dateMatch[1], dateMatch[2], dateMatch[3]) : null;
  const postTime = text.match(/Post Time\s+(\d{1,2}:\d{2}\s*[AP]\.?M\.?)/i)?.[1]?.replace(/\./g, "") ?? null;
  const listed = new Map<number, Set<string>>();
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9' ]{1,40}?)\s+-\s+(\d{1,2})\b/g)) {
    const race = Number(match[2]);
    const name = match[1].replace(/\s+/g, " ").trim();
    if (!listed.has(race)) listed.set(race, new Set());
    listed.get(race)!.add(name);
  }
  const races: HarnessRace[] = [];
  const parts = text.split(/RACE\s+(\d{1,2})\s+SCRATCH TIME CHANGES/i);
  // parts: [before race 1, "1", race1 tail + race2 head, "2", ...]
  for (let i = 1; i < parts.length; i += 2) {
    const number = Number(parts[i]);
    const slice = parts[i - 1] ?? "";
    const runners: HarnessRunner[] = [];
    const lines = slice.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (let lineAt = 0; lineAt < lines.length; lineAt++) {
      const horse = lines[lineAt].match(/^(\d{1,2})\s+([A-Z][A-Z0-9' .-]{1,42}?)(?:\s+[FL])?(?:\s*\(|\s{2,}|\s+[A-Z][a-z]|\s*$)/);
      if (!horse) continue;
      let pedigree: RegExpMatchArray | null = null;
      for (let ahead = 1; ahead <= 24 && lineAt + ahead < lines.length; ahead++) {
        pedigree = lines[lineAt + ahead].match(/^[A-Z][A-Z /]*\s+([cfgmhr])\s+(\d{1,2})\s+by\s+(.+?)-(.+?)-(.+?)(?:\s+Breeder:|\s+LCYS|\s+Last\b|$)/i);
        if (pedigree) break;
      }
      if (!pedigree) continue;
      const window = lines.slice(Math.max(0, lineAt - 6), lineAt).join(" ");
      const ml = window.match(/\b(\d{1,3}-\d{1,2})\b/)?.[1] ?? null;
      const driver = window.match(/\b\d{1,3}-\d{1,2}\s+([A-Z][A-Za-z.' -]+?)\s+\d/)?.[1]?.trim() ?? null;
      const trainer = window.match(/\bTr:\s*([A-Z][A-Za-z.' -]+?)(?:\s*\(|$)/)?.[1]?.trim() ?? null;
      runners.push({
        number: Number(horse[1]),
        name: listedName(horse[2], listed.get(number)),
        driver,
        trainer,
        morningLine: ml,
        sire: pedigree[3].trim(),
        dam: pedigree[4].trim(),
        damSire: pedigree[5].replace(/\s+LCYS.*$/, "").trim(),
        sex: sexOf(pedigree[1]),
        age: Number(pedigree[2]),
      });
    }
    if (!runners.length) continue;
    const gait = slice.match(/\b(TROT|PACE)\b/)?.[1] ?? null;
    races.push({
      number,
      name: gait,
      distance: "1 mile",
      raceClass: gait,
      conditions: slice.match(/PURSE\s*\$[\d,]+[^\n]*/i)?.[0] ?? null,
      purse: money(slice.match(/PURSE\s*\$([\d,]+)/i)?.[1]),
      startTime: number === 1 ? postTime : null,
      runners,
    });
  }
  return { date, postTime, races };
}

async function pdfRaces(url: string, parse: (text: string) => HarnessRace[]) {
  const body = await pull(url);
  if (!body) return [];
  try {
    const text = await extractPdfText(body, 500_000);
    return parse(text);
  } catch {
    return [];
  }
}

async function meadowlandsProgramRaces(date: string): Promise<HarnessRace[] | null> {
  const programs = await pull("https://playmeadowlands.com/download-programs/");
  if (!programs) return null;
  const link = parseMeadowlandsPrograms(programs.toString("utf8")).find((item) => item.date === date);
  if (!link) return [];
  const races = await pdfRaces(link.url, (text) => parseMeadowlandsProgram(text).races);
  return races;
}

function fillMeadowlandsPosts(races: HarnessRace[], program: HarnessRace[]) {
  if (!program.length) return races;
  const byNumber = new Map(program.map((race) => [race.number, race.startTime]));
  return races.map((race) => ({
    ...race,
    startTime: race.startTime ?? byNumber.get(race.number) ?? null,
  }));
}

/**
 * Meadowlands card for one date.
 * `read` is false when the entries page and the program list could not be read.
 * A page whose Racing Entries date is another day is not reused for `date`.
 * Entries HTML often has no post time; the program PDF `POST - 6:20` line fills that blank.
 */
export async function fetchMeadowlandsCard(date: string): Promise<{ read: boolean; races: HarnessRace[] }> {
  if (!DAY.test(date)) return { read: true, races: [] };
  let read = false;
  try {
    const page = await pull("https://playmeadowlands.com/race-day-information/entries/");
    if (page) {
      read = true;
      const parsed = parseMeadowlandsEntries(page.toString("utf8"));
      if (parsed.races.length && parsed.date === date) {
        let program: HarnessRace[] = [];
        try {
          program = (await meadowlandsProgramRaces(date)) ?? [];
        } catch {
          program = [];
        }
        return { read: true, races: fillMeadowlandsPosts(parsed.races, program) };
      }
    }
  } catch {
    // The program PDF is the fallback.
  }
  try {
    const races = await meadowlandsProgramRaces(date);
    if (races == null) return { read, races: [] };
    read = true;
    return { read: true, races };
  } catch {
    return { read, races: [] };
  }
}

export async function fetchMohawkCard(date: string) {
  if (!DAY.test(date)) return null;
  try {
    const page = await pull("https://www.woodbine.com/mohawk/free-programs/");
    const listed = page ? parseMohawkIndex(page.toString("utf8")) : [];
    const link = listed.find((item) => item.date === date);
    const url = link?.url ?? `https://woodbine.com/wp-content/uploads/pdfs/free_programs/Free_Program_WOH_${date}.pdf`;
    const races = await pdfRaces(url, (text) => parseMohawkProgram(text).races);
    return races.length ? races : null;
  } catch {
    return null;
  }
}

export function harnessHost(url: string) {
  return hostOf(url);
}
