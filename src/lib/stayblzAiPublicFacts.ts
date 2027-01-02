import { AsyncLocalStorage } from "node:async_hooks";
import { supabase } from "./supabase";
import { auctionBreed, auctionNameKey } from "./auction/facts";
import { withAcquireTimeout, withDatabaseDeadline } from "./dbGate";
import { isDatabaseBusy } from "./dbBusy";
import { BillingError } from "./billing/errors";
import {
  searchPublicHorseProfile,
  type HorseWebActor,
  type HorseWebBillingMeta,
  type HorseWebLink,
  type HorseWebProfile,
  type HorseWebRace,
  type HorseWebSkipReason,
} from "./horseWebEnrich";

/**
 * Verified public facts for one horse, read only from Stayblz tables.
 * A missing table is an empty list. Nothing here invents a pedigree, a result, or a price.
 */

type Row = Record<string, any>;

export type PublicFact = { label: string; value: string; source: string };

export type PublicFactsQuery = {
  name: string;
  sire?: string | null;
  dam?: string | null;
  year?: number | null;
  breed?: string | null;
  formfavName?: string | null;
  formfavCode?: string | null;
  userId?: string | null;
};

export type FieldSuggestion = {
  field: string;
  current: string | number | null;
  suggested: string | number;
  source: string;
  blank: boolean;
  differs: boolean;
};

export type PublicRaceRecord = {
  raceDate: string | null;
  track: string | null;
  raceName: string | null;
  finish: number | null;
  fieldSize: number | null;
  source: string;
};

export type PublicFactsResult = {
  facts: PublicFact[];
  sources: string[];
  highlights: string[];
  suggestions: Record<string, { value: string | number; source: string }>;
  raceSummary: { starts: number; wins: number; record: string | null; source: string | null };
  records: PublicRaceRecord[];
  breeder: string | null;
  foaledIn: string | null;
  foalingDate: string | null;
  owner: string | null;
  jockey: string | null;
  careerRecord: string | null;
  careerEarnings: string | null;
  peakSpeedFigure: string | null;
  raceHistory: HorseWebRace[];
  suggestedBio: string | null;
  referenceLinks: HorseWebLink[];
  profileFields: Record<string, string | number | null>;
  searchSource: string | null;
  liveWebSkipped: HorseWebSkipReason | null;
  liveWebNote: string | null;
  liveWebFailed: boolean;
  liveLookupUnavailable: boolean;
  providerFailures: Array<{ provider: string; reason: string; code: string }>;
  webLookupBilling: HorseWebBillingMeta | null;
  partial: boolean;
  timedOutSources: string[];
};

const PUBLIC_LOOKUP_BUDGET_MS = 8_000;
const PUBLIC_LOOKUP_DB_MS = 2_000;
const PUBLIC_LOOKUP_ACQUIRE_MS = 400;
const strictFacts = new AsyncLocalStorage<boolean>();

