import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { isUuid } from "../middleware/stable";
import { publicHorse, publicHorseName } from "./horseShare";
import { valueFromRow, type ClaimValue } from "./claimGameValue";

/**
 * A horse profile reads the Claim Game value that was saved on import.
 * It does not recompute a ratio, a black-type line, or a vet result.
 * A fact the saved row does not have is "Not checked".
 */

const NOT_CHECKED = "Not checked";
const GELDING = "GELDING — NO BREEDING FUTURE";

type Row = Record<string, any>;

export interface ClaimValueStart {
  id: string;
  raceDate: string | null;
  trackName: string | null;
  raceNumber: number | null;
  claimingPrice: number | null;
  tier: string | null;
  standout: boolean;
  age: number | null;
  ownBlackType: { confirmed: boolean | null; text: string | null; source: string | null; status: string };
  firstDamBlackType: { confirmed: boolean | null; text: string | null; damName: string | null; source: string | null; status: string };
  record: string | null;
  earningsUsd: number | null;
  earningsToTag: number | null;
  earningsComparedWithTag: string | null;
  salesHistory: ClaimValue["salesHistory"];
  saleToTag: number | null;
  saleComparedWithTag: string | null;
  whyValue: string | null;
  riskFlags: string[];
  scratched: boolean;
  alsoEligible: boolean;
  longLayoff: boolean | typeof NOT_CHECKED;
  layoffDays: number | null;
  lastStartDate: string | null;
  vetsList: { checked: boolean | null; onList: boolean | null; status: string; statusNote: string | null };
  sources: string[];
  checkedAt: string | null;
  notChecked: string[];
}

export interface ClaimValueProfile {
  stored: boolean;
  unavailable: boolean;
  horseName: string | null;
  nameLine: string | null;
  pedigree: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  sexLine: string | null;
  breedingFutureCategory: string | null;
  breedingFutureLabel: string;
  gelding: boolean | null;
  age: number | null;
  followPath: string | null;
  profilePath: string | null;
  updatedAt: string | null;
  reportGenerated: string | null;
  entries: ClaimValueStart[];
  notChecked: string[];
}

