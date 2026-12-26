/**
 * Marketplace catalog fields: pedigree, race record, videos, repository flags.
 * Existing listing columns stay unchanged. A missing catalog column is treated as empty.
 * Race lines, pedigree, earnings, and papers flags are copied only from stored facts.
 */
import { schemaMissing } from "./schemaGap";
import { isEarningsSummary, statsFromRaces } from "./earningsRecord";

export const BASE_LISTING_COLUMNS =
  "id,seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,description,featured_until,created_at,updated_at";

export const CATALOG_LISTING_COLUMNS =
  "horse_id,sire,dam,broodmare_sire,second_dam,female_family_highlights,foaled_year,state_bred,registration_number,tattoo_or_microchip,consignor_name,barn_name,pedigree_tree,race_record,training_status,soundness_notes,catalog_videos,repository_docs,breeding_status,catalog_narrative";

export const FULL_LISTING_COLUMNS = `${BASE_LISTING_COLUMNS},${CATALOG_LISTING_COLUMNS}`;

/** Browse cards never send the description or the heavy catalog JSON. */
export const BASE_CARD_LISTING_COLUMNS =
  "id,seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,featured_until,created_at,updated_at";
export const CATALOG_CARD_LISTING_COLUMNS = "sire,dam,broodmare_sire,foaled_year";
export const FULL_CARD_LISTING_COLUMNS = `${BASE_CARD_LISTING_COLUMNS},${CATALOG_CARD_LISTING_COLUMNS}`;

export const BASE_FILE_COLUMNS =
  "id,listing_id,seller_id,kind,storage_key,poster_key,content_type,size_bytes,width,height,duration_seconds,file_name,position,created_at";

export const CATALOG_FILE_COLUMNS = "angle,video_kind";
export const FULL_FILE_COLUMNS = `${BASE_FILE_COLUMNS},${CATALOG_FILE_COLUMNS}`;

export const PHOTO_ANGLES = [
  "left-side",
  "right-side",
  "front",
  "rear",
  "head",
  "conformation",
  "other",
] as const;

export const VIDEO_KINDS = ["walking", "breeze", "gallop", "race_replay", "other"] as const;

export const BREEDING_STATUSES = [
  "in-foal",
  "maiden",
  "broodmare-prospect",
  "stallion",
  "open",
  "not-applicable",
] as const;

export const BADGE_LABELS = {
  registryPapersOnFile: "Registry papers on file",
  coggins: "Coggins on file",
  ppeVetReport: "Vet / PPE on file",
  radiographs: "Radiographs on file",
  scopeReport: "Scope report on file",
} as const;

const CATALOG_COLUMN_RE =
  /horse_id|sire|dam|broodmare_sire|second_dam|female_family_highlights|foaled_year|state_bred|registration_number|tattoo_or_microchip|consignor_name|barn_name|pedigree_tree|race_record|training_status|soundness_notes|catalog_videos|repository_docs|breeding_status|catalog_narrative|angle|video_kind/;

let catalogColumnsReady: boolean | null = null;
let catalogFileColumnsReady: boolean | null = null;

export function catalogColumnsKnownMissing() {
  return catalogColumnsReady === false;
}

export function catalogFileColumnsKnownMissing() {
  return catalogFileColumnsReady === false;
}

export function listingSelectColumns() {
  return catalogColumnsReady === false ? BASE_LISTING_COLUMNS : FULL_LISTING_COLUMNS;
}

export function listingCardColumns() {
  return catalogColumnsReady === false ? BASE_CARD_LISTING_COLUMNS : FULL_CARD_LISTING_COLUMNS;
}

export function fileSelectColumns() {
  return catalogFileColumnsReady === false ? BASE_FILE_COLUMNS : FULL_FILE_COLUMNS;
}

export function markCatalogColumnsReady(ready: boolean) {
  catalogColumnsReady = ready;
}

export function markCatalogFileColumnsReady(ready: boolean) {
  catalogFileColumnsReady = ready;
}

export function resetCatalogColumnCache() {
  catalogColumnsReady = null;
  catalogFileColumnsReady = null;
}

export function missingCatalogColumn(error?: { code?: string; message?: string } | null) {
  if (!error) return false;
  if (!schemaMissing(error) && !["PGRST204", "42703"].includes(error.code ?? "")) return false;
  return CATALOG_COLUMN_RE.test(error.message ?? "") || schemaMissing(error);
}

