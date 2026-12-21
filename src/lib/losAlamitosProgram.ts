/**
 * Los Alamitos free program PDFs.
 * The calendar is https://www.losalamitos.com/FreePrograms.aspx and each day is
 * https://www.losalamitos.com/Admin/pdfs/FreePrograms/YYYYMMDD.pdf.
 * A missing or unreadable PDF returns no card. Equibase is never requested.
 */
import { extractPdfText } from "./auction/pdfText";
import { normalizeRunnerSex } from "./entriesEnrich";

const INDEX = "https://www.losalamitos.com/FreePrograms.aspx";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 20_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;

export interface ProgramRunner {
  number: number;
  name: string;
  owner: string | null;
  trainer: string | null;
  jockey: string | null;
  color: string | null;
  sex: string | null;
  age: number | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  stateBred: string | null;
  medication: string | null;
  weight: string | null;
  claimingPrice: number | null;
  morningLine: string | null;
}

export interface ProgramRace {
  number: number;
  conditions: string | null;
  distance: string | null;
  purse: number | null;
  startTime: string | null;
  runners: ProgramRunner[];
}

export function setLosAlamitosFetch(fn: Fetcher | null) {
  fetcher = fn;
}

export function losAlamitosPdfUrl(date: string) {
  return `https://www.losalamitos.com/Admin/pdfs/FreePrograms/${date.replace(/-/g, "")}.pdf`;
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
  if (host !== "www.losalamitos.com" && host !== "losalamitos.com") return false;
  return parsed.pathname === "/FreePrograms.aspx" || /^\/Admin\/pdfs\/FreePrograms\/\d{8}\.pdf$/i.test(parsed.pathname);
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

/** Dates linked from the free-program calendar. */
export function parseLosAlamitosIndex(html: string): string[] {
  const dates = new Set<string>();
  for (const match of html.matchAll(/FreePrograms\/(\d{4})(\d{2})(\d{2})\.pdf/gi)) {
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    if (DAY.test(date)) dates.add(date);
  }
  return [...dates].sort();
}

const COLOR: Record<string, string> = {
  ch: "chestnut",
  b: "bay",
  "dk b/ br": "dark bay or brown",
  "dkb/br": "dark bay or brown",
  br: "brown",
  gr: "gray",
  "gr/ro": "gray or roan",
  sor: "sorrel",
  blk: "black",
  ro: "roan",
};

const PEDIGREE = /^(Dk B\/\s*Br|Gr\/ro|Ch|Blk|Sor|Br|Gr|Ro|B)\.([A-Za-z]+)\.(\d{1,2})\s+(.+?)\s+-\s+(.+?)\s+by\s+(.+?),\s*([A-Z]{2})\.?$/i;

function linesOf(text: string) {
  return text.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/g, "").trim()).filter(Boolean);
}

function compact(line: string) {
  return line.replace(/\s+/g, " ").trim();
}