export function horseNameKey(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function money(amount: number) {
  return `$${amount.toLocaleString("en-US")}`;
}

export function pedigreeLine(sire: string | null, dam: string | null, damSire: string | null) {
  const cross = sire && dam ? `${sire} × ${dam}` : sire || dam;
  if (damSire && cross) return `${cross} (${damSire})`;
  if (damSire) return `(${damSire})`;
  return cross;
}

function compared(label: string, amount: number | null, ratio: number | null, tag: number | null) {
  if (amount == null || ratio == null || tag == null || tag <= 0) return null;
  return `${label} ${money(amount)} (${ratio}x the ${money(tag)} tag)`;
}

function ownBlackType(value: ClaimValue) {
  const own = value.ownBlackType;
  return { confirmed: own.confirmed, text: own.text, source: own.source, status: own.text ?? NOT_CHECKED };
}

function firstDamBlackType(value: ClaimValue) {
  const dam = value.firstDam;
  const text = typeof dam.damBlackTypeText === "string" ? dam.damBlackTypeText : null;
  const confirmed = typeof dam.damBlackTypeConfirmed === "boolean" ? dam.damBlackTypeConfirmed : null;
  const source = Array.isArray(dam.sources) && typeof dam.sources[0] === "string" ? dam.sources[0] : null;
  return {
    confirmed,
    text,
    damName: typeof dam.damName === "string" ? dam.damName : null,
    source,
    status: text ?? NOT_CHECKED,
  };
}

function longLayoff(value: ClaimValue): boolean | typeof NOT_CHECKED {
  const layoff = value.layoff;
  if (layoff.checked === false || layoff.method === "not_checked") return NOT_CHECKED;
  if (layoff.isLongLayoff === true || layoff.isLongLayoffForEntry === true) return true;
  if (layoff.isLongLayoff === false || layoff.isLongLayoffForEntry === false) return false;
  return NOT_CHECKED;
}

function vetStatus(value: ClaimValue) {
  const vet = value.vetsList;
  let status = NOT_CHECKED;
  if (vet.checked === true && vet.onList === true) status = "On the list";
  else if (vet.checked === true && vet.onList === false) status = "Not on the list";
  return { checked: vet.checked, onList: vet.onList, status, statusNote: vet.statusNote };
}

function breedingLabel(value: ClaimValue | null, gelding: boolean | null) {
  if (gelding === true) return GELDING;
  if (!value) return NOT_CHECKED;
  if (value.breedingFutureCategory === "breeding_future") return "Breeding-future prospect";
  if (value.breedingFutureCategory === "ridgling") return value.sexLine || NOT_CHECKED;
  if (value.breedingFutureCategory === "unverified" || value.sex === "not verified") return NOT_CHECKED;
  if (!value.breedingFutureCategory && !value.sex) return NOT_CHECKED;
  return value.sexLine || NOT_CHECKED;
}

function isGelding(value: ClaimValue) {
  if (value.isGelding === true || value.breedingFutureCategory === "gelding" || value.sex === "gelding") return true;
  if (value.isGelding === false || value.breedingFutureCategory === "breeding_future") return false;
  return null;
}

function sourcesOf(value: ClaimValue) {
  const raw = [
    value.pedigree.source,
    value.ownBlackType.source,
    value.race.entriesSource,
    value.hrnUrl,
    value.stayblz.source,
    ...(Array.isArray(value.sources?.entries) ? [] : []),
  ];
  const extra = value.sources && typeof value.sources === "object" ? Object.values(value.sources) : [];
  return [...raw, ...extra]
    .filter((item): item is string => typeof item === "string" && item.startsWith("https://"))
    .filter((item, index, list) => list.indexOf(item) === index);
}

function startFrom(row: Row): ClaimValueStart {
  const value = valueFromRow(row);
  const vet = vetStatus(value);
  const own = ownBlackType(value);
  const dam = firstDamBlackType(value);
  const layoff = longLayoff(value);
  const notes = [
    ...value.notCheckedNotes,
    own.status === NOT_CHECKED ? "Own black type: Not checked" : "",
    dam.status === NOT_CHECKED ? "First-dam black type: Not checked" : "",
    value.earningsToTag == null ? "Earnings compared with the claiming price: Not checked" : "",
    value.saleToTag == null ? "Sale price compared with the claiming price: Not checked" : "",
    layoff === NOT_CHECKED ? "Long layoff: Not checked" : "",
    vet.status === NOT_CHECKED ? "Vet's list: Not checked" : "",
  ].filter(Boolean);
  return {
    id: String(row.id),
    raceDate: value.race.date,
    trackName: value.race.track,
    raceNumber: value.race.raceNumber,
    claimingPrice: value.race.claimingPrice || null,
    tier: value.tier,
    standout: value.standout,
    age: value.age,
    ownBlackType: own,
    firstDamBlackType: dam,
    record: value.record,
    earningsUsd: value.earningsUsd,
    earningsToTag: value.earningsToTag,
    earningsComparedWithTag: compared("Career earnings", value.earningsUsd, value.earningsToTag, value.race.claimingPrice),
    salesHistory: value.salesHistory,
    saleToTag: value.saleToTag,
    saleComparedWithTag: compared("Sale price", value.salesHistory.maxSalePriceUsd, value.saleToTag, value.race.claimingPrice),
    whyValue: value.whyValue,
    riskFlags: value.riskFlags,
    scratched: value.race.scratched,
    alsoEligible: value.race.alsoEligible,
    longLayoff: layoff,
    layoffDays: typeof value.layoff.daysSinceLastStart === "number" ? value.layoff.daysSinceLastStart : null,
    lastStartDate: typeof value.layoff.lastStartDate === "string" ? value.layoff.lastStartDate : null,
    vetsList: vet,
    sources: sourcesOf(value),
    checkedAt: value.stayblz.lastCheckedMt || value.layoff.lastCheckedMt || null,
    notChecked: [...new Set(notes)],
  };
}

function emptyProfile(horseName: string | null, unavailable: boolean): ClaimValueProfile {
  return {
    stored: false,
    unavailable,
    horseName,
    nameLine: horseName,
    pedigree: null,
    sire: null,
    dam: null,
    damSire: null,
    sex: null,
    sexLine: null,
    breedingFutureCategory: null,
    breedingFutureLabel: NOT_CHECKED,
    gelding: null,
    age: null,
    followPath: null,
    profilePath: null,
    updatedAt: null,
    reportGenerated: null,
    entries: [],
    notChecked: ["claiming value"],
  };
}

function profileFrom(rows: Row[], reportGenerated: string | null): ClaimValueProfile {
  const first = valueFromRow(rows[0]);
  const gelding = isGelding(first);
  const pedigree = pedigreeLine(first.pedigree.sire, first.pedigree.dam, first.pedigree.damSire);
  const horseName = String(rows[0].horse_name ?? "").trim() || null;
  const follow = typeof first.stayblz.profilePath === "string" ? first.stayblz.profilePath : null;
  const entries = rows.map(startFrom);
  const sexLine = gelding === true && !(first.sexLine ?? "").includes(GELDING) ? `Sex: ${GELDING}.` : first.sexLine;
  return {
    stored: true,
    unavailable: false,
    horseName,
    nameLine: horseName && pedigree ? `${horseName} (${pedigree})` : horseName,
    pedigree,
    sire: first.pedigree.sire,
    dam: first.pedigree.dam,
    damSire: first.pedigree.damSire,
    sex: first.sex,
    sexLine,
    breedingFutureCategory: first.breedingFutureCategory,
    breedingFutureLabel: breedingLabel(first, gelding),
    gelding,
    age: first.age,
    followPath: follow,
    profilePath: follow,
    updatedAt: rows[0].updated_at ?? null,
    reportGenerated,
    entries,
    notChecked: [...new Set(entries.flatMap((entry) => entry.notChecked))],
  };
}

async function rowsByName(name: string) {
  const key = horseNameKey(name);
  if (!key) return { missing: false, rows: [] as Row[] };
  const keyed = await supabase.from("claim_game_value_entries").select("*").eq("name_key", key).order("race_date", { ascending: false }).limit(20);
  if (!keyed.error) return { missing: false, rows: (keyed.data ?? []) as Row[] };
  if (!schemaMissing(keyed.error)) return { missing: false, rows: [] as Row[], failed: true };
  const all = await supabase.from("claim_game_value_entries").select("*").limit(5000);
  if (all.error) {
    if (schemaMissing(all.error)) return { missing: true, rows: [] as Row[] };
    return { missing: false, rows: [] as Row[], failed: true };
  }
  const rows = ((all.data ?? []) as Row[]).filter((row) => horseNameKey(String(row.horse_name ?? "")) === key);
  rows.sort((a, b) => String(b.race_date ?? "").localeCompare(String(a.race_date ?? "")));
  return { missing: false, rows: rows.slice(0, 20) };
}

function matchesTrack(row: Row, trackName: string | undefined) {
  if (!trackName) return true;
  return String(row.track_name ?? "").trim().toLowerCase() === trackName.trim().toLowerCase();
}

async function reportGenerated(reportId: string | null) {
  if (!reportId) return null;
  const report = await supabase.from("claim_game_value_reports").select("generated_label").eq("id", reportId).maybeSingle();
  if (report.error || !report.data) return null;
  return (report.data as Row).generated_label ?? null;
}

/** Newest saved claim row for this horse, for a later gather to reuse static facts. */
export async function storedClaimRow(horseName: string): Promise<Row | null> {
  const loaded = await rowsByName(horseName);
  if (("failed" in loaded && loaded.failed) || loaded.missing || !loaded.rows.length) return null;
  return loaded.rows[0];
}

export async function loadClaimValueProfile(input: {
  horseId?: string | null;
  entryId?: string | null;
  horseName?: string | null;
  raceDate?: string | null;
  trackName?: string | null;
}): Promise<ClaimValueProfile | null> {
  let name = input.horseName?.trim() || null;
  if (!name && input.horseId) name = publicHorseName(input.horseId);
  if (!name && input.horseId && isUuid(input.horseId)) {
    const card = await publicHorse(input.horseId, null);
    name = card?.name || null;
  }
  let seed: Row | null = null;
  if (input.entryId && isUuid(input.entryId)) {
    const one = await supabase.from("claim_game_value_entries").select("*").eq("id", input.entryId).maybeSingle();
    if (one.error) {
      if (schemaMissing(one.error)) return name ? emptyProfile(name, true) : null;
      return name ? emptyProfile(name, true) : null;
    }
    seed = (one.data as Row | null) ?? null;
    if (seed && !name) name = String(seed.horse_name ?? "") || null;
    if (!seed && !name) return null;
  }
  if (!name && !seed) return null;
  const loaded = name ? await rowsByName(name) : { missing: false, rows: seed ? [seed] : [] };
  if ("failed" in loaded && loaded.failed) return emptyProfile(name, true);
  if (loaded.missing) return emptyProfile(name, true);
  let rows = loaded.rows;
  if (input.raceDate) rows = rows.filter((row) => String(row.race_date ?? "").slice(0, 10) === input.raceDate);
  if (input.trackName) rows = rows.filter((row) => matchesTrack(row, input.trackName ?? undefined));
  if (seed && !rows.some((row) => String(row.id) === String(seed?.id))) rows = [seed, ...rows];
  if (input.entryId && seed) rows = [seed, ...rows.filter((row) => String(row.id) !== String(seed?.id))];
  if (!rows.length) return emptyProfile(name, false);
  const generated = await reportGenerated(rows[0].report_id ? String(rows[0].report_id) : null);
  return profileFrom(rows, generated);
}