export function missingCatalogFileColumn(error?: { code?: string; message?: string } | null) {
  if (!error) return false;
  if (!schemaMissing(error) && !["PGRST204", "42703"].includes(error.code ?? "")) return false;
  return /angle|video_kind/.test(error.message ?? "") || schemaMissing(error);
}

const invalid = () => new Error("invalid_input");

function cleanLine(value: unknown, max: number) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" && typeof value !== "number") throw invalid();
  const clean = String(value).replace(/\s+/g, " ").trim();
  if (!clean) return null;
  if (clean.length > max || /[<>]/.test(clean)) throw invalid();
  return clean;
}

function cleanParagraph(value: unknown, max: number) {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw invalid();
  const clean = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return null;
  if (clean.length > max) throw invalid();
  return clean;
}

function optionalYear(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const year = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(year) || year < 1980 || year > 2100) throw invalid();
  return year;
}

function optionalInt(value: unknown, min: number, max: number) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw invalid();
  return n;
}

function optionalMoney(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000_000) throw invalid();
  return Math.round(n);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function httpsUrl(value: unknown) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!/^https:\/\/[^\s<>"]{8,400}$/i.test(raw)) return null;
  return raw;
}

export type PedigreeNode = {
  name: string | null;
  sire: PedigreeNode | null;
  dam: PedigreeNode | null;
};

export type PedigreeTree = {
  horse: string | null;
  sire: PedigreeNode | null;
  dam: PedigreeNode | null;
};

export type RaceLine = {
  date: string | null;
  track: string | null;
  raceName: string | null;
  finish: number | null;
  fieldSize: number | null;
  earnings: number | null;
  speedFigure: number | null;
};

export type WorkoutLine = {
  date: string | null;
  track: string | null;
  distance: string | null;
  time: string | null;
  note: string | null;
};

export type RaceRecord = {
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  earnings: number | null;
  topSpeedFigure: number | null;
  speedIndex: number | null;
  stakesHighlights: string[];
  recentRaces: RaceLine[];
  recentWorkouts: WorkoutLine[];
};

export type CatalogVideo = {
  kind: (typeof VIDEO_KINDS)[number];
  url: string | null;
  fileId: string | null;
  title: string | null;
  duration: number | null;
};

export type RepositoryDocs = {
  registryPapersOnFile: boolean;
  coggins: boolean;
  ppeVetReport: boolean;
  radiographs: boolean;
  scopeReport: boolean;
};

export type BreedingStatus = {
  status: (typeof BREEDING_STATUSES)[number] | null;
  coveringSire: string | null;
  lastServiceDate: string | null;
};