function money(value: string) {
  const n = Number(value.replace(/[$,]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function horseName(line: string) {
  return line.replace(/\d{1,3}$/, "").replace(/[ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßà]+$/g, "").trim();
}

function looksLikeSilks(line: string) {
  return /\b(cap|sleeves?|back|front|collar|diamonds?|emblem)\b/i.test(line);
}

function peopleBefore(lines: string[], horseAt: number) {
  const block: string[] = [];
  for (let i = horseAt - 1; i >= 0 && block.length < 6; i--) {
    if (/^\d{1,2}$/.test(lines[i]) || /^(red|white|blue|yellow|green|black|orange|pink|turquoise|purple|gray|grey)$/i.test(lines[i])) break;
    block.unshift(lines[i]);
  }
  const silksAt = block.findIndex((line) => looksLikeSilks(line));
  const people = silksAt >= 0 ? block.slice(0, silksAt) : block.slice(0, -1);
  if (!people.length) return { owner: null, trainer: null };
  const trainer = people[people.length - 1] ?? null;
  const owner = people.slice(0, -1).join(" ").trim() || people[0] || null;
  if (people.length === 1) {
    const parts = people[0].split(/\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) return { owner: compact(parts[0]), trainer: compact(parts[parts.length - 1]) };
    return { owner: compact(people[0]), trainer: null };
  }
  return { owner, trainer };
}

function afterHorse(lines: string[], start: number) {
  let medication: string | null = null;
  let weight: string | null = null;
  let claimingPrice: number | null = null;
  const names: string[] = [];
  let morningLine: string | null = null;
  for (let i = start; i < lines.length && i < start + 8; i++) {
    const line = lines[i];
    if (PEDIGREE.test(compact(line)) || /^\d{1,2}$/.test(compact(line)) && i > start + 1) break;
    const clean = compact(line);
    if (/^\(L\)$/i.test(clean) || /^L$/i.test(clean)) {
      medication = "L";
      continue;
    }
    if (/^\*?\d{2,3}$/.test(clean) && !weight) {
      weight = `${clean.replace(/\*/g, "")} lb`;
      continue;
    }
    if (/^\$[\d,]+$/.test(clean) && claimingPrice == null) {
      claimingPrice = money(clean);
      continue;
    }
    if (/^\d{1,3}\s*[-/]\s*\d{1,2}$/.test(clean)) {
      morningLine = clean.replace(/\s+/g, "");
      break;
    }
    if (/^(B-Denotes|Equibase|SELECTIONS|Scratches|Equipment)/i.test(clean)) break;
    names.push(clean);
  }
  return { medication, weight, claimingPrice, jockey: names.join(" ").trim() || null, morningLine };
}

/** Races and runners from extracted Los Alamitos free-program text. */
export function parseLosAlamitosProgram(text: string): ProgramRace[] {
  const lines = linesOf(text);
  const races: ProgramRace[] = [];
  let current: ProgramRace | null = null;
  const finish = () => {
    if (current?.runners.length) races.push(current);
    current = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const header = compact(lines[i]).match(/^(\d{1,2})(?:st|nd|rd|th)?$/i);
    const raceWord = [lines[i + 1], lines[i + 2]].map((line) => compact(line ?? ""));
    if (header && raceWord.some((line) => /^race$/i.test(line))) {
      finish();
      current = { number: Number(header[1]), conditions: null, distance: null, purse: null, startTime: null, runners: [] };
      continue;
    }
    if (!current) continue;
    const post = compact(lines[i]).match(/Approximate Post Time\s+(\d{1,2}:\d{2}\s*[AP]M)/i);
    if (post) current.startTime = post[1].replace(/\s+/g, " ");
    if (/PURSE/i.test(lines[i]) && !current.conditions) {
      current.conditions = compact([lines[i], lines[i + 1], lines[i + 2]].filter(Boolean).join(" "));
      const purse = current.conditions.match(/PURSE\s*\$?\s*([\d,]+)/i);
      current.purse = purse ? money(purse[1]) : null;
      const distance = current.conditions.match(/(\d+(?:\s+\d\/\d)?\s*(?:Yards|Furlongs?))/i);
      current.distance = distance ? distance[1].replace(/\s+/g, " ") : null;
    }
    const pedigree = compact(lines[i]).match(PEDIGREE);
    if (!pedigree || i === 0) continue;
    const name = horseName(compact(lines[i - 1] ?? ""));
    if (!name || /^\d+$/.test(name)) continue;
    const people = peopleBefore(lines, i - 1);
    const tail = afterHorse(lines, i + 1);
    const age = Number(pedigree[3]);
    current.runners.push({
      number: current.runners.length + 1,
      name,
      owner: people.owner,
      trainer: people.trainer,
      jockey: tail.jockey,
      color: COLOR[pedigree[1].toLowerCase().replace(/\s+/g, " ")] ?? pedigree[1],
      sex: normalizeRunnerSex(pedigree[2]),
      age: age >= 1 && age <= 30 ? age : null,
      sire: pedigree[4].trim(),
      dam: pedigree[5].trim(),
      damSire: pedigree[6].replace(/\s*\([A-Z]{2,3}\)\s*$/, "").trim(),
      stateBred: pedigree[7].toUpperCase(),
      medication: tail.medication,
      weight: tail.weight,
      claimingPrice: tail.claimingPrice,
      morningLine: tail.morningLine,
    });
  }
  finish();
  return races;
}

export async function fetchLosAlamitosIndex() {
  const body = await pull(INDEX);
  if (!body) return [];
  return parseLosAlamitosIndex(body.toString("utf8"));
}

/** One day's free program. Null when the PDF is missing, unreadable, or has no named runner. */
export async function fetchLosAlamitosProgram(date: string) {
  if (!DAY.test(date)) return null;
  const body = await pull(losAlamitosPdfUrl(date));
  if (!body) return null;
  try {
    const text = await extractPdfText(body, 200_000);
    const races = parseLosAlamitosProgram(text);
    return races.length ? races : null;
  } catch {
    return null;
  }
}
