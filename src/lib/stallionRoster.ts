/**
 * Monthly multi-farm stallion rosters. Race stallions only (Quarter Horse and Thoroughbred).
 * A claimed listing is never overwritten. A horse missing from a roster is marked not currently listed, not deleted.
 */

export const RACE_BREEDS = ["quarter_horse", "thoroughbred"] as const;
export type RaceBreed = (typeof RACE_BREEDS)[number];
export const ADAPTERS = ["html", "sitemap", "json", "manual"] as const;
export type RosterAdapter = (typeof ADAPTERS)[number];

const BLOCKED = [/facebook\.com/i, /instagram\.com/i, /equibase\.com/i, /aqha\.com/i, /bloodhorse\.com/i];

export const ROSTER_AGENT = "StayblzStallionBot/1.0 (+https://stayblz-app.com; stallion roster)";

export function rosterKey(name: string, sire: string, year: string) {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `${norm(name)}|${norm(sire)}|${year}`;
}

export function raceBreed(value: string): RaceBreed | null {
  const text = value.trim().toLowerCase();
  if (["qh", "quarter horse", "quarter_horse", "american quarter horse"].includes(text)) return "quarter_horse";
  if (["tb", "thoroughbred", "thoroughbreds"].includes(text)) return "thoroughbred";
  return null;
}

export function hostAllowed(url: string) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return !BLOCKED.some((rule) => rule.test(host));
}

/** Missing robots.txt allows the fetch. A Disallow of / stops it. */
export function robotsAllow(body: string | null, status: number, path: string) {
  if (status === 404 || body == null) return true;
  if (status >= 400) return false;
  let applies = false;
  for (const line of body.split(/\r?\n/)) {
    const agent = /^user-agent:\s*(.+)$/i.exec(line.trim());
    if (agent) {
      const name = agent[1].trim().toLowerCase();
      applies = name === "*" || name.includes("stayblz");
      continue;
    }
    if (!applies) continue;
    const disallow = /^disallow:\s*(.*)$/i.exec(line.trim());
    if (!disallow) continue;
    const rule = disallow[1].trim();
    if (rule === "/" || (rule && path.startsWith(rule))) return false;
  }
  return true;
}

export interface RosterRow {
  farm: string;
  farmUrl: string;
  name: string;
  sire: string;
  dam: string;
  year: string;
  color: string;
  fee: string;
  state: string;
  breed: RaceBreed;
  sourceUrl: string;
  photoUrl: string;
  photoOk: boolean;
  photoEmbedUrl: string;
  verified: boolean;
}

export function parseRosterCsv(text: string): { rows: RosterRow[]; skipped: number } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return { rows: [], skipped: 0 };
  const headers = splitCsv(lines[0]).map((cell) => cell.trim().toLowerCase().replace(/\s+/g, "_"));
  const rows: RosterRow[] = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const cells = splitCsv(line);
    const get = (name: string) => cells[headers.indexOf(name)]?.trim() ?? "";
    const breed = raceBreed(get("breed"));
    if (!breed || !get("stallion") || !get("year")) {
      skipped += 1;
      continue;
    }
    rows.push({
      farm: get("farm"),
      farmUrl: get("farm_url"),
      name: get("stallion"),
      sire: get("sire"),
      dam: get("dam"),
      year: get("year"),
      color: get("color"),
      fee: get("fee"),
      state: get("state"),
      breed,
      sourceUrl: get("source_url"),
      photoUrl: get("photo_url"),
      photoOk: /^(1|true|yes)$/i.test(get("photo_ok")),
      photoEmbedUrl: get("photo_embed_url"),
      verified: /^(1|true|yes)$/i.test(get("verified")),
    });
  }
  return { rows, skipped };
}

function splitCsv(line: string) {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      cells.push(current);
      current = "";
    } else current += char;
  }
  cells.push(current);
  return cells;
}

export interface ListedStallion {
  id: string;
  name: string;
  sire: string;
  year: string;
  claimed: boolean;
  source: string;
  fee: string;
  location: string;
  season: string;
}