export type CatalogFields = {
  horseId: string | null;
  sire: string | null;
  dam: string | null;
  broodmareSire: string | null;
  secondDam: string | null;
  femaleFamilyHighlights: string | null;
  foaledYear: number | null;
  stateBred: string | null;
  registrationNumber: string | null;
  tattooOrMicrochip: string | null;
  consignorName: string | null;
  barnName: string | null;
  pedigreeTree: PedigreeTree | null;
  raceRecord: RaceRecord | null;
  trainingStatus: string | null;
  soundnessNotes: string | null;
  videos: CatalogVideo[];
  repositoryDocs: RepositoryDocs;
  breedingStatus: BreedingStatus | null;
  catalogNarrative: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function emptyRepository(): RepositoryDocs {
  return {
    registryPapersOnFile: false,
    coggins: false,
    ppeVetReport: false,
    radiographs: false,
    scopeReport: false,
  };
}

function pedigreeNode(value: unknown, depth: number): PedigreeNode | null {
  if (value == null || value === "") return null;
  if (typeof value === "string") {
    const name = cleanLine(value, 80);
    return name ? { name, sire: null, dam: null } : null;
  }
  const row = asObject(value);
  if (!row) throw invalid();
  const name = row.name === undefined ? null : cleanLine(row.name, 80);
  if (depth >= 2) return name ? { name, sire: null, dam: null } : null;
  const sire = row.sire === undefined ? null : pedigreeNode(row.sire, depth + 1);
  const dam = row.dam === undefined ? null : pedigreeNode(row.dam, depth + 1);
  if (!name && !sire && !dam) return null;
  return { name, sire, dam };
}

export function parsePedigreeTree(value: unknown): PedigreeTree | null {
  if (value == null || value === "") return null;
  const row = asObject(value);
  if (!row) throw invalid();
  const horse = row.horse === undefined ? (row.name === undefined ? null : cleanLine(row.name, 80)) : cleanLine(row.horse, 80);
  const sire = row.sire === undefined ? null : pedigreeNode(row.sire, 0);
  const dam = row.dam === undefined ? null : pedigreeNode(row.dam, 0);
  if (!horse && !sire && !dam) return null;
  return { horse, sire, dam };
}

function parseRaceLine(value: unknown): RaceLine | null {
  const row = asObject(value);
  if (!row) return null;
  const date = row.date == null || row.date === "" ? (row.raceDate == null || row.raceDate === "" ? null : String(row.raceDate).slice(0, 10)) : String(row.date).slice(0, 10);
  if (date && !DAY.test(date)) throw invalid();
  return {
    date: date || null,
    track: cleanLine(row.track, 80),
    raceName: cleanLine(row.raceName ?? row.race_name ?? row.race, 120),
    finish: optionalInt(row.finish, 1, 30),
    fieldSize: optionalInt(row.fieldSize ?? row.field_size, 1, 30),
    earnings: optionalMoney(row.earnings ?? (row.earningsCents != null ? Number(row.earningsCents) / 100 : row.earnings_cents != null ? Number(row.earnings_cents) / 100 : null)),
    speedFigure: optionalInt(row.speedFigure ?? row.speed_figure ?? row.topSpeedFigure, 0, 200),
  };
}

function parseWorkoutLine(value: unknown): WorkoutLine | null {
  const row = asObject(value);
  if (!row) return null;
  const date = row.date == null || row.date === "" ? (row.workDate == null || row.workDate === "" ? null : String(row.workDate).slice(0, 10)) : String(row.date).slice(0, 10);
  if (date && !DAY.test(date)) throw invalid();
  return {
    date: date || null,
    track: cleanLine(row.track, 80),
    distance: cleanLine(row.distance, 40),
    time: cleanLine(row.time ?? row.timeText ?? row.time_text, 40),
    note: cleanLine(row.note ?? row.title, 160),
  };
}

export function parseRaceRecord(value: unknown): RaceRecord | null {
  if (value == null || value === "") return null;
  const row = asObject(value);
  if (!row) throw invalid();
  const recentRaces = Array.isArray(row.recentRaces)
    ? row.recentRaces.map(parseRaceLine).filter((line): line is RaceLine => !!line).slice(0, 12)
    : [];
  const recentWorkouts = Array.isArray(row.recentWorkouts)
    ? row.recentWorkouts.map(parseWorkoutLine).filter((line): line is WorkoutLine => !!line).slice(0, 12)
    : [];
  const stakesHighlights = Array.isArray(row.stakesHighlights)
    ? row.stakesHighlights.map((item) => cleanLine(item, 160)).filter((item): item is string => !!item).slice(0, 12)
    : [];
  const record: RaceRecord = {
    starts: optionalInt(row.starts, 0, 500),
    wins: optionalInt(row.wins, 0, 500),
    places: optionalInt(row.places, 0, 500),
    shows: optionalInt(row.shows, 0, 500),
    earnings: optionalMoney(row.earnings),
    topSpeedFigure: optionalInt(row.topSpeedFigure ?? row.speedFigure, 0, 200),
    speedIndex: optionalInt(row.speedIndex, 0, 200),
    stakesHighlights,
    recentRaces,
    recentWorkouts,
  };
  const empty =
    record.starts == null &&
    record.wins == null &&
    record.places == null &&
    record.shows == null &&
    record.earnings == null &&
    record.topSpeedFigure == null &&
    record.speedIndex == null &&
    !record.stakesHighlights.length &&
    !record.recentRaces.length &&
    !record.recentWorkouts.length;
  return empty ? null : record;
}

export function parseCatalogVideos(value: unknown): CatalogVideo[] {
  if (value == null || value === "") return [];
  if (!Array.isArray(value)) throw invalid();
  const videos: CatalogVideo[] = [];
  for (const item of value.slice(0, 8)) {
    const row = asObject(item);
    if (!row) throw invalid();
    const kindRaw = typeof row.kind === "string" ? row.kind : "other";
    if (!VIDEO_KINDS.includes(kindRaw as (typeof VIDEO_KINDS)[number])) throw invalid();
    const fileId = typeof row.fileId === "string" && UUID.test(row.fileId) ? row.fileId.toLowerCase() : null;
    const url = httpsUrl(row.url);
    if (!fileId && !url) continue;
    videos.push({
      kind: kindRaw as (typeof VIDEO_KINDS)[number],
      url,
      fileId,
      title: cleanLine(row.title, 120),
      duration: optionalInt(row.duration, 1, 600),
    });
  }
  return videos;
}

function flag(value: unknown) {
  return value === true || value === "true" || value === 1;
}

export function parseRepositoryDocs(value: unknown): RepositoryDocs {
  if (value == null || value === "") return emptyRepository();
  const row = asObject(value);
  if (!row) throw invalid();
  return {
    registryPapersOnFile: flag(row.registryPapersOnFile ?? row.registry_papers_on_file),
    coggins: flag(row.coggins ?? row.cogginsOnFile),
    ppeVetReport: flag(row.ppeVetReport ?? row.ppe_vet_report ?? row.vetPpeOnFile),
    radiographs: flag(row.radiographs ?? row.radiographsOnFile),
    scopeReport: flag(row.scopeReport ?? row.scope_report),
  };
}

export function parseBreedingStatus(value: unknown): BreedingStatus | null {
  if (value == null || value === "") return null;
  if (typeof value === "string") {
    const status = value.trim().toLowerCase().replace(/\s+/g, "-");
    if (!BREEDING_STATUSES.includes(status as (typeof BREEDING_STATUSES)[number])) throw invalid();
    return { status: status as (typeof BREEDING_STATUSES)[number], coveringSire: null, lastServiceDate: null };
  }
  const row = asObject(value);
  if (!row) throw invalid();
  const statusRaw = row.status == null || row.status === "" ? null : String(row.status).trim().toLowerCase().replace(/\s+/g, "-");
  if (statusRaw && !BREEDING_STATUSES.includes(statusRaw as (typeof BREEDING_STATUSES)[number])) throw invalid();
  const last = row.lastServiceDate == null || row.lastServiceDate === "" ? null : String(row.lastServiceDate).slice(0, 10);
  if (last && !DAY.test(last)) throw invalid();
  const coveringSire = cleanLine(row.coveringSire ?? row.covering_sire ?? row.inFoalTo, 80);
  if (!statusRaw && !coveringSire && !last) return null;
  return {
    status: (statusRaw as BreedingStatus["status"]) ?? null,
    coveringSire,
    lastServiceDate: last,
  };
}

function pick(body: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) if (body[key] !== undefined) return body[key];
  return undefined;
}

