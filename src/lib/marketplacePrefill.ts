/**
 * One-click Marketplace prefill from a horse the seller owns.
 * Copies stored Stayblz vitals, photos, pedigree, race rows, workouts, and papers flags.
 * Missing facts stay null. Nothing is invented.
 */
import { supabase } from "./supabase";
import { horseRole } from "./communityHorses";
import { parentForDisplay } from "./parentage";
import { schemaMissing } from "./schemaGap";
import { loadPublicHorseFacts } from "./stayblzAiPublicFacts";
import { BREEDS, COLORS, DISCIPLINES, GENDERS, TYPES } from "./marketplaceInput";
import {
  pedigreeTreeFromKnown,
  raceRecordFromRows,
  type BreedingStatus,
  type CatalogVideo,
  type RepositoryDocs,
  type WorkoutLine,
} from "./marketplaceCatalog";

type Row = Record<string, any>;

const HORSE_COLUMNS =
  "id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,state_bred,in_foal_to,cover_date,status,trainer,location,description,ownership_status,registry,registration_number,formfav_name,formfav_code";

function text(value: unknown, max = 80) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function fold(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function mapChoice(value: unknown, list: readonly string[], fallback: string) {
  const key = fold(value);
  if (list.includes(key)) return key;
  const aliases: Record<string, string> = {
    tb: "thoroughbred",
    thoroughbred: "thoroughbred",
    qh: "quarter-horse",
    "quarter-horse": "quarter-horse",
    quarterhorse: "quarter-horse",
    "dark-bay": "dark-bay-brown",
    "dark-bay-or-brown": "dark-bay-brown",
    db: "dark-bay-brown",
    ch: "chestnut",
    b: "bay",
    gr: "gray",
    grey: "gray",
    racing: "flat-racing",
    "flat-racing": "flat-racing",
  };
  const mapped = aliases[key];
  return mapped && list.includes(mapped) ? mapped : fallback;
}

function ageFromYear(year: unknown) {
  const foaled = Number(year);
  if (!Number.isInteger(foaled) || foaled < 1980 || foaled > 2100) return null;
  const age = new Date().getUTCFullYear() - foaled;
  return age >= 0 && age <= 40 ? age : null;
}

function typeFromHorse(horse: Row) {
  const status = String(horse.status ?? "");
  const sex = String(horse.sex ?? "");
  if (status === "breeding" && (sex === "mare" || sex === "filly")) return "broodmare";
  if (status === "breeding" && sex === "stallion") return "stallion";
  if (status === "retired") return "retired-racehorse";
  if (status === "racing" || status === "training") return "racehorse";
  const year = Number(horse.foaled_year);
  const age = ageFromYear(year);
  if (age === 0) return "foal";
  if (age === 1) return "yearling";
  return "racehorse";
}

function disciplineFromHorse(horse: Row) {
  const breed = fold(horse.breed);
  if (breed.includes("standardbred") || breed.includes("harness")) return "harness-racing";
  if (breed.includes("quarter")) return "barrel-racing";
  return "flat-racing";
}

async function quiet<T>(build: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await build();
    if (result.error) return null;
    return result.data;
  } catch {
    return null;
  }
}

function papersFlags(papers: Row[], care: Row[], horse: Row): RepositoryDocs {
  const kinds = new Set(papers.map((row) => String(row.kind ?? "")));
  const labels = papers.map((row) => `${row.kind ?? ""} ${row.label ?? ""} ${row.notes ?? ""}`.toLowerCase()).join(" ");
  const careKinds = new Set(care.map((row) => String(row.kind ?? "")));
  return {
    registryPapersOnFile: horse.ownership_status === "registry_documented" || kinds.has("registration") || !!text(horse.registration_number, 40),
    coggins: kinds.has("coggins") || careKinds.has("coggins") || /coggins/.test(labels),
    ppeVetReport: kinds.has("health") || careKinds.has("exam") || careKinds.has("health") || /ppe|pre-purchase|vet report/.test(labels),
    radiographs: careKinds.has("xray") || /radiograph|x-?ray/.test(labels),
    scopeReport: /scope/.test(labels),
  };
}