export interface RosterPlan {
  added: RosterRow[];
  changed: { row: RosterRow; id: string }[];
  unchanged: number;
  notListed: { id: string; name: string }[];
  conflicts: RosterRow[];
}

/** Dedupe the file by name + sire + year. Claimed rows are left untouched. */
export function planRoster(existing: ListedStallion[], incoming: RosterRow[], source: string): RosterPlan {
  const seen = new Set<string>();
  const unique: RosterRow[] = [];
  for (const row of incoming) {
    const key = rosterKey(row.name, row.sire, row.year);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  const byKey = new Map(existing.map((horse) => [rosterKey(horse.name, horse.sire, horse.year), horse]));
  const added: RosterRow[] = [];
  const changed: { row: RosterRow; id: string }[] = [];
  const conflicts: RosterRow[] = [];
  let unchanged = 0;
  const incomingKeys = new Set(unique.map((row) => rosterKey(row.name, row.sire, row.year)));
  for (const row of unique) {
    const horse = byKey.get(rosterKey(row.name, row.sire, row.year));
    const sameNameYear = existing.find((item) => rosterKey(item.name, "", item.year) === rosterKey(row.name, "", row.year) && item.sire && row.sire && rosterKey(item.name, item.sire, item.year) !== rosterKey(row.name, row.sire, row.year));
    if (!horse && sameNameYear) {
      conflicts.push(row);
      continue;
    }
    if (!horse) {
      added.push(row);
      continue;
    }
    if (horse.claimed) {
      unchanged += 1;
      continue;
    }
    if (horse.fee !== row.fee || horse.location !== row.state) changed.push({ row, id: horse.id });
    else unchanged += 1;
  }
  const notListed = existing
    .filter((horse) => horse.source === source && !horse.claimed && !incomingKeys.has(rosterKey(horse.name, horse.sire, horse.year)))
    .map((horse) => ({ id: horse.id, name: horse.name }));
  return { added, changed, unchanged, notListed, conflicts };
}

export function coverage(found: number, target: number) {
  if (!target) return 0;
  return Math.round((found / target) * 1000) / 10;
}

/** Pull text nodes described by simple tag or class selectors. New farms are config. */
export function readHtmlRoster(html: string, selectors: { item: string; name: string; fee?: string }) {
  const item = new RegExp(selectors.item, "gi");
  const blocks = html.split(item).slice(1);
  return blocks.map((block) => ({
    name: textAfter(block, selectors.name),
    fee: selectors.fee ? textAfter(block, selectors.fee) : "",
  })).filter((row) => row.name);
}

function textAfter(block: string, selector: string) {
  const tag = selector.replace(/^\./, "");
  const match = new RegExp(`<(?:${tag}|[^>]*class="${tag}"[^>]*)>([^<]+)`, "i").exec(block);
  return match?.[1]?.replace(/\s+/g, " ").trim() ?? "";
}

export function photoCredit(farm: string) {
  return `Photo: ${farm}`;
}

export function sourceCredit(farm: string) {
  return `Source: ${farm}`;
}

export function crawlDecision(source: { enabled: boolean; terms_ok: boolean; adapter: string; roster_url: string }) {
  if (!source.enabled || !source.terms_ok) return "not_ready";
  if (source.adapter === "manual") return "manual";
  if (!source.roster_url || !hostAllowed(source.roster_url)) return "blocked";
  return null;
}

export function monthlyReport(
  plan: RosterPlan,
  failed: number,
  targets: { quarter_horse: number; thoroughbred: number },
  found: { quarter_horse: number; thoroughbred: number },
) {
  return {
    added: plan.added.length,
    changed: plan.changed.length,
    notListed: plan.notListed.length,
    failed,
    coverage: {
      quarter_horse: coverage(found.quarter_horse, targets.quarter_horse),
      thoroughbred: coverage(found.thoroughbred, targets.thoroughbred),
    },
  };
}