/** Optional catalog columns from a listing body. Omitted keys are left out so older clients keep saved values. */
export function catalogInput(body: unknown): Record<string, unknown> {
  const row = asObject(body) ?? {};
  const out: Record<string, unknown> = {};
  const horseId = pick(row, "horseId", "horse_id");
  if (horseId !== undefined) {
    if (horseId === null || horseId === "") out.horse_id = null;
    else if (typeof horseId === "string" && UUID.test(horseId)) out.horse_id = horseId.toLowerCase();
    else throw invalid();
  }
  const textFields: Array<[string, string[], number, "line" | "paragraph"]> = [
    ["sire", ["sire"], 80, "line"],
    ["dam", ["dam"], 80, "line"],
    ["broodmare_sire", ["broodmareSire", "broodmare_sire", "damSire"], 80, "line"],
    ["second_dam", ["secondDam", "second_dam"], 80, "line"],
    ["female_family_highlights", ["femaleFamilyHighlights", "female_family_highlights"], 2000, "paragraph"],
    ["state_bred", ["stateBred", "state_bred"], 40, "line"],
    ["registration_number", ["registrationNumber", "registration_number"], 40, "line"],
    ["tattoo_or_microchip", ["tattooOrMicrochip", "tattoo_or_microchip"], 40, "line"],
    ["consignor_name", ["consignorName", "consignor_name"], 120, "line"],
    ["barn_name", ["barnName", "barn_name"], 80, "line"],
    ["training_status", ["trainingStatus", "training_status"], 80, "line"],
    ["soundness_notes", ["soundnessNotes", "soundness_notes"], 2000, "paragraph"],
    ["catalog_narrative", ["catalogNarrative", "catalog_narrative"], 4000, "paragraph"],
  ];
  for (const [column, keys, max, kind] of textFields) {
    const value = pick(row, ...keys);
    if (value === undefined) continue;
    out[column] = kind === "line" ? cleanLine(value, max) : cleanParagraph(value, max);
  }
  const year = pick(row, "foaledYear", "foaled_year");
  if (year !== undefined) out.foaled_year = optionalYear(year);
  const tree = pick(row, "pedigreeTree", "pedigree_tree");
  if (tree !== undefined) out.pedigree_tree = parsePedigreeTree(tree);
  const race = pick(row, "raceRecord", "race_record");
  if (race !== undefined) out.race_record = parseRaceRecord(race);
  const videos = pick(row, "videos", "catalogVideos", "catalog_videos");
  if (videos !== undefined) out.catalog_videos = parseCatalogVideos(videos);
  const docs = pick(row, "repositoryDocs", "repository_docs");
  if (docs !== undefined) out.repository_docs = parseRepositoryDocs(docs);
  const breeding = pick(row, "breedingStatus", "breeding_status");
  if (breeding !== undefined) out.breeding_status = parseBreedingStatus(breeding);
  return out;
}

