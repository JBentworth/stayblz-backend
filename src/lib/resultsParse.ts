/**
 * Completed-race charts from Turf Archive, Horse Racing Nation, and Meadowlands.
 * Parsers only. Fetching and storage live in resultsArchive.ts.
 * Equibase is never requested.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;
const FOREIGN_NAME = /^(hong kong|australia|japan|france|great britain|united kingdom|england|ireland|new zealand|germany|south africa|dubai|united arab emirates|saudi arabia|argentina|chile|brazil|korea|south korea|singapore|macau|mexico)\b/i;
const FOREIGN_SLUG = /^(hong-kong|australia|japan|france|great-britain|united-kingdom|england|ireland|new-zealand|germany|south-africa|dubai|saudi|argentina|chile|brazil|korea|singapore|macau|mexico)(?:-|$)/;
const CANADA = new Set(["woodbine", "fort-erie", "hastings-park", "century-mile", "century-downs", "assiniboia-downs", "ajax-downs"]);

function aheadCountry(name: string, slug: string): "us" | "ca" | null {
  const label = name.trim();
  const key = slug.trim().toLowerCase();
  if (!SLUG.test(key)) return null;
  if (FOREIGN_SLUG.test(key) || (label && FOREIGN_NAME.test(label))) return null;
  return CANADA.has(key) ? "ca" : "us";
}

export interface PointOfCall {
  call: string;
  position: string | null;
  margin: string | null;
}

export interface ResultRunner {
  finish: number | null;
  name: string;
  post: number | null;
  program: string | null;
  margin: string | null;
  running: string[] | null;
  /** Call name, position, and any margin printed at that call. */
  pointsOfCall?: PointOfCall[] | null;
  odds: string | null;
  jockey: string | null;
  trainer: string | null;
  owner: string | null;
  weight: string | null;
  sire: string | null;
  time: string | null;
}

export interface WpsPayout {
  horse: string;
  program: string | null;
  win: string | null;
  place: string | null;
  show: string | null;
}

export interface ExoticPayout {
  betType: string;
  base: string | null;
  combo: string | null;
  payout: string | null;
  pool: string | null;
}

export interface ResultRace {
  date: string;
  trackSlug: string;
  trackCode: string | null;
  trackName: string;
  country: "us" | "ca";
  code: "gallops" | "harness" | "greyhounds";
  breed: string | null;
  raceNumber: number;
  distance: string | null;
  surface: string | null;
  trackCondition: string | null;
  raceClass: string | null;
  purse: string | null;
  offTime: string | null;
  fractionalSplits: string[];
  finalTime: string | null;
  starters: number | null;
  finishingOrder: ResultRunner[];
  wpsPayouts: WpsPayout[];
  exoticPayouts: ExoticPayout[];
  scratches: string[];
  tripNote: string | null;
  chartUrl: string | null;
  source: string;
}

