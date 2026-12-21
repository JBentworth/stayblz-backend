import { breedCode } from "./careNetwork";
import { normalizeHorseName } from "./workoutMatch";

/** Short barn marks stay uppercase when a name is otherwise title-cased. */
const KEEP_TOKEN = new Set(["CM", "CR", "RR", "SG", "AJ", "PYC", "V", "DB"]);

export function displayHorseName(name: string) {
  return name.replace(/\s+/g, " ").trim();
}

/** One clip line can name two horses: "Seperate Foosie & Smashin Diamonds". */
export function splitHorseNames(name: string) {
  return name.split(/\s+&\s+/).map(displayHorseName).filter(Boolean);
}

/** Spaces and apostrophes do not make a different horse. */
export function compactKey(name: string) {
  return normalizeHorseName(name).replace(/[\s']+/g, "");
}

export function editDistance(left: string, right: string) {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > 2) return 3;
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const next = prev[j];
      prev[j] = left[i - 1] === right[j - 1] ? diagonal : Math.min(prev[j], prev[j - 1], diagonal) + 1;
      diagonal = next;
    }
  }
  return prev[right.length];
}

/** All-caps or all-lower names become Title Case. Mixed-case names stay as written. */
export function titleCaseHorse(name: string) {
  const letters = name.replace(/[^A-Za-z]/g, "");
  if (!letters) return name;
  const allCaps = letters === letters.toUpperCase();
  const allLower = letters === letters.toLowerCase();
  if (!allCaps && !allLower) return name;
  return name.split(" ").map((word) => {
    const upper = word.toUpperCase();
    if (KEEP_TOKEN.has(upper) && upper.length <= 4) return upper;
    if (/^\d+$/.test(word)) return word;
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(" ");
}

const POSITION_NOTE = "middle|outside|inside|rail|post";

/** Drop gate, post, time, breed, and other trailing listing notes. "(PAINT)" is a breed, not part of the name. */
export function cleanHorseLabel(raw: string) {
  let text = raw.replace(/\s+/g, " ").trim();
  let breed: string | null = null;
  if (/\(\s*paint\s*\)/i.test(text)) {
    breed = "paint";
    text = text.replace(/\(\s*paint\s*\)/gi, " ");
  }
  text = text.replace(new RegExp(`\\(\\s*(?:${POSITION_NOTE})\\s*\\)`, "gi"), " ");
  text = text.replace(new RegExp(`(?:^|\\s)(?:${POSITION_NOTE})\\)`, "gi"), " ");
  text = text.replace(/:\s*\d+(?:\.\d+)?/g, " ");
  text = displayHorseName(text);
  let previous = "";
  while (text !== previous) {
    previous = text;
    text = text.replace(/\*+$/g, "").trim();
    text = text.replace(/\([^)]*\)\s*$/g, "").trim();
  }
  text = displayHorseName(text).replace(/[.,*]+$/g, "");
  return { name: titleCaseHorse(text), breed };
}

/** Los Alamitos workouts are Quarter Horse unless the listing says Paint. */
export function indexBreed(source: string, clipBreed: string) {
  if (clipBreed.trim().toLowerCase() === "paint") return "paint" as const;
  if (source === "losalamitos") return "quarter_horse" as const;
  return breedCode(clipBreed) ?? "";
}

export interface IndexName {
  name: string;
  source: string;
  clipBreed: string;
}

export interface IndexStub {
  name: string;
  breed: string;
  aliases: string[];
}

export interface IndexPlan {
  create: IndexStub[];
  suggest: { name: string; breed: string; ownerHorseId: string }[];
  collapsed: { display: string; alias: string }[];
  review: { name: string; breed: string; near: string }[];
}

export function planWorkoutIndex(input: {
  names: IndexName[];
  owners: { id: string; name: string; breed: string }[];
  stubs: { nameKey: string; breed: string; name?: string }[];
}): IndexPlan {
  const groups = new Map<string, { breed: string; compact: string; spellings: Map<string, number> }>();
  for (const raw of input.names) {
    if (raw.source !== "losalamitos") continue;
    for (const part of splitHorseNames(raw.name)) {
      const cleaned = cleanHorseLabel(part);
      if (!cleaned.name || compactKey(cleaned.name).length < 3) continue;
      const breed = cleaned.breed ?? indexBreed(raw.source, raw.clipBreed);
      const compact = compactKey(cleaned.name);
      const key = `${compact}|${breed}`;
      const group = groups.get(key) ?? { breed, compact, spellings: new Map<string, number>() };
      group.spellings.set(cleaned.name, (group.spellings.get(cleaned.name) ?? 0) + 1);
      groups.set(key, group);
    }
  }
  const candidates = [...groups.values()]
    .map((group) => {
      const ranked = [...group.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].split(" ").length - b[0].split(" ").length || a[0].length - b[0].length || a[0].localeCompare(b[0]));
      return {
        name: ranked[0][0],
        breed: group.breed,
        compact: group.compact,
        count: [...group.spellings.values()].reduce((sum, n) => sum + n, 0),
        aliases: ranked.slice(1).map(([spelling]) => spelling),
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const owners = new Map(
    input.owners.map((horse) => [`${compactKey(horse.name)}|${breedCode(horse.breed) ?? ""}`, horse.id]),
  );
  const known = input.stubs.map((stub) => ({ compact: stub.nameKey, breed: stub.breed, name: stub.name ?? stub.nameKey }));
  const create: IndexStub[] = [];
  const suggest: IndexPlan["suggest"] = [];
  const collapsed: IndexPlan["collapsed"] = [];
  const review: IndexPlan["review"] = [];
  const accepted: { name: string; compact: string; breed: string }[] = [...known];

  for (const candidate of candidates) {
    for (const alias of candidate.aliases) collapsed.push({ display: candidate.name, alias });
    const near = accepted.find((horse) => horse.breed === candidate.breed && horse.compact !== candidate.compact && editDistance(horse.compact, candidate.compact) <= 2);
    if (near) {
      review.push({ name: candidate.name, breed: candidate.breed, near: near.name });
      continue;
    }
    accepted.push(candidate);
    const ownerHorseId = owners.get(`${candidate.compact}|${candidate.breed}`);
    if (ownerHorseId) suggest.push({ name: candidate.name, breed: candidate.breed, ownerHorseId });
    else if (!known.some((horse) => horse.compact === candidate.compact && horse.breed === candidate.breed)) {
      create.push({ name: candidate.name, breed: candidate.breed, aliases: candidate.aliases });
    }
  }
  return { create, suggest, collapsed, review };
}

export interface ClipLinkRow {
  id: string;
  clipId: string;
  name: string;
  source: string;
  clipBreed: string;
  linkedStubId: string;
}

export interface ClipLinkPlan {
  link: { linkId: string; clipId: string; stubId: string; name: string; already: boolean }[];
  review: { linkId: string; name: string; near: string }[];
  skipped: number;
}

/**
 * Attach stored clip rows the same way ingest does. Los Alamitos names only.
 * A compact-key match (spaces and apostrophes ignored, including an alias spelling) links.
 * A one- or two-letter difference stays unlinked. YouTube titles are skipped.
 */
export function planClipLinks(input: {
  links: ClipLinkRow[];
  stubs: { id: string; name: string; nameKey: string; breed: string }[];
}): ClipLinkPlan {
  const link: ClipLinkPlan["link"] = [];
  const review: ClipLinkPlan["review"] = [];
  let skipped = 0;
  for (const row of input.links) {
    if (row.source !== "losalamitos") {
      skipped += 1;
      continue;
    }
    const part = splitHorseNames(row.name)[0] ?? "";
    const cleaned = cleanHorseLabel(part);
    const compact = compactKey(cleaned.name);
    if (!cleaned.name || compact.length < 3) {
      skipped += 1;
      continue;
    }
    const breed = cleaned.breed ?? indexBreed(row.source, row.clipBreed);
    const exact = input.stubs.find((stub) => stub.breed === breed && stub.nameKey === compact);
    if (exact) {
      link.push({ linkId: row.id, clipId: row.clipId, stubId: exact.id, name: cleaned.name, already: row.linkedStubId === exact.id });
      continue;
    }
    const near = input.stubs.find((stub) => stub.breed === breed && editDistance(stub.nameKey, compact) <= 2);
    if (near) review.push({ linkId: row.id, name: cleaned.name, near: near.name });
    else skipped += 1;
  }
  return { link, review, skipped };
}