export function stripCatalogWrite(payload: Record<string, unknown>) {
  const out = { ...payload };
  for (const column of CATALOG_LISTING_COLUMNS.split(",")) delete out[column];
  return out;
}

export function catalogFromRow(row: Record<string, unknown> | null | undefined): CatalogFields {
  const data = row ?? {};
  let pedigreeTree: PedigreeTree | null = null;
  let raceRecord: RaceRecord | null = null;
  let videos: CatalogVideo[] = [];
  let repositoryDocs = emptyRepository();
  let breedingStatus: BreedingStatus | null = null;
  try {
    pedigreeTree = parsePedigreeTree(data.pedigree_tree ?? data.pedigreeTree ?? null);
  } catch {
    pedigreeTree = null;
  }
  try {
    raceRecord = parseRaceRecord(data.race_record ?? data.raceRecord ?? null);
  } catch {
    raceRecord = null;
  }
  try {
    videos = parseCatalogVideos(data.catalog_videos ?? data.videos ?? []);
  } catch {
    videos = [];
  }
  try {
    repositoryDocs = parseRepositoryDocs(data.repository_docs ?? data.repositoryDocs ?? null);
  } catch {
    repositoryDocs = emptyRepository();
  }
  try {
    breedingStatus = parseBreedingStatus(data.breeding_status ?? data.breedingStatus ?? null);
  } catch {
    breedingStatus = null;
  }
  const year = data.foaled_year ?? data.foaledYear;
  return {
    horseId: typeof data.horse_id === "string" ? data.horse_id : typeof data.horseId === "string" ? data.horseId : null,
    sire: typeof data.sire === "string" && data.sire.trim() ? data.sire.trim() : null,
    dam: typeof data.dam === "string" && data.dam.trim() ? data.dam.trim() : null,
    broodmareSire:
      typeof (data.broodmare_sire ?? data.broodmareSire) === "string" && String(data.broodmare_sire ?? data.broodmareSire).trim()
        ? String(data.broodmare_sire ?? data.broodmareSire).trim()
        : null,
    secondDam:
      typeof (data.second_dam ?? data.secondDam) === "string" && String(data.second_dam ?? data.secondDam).trim()
        ? String(data.second_dam ?? data.secondDam).trim()
        : null,
    femaleFamilyHighlights:
      typeof (data.female_family_highlights ?? data.femaleFamilyHighlights) === "string" &&
      String(data.female_family_highlights ?? data.femaleFamilyHighlights).trim()
        ? String(data.female_family_highlights ?? data.femaleFamilyHighlights).trim()
        : null,
    foaledYear: Number.isInteger(Number(year)) && Number(year) >= 1980 && Number(year) <= 2100 ? Number(year) : null,
    stateBred:
      typeof (data.state_bred ?? data.stateBred) === "string" && String(data.state_bred ?? data.stateBred).trim()
        ? String(data.state_bred ?? data.stateBred).trim()
        : null,
    registrationNumber:
      typeof (data.registration_number ?? data.registrationNumber) === "string" &&
      String(data.registration_number ?? data.registrationNumber).trim()
        ? String(data.registration_number ?? data.registrationNumber).trim()
        : null,
    tattooOrMicrochip:
      typeof (data.tattoo_or_microchip ?? data.tattooOrMicrochip) === "string" &&
      String(data.tattoo_or_microchip ?? data.tattooOrMicrochip).trim()
        ? String(data.tattoo_or_microchip ?? data.tattooOrMicrochip).trim()
        : null,
    consignorName:
      typeof (data.consignor_name ?? data.consignorName) === "string" && String(data.consignor_name ?? data.consignorName).trim()
        ? String(data.consignor_name ?? data.consignorName).trim()
        : null,
    barnName:
      typeof (data.barn_name ?? data.barnName) === "string" && String(data.barn_name ?? data.barnName).trim()
        ? String(data.barn_name ?? data.barnName).trim()
        : null,
    pedigreeTree,
    raceRecord,
    trainingStatus:
      typeof (data.training_status ?? data.trainingStatus) === "string" && String(data.training_status ?? data.trainingStatus).trim()
        ? String(data.training_status ?? data.trainingStatus).trim()
        : null,
    soundnessNotes:
      typeof (data.soundness_notes ?? data.soundnessNotes) === "string" && String(data.soundness_notes ?? data.soundnessNotes).trim()
        ? String(data.soundness_notes ?? data.soundnessNotes).trim()
        : null,
    videos,
    repositoryDocs,
    breedingStatus,
    catalogNarrative:
      typeof (data.catalog_narrative ?? data.catalogNarrative) === "string" &&
      String(data.catalog_narrative ?? data.catalogNarrative).trim()
        ? String(data.catalog_narrative ?? data.catalogNarrative).trim()
        : null,
  };
}