function lookupBudgetMs() {
  const raw = Number(process.env.HORSE_AI_FILL_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 200 && raw <= 25_000 ? raw : PUBLIC_LOOKUP_BUDGET_MS;
}

function lookupDbMs() {
  const raw = Number(process.env.HORSE_AI_FILL_DB_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 10_000 ? raw : PUBLIC_LOOKUP_DB_MS;
}

/** Stored public-fact reads used by AI Fill. Busy pools and 2s deadlines surface instead of looking empty. */
export function withPublicFactsDeadline<T>(work: () => Promise<T>, ms = lookupDbMs()): Promise<T> {
  return withAcquireTimeout(PUBLIC_LOOKUP_ACQUIRE_MS, () => withDatabaseDeadline(ms, () => strictFacts.run(true, work)));
}

const PROFILE_FIELDS = ["breed", "sex", "foalYear", "color", "sire", "dam", "damSire", "trainer", "location", "registrationNumber"] as const;

function text(value: unknown, max = 160) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function yearOf(value: unknown) {
  const year = typeof value === "number" ? value : typeof value === "string" && /^\d{4}$/.test(value.trim()) ? Number(value) : null;
  return year && year >= 1950 && year <= 2100 ? year : null;
}

function compactName(value: string) {
  return value.replace(/\s+/g, "");
}

function sireAgrees(left: unknown, right: unknown) {
  const a = fold(left);
  const b = fold(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const compactA = compactName(a);
  const compactB = compactName(b);
  if (Math.abs(compactA.length - compactB.length) > 2) return false;
  const budget = Math.max(compactA.length, compactB.length) <= 6 ? 1 : 2;
  const distance = (x: string, y: string) => {
    const prev = Array.from({ length: y.length + 1 }, (_, i) => i);
    for (let i = 1; i <= x.length; i += 1) {
      let diagonal = prev[0];
      prev[0] = i;
      for (let j = 1; j <= y.length; j += 1) {
        const next = prev[j];
        prev[j] = x[i - 1] === y[j - 1] ? diagonal : Math.min(prev[j], prev[j - 1], diagonal) + 1;
        diagonal = next;
      }
    }
    return prev[y.length];
  };
  return distance(compactA, compactB) <= budget;
}

function fold(value: unknown) {
  return auctionNameKey(typeof value === "string" || typeof value === "number" ? String(value) : "");
}

function horseKey(name: string, code: string) {
  return `${code}|${name.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function busyFactError(error: unknown) {
  return strictFacts.getStore() && isDatabaseBusy(error);
}

async function rows(build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await build();
    if (result.error) {
      if (busyFactError(result.error)) throw Object.assign(new Error("database_busy"), { code: "database_busy" });
      return [] as Row[];
    }
    return (result.data ?? []) as Row[];
  } catch (error) {
    if (busyFactError(error) || (strictFacts.getStore() && error instanceof Error && error.message === "database_busy")) throw error;
    return [] as Row[];
  }
}

async function maybe(build: () => PromiseLike<{ data: Row | null; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await build();
    if (result.error) {
      if (busyFactError(result.error)) throw Object.assign(new Error("database_busy"), { code: "database_busy" });
      return null;
    }
    if (!result.data) return null;
    return result.data as Row;
  } catch (error) {
    if (busyFactError(error) || (strictFacts.getStore() && error instanceof Error && error.message === "database_busy")) throw error;
    return null;
  }
}

function parentsAgree(ask: PublicFactsQuery, row: { sire?: unknown; dam?: unknown; year?: unknown; foaled_year?: unknown; foaling_year?: unknown }) {
  if (ask.sire && text(row.sire) && !sireAgrees(ask.sire, row.sire)) return false;
  if (ask.dam && text(row.dam) && fold(ask.dam) !== fold(row.dam)) return false;
  const year = yearOf(row.year ?? row.foaled_year ?? row.foaling_year);
  if (ask.year && year && ask.year !== year) return false;
  return true;
}

function nameAgrees(askName: string, rowName: unknown) {
  const want = fold(askName);
  const have = fold(rowName);
  return !!want && !!have && want === have;
}

/** One name match is this horse, even when a stored parent differs. Several names need sire, dam, or year. */
function pickNamed<T extends Row>(ask: PublicFactsQuery, found: T[], nameOf: (row: T) => unknown, yearOfRow?: (row: T) => unknown) {
  const named = found.filter((row) => nameAgrees(ask.name, nameOf(row)) || (ask.formfavName ? nameAgrees(ask.formfavName, nameOf(row)) : false));
  if (named.length === 1) return named[0];
  const agreed = named.filter((row) => parentsAgree(ask, yearOfRow ? { ...row, year: yearOfRow(row) } : row));
  return agreed.length === 1 ? agreed[0] : null;
}

function addFact(facts: PublicFact[], label: string, value: unknown, source: string) {
  const shown = text(value, 240);
  if (!shown) return;
  if (facts.some((fact) => fact.label === label && fact.value === shown && fact.source === source)) return;
  facts.push({ label, value: shown, source });
}

function breedLabel(value: unknown) {
  const breed = auctionBreed(value);
  if (breed === "QH") return "Quarter Horse";
  if (breed === "TB") return "Thoroughbred";
  const raw = text(value, 60);
  if (!raw) return null;
  if (/quarter/i.test(raw)) return "Quarter Horse";
  if (/thoroughbred/i.test(raw)) return "Thoroughbred";
  return raw;
}

function money(value: unknown) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function finishLine(finish: unknown, field: unknown) {
  const place = Number(finish);
  if (!Number.isInteger(place) || place < 1) return null;
  const size = Number(field);
  return Number.isInteger(size) && size > 0 ? `${place} of ${size}` : String(place);
}

function suggest(
  bag: Record<string, { value: string | number; source: string; conflict: boolean }>,
  field: string,
  value: unknown,
  source: string,
) {
  const shown = field === "foalYear" ? yearOf(value) : text(value, field === "foalYear" ? 4 : 80);
  if (shown == null || shown === "") return;
  const have = bag[field];
  if (!have) {
    bag[field] = { value: shown, source, conflict: false };
    return;
  }
  if (fold(have.value) !== fold(shown) && String(have.value) !== String(shown)) have.conflict = true;
}

function formfavKeys(ask: PublicFactsQuery) {
  const names = [...new Set([ask.formfavName, ask.name].map((name) => text(name, 120)).filter((name): name is string => !!name))];
  const codes = ask.formfavCode === "gallops" || ask.formfavCode === "harness" ? [ask.formfavCode] : ["gallops", "harness"];
  const keys: string[] = [];
  for (const name of names) for (const code of codes) keys.push(horseKey(name, code));
  return keys;
}

async function loadFormFav(ask: PublicFactsQuery, facts: PublicFact[], bag: Record<string, { value: string | number; source: string; conflict: boolean }>, records: PublicRaceRecord[]) {
  const keys = formfavKeys(ask);
  const profiles = keys.length
    ? await rows(() => supabase.from("formfav_horse_profiles").select("horse_key,code,horse_name,sex,sire,dam,country,career_prize,last_date,details").in("horse_key", keys).limit(8))
    : [];
  const named = profiles.length
    ? profiles
    : await rows(() => supabase.from("formfav_horse_profiles").select("horse_key,code,horse_name,sex,sire,dam,country,career_prize,last_date,details").ilike("horse_name", ask.name).limit(8));
  const keyed = named.filter((row) => keys.includes(String(row.horse_key)));
  const profile = pickNamed(ask, keyed.length ? keyed : named, (row) => row.horse_name);
  if (profile) {
    const source = "FormFav horse profile";
    addFact(facts, "Horse", profile.horse_name, source);
    addFact(facts, "Sex", profile.sex, source);
    addFact(facts, "Sire", profile.sire, source);
    addFact(facts, "Dam", profile.dam, source);
    addFact(facts, "Career prize", profile.career_prize, source);
    addFact(facts, "Country", profile.country, source);
    suggest(bag, "sex", profile.sex, source);
    suggest(bag, "sire", profile.sire, source);
    suggest(bag, "dam", profile.dam, source);
    const details = profile.details && typeof profile.details === "object" ? profile.details : {};
    addFact(facts, "Color", details.color, source);
    addFact(facts, "Broodmare sire", details.damSire ?? details.damsire ?? details.dam_sire, source);
    addFact(facts, "Trainer", details.trainer ?? details.trainerName, source);
    suggest(bag, "color", details.color, source);
    suggest(bag, "damSire", details.damSire ?? details.damsire ?? details.dam_sire, source);
    suggest(bag, "trainer", details.trainer ?? details.trainerName, source);
    const foaled = yearOf(details.foaledYear ?? details.foaled_year ?? details.year);
    if (foaled) {
      addFact(facts, "Foaled year", foaled, source);
      suggest(bag, "foalYear", foaled, source);
    }
  }

  const entryKeys = profile?.horse_key ? [String(profile.horse_key)] : keys;
  const entries = entryKeys.length
    ? await rows(() =>
        supabase
          .from("formfav_entries")
          .select("code,race_date,slug,race_number,horse_key,horse_name,trainer_name,sex,sire,dam,age,position,scratched,form")
          .in("horse_key", entryKeys)
          .order("race_date", { ascending: false })
          .limit(20),
      )
    : [];
  const keptEntries = entries.filter((row) => (!row.horse_name || nameAgrees(ask.name, row.horse_name)) && parentsAgree(ask, row));
  if (keptEntries.length) {
    const latest = keptEntries[0];
    const source = "FormFav race card";
    addFact(facts, "Trainer", latest.trainer_name, source);
    addFact(facts, "Sex", latest.sex, source);
    addFact(facts, "Sire", latest.sire, source);
    addFact(facts, "Dam", latest.dam, source);
    suggest(bag, "trainer", latest.trainer_name, source);
    suggest(bag, "sex", latest.sex, source);
    suggest(bag, "sire", latest.sire, source);
    suggest(bag, "dam", latest.dam, source);
    const cards = await rows(() =>
      supabase
        .from("formfav_cards")
        .select("code,race_date,slug,race_number,track,race_name,field_size")
        .eq("code", latest.code)
        .limit(80),
    );
    const cardFor = (row: Row) => cards.find((card) => card.code === row.code && String(card.race_date).slice(0, 10) === String(row.race_date).slice(0, 10) && card.slug === row.slug && Number(card.race_number) === Number(row.race_number));
    for (const row of keptEntries.filter((entry) => entry.scratched !== true && entry.position != null).slice(0, 8)) {
      const card = cardFor(row);
      records.push({
        raceDate: text(row.race_date, 10),
        track: text(card?.track, 120) ?? text(row.slug, 100),
        raceName: text(card?.race_name, 160),
        finish: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
        fieldSize: Number.isInteger(Number(card?.field_size)) ? Number(card?.field_size) : null,
        source,
      });
      addFact(facts, "Race result", [text(row.race_date, 10), text(card?.track, 80) ?? text(row.slug, 80), finishLine(row.position, card?.field_size)].filter(Boolean).join(" · "), source);
    }
  }

  const workouts = entryKeys.length
    ? await rows(() => supabase.from("formfav_workouts").select("horse_key,horse_name,work_date,track,detail").in("horse_key", entryKeys).order("work_date", { ascending: false }).limit(6))
    : [];
  for (const row of workouts.filter((item) => !item.horse_name || nameAgrees(ask.name, item.horse_name))) {
    const detail = row.detail && typeof row.detail === "object" ? row.detail : {};
    addFact(facts, "Workout", [text(row.work_date, 10), text(row.track, 80), text(detail.distance ?? detail.time, 40)].filter(Boolean).join(" · "), "FormFav workout");
  }

  const archiveKeys = [...new Set([ask.name, ask.formfavName, ...entryKeys].map((value) => text(value, 160)).filter((value): value is string => !!value))];
  if (archiveKeys.length) {
    const archived = await rows(() =>
      supabase.from("formfav_archive").select("entity_key,entity_type,response,race_date,track").in("entity_key", archiveKeys).limit(6),
    );
    for (const row of archived) {
      const body = row.response && typeof row.response === "object" ? row.response : null;
      if (!body) continue;
      const horse = body.horse && typeof body.horse === "object" ? body.horse : body;
      const horseName = text(horse.horseName ?? horse.name ?? horse.horse_name, 120);
      if (horseName && !nameAgrees(ask.name, horseName) && !(ask.formfavName && nameAgrees(ask.formfavName, horseName))) continue;
      if (!parentsAgree(ask, horse)) continue;
      const source = "FormFav archive";
      addFact(facts, "Sire", horse.sire, source);
      addFact(facts, "Dam", horse.dam, source);
      addFact(facts, "Sex", horse.sex, source);
      suggest(bag, "sire", horse.sire, source);
      suggest(bag, "dam", horse.dam, source);
      suggest(bag, "sex", horse.sex, source);
    }
  }
}

function horseVisibleTo(viewer: string | null | undefined, horse: { owner_id?: unknown; visibility?: unknown }) {
  if (viewer && horse.owner_id === viewer) return true;
  const visibility = typeof horse.visibility === "string" ? horse.visibility : "";
  return visibility === "members" || visibility === "public";
}

export async function listStayblzHorseCandidates(query: { name: string; userId?: string | null }) {
  const name = text(query.name, 80);
  if (!name) return [];
  const found = await rows(() =>
    supabase
      .from("owner_horses")
      .select("id,owner_id,name,sire,dam,registration_number,visibility")
      .ilike("name", name)
      .limit(12),
  );
  return found
    .filter((row) => nameAgrees(name, row.name) && horseVisibleTo(query.userId, row))
    .map((row) => ({
      name: text(row.name, 80) ?? name,
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      registrationNumber: text(row.registration_number, 40),
    }));
}

async function loadStayblzHorses(
  ask: PublicFactsQuery,
  facts: PublicFact[],
  bag: Record<string, { value: string | number; source: string; conflict: boolean }>,
) {
  const found = await rows(() =>
    supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,state_bred,status,trainer,location,description,visibility,registration_number,registry")
      .ilike("name", ask.name)
      .limit(12),
  );
  const named = found.filter((row) => nameAgrees(ask.name, row.name) && horseVisibleTo(ask.userId, row));
  const agreed = named.filter((row) => parentsAgree(ask, row));
  const own = agreed.filter((row) => ask.userId && row.owner_id === ask.userId);
  const horse = own.length === 1 ? own[0] : agreed.length === 1 ? agreed[0] : null;
  if (!horse) return;
  const source = horse.owner_id === ask.userId ? "Your Stayblz horse" : "Stayblz community horse";
  const fill = (field: string, label: string, value: unknown) => {
    if (bag[field]) return;
    addFact(facts, label, value, source);
    suggest(bag, field, value, source);
  };
  addFact(facts, "Horse", horse.name, source);
  fill("breed", "Breed", breedLabel(horse.breed) ?? horse.breed);
  fill("sex", "Sex", horse.sex);
  fill("foalYear", "Foaled year", horse.foaled_year);
  fill("color", "Color", horse.color);
  fill("sire", "Sire", horse.sire);
  fill("dam", "Dam", horse.dam);
  fill("damSire", "Broodmare sire", horse.dam_sire);
  fill("trainer", "Trainer", horse.trainer);
  fill("location", "Location", horse.location);
  fill("registrationNumber", "Registration", horse.registration_number);
  if (!bag.registrationNumber && horse.id) {
    const number = await registrationFromHorseRecords(horse.id);
    if (number) {
      addFact(facts, "Registration", number, "Stayblz registry record");
      suggest(bag, "registrationNumber", number, "Stayblz registry record");
    }
  }
}

async function registrationFromHorseRecords(horseId: string) {
  const evidence = await rows(() =>
    supabase.from("registry_evidence").select("registration_number").eq("owner_horse_id", horseId).limit(4),
  );
  const fromEvidence = evidence.map((row) => text(row.registration_number, 40)).find(Boolean);
  if (fromEvidence) return fromEvidence;
  const claims = await rows(() =>
    supabase.from("care_claims").select("registration_number").eq("horse_id", horseId).limit(4),
  );
  const fromClaim = claims.map((row) => text(row.registration_number, 40)).find(Boolean);
  if (fromClaim) return fromClaim;
  const filings = await rows(() =>
    supabase.from("registry_filings").select("prefill").eq("owner_horse_id", horseId).limit(4),
  );
  for (const row of filings) {
    const prefill = row.prefill && typeof row.prefill === "object" ? row.prefill as Record<string, unknown> : {};
    const number = text(prefill.registrationNumber ?? prefill.registration_number, 40);
    if (number) return number;
  }
  return null;
}

async function loadRacing(ask: PublicFactsQuery, facts: PublicFact[], bag: Record<string, { value: string | number; source: string; conflict: boolean }>, records: PublicRaceRecord[]) {
  const found = await rows(() =>
    supabase.from("racing_horses").select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,country").ilike("name", ask.name).limit(8),
  );
  const horse = pickNamed(ask, found, (row) => row.name, (row) => row.foaled_year);
  if (!horse) return;
  const source = "Stayblz racing feed";
  addFact(facts, "Horse", horse.name, source);
  addFact(facts, "Breed", breedLabel(horse.breed), source);
  addFact(facts, "Sex", horse.sex, source);
  addFact(facts, "Foaled year", horse.foaled_year, source);
  addFact(facts, "Color", horse.color, source);
  addFact(facts, "Sire", horse.sire, source);
  addFact(facts, "Dam", horse.dam, source);
  addFact(facts, "Broodmare sire", horse.dam_sire, source);
  suggest(bag, "breed", breedLabel(horse.breed), source);
  suggest(bag, "sex", horse.sex, source);
  suggest(bag, "foalYear", horse.foaled_year, source);
  suggest(bag, "color", horse.color, source);
  suggest(bag, "sire", horse.sire, source);
  suggest(bag, "dam", horse.dam, source);
  suggest(bag, "damSire", horse.dam_sire, source);

  const history = await rows(() =>
    supabase
      .from("racing_horse_history")
      .select("race_date,track_name,race_name,finish_position,field_size")
      .eq("horse_id", horse.id)
      .order("race_date", { ascending: false })
      .limit(12),
  );
  for (const row of history) {
    records.push({
      raceDate: text(row.race_date, 10),
      track: text(row.track_name, 80),
      raceName: text(row.race_name, 100),
      finish: Number.isInteger(Number(row.finish_position)) ? Number(row.finish_position) : null,
      fieldSize: Number.isInteger(Number(row.field_size)) ? Number(row.field_size) : null,
      source: "Stayblz racing history",
    });
    addFact(facts, "Race result", [text(row.race_date, 10), text(row.track_name, 80), finishLine(row.finish_position, row.field_size)].filter(Boolean).join(" · "), "Stayblz racing history");
  }

  const runners = await rows(() =>
    supabase.from("racing_runners").select("race_id,trainer_id,finish_position,scratched").eq("horse_id", horse.id).limit(20),
  );
  const trainerIds = [...new Set(runners.map((row) => row.trainer_id).filter((id): id is string => typeof id === "string"))];
  if (trainerIds.length) {
    const people = await rows(() => supabase.from("racing_people").select("id,name").in("id", trainerIds).limit(8));
    const trainer = text(people[0]?.name, 80);
    if (trainer) {
      addFact(facts, "Trainer", trainer, source);
      suggest(bag, "trainer", trainer, source);
    }
  }
  const raceIds = [...new Set(runners.map((row) => row.race_id).filter((id): id is string => typeof id === "string"))];
  if (raceIds.length) {
    const races = await rows(() => supabase.from("racing_races").select("id,day_id,race_number,name,status").in("id", raceIds).limit(20));
    for (const runner of runners.filter((row) => row.scratched !== true && row.finish_position != null).slice(0, 8)) {
      const race = races.find((row) => row.id === runner.race_id);
      if (!race) continue;
      addFact(facts, "Published race", [text(race.name, 100) || `Race ${race.race_number}`, finishLine(runner.finish_position, null)].filter(Boolean).join(" · "), "Stayblz racing card");
    }
  }

  const workouts = await rows(() =>
    supabase.from("racing_workouts").select("work_date,distance_value,distance_unit,time_seconds,status").eq("horse_id", horse.id).eq("status", "published").order("work_date", { ascending: false }).limit(6),
  );
  for (const row of workouts) {
    addFact(facts, "Workout", [text(row.work_date, 10), row.distance_value != null ? `${row.distance_value} ${row.distance_unit ?? ""}`.trim() : null, row.time_seconds != null ? `${row.time_seconds}s` : null].filter(Boolean).join(" · "), "Stayblz racing workout");
  }
}

async function loadSales(ask: PublicFactsQuery, facts: PublicFact[], bag: Record<string, { value: string | number; source: string; conflict: boolean }>) {
  const hips = await rows(() =>
    supabase
      .from("auction_hips")
      .select("id,sale_id,breed,hip,horse_name,sex,color,foaling_year,sire,dam,damsire,consignor,name_key,registration_number")
      .ilike("horse_name", ask.name)
      .limit(12),
  );
  const hip = pickNamed(ask, hips, (row) => row.horse_name, (row) => row.foaling_year);
  if (hip) {
    const source = "Sale catalog hip";
    addFact(facts, "Breed", breedLabel(hip.breed), source);
    addFact(facts, "Sex", hip.sex, source);
    addFact(facts, "Color", hip.color, source);
    addFact(facts, "Foaled year", hip.foaling_year, source);
    addFact(facts, "Sire", hip.sire, source);
    addFact(facts, "Dam", hip.dam, source);
    addFact(facts, "Broodmare sire", hip.damsire, source);
    addFact(facts, "Consignor", hip.consignor, source);
    suggest(bag, "breed", breedLabel(hip.breed), source);
    suggest(bag, "sex", hip.sex, source);
    suggest(bag, "color", hip.color, source);
    suggest(bag, "foalYear", hip.foaling_year, source);
    suggest(bag, "sire", hip.sire, source);
    suggest(bag, "dam", hip.dam, source);
    suggest(bag, "damSire", hip.damsire, source);
    suggest(bag, "registrationNumber", hip.registration_number, source);
    addFact(facts, "Registration", hip.registration_number, source);
    const sale = await maybe(() => supabase.from("auction_sales").select("id,name,year,start_date,breed").eq("id", hip.sale_id).maybeSingle());
    if (sale) addFact(facts, "Sale", [text(sale.name, 160), sale.year].filter(Boolean).join(" · "), "Sale catalog");
    const sold = await rows(() => supabase.from("sales_history").select("status,price,buyer,sale_date,hip").eq("hip_id", hip.id).limit(4));
    for (const row of sold) {
      addFact(facts, "Sale result", [text(row.status, 20), money(row.price), text(row.sale_date, 10)].filter(Boolean).join(" · "), "Sales history");
    }
  }

  const indexed = await rows(() =>
    supabase
      .from("auction_hip_index")
      .select("house,sale_name,hip,registered_name,sire,dam,foaling_year,sex,color,breed,name_key")
      .ilike("registered_name", ask.name)
      .limit(12),
  );
  const row = pickNamed(ask, indexed, (item) => item.registered_name, (item) => item.foaling_year);
  if (row) {
    const source = "Sale catalog index";
    addFact(facts, "Sire", row.sire, source);
    addFact(facts, "Dam", row.dam, source);
    addFact(facts, "Sex", row.sex, source);
    addFact(facts, "Color", row.color, source);
    addFact(facts, "Foaled year", row.foaling_year, source);
    addFact(facts, "Sale", [text(row.sale_name, 160), text(row.hip, 8) ? `Hip ${row.hip}` : null].filter(Boolean).join(" · "), source);
    suggest(bag, "sire", row.sire, source);
    suggest(bag, "dam", row.dam, source);
    suggest(bag, "sex", row.sex, source);
    suggest(bag, "color", row.color, source);
    suggest(bag, "foalYear", row.foaling_year, source);
    suggest(bag, "breed", breedLabel(row.breed), source);
  }

  const stallions = await rows(() =>
    supabase.from("stallions").select("name,breed,foaled_year,color,location,farm,fee_cents,status,pedigree").eq("status", "published").ilike("name", ask.name).limit(6),
  );
  const stallion = pickNamed(ask, stallions, (row) => row.name, (row) => row.foaled_year);
  if (stallion) {
    const source = "Published stallion";
    addFact(facts, "Breed", breedLabel(stallion.breed), source);
    addFact(facts, "Color", stallion.color, source);
    addFact(facts, "Foaled year", stallion.foaled_year, source);
    addFact(facts, "Location", stallion.location, source);
    addFact(facts, "Farm", stallion.farm, source);
    if (stallion.fee_cents != null) addFact(facts, "Stud fee", money(Number(stallion.fee_cents) / 100), source);
    suggest(bag, "breed", breedLabel(stallion.breed), source);
    suggest(bag, "color", stallion.color, source);
    suggest(bag, "foalYear", stallion.foaled_year, source);
    suggest(bag, "location", stallion.location, source);
  }

  const claimKey = fold(ask.name);
  let claims = claimKey
    ? await rows(() =>
        supabase
          .from("claim_game_value_entries")
          .select("horse_name,sex,sire,dam,dam_sire,trainer,record_text,earnings_usd,race_date,track_name,name_key")
          .eq("name_key", claimKey)
          .order("race_date", { ascending: false })
          .limit(6),
      )
    : [];
  if (!claims.length) {
    claims = await rows(() =>
      supabase
        .from("claim_game_value_entries")
        .select("horse_name,sex,sire,dam,dam_sire,trainer,record_text,earnings_usd,race_date,track_name,name_key")
        .ilike("horse_name", ask.name)
        .order("race_date", { ascending: false })
        .limit(6),
    );
  }
  const claim = pickNamed(ask, claims, (row) => row.horse_name);
  if (claim) {
    const source = "Claim Game value";
    addFact(facts, "Sex", claim.sex, source);
    addFact(facts, "Sire", claim.sire, source);
    addFact(facts, "Dam", claim.dam, source);
    addFact(facts, "Broodmare sire", claim.dam_sire, source);
    addFact(facts, "Trainer", claim.trainer, source);
    addFact(facts, "Race record", claim.record_text, source);
    if (claim.earnings_usd != null) addFact(facts, "Earnings", money(claim.earnings_usd), source);
    suggest(bag, "sex", claim.sex, source);
    suggest(bag, "sire", claim.sire, source);
    suggest(bag, "dam", claim.dam, source);
    suggest(bag, "damSire", claim.dam_sire, source);
    suggest(bag, "trainer", claim.trainer, source);
  }
}

function raceSummaryFrom(records: PublicRaceRecord[]) {
  const finished = records.filter((row) => row.finish != null);
  if (!finished.length) return { starts: 0, wins: 0, record: null as string | null, source: null as string | null };
  const starts = finished.length;
  const wins = finished.filter((row) => row.finish === 1).length;
  const places = finished.filter((row) => row.finish === 2).length;
  const shows = finished.filter((row) => row.finish === 3).length;
  return {
    starts,
    wins,
    record: `${starts} start${starts === 1 ? "" : "s"}, ${wins}-${places}-${shows}`,
    source: finished[0]?.source ?? null,
  };
}

function highlightsFrom(facts: PublicFact[]) {
  const wanted = ["Race record", "Earnings", "Career prize", "Sale result", "Sire", "Dam", "Trainer"];
  const lines: string[] = [];
  for (const label of wanted) {
    const fact = facts.find((item) => item.label === label);
    if (fact) lines.push(`${fact.label}: ${fact.value}`);
    if (lines.length >= 6) break;
  }
  return lines;
}

/** Gather labeled public facts for a horse. Empty tables stay empty. */
export async function loadPublicHorseFacts(query: PublicFactsQuery): Promise<PublicFactsResult> {
  const name = text(query.name, 80);
  const empty: PublicFactsResult = {
    facts: [],
    sources: [],
    highlights: [],
    suggestions: {},
    raceSummary: { starts: 0, wins: 0, record: null, source: null },
    records: [],
    breeder: null,
    foaledIn: null,
    foalingDate: null,
    owner: null,
    jockey: null,
    careerRecord: null,
    careerEarnings: null,
    peakSpeedFigure: null,
    raceHistory: [],
    suggestedBio: null,
    referenceLinks: [],
    profileFields: {},
    searchSource: null,
    liveWebSkipped: null,
    liveWebNote: null,
    liveWebFailed: false,
    liveLookupUnavailable: false,
    providerFailures: [],
    webLookupBilling: null,
    partial: false,
    timedOutSources: [],
  };
  if (!name) return empty;
  const ask: PublicFactsQuery = {
    name,
    sire: text(query.sire, 80),
    dam: text(query.dam, 80),
    year: yearOf(query.year),
    breed: text(query.breed, 60),
    formfavName: text(query.formfavName, 120),
    formfavCode: text(query.formfavCode, 20),
    userId: text(query.userId, 80),
  };
  const facts: PublicFact[] = [];
  const records: PublicRaceRecord[] = [];
  const bag: Record<string, { value: string | number; source: string; conflict: boolean }> = {};
  await Promise.all([
    loadFormFav(ask, facts, bag, records),
    loadRacing(ask, facts, bag, records),
    loadSales(ask, facts, bag),
    loadStayblzHorses(ask, facts, bag),
  ]);
  const suggestions: PublicFactsResult["suggestions"] = {};
  for (const field of PROFILE_FIELDS) {
    const found = bag[field];
    if (!found || found.conflict) continue;
    suggestions[field] = { value: found.value, source: found.source };
  }
  const raceSummary = raceSummaryFrom(records);
  if (raceSummary.record && raceSummary.source) addFact(facts, "Race record", raceSummary.record, raceSummary.source);
  const sources = [...new Set(facts.map((fact) => fact.source))];
  return {
    facts: facts.slice(0, 40),
    sources,
    highlights: highlightsFrom(facts),
    suggestions,
    raceSummary,
    records: records.slice(0, 12),
    breeder: null,
    foaledIn: null,
    foalingDate: null,
    owner: null,
    jockey: null,
    careerRecord: raceSummary.record,
    careerEarnings: null,
    peakSpeedFigure: null,
    raceHistory: records.slice(0, 12).map((row) => ({
      date: row.raceDate,
      track: row.track,
      race: row.raceName,
      finish: row.finish,
      speedFigure: null,
      chartUrl: null,
    })),
    suggestedBio: null,
    referenceLinks: [],
    profileFields: profileFieldsFrom(suggestions, null),
    searchSource: null,
    liveWebSkipped: null,
    liveWebNote: null,
    liveWebFailed: false,
    liveLookupUnavailable: false,
    providerFailures: [],
    webLookupBilling: null,
    partial: false,
    timedOutSources: [],
  };
}

export function emptyPublicFactsResult(): PublicFactsResult {
  return {
    facts: [],
    sources: [],
    highlights: [],
    suggestions: {},
    raceSummary: { starts: 0, wins: 0, record: null, source: null },
    records: [],
    breeder: null,
    foaledIn: null,
    foalingDate: null,
    owner: null,
    jockey: null,
    careerRecord: null,
    careerEarnings: null,
    peakSpeedFigure: null,
    raceHistory: [],
    suggestedBio: null,
    referenceLinks: [],
    profileFields: {},
    searchSource: null,
    liveWebSkipped: null,
    liveWebNote: null,
    liveWebFailed: false,
    liveLookupUnavailable: false,
    providerFailures: [],
    webLookupBilling: null,
    partial: false,
    timedOutSources: [],
  };
}

const SEXES = new Set(["colt", "filly", "mare", "stallion", "gelding", "ridgling"]);
const SEX_CODES: Record<string, string> = {
  m: "mare",
  f: "filly",
  c: "colt",
  g: "gelding",
  h: "stallion",
  r: "ridgling",
};
const COLOR_CODES: Record<string, string> = {
  sor: "Sorrel",
  bay: "Bay",
  ch: "Chestnut",
  chest: "Chestnut",
  gr: "Gray",
  gry: "Gray",
  blk: "Black",
  br: "Brown",
  brn: "Brown",
  pal: "Palomino",
  buc: "Buckskin",
  roa: "Roan",
  dun: "Dun",
};
const STATE_CODES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};

export function normalizeSex(value: unknown) {
  const raw = text(value, 40)?.toLowerCase() ?? "";
  if (SEXES.has(raw)) return raw;
  if (raw === "horse" || raw === "entire") return "stallion";
  if (raw === "female") return "mare";
  return SEX_CODES[raw] ?? null;
}

export function normalizeHorseColor(value: unknown) {
  const raw = text(value, 40);
  if (!raw) return null;
  const mapped = COLOR_CODES[raw.toLowerCase().replace(/[^a-z]/g, "")];
  if (mapped) return mapped;
  return raw.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

export function stateCodeFromFoaledIn(value: unknown) {
  const raw = text(value, 80);
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  const head = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  return STATE_CODES[head] ?? null;
}

function profileFieldsFrom(suggestions: PublicFactsResult["suggestions"], web: HorseWebProfile | null) {
  const fields: Record<string, string | number | null> = {
    breed: suggestions.breed?.value ?? web?.breed ?? null,
    sex: normalizeSex(suggestions.sex?.value ?? web?.sex) ?? null,
    foaledYear: suggestions.foalYear?.value ?? web?.foalingYear ?? null,
    color: suggestions.color?.value ?? web?.color ?? null,
    sire: suggestions.sire?.value ?? web?.sire ?? null,
    dam: suggestions.dam?.value ?? web?.dam ?? null,
    damSire: suggestions.damSire?.value ?? web?.damSire ?? null,
    trainer: suggestions.trainer?.value ?? web?.trainer ?? null,
    location: suggestions.location?.value ?? null,
    stateBred: stateCodeFromFoaledIn(web?.foaledIn),
    description: web?.suggestedBio ?? null,
    registrationNumber: suggestions.registrationNumber?.value ?? web?.registrationNumber ?? null,
  };
  return fields;
}

function liveWebNote(reason: HorseWebSkipReason | null) {
  if (reason === "user_daily_cap") return "Live web search is paused until tomorrow. Matching Stayblz records are still included.";
  if (reason === "provider_daily_cap") return "Live web search is paused for today. Matching Stayblz records are still included.";
  return null;
}

function fillSuggestion(found: PublicFactsResult, field: string, value: unknown, source: string) {
  if (found.suggestions[field] || value == null || value === "") return;
  found.suggestions[field] = { value: typeof value === "number" ? value : String(value), source };
}

function mergeWebProfile(found: PublicFactsResult, web: HorseWebProfile) {
  found.webLookupBilling = web.webLookupBilling ?? null;
  if (web.skippedReason) {
    found.liveWebSkipped = web.skippedReason;
    found.liveWebNote = liveWebNote(web.skippedReason);
  }
  found.liveWebFailed = web.transient === true;
  found.liveLookupUnavailable = web.liveLookupUnavailable === true || web.transient === true;
  found.providerFailures = web.providerFailures ?? [];
  if (!web.used) return found;
  const source = web.sources[0] || "Public web search";
  fillSuggestion(found, "breed", web.breed, source);
  fillSuggestion(found, "sex", normalizeSex(web.sex), source);
  fillSuggestion(found, "foalYear", web.foalingYear, source);
  fillSuggestion(found, "color", web.color, source);
  fillSuggestion(found, "sire", web.sire, source);
  fillSuggestion(found, "dam", web.dam, source);
  fillSuggestion(found, "damSire", web.damSire, source);
  fillSuggestion(found, "registrationNumber", web.registrationNumber, source);
  fillSuggestion(found, "trainer", web.trainer, source);
  const extras: Array<[string, string | null]> = [
    ["Breeder", web.breeder],
    ["Foaled in", web.foaledIn],
    ["Foaling date", web.foalingDate],
    ["Owner", web.owner],
    ["Jockey", web.jockey],
    ["Career earnings", web.careerEarnings],
    ["Peak speed figure", web.peakSpeedFigure],
    ["Season summary", web.seasonSummary],
    ["Sire notes", web.sireNotes],
    ["Equibase ref", web.equibaseRefNo],
  ];
  for (const [label, value] of extras) addFact(found.facts, label, value, source);
  if (web.careerStarts != null) {
    const record = `${web.careerStarts} starts, ${web.careerWins ?? 0}-${web.careerSeconds ?? 0}-${web.careerThirds ?? 0}`;
    if (!found.careerRecord) found.careerRecord = record;
    addFact(found.facts, "Career record", record, source);
  }
  for (const race of web.raceHistory) {
    const duplicate = found.raceHistory.some((row) => row.date === race.date && row.track === race.track && row.race === race.race && row.finish === race.finish);
    if (!duplicate) found.raceHistory.push(race);
    addFact(found.facts, "Race result", [race.date, race.track, race.race, race.finish != null ? `finish ${race.finish}` : null].filter(Boolean).join(" · "), source);
  }
  if (web.breeder) found.breeder = web.breeder;
  if (web.foaledIn) found.foaledIn = web.foaledIn;
  if (web.foalingDate) found.foalingDate = web.foalingDate;
  if (web.owner) found.owner = web.owner;
  if (web.jockey) found.jockey = web.jockey;
  if (web.careerEarnings) found.careerEarnings = web.careerEarnings;
  if (web.peakSpeedFigure) found.peakSpeedFigure = web.peakSpeedFigure;
  if (web.suggestedBio) found.suggestedBio = web.suggestedBio;
  if (web.referenceLinks.length) {
    const links = [...found.referenceLinks];
    for (const link of web.referenceLinks) {
      if (links.some((have) => have.url === link.url)) continue;
      links.push(link);
      if (links.length >= 8) break;
    }
    found.referenceLinks = links;
  }
  found.profileFields = profileFieldsFrom(found.suggestions, web);
  found.searchSource = web.searchSource;
  found.sources = [...new Set([...found.sources, ...web.sources, source])];
  found.highlights = highlightsFrom(found.facts);
  found.facts = found.facts.slice(0, 60);
  return found;
}

/** Stored records and live public search run together. A busy pool skips the DB source. */
export async function loadEnrichedHorseFacts(query: PublicFactsQuery & {
  sex?: string | null;
  color?: string | null;
  registrationNumber?: string | null;
  userId?: string | null;
  actor?: HorseWebActor | null;
  stableId?: string | null;
  billing?: "require" | "skip";
  returnTo?: string | null;
}): Promise<PublicFactsResult> {
  const started = Date.now();
  const budget = lookupBudgetMs();
  const timedOutSources: string[] = [];
  let found = emptyPublicFactsResult();
  let dbDone = false;
  let webDone = false;
  let webProfile: HorseWebProfile | null = null;
  let billingError: unknown = null;

  const dbWork = withPublicFactsDeadline(() => loadPublicHorseFacts({ ...query, userId: query.userId ?? query.actor?.id ?? null }))
    .then((result) => {
      found = result;
      dbDone = true;
    })
    .catch((error) => {
      dbDone = true;
      timedOutSources.push("stored");
      console.warn("[horse-lookup] stored public records skipped", error instanceof Error ? error.message : "unknown");
    });

  const webWork = searchPublicHorseProfile(
    {
      name: query.name,
      breed: query.breed,
      sire: query.sire,
      dam: query.dam,
      foalingYear: query.year,
      sex: query.sex,
      color: query.color,
      registrationNumber: query.registrationNumber,
    },
    {
      userId: query.userId,
      actor: query.actor,
      stableId: query.stableId,
      billing: query.billing,
      returnTo: query.returnTo,
      timeoutMs: Math.max(50, Math.min(6_500, budget - 200)),
    },
  )
    .then((web) => {
      webProfile = web;
      webDone = true;
    })
    .catch((error) => {
      webDone = true;
      if (error instanceof BillingError) {
        billingError = error;
        return;
      }
      timedOutSources.push("public");
      console.warn("[horse-lookup] public search skipped", error instanceof Error ? error.message : "unknown");
    });

  const pending = Promise.allSettled([dbWork, webWork]);
  while (Date.now() - started < budget) {
    if (dbDone && webDone) break;
    const slice = Math.min(50, budget - (Date.now() - started));
    if (slice <= 0) break;
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, slice))]);
  }
  if (billingError) throw billingError;
  if (!dbDone && !timedOutSources.includes("stored")) timedOutSources.push("stored");
  if (!webDone && !timedOutSources.includes("public")) timedOutSources.push("public");
  if (webProfile) mergeWebProfile(found, webProfile);
  else if (!webDone) {
    found.liveWebFailed = true;
    found.liveLookupUnavailable = true;
  }
  found.timedOutSources = [...new Set(timedOutSources)];
  found.partial = found.timedOutSources.length > 0;
  found.profileFields = profileFieldsFrom(found.suggestions, webProfile);
  return found;
}

export function lookupPublicPayload(name: string, found: PublicFactsResult) {
  const matched = found.facts.length > 0 || Object.values(found.suggestions).some(Boolean);
  const liveDown = found.liveLookupUnavailable === true || found.liveWebFailed;
  const transient = !matched && liveDown;
  const source = found.searchSource ? "public_records" : matched ? "stayblz_records" : "none";
  const timedOutSources = found.timedOutSources ?? [];
  return {
    horseName: name,
    matched,
    partial: found.partial === true || timedOutSources.length > 0,
    timedOutSources,
    lookupStatus: matched ? "found" : transient ? "unavailable" : "not_found",
    transient,
    liveLookupUnavailable: liveDown,
    source,
    code: matched ? "matched" : liveDown ? "live_lookup_unavailable" : "not_found",
    providerFailures: found.providerFailures ?? [],
    note: matched && liveDown
      ? "Live lookup unavailable — showing Stayblz data."
      : !matched && liveDown
        ? "Live lookup is unavailable. Try again."
        : found.liveWebNote,
    provider: found.searchSource,
    suggestions: found.suggestions,
    profileFields: found.profileFields,
    registrationNumber: found.profileFields.registrationNumber ?? found.suggestions.registrationNumber?.value ?? null,
    facts: found.facts,
    raceHistory: found.raceHistory,
    suggestedBio: found.suggestedBio,
    referenceLinks: found.referenceLinks,
    sources: found.sources,
    breeder: found.breeder,
    foaledIn: found.foaledIn,
    foalingDate: found.foalingDate,
    owner: found.owner,
    trainer: found.suggestions.trainer?.value ?? null,
    careerRecord: found.careerRecord,
    careerEarnings: found.careerEarnings,
    peakSpeedFigure: found.peakSpeedFigure,
    searchSource: found.searchSource,
    liveWebSkipped: found.liveWebSkipped,
    liveWebNote: found.liveWebNote,
    liveWebFailed: found.liveWebFailed,
    webLookupBilling: found.webLookupBilling,
  };
}

function blank(value: unknown) {
  return value == null || value === "";
}

/** Fill only blank columns on a newly created horse. Never overwrite a value the owner typed. */
export async function fillBlankHorseFields(horse: Row, found: PublicFactsResult) {
  const patch: Record<string, unknown> = {};
  const fields = found.profileFields;
  if (blank(horse.sex) && fields.sex) patch.sex = fields.sex;
  if (horse.foaled_year == null && fields.foaledYear) patch.foaled_year = fields.foaledYear;
  if (blank(horse.color) && fields.color) patch.color = String(fields.color).slice(0, 40);
  if (blank(horse.sire) && fields.sire) patch.sire = String(fields.sire).slice(0, 80);
  if (blank(horse.dam) && fields.dam) patch.dam = String(fields.dam).slice(0, 80);
  if (blank(horse.dam_sire) && fields.damSire) patch.dam_sire = String(fields.damSire).slice(0, 80);
  if (blank(horse.registration_number) && fields.registrationNumber) patch.registration_number = String(fields.registrationNumber).slice(0, 40);
  if (blank(horse.trainer) && fields.trainer) patch.trainer = String(fields.trainer).slice(0, 80);
  if (blank(horse.location) && fields.location) patch.location = String(fields.location).slice(0, 80);
  if (blank(horse.state_bred) && fields.stateBred) patch.state_bred = fields.stateBred;
  if (blank(horse.description)) {
    const notes = [
      found.suggestedBio,
      found.breeder ? `Breeder: ${found.breeder}` : null,
      found.foaledIn ? `Foaled in: ${found.foaledIn}` : null,
      found.foalingDate ? `Foaling date: ${found.foalingDate}` : null,
      found.owner ? `Owner: ${found.owner}` : null,
      found.jockey ? `Jockey: ${found.jockey}` : null,
      found.careerRecord ? `Career: ${found.careerRecord}` : null,
      found.careerEarnings ? `Earnings: ${found.careerEarnings}` : null,
      found.peakSpeedFigure ? `Peak speed figure: ${found.peakSpeedFigure}` : null,
      found.referenceLinks.length ? `References: ${found.referenceLinks.map((link) => `${link.label} ${link.url}`).join("; ")}` : null,
    ].filter(Boolean);
    if (notes.length) patch.description = notes.join("\n").slice(0, 4000);
  }
  if (!Object.keys(patch).length) return horse;
  const updated = await supabase.from("owner_horses").update(patch).eq("id", horse.id).select("*").maybeSingle();
  return updated.data ?? { ...horse, ...patch };
}

export function horseNeedsEnrichment(horse: Row) {
  return [horse.sire, horse.dam, horse.color, horse.sex, horse.description].some(blank) || horse.foaled_year == null;
}

function currentValue(horse: Row, field: string) {
  if (field === "foalYear") return horse.foaled_year ?? horse.foaledYear ?? horse.foalYear ?? null;
  if (field === "damSire") return text(horse.dam_sire ?? horse.damSire, 80);
  return text(horse[field], 80);
}

function valuesDiffer(field: string, current: string | number | null, suggested: string | number) {
  if (current == null || current === "") return false;
  if (field === "foalYear") return Number(current) !== Number(suggested);
  if (field === "breed") return (breedLabel(current) ?? fold(current)) !== (breedLabel(suggested) ?? fold(suggested));
  return fold(current) !== fold(suggested);
}

/** Owner preview: suggested values for blank or different fields. Does not write the horse. */
export function previewPublicFacts(horse: Row, found: PublicFactsResult) {
  const suggestions: FieldSuggestion[] = [];
  for (const field of PROFILE_FIELDS) {
    const offer = found.suggestions[field];
    if (!offer) continue;
    const current = currentValue(horse, field);
    const blank = current == null || current === "";
    const differs = valuesDiffer(field, current, offer.value);
    if (!blank && !differs) continue;
    suggestions.push({
      field,
      current: current ?? null,
      suggested: offer.value,
      source: offer.source,
      blank,
      differs,
    });
  }
  if (found.raceSummary.record) {
    suggestions.push({
      field: "raceSummary",
      current: null,
      suggested: found.raceSummary.record,
      source: found.raceSummary.source ?? "Stayblz public records",
      blank: true,
      differs: false,
    });
  }
  return {
    horseId: String(horse.id),
    facts: found.facts,
    sources: found.sources,
    highlights: found.highlights,
    suggestions,
    raceSummary: found.raceSummary,
    records: found.records,
    profileFields: found.profileFields,
    raceHistory: found.raceHistory,
    suggestedBio: found.suggestedBio,
    referenceLinks: found.referenceLinks,
    breeder: found.breeder,
    foaledIn: found.foaledIn,
    foalingDate: found.foalingDate,
    owner: found.owner,
    trainer: found.suggestions.trainer?.value ?? horse.trainer ?? null,
    careerRecord: found.careerRecord,
    careerEarnings: found.careerEarnings,
    peakSpeedFigure: found.peakSpeedFigure,
    searchSource: found.searchSource,
    liveWebSkipped: found.liveWebSkipped,
    liveWebNote: found.liveWebNote,
    webLookupBilling: found.webLookupBilling,
    saved: false,
  };
}