function breedingFromHorse(horse: Row): BreedingStatus | null {
  const covering = text(horse.in_foal_to, 80);
  const last = horse.cover_date ? String(horse.cover_date).slice(0, 10) : null;
  const sex = String(horse.sex ?? "");
  if (covering) return { status: "in-foal", coveringSire: covering, lastServiceDate: last };
  if (sex === "stallion") return { status: "stallion", coveringSire: null, lastServiceDate: last };
  if (horse.status === "breeding" && (sex === "mare" || sex === "filly"))
    return { status: "broodmare-prospect", coveringSire: null, lastServiceDate: last };
  if (last) return { status: "open", coveringSire: null, lastServiceDate: last };
  return null;
}

function microchipFromPapers(papers: Row[]) {
  const chip = papers.find((row) => row.kind === "microchip" && text(row.number, 40));
  return chip ? text(chip.number, 40) : null;
}

export type PrefillPayload = {
  horseId: string;
  listing: Record<string, unknown>;
  photos: Array<Record<string, unknown>>;
  videos: CatalogVideo[];
  documentsOnFile: Array<{ kind: string; label: string; onFile: true }>;
  sources: string[];
};

export async function prefillHorseForSeller(userId: string, horseId: string): Promise<PrefillPayload | null> {
  const horse = await quiet<Row>(() => supabase.from("owner_horses").select(HORSE_COLUMNS).eq("id", horseId).maybeSingle());
  if (!horse) return null;
  let role = null;
  try {
    role = await horseRole({ id: horse.id, owner_id: horse.owner_id }, userId);
  } catch {
    return null;
  }
  if (!role) return null;

  const [images, records, papers, care, links] = await Promise.all([
    quiet<Row[]>(() =>
      supabase
        .from("owner_horse_images")
        .select("id,kind,width,height,caption,position,duration_seconds,poster_path")
        .eq("horse_id", horse.id)
        .order("position", { ascending: true })
        .limit(16),
    ),
    quiet<Row[]>(() =>
      supabase
        .from("owner_horse_records")
        .select("race_date,track,race_name,finish,field_size,earnings_cents")
        .eq("horse_id", horse.id)
        .order("race_date", { ascending: false })
        .limit(20),
    ),
    quiet<Row[]>(() =>
      supabase.from("owner_horse_papers").select("kind,label,number,notes").eq("horse_id", horse.id).limit(40),
    ),
    quiet<Row[]>(() =>
      supabase.from("care_records").select("kind,record_on,notes").eq("horse_id", horse.id).order("record_on", { ascending: false }).limit(30),
    ),
    quiet<Row[]>(() =>
      supabase
        .from("workout_clip_horses")
        .select("clip_id,match_status,horse_name")
        .eq("owner_horse_id", horse.id)
        .eq("match_status", "confirmed")
        .limit(12),
    ),
  ]);

  const clipIds = (links ?? []).map((row) => String(row.clip_id)).filter(Boolean);
  const clips = clipIds.length
    ? ((await quiet<Row[]>(() =>
        supabase
          .from("workout_clips")
          .select("id,title,track,work_date,time_text,category,youtube_id,source_url,hidden")
          .in("id", clipIds)
          .eq("hidden", false)
          .limit(12),
      )) ?? [])
    : [];

  const workouts: WorkoutLine[] = clips
    .filter((clip) => clip.category === "workouts")
    .map((clip) => ({
      date: clip.work_date ? String(clip.work_date).slice(0, 10) : null,
      track: text(clip.track, 80),
      distance: null,
      time: text(clip.time_text, 40),
      note: text(clip.title, 160),
    }));

  const publicFacts = await loadPublicHorseFacts({
    name: String(horse.name ?? ""),
    sire: text(horse.sire),
    dam: text(horse.dam),
    year: horse.foaled_year ?? null,
    breed: text(horse.breed, 60),
    formfavName: text(horse.formfav_name, 120),
    formfavCode: text(horse.formfav_code, 20),
  }).catch(() => null);

  const storedRaces = records ?? [];
  const publicRaces =
    storedRaces.length || !publicFacts
      ? []
      : publicFacts.records.map((row) => ({
          race_date: row.raceDate,
          track: row.track,
          race_name: row.raceName,
          finish: row.finish,
          field_size: row.fieldSize,
          earnings_cents: 0,
        }));
  const raceRecord = raceRecordFromRows(storedRaces.length ? storedRaces : publicRaces, workouts, {
    topSpeedFigure: publicFacts?.peakSpeedFigure && /^\d+$/.test(publicFacts.peakSpeedFigure) ? Number(publicFacts.peakSpeedFigure) : null,
  });

  const sire = parentForDisplay(String(horse.name ?? ""), horse.sire) || publicFacts?.suggestions.sire?.value?.toString() || null;
  const dam = parentForDisplay(String(horse.name ?? ""), horse.dam) || publicFacts?.suggestions.dam?.value?.toString() || null;
  const broodmareSire = parentForDisplay(String(horse.name ?? ""), horse.dam_sire) || publicFacts?.suggestions.damSire?.value?.toString() || null;
  const flags = papersFlags(papers ?? [], care ?? [], horse);
  const photos = (images ?? [])
    .filter((row) => row.kind !== "video")
    .map((row) => ({
      id: row.id,
      source: "horse",
      url: `/api/community/media/horse/${row.id}`,
      width: row.width ?? null,
      height: row.height ?? null,
      caption: row.caption ?? "",
      angle: null,
    }));
  const horseVideos: CatalogVideo[] = (images ?? [])
    .filter((row) => row.kind === "video")
    .map((row) => ({
      kind: "other" as const,
      url: null,
      fileId: null,
      title: text(row.caption, 120) || "Horse video",
      duration: row.duration_seconds ?? null,
    }));
  const replayVideos: CatalogVideo[] = clips
    .filter((clip) => clip.category === "races" && (clip.youtube_id || clip.source_url))
    .map((clip) => ({
      kind: "race_replay" as const,
      url: clip.youtube_id ? `https://www.youtube.com/watch?v=${clip.youtube_id}` : text(clip.source_url, 400),
      fileId: null,
      title: text(clip.title, 120),
      duration: null,
    }));

  const foaledYear = Number.isInteger(Number(horse.foaled_year)) ? Number(horse.foaled_year) : null;
  const listing = {
    horseId: horse.id,
    name: text(horse.name, 80),
    breed: mapChoice(horse.breed, BREEDS, "other"),
    discipline: mapChoice(disciplineFromHorse(horse), DISCIPLINES, "flat-racing"),
    type: mapChoice(typeFromHorse(horse), TYPES, "racehorse"),
    gender: mapChoice(horse.sex, GENDERS, "gelding"),
    color: mapChoice(horse.color, COLORS, "other"),
    age: ageFromYear(foaledYear),
    heightIn: null,
    location: text(horse.location, 80),
    description: text(horse.description, 2000) ?? "",
    price: null,
    sire,
    dam,
    broodmareSire,
    secondDam: null,
    femaleFamilyHighlights: null,
    foaledYear,
    stateBred: text(horse.state_bred, 40) || publicFacts?.foaledIn || null,
    registrationNumber: text(horse.registration_number, 40),
    tattooOrMicrochip: microchipFromPapers(papers ?? []),
    consignorName: null,
    barnName: text(horse.trainer, 80),
    pedigreeTree: pedigreeTreeFromKnown({
      name: text(horse.name, 80),
      sire,
      dam,
      broodmareSire,
      secondDam: null,
    }),
    raceRecord,
    trainingStatus: text(horse.status, 80),
    soundnessNotes: null,
    videos: [...horseVideos, ...replayVideos],
    repositoryDocs: flags,
    breedingStatus: breedingFromHorse(horse),
    catalogNarrative: null,
    photos,
  };

  const sources = ["Stayblz horse record"];
  if (storedRaces.length) sources.push("Stayblz race records");
  if (publicFacts?.sources.length) sources.push(...publicFacts.sources);
  if (workouts.length) sources.push("Stayblz workout clips");
  if ((papers ?? []).length) sources.push("Horse papers on file");

  return {
    horseId: horse.id,
    listing,
    photos,
    videos: listing.videos,
    documentsOnFile: (papers ?? []).map((row) => ({
      kind: String(row.kind ?? "other"),
      label:
        row.kind === "registration"
          ? "Registry papers on file"
          : row.kind === "coggins"
            ? "Coggins on file"
            : row.kind === "health"
              ? "Vet / PPE on file"
              : text(row.label, 80) || "Paper on file",
      onFile: true as const,
    })),
    sources: [...new Set(sources)],
  };
}

export function prefillMissingTable(error: unknown) {
  return schemaMissing(error as { code?: string; message?: string });
}