export function catalogView(fields: CatalogFields, options: { includePrivateHorseId?: boolean } = {}) {
  return {
    ...(options.includePrivateHorseId ? { horseId: fields.horseId } : {}),
    sire: fields.sire,
    dam: fields.dam,
    broodmareSire: fields.broodmareSire,
    secondDam: fields.secondDam,
    femaleFamilyHighlights: fields.femaleFamilyHighlights,
    foaledYear: fields.foaledYear,
    stateBred: fields.stateBred,
    registrationNumber: fields.registrationNumber,
    tattooOrMicrochip: fields.tattooOrMicrochip,
    consignorName: fields.consignorName,
    barnName: fields.barnName,
    pedigreeTree: fields.pedigreeTree,
    raceRecord: fields.raceRecord,
    trainingStatus: fields.trainingStatus,
    soundnessNotes: fields.soundnessNotes,
    videos: fields.videos,
    repositoryDocs: {
      registryPapersOnFile: fields.repositoryDocs.registryPapersOnFile,
      coggins: fields.repositoryDocs.coggins,
      ppeVetReport: fields.repositoryDocs.ppeVetReport,
      radiographs: fields.repositoryDocs.radiographs,
      scopeReport: fields.repositoryDocs.scopeReport,
    },
    breedingStatus: fields.breedingStatus,
    catalogNarrative: fields.catalogNarrative,
    badges: publicBadges(fields.repositoryDocs),
  };
}

export function publicBadges(docs: RepositoryDocs) {
  const badges: { key: keyof typeof BADGE_LABELS; label: string }[] = [];
  if (docs.registryPapersOnFile) badges.push({ key: "registryPapersOnFile", label: BADGE_LABELS.registryPapersOnFile });
  if (docs.coggins) badges.push({ key: "coggins", label: BADGE_LABELS.coggins });
  if (docs.ppeVetReport) badges.push({ key: "ppeVetReport", label: BADGE_LABELS.ppeVetReport });
  if (docs.radiographs) badges.push({ key: "radiographs", label: BADGE_LABELS.radiographs });
  if (docs.scopeReport) badges.push({ key: "scopeReport", label: BADGE_LABELS.scopeReport });
  return badges;
}

export function publicCatalogView(fields: CatalogFields) {
  const view = catalogView(fields);
  return {
    ...view,
    videos: fields.videos.map((video) => ({
      kind: video.kind,
      url: video.url,
      title: video.title,
      duration: video.duration,
      fileId: video.fileId,
    })),
  };
}