export function decodeHtml(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|amp|quot|apos|#39|#x27|#x2F);/gi, (entity) => {
      switch (entity.toLowerCase()) {
        case "&nbsp;":
          return " ";
        case "&amp;":
          return "&";
        case "&quot;":
          return '"';
        case "&#x2f;":
          return "/";
        default:
          return "'";
      }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code < 65536 ? String.fromCharCode(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

export function moneyLabel(value: string | null | undefined) {
  if (!value) return null;
  const cleaned = value.replace(/,/g, "").replace(/[^\d.]/g, "");
  if (!cleaned || cleaned === ".") return null;
  const amount = Number(cleaned);
  if (!Number.isFinite(amount)) return null;
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function compactUsDistance(raw: string | null | undefined) {
  if (!raw) return null;
  let text = decodeHtml(raw).replace(/\s+/g, " ").trim();
  if (!text) return null;
  text = text.replace(/\s+[SDT](?:→[SDT])?\s*$/i, "").replace(/\s+(?:dirt|turf|synthetic)\s*$/i, "");
  text = text
    .replace(/\b(\d+)\s*1\/2\s*(?:f|furlongs?)\b/i, "$1 1/2f")
    .replace(/\bFURLONGS?\b/gi, "f")
    .replace(/\bMILES?\b/gi, "m")
    .replace(/\bYARDS?\b/gi, "y")
    .replace(/\b(\d+(?:\s+\d+\/\d+)?)\s*F\b/g, "$1f")
    .replace(/\b(\d+(?:\s+\d+\/\d+)?)\s*M\b/g, "$1m")
    .replace(/\b(\d+)\s*Y\b/g, "$1y")
    .replace(/\b1m\s*70y\b/i, "1m 70y")
    .replace(/\b1\s*m\s*70\s*y\b/i, "1m 70y");
  const yards = text.match(/^(\d+)\s*y$/i);
  if (yards) return `${yards[1]}y`;
  const furlongs = text.match(/^(\d+(?:\s+\d+\/\d+)?|\d+\/\d+)\s*f$/i);
  if (furlongs) return `${furlongs[1].replace(/\s+/g, " ")}f`;
  const miles = text.match(/^(\d+(?:\s+\d+\/\d+)?)\s*m(?:\s+(\d+)\s*y)?$/i);
  if (miles) return miles[2] ? `${miles[1]}m ${miles[2]}y` : `${miles[1]}m`;
  return text;
}

function slugify(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/quarter horse/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function raceNumber(value: string | null | undefined) {
  if (!value) return null;
  const n = Number(String(value).replace(/[^\d]/g, ""));
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

function finishNumber(value: string | null | undefined) {
  if (!value) return null;
  const n = Number(String(value).replace(/[^\d]/g, ""));
  return Number.isInteger(n) && n >= 1 && n <= 40 ? n : null;
}

function emptyRunner(name: string): ResultRunner {
  return {
    finish: null,
    name,
    post: null,
    program: null,
    margin: null,
    running: null,
    odds: null,
    jockey: null,
    trainer: null,
    owner: null,
    weight: null,
    sire: null,
    time: null,
  };
}

function breedOf(trackName: string, slug: string, code: ResultRace["code"]) {
  if (code === "harness") return "standardbred";
  if (/quarter/i.test(trackName) || slug === "los-alamitos") return "quarter horse";
  return "thoroughbred";
}

function surfaceOf(text: string) {
  if (/synth|all[- ]weather|tapeta/i.test(text)) return "synthetic";
  if (/\bturf\b/i.test(text)) return "turf";
  if (/\bdirt\b/i.test(text)) return "dirt";
  if (/\bS\b/.test(text) && /synth/i.test(text)) return "synthetic";
  return null;
}

/** Turf Archive daily results page: every track and every chart on that day. */
export function parseTurfArchiveDay(html: string, date: string): ResultRace[] {
  if (!DAY.test(date) || /Horse Racing Entries/i.test(html.slice(0, 1500))) return [];
  const races: ResultRace[] = [];
  const cards = [...html.matchAll(/<section\b[^>]*class="[^"]*\btrk-card\b[^"]*"[^>]*id="([a-z0-9-]{2,80})"[^>]*>([\s\S]*?)(?=<section\b[^>]*class="[^"]*\btrk-card\b|$)/gi)];
  for (const card of cards) {
    const slug = card[1].toLowerCase();
    const body = card[2] ?? "";
    const title = decodeHtml(body.match(/class="trk-title">([\s\S]*?)<\/span>\s*<\/span>/i)?.[1] ?? body.match(/class="trk-title">([\s\S]*?)<span class="trk-code"/i)?.[1] ?? "");
    const codeLabel = decodeHtml(body.match(/class="trk-code">\(([^)]+)\)/i)?.[1] ?? "") || null;
    const name = title.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const country = aheadCountry(name, slug);
    if (!country || !name || !SLUG.test(slug)) continue;
    const breedHint = /quarter/i.test(name) ? "quarter horse" : null;
    const starts = [...body.matchAll(/<details\b[^>]*class="[^"]*\brc-acc\b[^"]*"/gi)].map((item) => item.index ?? 0);
    for (let i = 0; i < starts.length; i++) {
      const block = body.slice(starts[i], starts[i + 1] ?? body.length);
      const parsed = parseTurfArchiveRace(block, { date, slug, name, codeLabel, country, breedHint });
      if (parsed) races.push(parsed);
    }
  }
  return races;
}

/** One track's results page, used when the daily index does not include that track. */
export function parseTurfArchiveTrack(html: string, date: string, slug: string, trackName?: string): ResultRace[] {
  if (!DAY.test(date) || !SLUG.test(slug)) return [];
  if (!/rc-tote|rc-calls-t|rc-meta-bar/i.test(html)) return [];
  const heading = decodeHtml(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "").replace(/\s+results.*$/i, "").trim();
  const name = (trackName || heading || slug).trim();
  const country = aheadCountry(name, slug);
  if (!country || !name) return [];
  const codeLabel = decodeHtml(html.match(/class="trk-code">\(([^)]+)\)/i)?.[1] ?? "") || null;
  const breedHint = /quarter/i.test(name) ? "quarter horse" : null;
  const marks = [...html.matchAll(/\bid="race-(\d+)"/gi)];
  const races: ResultRace[] = [];
  for (let i = 0; i < marks.length; i++) {
    const block = html.slice(marks[i].index ?? 0, marks[i + 1]?.index ?? html.length);
    const parsed = parseTurfArchiveRace(block, { date, slug, name, codeLabel, country, breedHint });
    if (parsed) races.push(parsed);
  }
  return races;
}

function parseTurfArchiveRace(
  block: string,
  track: { date: string; slug: string; name: string; codeLabel: string | null; country: "us" | "ca"; breedHint: string | null },
): ResultRace | null {
  const number = raceNumber(block.match(/class="rc-num">R?(\d+)/i)?.[1]);
  if (!number) return null;
  const desc = block.match(/class="rc-desc">([\s\S]*?)<\/span>/i)?.[1] ?? "";
  const descText = decodeHtml(desc);
  const distance = compactUsDistance((descText.split("·")[0] ?? descText).replace(/\s+[SDT](?:→[SDT])?\s*$/i, ""));
  const surfaceTitle = desc.match(/title="([^"]+)"/i)?.[1] ?? "";
  const surface = surfaceOf(surfaceTitle) ?? surfaceOf(block.match(/surf-([a-z]+)/i)?.[1] ?? "") ?? surfaceOf(descText);
  const template = block.match(/<template\b[^>]*class="[^"]*\brc-tpl\b[^"]*"[^>]*>([\s\S]*?)<\/template>/i)?.[1] ?? block;
  const meta = decodeHtml(template.match(/class="rc-meta-bar">([\s\S]*?)<\/div>/i)?.[1] ?? "");
  const metaParts = meta.split("·").map((part) => part.trim()).filter(Boolean);
  const raceClass = metaParts[0] || decodeHtml(descText.split("·")[1] ?? "") || null;
  const starters = Number(meta.match(/(\d+)\s+starters/i)?.[1] ?? "") || null;
  const condition = metaParts.find((part) => /^(fast|good|sloppy|muddy|firm|yielding|soft|heavy|wet fast|frozen)$/i.test(part)) ?? null;
  const purse = moneyFromMeta(metaParts[metaParts.length - 1] ?? "") ?? moneyFromMeta(descText);
  const fracHtml = template.match(/class="rc-fracs">([\s\S]*?)<\/div>/i)?.[1] ?? "";
  const finalTime = decodeHtml(fracHtml.match(/class="rc-final">([\s\S]*?)<\/strong>/i)?.[1] ?? "") || null;
  const splits = decodeHtml(fracHtml.replace(/<strong[\s\S]*?<\/strong>/i, ""))
    .replace(/^Fractions\s*/i, "")
    .split(/\s*[–-]\s*/)
    .map((part) => part.trim())
    .filter((part) => /^:?\d/.test(part) || /^\d/.test(part));
  const tote = parseTurfTote(template);
  const calls = parseTurfCalls(template);
  const finishingOrder = mergeOrder(calls, tote.runners);
  const scratches = decodeHtml(template.match(/<strong>Scratched:<\/strong>([\s\S]*?)<\/p>/i)?.[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const tripNote = decodeHtml(template.match(/class="rc-calls-note">([\s\S]*?)<\/p>/i)?.[1] ?? "") || null;
  const chartPath = template.match(/href="(\/charts\/pdf\/[^"]+)"/i)?.[1] ?? null;
  const offTime = decodeHtml(block.match(/class="rc-time">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null;
  if (!finishingOrder.length && !tote.wps.length) return null;
  return {
    date: track.date,
    trackSlug: track.slug,
    trackCode: track.codeLabel,
    trackName: track.name,
    country: track.country,
    code: "gallops",
    breed: track.breedHint ?? breedOf(track.name, track.slug, "gallops"),
    raceNumber: number,
    distance,
    surface,
    trackCondition: condition,
    raceClass,
    purse,
    offTime,
    fractionalSplits: splits,
    finalTime,
    starters: starters ?? (finishingOrder.length || null),
    finishingOrder,
    wpsPayouts: tote.wps,
    exoticPayouts: parseTurfExotics(template),
    scratches,
    tripNote,
    chartUrl: chartPath ? `https://turfarchive.com${chartPath}` : `https://turfarchive.com/tracks/${track.slug}/${track.date}/#race-${number}`,
    source: "turfarchive",
  };
}

function moneyFromMeta(text: string) {
  const match = text.replace(/,/g, "").match(/\$?\s*(\d+(?:\.\d+)?)\s*K\b/i) ?? text.replace(/,/g, "").match(/\$(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const dollars = /K\b/i.test(match[0]) ? amount * 1000 : amount;
  return `$${Math.round(dollars).toLocaleString("en-US")}`;
}

function parseTurfTote(html: string) {
  const runners: ResultRunner[] = [];
  const wps: WpsPayout[] = [];
  const table = html.match(/<table\b[^>]*class="[^"]*\brc-tote\b[^"]*"[\s\S]*?<\/table>/i)?.[0] ?? "";
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    if (/<th\b/i.test(row) && /col-fin/i.test(row) && !/h-name/i.test(row)) continue;
    const name = decodeHtml(row.match(/class="h-name">([\s\S]*?)(?:<span\b[^>]*class="[^"]*\brc-margin\b|<\/div>)/i)?.[1] ?? "");
    if (!name) continue;
    const runner = emptyRunner(name);
    runner.finish = finishNumber(decodeHtml(row.match(/class="col-fin pos">([\s\S]*?)<\/td>/i)?.[1] ?? ""));
    runner.program = decodeHtml(row.match(/class="sc sc-[^"]*">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null;
    runner.post = runner.program && /^\d+$/.test(runner.program) ? Number(runner.program) : null;
    runner.margin = decodeHtml(row.match(/class="rc-margin[^"]*">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null;
    const sub = decodeHtml(row.match(/class="h-sub">([\s\S]*?)<\/div>/i)?.[1] ?? "");
    const weight = sub.match(/^(\d+\s*lb)\b/i)?.[1] ?? null;
    runner.weight = weight;
    runner.owner = sub.replace(/^\d+\s*lb\s*·\s*/i, "").trim() || null;
    runner.sire = decodeHtml(row.match(/class="h-sire">(?:by\s+)?([\s\S]*?)<\/div>/i)?.[1] ?? "") || null;
    runner.jockey = decodeHtml(row.match(/class="jt-j"[\s\S]*?class="p-full">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null;
    runner.trainer = decodeHtml(row.match(/class="jt-t"[\s\S]*?class="p-full">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null;
    const win = moneyLabel(decodeHtml(row.match(/class="col-pay pay-w">([\s\S]*?)<\/td>/i)?.[1] ?? ""));
    const place = moneyLabel(decodeHtml(row.match(/class="col-pay pay-p">([\s\S]*?)<\/td>/i)?.[1] ?? ""));
    const show = moneyLabel(decodeHtml(row.match(/class="col-pay pay-s">([\s\S]*?)<\/td>/i)?.[1] ?? ""));
    wps.push({ horse: name, program: runner.program, win, place, show });
    runners.push(runner);
  }
  return { runners, wps };
}

function parseTurfCalls(html: string) {
  const table = html.match(/<table\b[^>]*class="[^"]*\brc-calls-t\b[^"]*"[\s\S]*?<\/table>/i)?.[0] ?? "";
  const runners: ResultRunner[] = [];
  let labels: string[] = [];
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)].map((item) => decodeHtml(item[1]));
    if (cells.length < 3) continue;
    if (/^fin$/i.test(cells[0] ?? "")) {
      labels = cells.slice(2, -2);
      continue;
    }
    const name = cells[1] ?? "";
    if (!name) continue;
    const runner = emptyRunner(name);
    const points = cells.slice(2, -2);
    runner.finish = finishNumber(cells[0]);
    runner.running = points.map((cell) => callPoint(cell).position).filter((cell): cell is string => !!cell);
    runner.pointsOfCall = points.map((cell, index) => {
      const point = callPoint(cell);
      return { call: labels[index] || `Call ${index + 1}`, position: point.position, margin: point.margin };
    });
    runner.margin = cleanMargin(cells[cells.length - 2] || null);
    runner.odds = cells[cells.length - 1]?.replace(/\*/g, "") || null;
    runners.push(runner);
  }
  return runners;
}

function mergeOrder(calls: ResultRunner[], tote: ResultRunner[]) {
  if (!calls.length) return tote;
  return calls.map((call) => {
    const match = tote.find((row) => row.finish === call.finish) ?? tote.find((row) => foldName(row.name) === foldName(call.name));
    if (!match) return call;
    return {
      ...call,
      name: match.name || call.name,
      post: match.post,
      program: match.program,
      margin: match.margin ?? call.margin,
      jockey: match.jockey,
      trainer: match.trainer,
      owner: match.owner,
      weight: match.weight,
      sire: match.sire,
      odds: call.odds ?? match.odds,
    };
  });
}

function parseTurfExotics(html: string): ExoticPayout[] {
  const out: ExoticPayout[] = [];
  for (const tile of html.match(/<div class="ex-tile">[\s\S]*?<div class="ex-nums">[\s\S]*?<\/div>\s*<\/div>/gi) ?? []) {
    const name = decodeHtml(tile.match(/class="ex-name">([\s\S]*?)(?:<span class="ex-base"|<\/span>)/i)?.[1] ?? "");
    if (!name) continue;
    out.push({
      betType: name.replace(/\s+/g, " ").trim(),
      base: decodeHtml(tile.match(/class="ex-base">([\s\S]*?)<\/span>/i)?.[1] ?? "") || null,
      combo: decodeHtml(tile.match(/class="ex-nums">([\s\S]*?)<\/div>/i)?.[1] ?? "") || null,
      payout: moneyLabel(decodeHtml(tile.match(/class="ex-amt">([\s\S]*?)<\/span>/i)?.[1] ?? "")),
      pool: null,
    });
  }
  return out;
}

function foldName(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

const TRACK_CONDITIONS = /^(fast|good|sloppy|muddy|firm|yielding|soft|heavy|wet fast|frozen|off turf|good to firm|good to soft|sealed)$/i;

function titleCondition(value: string) {
  const text = value.replace(/\s+/g, " ").trim().toLowerCase();
  if (!text || !TRACK_CONDITIONS.test(text)) return null;
  return text.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** A condition word published in the race line, or a "Track condition" label. Speed-figure words are left out. */
export function trackConditionFrom(parts: string[], slice = "") {
  const labeled = decodeHtml(slice.match(/track\s*condition[^<:]{0,20}[:\s]+([^<\n,]{2,24})/i)?.[1] ?? "");
  const fromLabel = titleCondition(labeled);
  if (fromLabel) return fromLabel;
  for (const part of parts) {
    const found = titleCondition(part);
    if (found) return found;
  }
  return null;
}

/** Collapse spacing and drop a trailing "lengths". A blank dash stays empty. */
export function cleanMargin(value: string | null | undefined) {
  if (!value) return null;
  let text = decodeHtml(value).replace(/\s+/g, " ").trim();
  text = text.replace(/\s*(?:lengths?|lgs?)\.?\s*$/i, "").trim();
  if (!text || text === "-" || text === "—" || text === "–") return null;
  return text;
}

/** A published weight. A parenthetical speed figure such as (118*) is not a weight. */
export function cleanWeight(value: string | null | undefined) {
  if (!value) return null;
  const withoutFigures = value.replace(/\(\d{2,3}\*?\)/g, " ");
  const match = withoutFigures.match(/\b(1\d{2}|[89]\d)\s*(lb|lbs)\b/i) ?? withoutFigures.match(/\b(1[0-3]\d)\b(?!\s*\*)/);
  if (!match) return null;
  const pounds = Number(match[1]);
  if (!Number.isInteger(pounds) || pounds < 100 || pounds > 140) return null;
  return `${pounds} lb`;
}

function callPoint(cell: string): { position: string | null; margin: string | null } {
  const text = cell.replace(/\s+/g, " ").trim();
  if (!text || text === "-" || text === "—") return { position: null, margin: null };
  const mixed = text.match(/^(\d{1,2})(?:\s*[-–]\s*|\s+)(\d+\s*\/\s*\d+|nk|hd|ns|nose|neck|½|¼|¾|\d+(?:\.\d+)?)$/i);
  if (mixed) return { position: mixed[1], margin: cleanMargin(mixed[2]) };
  return { position: text, margin: null };
}

/** Same exotic pool under either source's label. "Super" and "Superfecta" are one pool. */
export function exoticKey(betType: string) {
  const text = betType.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const pick = text.match(/^pick\s*(\d+)\b/);
  if (pick) return `pick ${pick[1]}`;
  if (text.startsWith("super")) return "superfecta";
  if (text.startsWith("tri")) return "trifecta";
  if (text.startsWith("exacta") || text === "exa") return "exacta";
  if (text.startsWith("quin")) return "quinella";
  if (text.includes("consolation") && text.includes("double")) return "consolation double";
  if (text.startsWith("daily double") || text === "double" || text.startsWith("double")) return "double";
  return text;
}

function mergeFinishers(primary: ResultRunner[], extra: ResultRunner[]) {
  const base = primary.length >= extra.length ? primary : extra;
  const other = base === primary ? extra : primary;
  return base.map((runner) => {
    const match =
      other.find((row) => row.finish != null && row.finish === runner.finish) ??
      other.find((row) => foldName(row.name) === foldName(runner.name)) ??
      (runner.program ? other.find((row) => row.program === runner.program) : undefined);
    if (!match) return runner;
    return {
      ...runner,
      name: runner.name || match.name,
      post: runner.post ?? match.post,
      program: runner.program ?? match.program,
      margin: runner.margin ?? match.margin,
      running: runner.running?.length ? runner.running : match.running ?? null,
      pointsOfCall: runner.pointsOfCall?.length ? runner.pointsOfCall : match.pointsOfCall ?? null,
      odds: runner.odds ?? match.odds,
      jockey: runner.jockey ?? match.jockey,
      trainer: runner.trainer ?? match.trainer,
      owner: runner.owner ?? match.owner,
      weight: runner.weight ?? match.weight,
      sire: runner.sire ?? match.sire,
      time: runner.time ?? match.time,
    };
  });
}

function mergeWps(primary: WpsPayout[], extra: WpsPayout[]) {
  if (!primary.length) return extra;
  if (!extra.length) return primary;
  return primary.map((row) => {
    const match = extra.find((item) => foldName(item.horse) === foldName(row.horse)) ?? (row.program ? extra.find((item) => item.program === row.program) : undefined);
    if (!match) return row;
    return {
      ...row,
      program: row.program ?? match.program,
      win: row.win ?? match.win,
      place: row.place ?? match.place,
      show: row.show ?? match.show,
    };
  });
}

function mergeExotics(primary: ExoticPayout[], extra: ExoticPayout[]) {
  const seen = new Set(primary.map((row) => exoticKey(row.betType)));
  const added = extra.filter((row) => row.betType && !seen.has(exoticKey(row.betType)));
  return [...primary, ...added];
}

/** Keep the primary chart and fill connections, running lines, and exotic pools the other source published. */
export function mergeCharts(primary: ResultRace, extra: ResultRace): ResultRace {
  return {
    ...primary,
    trackCode: primary.trackCode ?? extra.trackCode,
    breed: primary.breed ?? extra.breed,
    distance: primary.distance ?? extra.distance,
    surface: primary.surface ?? extra.surface,
    trackCondition: primary.trackCondition ?? extra.trackCondition,
    raceClass: primary.raceClass ?? extra.raceClass,
    purse: primary.purse ?? extra.purse,
    offTime: primary.offTime ?? extra.offTime,
    fractionalSplits: primary.fractionalSplits.length ? primary.fractionalSplits : extra.fractionalSplits,
    finalTime: primary.finalTime ?? extra.finalTime,
    starters: primary.starters ?? extra.starters,
    finishingOrder: mergeFinishers(primary.finishingOrder, extra.finishingOrder),
    wpsPayouts: mergeWps(primary.wpsPayouts, extra.wpsPayouts),
    exoticPayouts: mergeExotics(primary.exoticPayouts, extra.exoticPayouts),
    scratches: [...new Set([...primary.scratches, ...extra.scratches])],
    tripNote: primary.tripNote ?? extra.tripNote,
    chartUrl: primary.chartUrl ?? extra.chartUrl,
  };
}

/** Horse Racing Nation track results page. Exotic prices are the published $2 payouts. */
export function parseHrnResults(html: string, date: string, slug: string, trackName?: string): ResultRace[] {
  if (!DAY.test(date) || !SLUG.test(slug)) return [];
  const name = trackName || decodeHtml(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "").replace(/\s+Entries\s*&\s*Results.*$/i, "").trim() || slug;
  const country = aheadCountry(name, slug);
  if (!country) return [];
  const marks = [...html.matchAll(/<a\b[^>]*\bid="race-(\d+)"[^>]*>/gi)];
  const races: ResultRace[] = [];
  for (let i = 0; i < marks.length; i++) {
    const number = Number(marks[i][1]);
    if (!Number.isInteger(number) || number < 1 || number > 20) continue;
    const slice = html.slice(marks[i].index ?? 0, marks[i + 1]?.index ?? html.length);
    if (!/table-payouts|race-with-results/i.test(slice)) continue;
    const condition = decodeHtml(slice.match(/class="[^"]*\brace-distance\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    const parts = condition.split(",").map((part) => part.trim()).filter(Boolean);
    const distance = compactUsDistance(parts[0] ?? "");
    const surface = surfaceOf(parts[1] ?? condition);
    const trackCondition = trackConditionFrom(parts, slice);
    const raceClass = parts.filter((part) => part !== parts[0] && !surfaceOf(part) && !titleCondition(part)).join(", ") || null;
    const purse = moneyFromMeta(decodeHtml(slice.match(/class="[^"]*\brace-purse\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? ""));
    const offTime = decodeHtml(slice.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i)?.[1] ?? "") || null;
    const entries = parseHrnEntries(slice);
    const wps = parseHrnWps(slice);
    const also = decodeHtml(slice.match(/class="[^"]*\brace-also-rans\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "")
      .replace(/^Also rans:\s*/i, "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const finishingOrder: ResultRunner[] = wps.map((row, index) => {
      const entry = entries.find((item) => foldName(item.name) === foldName(row.horse));
      const runner = emptyRunner(row.horse);
      runner.finish = index + 1;
      runner.program = row.program ?? entry?.program ?? null;
      runner.post = entry?.post ?? null;
      runner.jockey = entry?.jockey ?? null;
      runner.trainer = entry?.trainer ?? null;
      runner.owner = entry?.owner ?? null;
      runner.sire = entry?.sire ?? null;
      runner.margin = entry?.margin ?? null;
      runner.weight = entry?.weight ?? null;
      runner.odds = entry?.odds ?? null;
      return runner;
    });
    for (const nameAlso of also) {
      if (finishingOrder.some((row) => foldName(row.name) === foldName(nameAlso))) continue;
      const entry = entries.find((item) => foldName(item.name) === foldName(nameAlso));
      const runner = emptyRunner(nameAlso);
      runner.finish = finishingOrder.length + 1;
      runner.program = entry?.program ?? null;
      runner.post = entry?.post ?? null;
      runner.jockey = entry?.jockey ?? null;
      runner.trainer = entry?.trainer ?? null;
      runner.owner = entry?.owner ?? null;
      runner.sire = entry?.sire ?? null;
      runner.margin = entry?.margin ?? null;
      runner.weight = entry?.weight ?? null;
      finishingOrder.push(runner);
    }
    const scratches = entries.filter((item) => item.scratched).map((item) => item.name);
    const fracText = decodeHtml(slice.match(/class="[^"]*\brace-fractions\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    const times = fracText.replace(/^Fractions and final time:\s*/i, "").split(",").map((part) => part.trim()).filter(Boolean);
    const owner = decodeHtml(slice.match(/Winning Owner:\s*([^<\n]+)/i)?.[1] ?? "") || null;
    if (owner && finishingOrder[0]) finishingOrder[0].owner = owner;
    const tripNote = decodeHtml(slice.match(/class="[^"]*\brace-footnotes\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "") || null;
    if (!finishingOrder.length) continue;
    races.push({
      date,
      trackSlug: slug,
      trackCode: null,
      trackName: name,
      country,
      code: "gallops",
      breed: breedOf(name, slug, "gallops"),
      raceNumber: number,
      distance,
      surface,
      trackCondition,
      raceClass,
      purse,
      offTime,
      fractionalSplits: times.slice(0, -1),
      finalTime: times[times.length - 1] ?? null,
      starters: finishingOrder.length,
      finishingOrder,
      wpsPayouts: wps,
      exoticPayouts: parseHrnExotics(slice),
      scratches,
      tripNote,
      chartUrl: `https://entries.horseracingnation.com/entries-results/${slug}/${date}#race-${number}`,
      source: "hrn",
    });
  }
  return races;
}

function cellText(row: string, label: string) {
  return decodeHtml(row.match(new RegExp(`data-label="[^"]*${label}[^"]*"[^>]*>([\\s\\S]*?)<\\/td>`, "i"))?.[1] ?? "");
}

function parseHrnEntries(slice: string) {
  const rows: Array<{ name: string; program: string | null; post: number | null; jockey: string | null; trainer: string | null; owner: string | null; sire: string | null; odds: string | null; margin: string | null; weight: string | null; scratched: boolean }> = [];
  const table = slice.match(/<table\b[^>]*class="[^"]*\btable-entries\b[^"]*"[\s\S]*?<\/table>/i)?.[0] ?? "";
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const name = decodeHtml(row.match(/class="horse-link"[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? row.match(/<h4\b[^>]*>([\s\S]*?)<\/h4>/i)?.[1] ?? "");
    if (!name) continue;
    const people = [...(row.match(/data-label="[^"]*Trainer[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((item) => decodeHtml(item[1])).filter(Boolean);
    const program = row.match(/data-label="Program Number:\s*([^"]+)"/i)?.[1]?.trim() ?? null;
    const postRaw = cellText(row, "Post Position");
    const scratch = cellText(row, "Scratch");
    const labeled = [...row.matchAll(/data-label="([^"]*)"[^>]*>([\s\S]*?)<\/td>/gi)];
    const oddsCell = labeled.find((cell) => /odds/i.test(cell[1] ?? "") && !/morning/i.test(cell[1] ?? ""));
    const oddsText = oddsCell ? decodeHtml(oddsCell[2]) : "";
    const odds = oddsText.match(/\d{1,3}(?:\.\d+)?\s*\/\s*\d{1,2}|\b\d{1,3}\.\d{1,2}\b/)?.[0]?.replace(/\s+/g, "") ?? null;
    rows.push({
      name,
      program,
      post: /^\d+$/.test(postRaw) ? Number(postRaw) : null,
      trainer: people[0] ?? null,
      jockey: people[1] ?? null,
      owner: cellText(row, "Owner") || null,
      sire: decodeHtml(row.match(/data-label="[^"]*Horse[^"]*"[^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "") || null,
      odds,
      margin: cleanMargin(cellText(row, "Margin")),
      weight: cleanWeight(cellText(row, "Weight") || cellText(row, "Wgt")),
      scratched: /\bscr\b|scratch/i.test(scratch),
    });
  }
  return rows;
}

function parseHrnWps(slice: string): WpsPayout[] {
  const table = slice.match(/<table\b[^>]*class="[^"]*\btable-payouts\b[^"]*"[\s\S]*?<\/table>/i)?.[0] ?? "";
  const rows: WpsPayout[] = [];
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((item) => item[1]);
    if (cells.length < 4) continue;
    const horse = decodeHtml(cells[0]).replace(/\s*\(\d+\*?\)\s*$/, "").trim();
    if (!horse || /^runner/i.test(horse)) continue;
    const program = cells[1].match(/alt="([^"]+)"/i)?.[1] ?? null;
    rows.push({
      horse,
      program,
      win: moneyLabel(decodeHtml(cells[2])),
      place: moneyLabel(decodeHtml(cells[3])),
      show: moneyLabel(decodeHtml(cells[4] ?? "")),
    });
  }
  return rows;
}

function parseHrnExotics(slice: string): ExoticPayout[] {
  const table = slice.match(/<table\b[^>]*class="[^"]*\btable-exotic-payouts\b[^"]*"[\s\S]*?<\/table>/i)?.[0] ?? "";
  const rows: ExoticPayout[] = [];
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((item) => decodeHtml(item[1]));
    if (cells.length < 3 || /^pool$/i.test(cells[0] ?? "")) continue;
    rows.push({
      betType: cells[0],
      base: "$2",
      combo: cells[1] || null,
      payout: moneyLabel(cells[2]),
      pool: moneyLabel(cells[3] ?? "") ? decodeHtml(cells[3]).replace(/\s+/g, "") : cells[3] || null,
    });
  }
  return rows;
}

export function parseHrnDayTracks(html: string, date: string) {
  const tracks: Array<{ slug: string; name: string; country: "us" | "ca" }> = [];
  const seen = new Set<string>();
  for (const row of html.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const href = row.match(new RegExp(`href="/entries-results/([a-z0-9-]{2,80})/${date}"`, "i"));
    if (!href) continue;
    const slug = href[1].toLowerCase();
    if (seen.has(slug)) continue;
    const name = decodeHtml(row.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "");
    const country = aheadCountry(name, slug);
    if (!country || !name) continue;
    seen.add(slug);
    tracks.push({ slug, name, country });
  }
  return tracks;
}

const MONTHS: Record<string, string> = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function meadowlandsDate(label: string) {
  const match = label.match(/([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/);
  if (!match) return null;
  const month = MONTHS[match[1].toLowerCase()];
  if (!month) return null;
  return `${match[3]}-${month}-${match[2].padStart(2, "0")}`;
}

/** Meadowlands results page. One page can hold several recent race days. */
export function parseMeadowlandsResults(html: string, onlyDate?: string): ResultRace[] {
  const races: ResultRace[] = [];
  const headers = [...html.matchAll(/Main Race Results For ([^<]+)/gi)];
  for (let i = 0; i < headers.length; i++) {
    const date = meadowlandsDate(headers[i][1] ?? "");
    if (!date || (onlyDate && date !== onlyDate)) continue;
    const slice = html.slice(headers[i].index ?? 0, headers[i + 1]?.index ?? html.length);
    const marks = [...slice.matchAll(/<span>(\d+)<\/span>\s*<strong>[^<]*Race<\/strong>/gi)];
    for (let r = 0; r < marks.length; r++) {
      const number = Number(marks[r][1]);
      if (!Number.isInteger(number) || number < 1 || number > 20) continue;
      const block = slice.slice(marks[r].index ?? 0, marks[r + 1]?.index ?? slice.length);
      const parsed = parseMeadowlandsRace(block, date, number);
      if (parsed) races.push(parsed);
    }
  }
  return races;
}

function parseMeadowlandsRace(block: string, date: string, number: number): ResultRace | null {
  const purseRaw = decodeHtml(block.match(/<strong>Purse<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>/i)?.[1] ?? "");
  const offTime = decodeHtml(block.match(/<strong>Off Time<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null;
  const gait = decodeHtml(block.match(/<strong>(Trot|Pace)<\/strong>/i)?.[1] ?? "") || null;
  const distance = compactUsDistance(decodeHtml(block.match(/<strong>Distance<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>/i)?.[1] ?? "")) ?? "1m";
  const condition = decodeHtml(block.match(/<strong>Track<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null;
  const raceClass = decodeHtml(block.match(/<div class="w-75[\s\S]*?<p>([\s\S]*?)<\/p>/i)?.[1] ?? "") || gait;
  const field = parseMeadowlandsField(block);
  if (!field.length) return null;
  const wps = parseMeadowlandsWps(block);
  const times = decodeHtml(block.match(/Time-([^<]+)/i)?.[1] ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const owner = decodeHtml(block.match(/<strong>Winning Owner<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>/i)?.[1] ?? "") || null;
  if (owner && field[0]) field[0].owner = owner.replace(/\s+-\s+[A-Z]{2}$/, "");
  return {
    date,
    trackSlug: "meadowlands",
    trackCode: "MED",
    trackName: "Meadowlands",
    country: "us",
    code: "harness",
    breed: "standardbred",
    raceNumber: number,
    distance,
    surface: null,
    trackCondition: condition,
    raceClass,
    purse: moneyFromMeta(purseRaw) ?? (purseRaw ? `$${purseRaw}` : null),
    offTime,
    fractionalSplits: times.slice(0, -1),
    finalTime: times[times.length - 1] ?? field[0]?.time ?? null,
    starters: field.length,
    finishingOrder: field,
    wpsPayouts: wps,
    exoticPayouts: parseMeadowlandsExotics(block),
    scratches: [],
    tripNote: null,
    chartUrl: "https://playmeadowlands.com/race-day-information/results/",
    source: "meadowlands",
  };
}

function parseMeadowlandsField(block: string): ResultRunner[] {
  const table = block.match(/<table\b[^>]*id="myTable\d+"[\s\S]*?<\/table>/i)?.[0] ?? block.match(/<th[^>]*>H<\/th>[\s\S]*?<\/table>/i)?.[0] ?? "";
  const runners: ResultRunner[] = [];
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((item) => decodeHtml(item[1]));
    if (cells.length < 12) continue;
    const name = cells[2];
    if (!name || /^horse$/i.test(name)) continue;
    const runner = emptyRunner(name);
    const fin = cells[7] ?? "";
    runner.finish = finishNumber(fin.split("-")[0] ?? fin);
    runner.margin = fin.includes("-") ? fin.slice(fin.indexOf("-") + 1) : null;
    runner.program = cells[0] || null;
    runner.post = /^\d+$/.test(cells[1] ?? "") ? Number(cells[1]) : null;
    runner.running = [cells[3], cells[4], cells[5], cells[6]].filter(Boolean);
    runner.time = cells[8] || null;
    runner.odds = (cells[9] ?? "").replace(/\*/g, "") || null;
    runner.jockey = cells[11] || null;
    runner.trainer = cells[12] || null;
    runners.push(runner);
  }
  runners.sort((a, b) => (a.finish ?? 99) - (b.finish ?? 99));
  return runners;
}

function parseMeadowlandsWps(block: string): WpsPayout[] {
  const table = [...block.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((item) => item[0]).find((item) => />Win</i.test(item) && />Place</i.test(item));
  if (!table) return [];
  const rows: WpsPayout[] = [];
  for (const row of table.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((item) => decodeHtml(item[1]));
    if (cells.length < 5) continue;
    rows.push({
      horse: cells[1],
      program: cells[0] || null,
      win: moneyLabel(cells[3]),
      place: moneyLabel(cells[4]),
      show: moneyLabel(cells[5] ?? ""),
    });
  }
  return rows;
}

function parseMeadowlandsExotics(block: string): ExoticPayout[] {
  const rows: ExoticPayout[] = [];
  for (const row of block.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const label = decodeHtml(row.match(/<strong>([^<]+)<\/strong>/i)?.[1] ?? "");
    if (!label || /winning owner|wps pool|total race pool|live|purse|weather|off time|distance|track/i.test(label)) continue;
    if (!/exacta|trifecta|superfecta|double|pick|quinella/i.test(label)) continue;
    const text = decodeHtml(row);
    const pool = text.match(/Pool\s*\$?([\d,.]+)/i)?.[1] ?? null;
    const combo = text.match(/\)\s*([0-9/]+)/)?.[1] ?? text.match(/\b(\d+(?:\/\d+)+)\b/)?.[1] ?? null;
    const payout = moneyLabel(text.match(/\$[\d,.]+(?!.*\$)/)?.[0] ?? text.match(/\$[\d,.]+/g)?.at(-1) ?? "");
    rows.push({
      betType: label.replace(/\s+/g, " "),
      base: "$2",
      combo,
      payout,
      pool: pool ? `$${pool}` : null,
    });
  }
  return rows;
}

export function searchBlob(race: ResultRace) {
  const names = race.finishingOrder.flatMap((row) => [row.name, row.jockey, row.trainer, row.owner]).filter(Boolean);
  return [race.trackName, race.trackSlug, race.raceClass, ...names, ...race.scratches].join(" ").toLowerCase();
}

export function winnerStrip(race: ResultRace) {
  const winner = race.finishingOrder.find((row) => row.finish === 1) ?? race.finishingOrder[0];
  const pay = race.wpsPayouts.find((row) => row.horse === winner?.name)?.win ?? race.wpsPayouts[0]?.win ?? null;
  if (!winner?.name) return null;
  return {
    race: race.raceNumber,
    horse: winner.name,
    payout: pay,
    label: `R${race.raceNumber} ${winner.name}${pay ? ` ${pay}` : ""}`,
  };
}

export function trackSlugFromName(name: string) {
  return slugify(name);
}