export function raceRecordFromRows(
  rows: Array<{
    race_date?: string | null;
    raceDate?: string | null;
    track?: string | null;
    race_name?: string | null;
    raceName?: string | null;
    finish?: number | null;
    field_size?: number | null;
    fieldSize?: number | null;
    earnings_cents?: number | null;
    earningsCents?: number | null;
    speed_figure?: number | null;
  }>,
  workouts: WorkoutLine[] = [],
  extras: { topSpeedFigure?: number | null; speedIndex?: number | null } = {},
): RaceRecord | null {
  const races = rows.filter((row) => !isEarningsSummary(row.race_name ?? row.raceName));
  if (!races.length && !workouts.length && extras.topSpeedFigure == null && extras.speedIndex == null) return null;
  const stats = statsFromRaces(
    races.map((row) => ({
      race_name: row.race_name ?? row.raceName ?? "",
      finish: row.finish ?? null,
      earnings_cents: row.earnings_cents ?? row.earningsCents ?? 0,
      race_date: row.race_date ?? row.raceDate ?? null,
    })),
  );
  const recentRaces = races.slice(0, 8).map((row) => ({
    date: (row.race_date ?? row.raceDate) ? String(row.race_date ?? row.raceDate).slice(0, 10) : null,
    track: row.track ? String(row.track) : null,
    raceName: (row.race_name ?? row.raceName) ? String(row.race_name ?? row.raceName) : null,
    finish: row.finish ?? null,
    fieldSize: row.field_size ?? row.fieldSize ?? null,
    earnings: row.earnings_cents != null || row.earningsCents != null ? Number(row.earnings_cents ?? row.earningsCents) / 100 : null,
    speedFigure: row.speed_figure ?? null,
  }));
  const stakesHighlights = recentRaces
    .filter((race) => race.finish != null && race.finish <= 3 && race.raceName && /stakes|derby|oaks|futurity|handicap|cup|classic/i.test(race.raceName))
    .map((race) => `${race.raceName}${race.finish === 1 ? " winner" : race.finish === 2 ? ", 2nd" : ", 3rd"}`)
    .slice(0, 8);
  const figures = recentRaces.map((race) => race.speedFigure).filter((n): n is number => n != null);
  return {
    starts: races.length ? stats.starts : null,
    wins: races.length ? stats.wins : null,
    places: races.length ? stats.places : null,
    shows: races.length ? stats.shows : null,
    earnings: races.length ? stats.earnings_cents / 100 : null,
    topSpeedFigure: extras.topSpeedFigure ?? (figures.length ? Math.max(...figures) : null),
    speedIndex: extras.speedIndex ?? null,
    stakesHighlights,
    recentRaces,
    recentWorkouts: workouts.slice(0, 8),
  };
}

export function pedigreeTreeFromKnown(input: {
  name?: string | null;
  sire?: string | null;
  dam?: string | null;
  broodmareSire?: string | null;
  secondDam?: string | null;
}): PedigreeTree | null {
  const horse = input.name?.trim() || null;
  const sireName = input.sire?.trim() || null;
  const damName = input.dam?.trim() || null;
  const broodmareSire = input.broodmareSire?.trim() || null;
  const secondDam = input.secondDam?.trim() || null;
  if (!horse && !sireName && !damName && !broodmareSire && !secondDam) return null;
  return {
    horse,
    sire: sireName ? { name: sireName, sire: null, dam: null } : null,
    dam:
      damName || broodmareSire || secondDam
        ? {
            name: damName,
            sire: broodmareSire ? { name: broodmareSire, sire: null, dam: null } : null,
            dam: secondDam ? { name: secondDam, sire: null, dam: null } : null,
          }
        : null,
  };
}

export function parsePhotoAngle(value: unknown) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw invalid();
  const clean = value.trim().toLowerCase().replace(/\s+/g, "-");
  if (!PHOTO_ANGLES.includes(clean as (typeof PHOTO_ANGLES)[number]) && (clean.length < 1 || clean.length > 40 || /[<>]/.test(clean)))
    throw invalid();
  return clean.slice(0, 40);
}

export function parseVideoKind(value: unknown) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw invalid();
  const clean = value.trim().toLowerCase().replace(/\s+/g, "_").replace(/-/g, "_");
  const mapped = clean === "race_replay" || clean === "replay" ? "race_replay" : clean;
  if (!VIDEO_KINDS.includes(mapped as (typeof VIDEO_KINDS)[number])) throw invalid();
  return mapped as (typeof VIDEO_KINDS)[number];
}
