/**
 * Comprehensive public horse dossier. Reads stored Stayblz rows only.
 * Private care notes, documents, locations, and owner contact stay off this payload.
 * Equibase pages and paid Equibase products are not requested.
 */
import { auctionNameKey } from "./auction/facts";
import { horseKey } from "./formFavIndex";
import { publicHorse, type HorseCard } from "./horseShare";
import { loadPublicHorseHistory, type HistoryRace, type PublicHorseHistory } from "./publicHorseHistory";
import { loadPublicHorsePhotos, type PublicHorsePhoto } from "./publicHorsePhoto";
import { loadClaimValueProfile } from "./claimValueProfile";
import { verifiedRoseBowl } from "./verifiedPedigree";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";


type Row = Record<string, unknown>;

export type YearStats = {
  year: string;
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
};

export type ProfileWorkout = {
  date: string;
  track: string;
  distance: string;
  time: string;
  note: string;
};

export type ProfileSale = {
  sale: string;
  date: string;
  hip: string;
  status: string;
  price: number | null;
  buyer: string;
  consignor: string;
};

export type ProfileCatalog = {
  href: string;
  title: string;
  sale: string;
  hip: string;
};

export type ProfileProduce = {
  name: string;
  year: number | null;
  href: string;
};

export type PublicHorseDossier = {
  id: string;
  source: HorseCard["source"];
  name: string;
  breed: string;
  sex: string;
  age: number | null;
  foalYear: number | null;
  color: string;
  status: string | null;
  sire: string;
  dam: string;
  damSire: string;
  sireSire: string;
  sireDam: string;
  damDam: string;
  trainer: string;
  jockey: string;
  owner: string;
  breeder: string;
  country: string;
  career: {
    starts: number | null;
    wins: number | null;
    places: number | null;
    shows: number | null;
    earnings: number | null;
    earningsPerStart: number | null;
    bestClass: string;
  };
  years: YearStats[];
  upcoming: HistoryRace[];
  races: HistoryRace[];
  workouts: ProfileWorkout[];
  sales: ProfileSale[];
  photos: PublicHorsePhoto[];
  raceImages: { url: string; title: string; credit: string }[];
  catalog: ProfileCatalog | null;
  produce: ProfileProduce[];
  videoCoverageNote: string | null;
  claimStored: boolean;
  speedFigure: number | null;
};

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return null;
    return data;
  } catch {
    return null;
  }
}

function text(value: unknown, max = 160): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function yardSprint(distance: string) {
  return /\b\d{2,4}\s*m\b/i.test(distance) && Number((distance.match(/(\d{2,4})\s*m/i) ?? [])[1] ?? 0) > 0 && Number((distance.match(/(\d{2,4})\s*m/i) ?? [])[1] ?? 0) <= 800;
}

function breedFrom(card: HorseCard, history: PublicHorseHistory | null): string {
  const stored = text(card.breed, 40);
  if (/quarter/i.test(stored)) return "Quarter Horse";
  if (/standardbred|harness/i.test(stored) || card.formfavCode === "harness") return stored || "Harness";
  const races = history?.races ?? [];
  if (races.some((race) => yardSprint(race.distance ?? "") || /\b(quarter horse|qh)\b/i.test(race.raceClass ?? ""))) return "Quarter Horse";
  if (/thoroughbred/i.test(stored) && card.formfavCode === "gallops") return "";
  return stored;
}

function finished(races: HistoryRace[]) {
  return races.filter((race) => race.status === "finished" && race.finishPosition);
}

function yearRows(races: HistoryRace[]): YearStats[] {
  const byYear = new Map<string, YearStats & { earningsComplete: boolean }>();
  for (const race of finished(races)) {
    const year = race.date.slice(0, 4);
    const row = byYear.get(year) ?? { year, starts: 0, wins: 0, places: 0, shows: 0, earnings: 0, earningsComplete: true };
    row.starts += 1;
    if (race.finishPosition === 1) row.wins += 1;
    else if (race.finishPosition === 2) row.places += 1;
    else if (race.finishPosition === 3) row.shows += 1;
    if (race.earnings != null && race.earnings > 0) row.earnings = (row.earnings ?? 0) + race.earnings;
    else row.earningsComplete = false;
    byYear.set(year, row);
  }
  return [...byYear.values()]
    .map(({ earningsComplete, ...row }) => ({ ...row, earnings: earningsComplete && row.earnings ? row.earnings : null }))
    .sort((a, b) => b.year.localeCompare(a.year));
}

function bestClass(races: HistoryRace[]): string {
  const wins = finished(races).filter((race) => race.finishPosition === 1);
  const stakes = wins.find((race) => /stake|derby|futurity|oaks|grade|listed/i.test(race.raceClass ?? ""));
  return text(stakes?.raceClass ?? wins[0]?.raceClass, 80);
}

async function formfavProfile(code: string, name: string) {
  if (code !== "gallops" && code !== "harness") return null;
  return quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("sex,sire,dam,country,career_prize,details").eq("horse_key", horseKey(name, code)).maybeSingle(),
  );
}

async function loadWorkouts(name: string, racingId: string | null): Promise<ProfileWorkout[]> {
  const out: ProfileWorkout[] = [];
  const seen = new Set<string>();
  const add = (row: ProfileWorkout) => {
    const key = `${row.date}|${fold(row.track)}|${row.time}|${row.distance}`;
    if (!row.date || seen.has(key)) return;
    seen.add(key);
    out.push(row);
  };
  if (racingId) {
    const stored = await quiet<Row[]>(() =>
      supabase
        .from("racing_workouts")
        .select("work_date,track_id,distance_value,distance_unit,time_seconds,note,status")
        .eq("horse_id", racingId)
        .eq("status", "published")
        .order("work_date", { ascending: false })
        .limit(20),
    );
    const trackIds = [...new Set((stored ?? []).map((row) => text(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await quiet<Row[]>(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(20)) : [];
    const trackById = new Map((tracks ?? []).map((row) => [text(row.id), text(row.name)]));
    for (const row of stored ?? []) {
      add({
        date: text(row.work_date, 10),
        track: trackById.get(text(row.track_id)) ?? "",
        distance: row.distance_value == null ? "" : `${row.distance_value} ${text(row.distance_unit, 12)}`.trim(),
        time: row.time_seconds == null ? "" : String(row.time_seconds),
        note: text(row.note, 40),
      });
    }
  }
  const saved = await quiet<Row[]>(() =>
    supabase.from("formfav_workouts").select("work_date,track,detail,horse_name").ilike("horse_name", name).order("work_date", { ascending: false }).limit(20),
  );
  for (const row of saved ?? []) {
    if (fold(text(row.horse_name)) !== fold(name)) continue;
    const detail = row.detail && typeof row.detail === "object" ? (row.detail as Row) : {};
    add({
      date: text(row.work_date, 10),
      track: text(row.track, 80),
      distance: text(detail.distance, 20),
      time: text(detail.time ?? detail.timeSeconds, 20),
      note: text(detail.note, 40),
    });
  }
  return out.slice(0, 20);
}

async function loadSales(name: string, sire: string, dam: string, year: number | null): Promise<{ sales: ProfileSale[]; catalog: ProfileCatalog | null; damSire: string; photos: PublicHorsePhoto[] }> {
  const hips = await quiet<Row[]>(() =>
    supabase.from("auction_hips").select("id,horse_name,sire,dam,damsire,foaling_year,consignor,hip").ilike("horse_name", name).limit(12),
  );
  const matched = (hips ?? []).filter((hip) => {
    if (auctionNameKey(hip.horse_name) !== auctionNameKey(name)) return false;
    if (sire && text(hip.sire) && auctionNameKey(hip.sire) !== auctionNameKey(sire)) return false;
    if (dam && text(hip.dam) && auctionNameKey(hip.dam) !== auctionNameKey(dam)) return false;
    if (year && hip.foaling_year && Number(hip.foaling_year) !== year) return false;
    return true;
  });
  const sales: ProfileSale[] = [];
  const photos: PublicHorsePhoto[] = [];
  let damSire = "";
  let catalog: ProfileCatalog | null = null;
  for (const hip of matched) {
    damSire = damSire || text(hip.damsire, 80);
    const history = await quiet<Row>(() =>
      supabase.from("sales_history").select("sale_id,sale_date,hip,status,price,buyer,consignor").eq("hip_id", hip.id).maybeSingle(),
    );
    const sale = history?.sale_id
      ? await quiet<Row>(() => supabase.from("auction_sales").select("name,sale_date").eq("id", history.sale_id).maybeSingle())
      : null;
    sales.push({
      sale: text(sale?.name, 80) || "Sale",
      date: text(history?.sale_date ?? sale?.sale_date, 10),
      hip: text(history?.hip ?? hip.hip, 8),
      status: text(history?.status, 20),
      price: num(history?.price),
      buyer: text(history?.buyer, 80),
      consignor: text(history?.consignor ?? hip.consignor, 80),
    });
    const media = await quiet<Row[]>(() =>
      supabase.from("auction_media_links").select("url,credit,public_ok,type").eq("hip_id", hip.id).eq("type", "photo").limit(6),
    );
    for (const item of media ?? []) {
      const url = text(item.url, 500);
      if (item.public_ok === true && /^https:\/\//i.test(url)) {
        photos.push({ url, credit: text(item.credit, 80) || "Auction catalog", sourceUrl: url, verifiedMatch: true });
      }
    }
  }
  const index = await quiet<Row[]>(() =>
    supabase.from("auction_hip_index").select("id,sale_name,hip,sire,dam,foaling_year").limit(1),
  );
  void index;
  if (sire && dam) {
    const hits = await quiet<Row[]>(() =>
      supabase
        .from("auction_hip_index")
        .select("id,sale_name,hip,sire,dam,foaling_year")
        .eq("sire_key", auctionNameKey(sire))
        .eq("dam_key", auctionNameKey(dam))
        .limit(8),
    );
    const exact = (hits ?? []).filter((row) => !year || !row.foaling_year || Number(row.foaling_year) === year);
    if (exact.length === 1) {
      catalog = {
        href: `/auction/catalog/hip/${text(exact[0].id)}`,
        title: `${name} catalog page`,
        sale: text(exact[0].sale_name, 80),
        hip: text(exact[0].hip, 8),
      };
    }
  }
  return { sales, catalog, damSire, photos };
}

async function loadProduce(name: string, sex: string): Promise<ProfileProduce[]> {
  const female = /mare|filly/i.test(sex);
  const male = /stallion|horse|colt/i.test(sex) && !/gelding/i.test(sex);
  if (!female && !male) return [];
  const column = female ? "dam" : "sire";
  const rows = await quiet<Row[]>(() => supabase.from("racing_horses").select("id,name,foaled_year,sire,dam").ilike(column, name).limit(20));
  return (rows ?? [])
    .filter((row) => fold(text(row[column])) === fold(name) && text(row.name))
    .map((row) => ({
      name: text(row.name, 80),
      year: num(row.foaled_year),
      href: isUuid(text(row.id)) ? `/h/${text(row.id)}` : "",
    }))
    .filter((row) => row.href);
}

async function racingIdFor(name: string): Promise<string | null> {
  const rows = await quiet<Row[]>(() => supabase.from("racing_horses").select("id,name").ilike("name", name).limit(5));
  const matches = (rows ?? []).filter((row) => fold(text(row.name)) === fold(name));
  return matches.length === 1 ? text(matches[0].id) : null;
}

async function stableHistory(id: string): Promise<HistoryRace[]> {
  const rows = await quiet<Row[]>(() =>
    supabase.from("owner_horse_records").select("id,race_date,track,race_name,finish,jockey,earnings_cents").eq("horse_id", id).limit(200),
  );
  return (rows ?? []).flatMap((row) => {
    const date = text(row.race_date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    if (/^(?:life[\s-]*time|career|total|overall)\s*earnings$|^earnings$/i.test(text(row.race_name))) return [];
    const finishPosition = num(row.finish);
    const raceClass = text(row.race_name, 80) || null;
    return [{
      date,
      track: text(row.track, 80) || null,
      raceNumber: null,
      race: raceClass,
      status: "finished" as const,
      finishPosition,
      fieldSize: null,
      distance: null,
      surface: null,
      condition: null,
      raceClass,
      jockey: text(row.jockey, 80) || null,
      trainer: null,
      purse: null,
      claimingPrice: null,
      earnings: null,
      finalTime: null,
      postPosition: null,
      video: null,
      raceType: raceClass,
      breed: null,
      finish: finishPosition,
      odds: null,
      rating: null,
      speedFigure: null,
      winnerTime: null,
      chartUrl: null,
      replayUrl: null,
      source: "stable",
      weight: null,
    }];
  });
}

export async function loadPublicHorseDossier(id: string): Promise<PublicHorseDossier | null> {
  const card = await publicHorse(id, null);
  if (!card) return null;
  const code = card.formfavCode === "harness" || card.formfavCode === "gallops" ? card.formfavCode : card.source === "race_data" ? "gallops" : "";
  const history = code ? await loadPublicHorseHistory(code, card.name) : null;
  const profile = code ? await formfavProfile(code, card.name) : null;
  const details = profile?.details && typeof profile.details === "object" ? (profile.details as Row) : {};
  const races = history?.races?.length ? history.races : card.source === "stable" && isUuid(card.id) ? await stableHistory(card.id) : [];
  const past = finished(races);
  const historyRows = races.filter((race) => race.status !== "entered");
  const latest = [...races].sort((a, b) => b.date.localeCompare(a.date))[0];
  const racingRows = await quiet<Row[]>(() =>
    supabase.from("racing_horses").select("id,name,sex,foaled_year,color,sire,dam,dam_sire,breeder").ilike("name", card.name).limit(5),
  );
  const racingMatches = (racingRows ?? []).filter((row) => fold(text(row.name)) === fold(card.name));
  const racingHorse = racingMatches.length === 1 ? racingMatches[0] : null;
  const entry = code
    ? await quiet<Row>(() =>
        supabase
          .from("formfav_entries")
          .select("race_date,age,sex,sire,dam,jockey_name,trainer_name")
          .eq("horse_key", horseKey(card.name, code))
          .order("race_date", { ascending: false })
          .limit(1)
          .maybeSingle(),
      )
    : null;
  const claim = await loadClaimValueProfile({ horseId: id, horseName: card.name }).catch(() => null);
  const foalYear = card.foalYear ?? num(racingHorse?.foaled_year);
  const runner = details.runner && typeof details.runner === "object" ? (details.runner as Row) : {};
  const verified = verifiedRoseBowl({
    name: card.name,
    trainer: text(card.trainer) || text(entry?.trainer_name) || text(latest?.trainer),
    track: text(latest?.track) || text(entry?.slug),
    sex: card.sex || text(profile?.sex, 20) || text(entry?.sex, 20),
  });
  const sire = verified?.sire || card.sire || text(profile?.sire, 80) || text(racingHorse?.sire, 80) || text(entry?.sire, 80) || text(claim?.sire, 80) || text(runner.sire, 80);
  const dam = verified?.dam || card.dam || text(profile?.dam, 80) || text(racingHorse?.dam, 80) || text(entry?.dam, 80) || text(claim?.dam, 80) || text(runner.dam, 80);
  const salesPack = await loadSales(card.name, sire, dam, foalYear);
  const photos = [...(await loadPublicHorsePhotos({ name: card.name, code, breed: card.breed, sex: card.sex || text(profile?.sex), foalYear: card.foalYear })), ...salesPack.photos];
  const seenPhoto = new Set<string>();
  const uniquePhotos = photos.filter((photo) => {
    if (!photo.url || seenPhoto.has(photo.url)) return false;
    seenPhoto.add(photo.url);
    return true;
  });
  const starts = past.length || history?.careerStats?.starts || card.starts;
  const wins = past.length ? past.filter((race) => race.finishPosition === 1).length : history?.careerStats?.wins ?? card.wins;
  const places = past.length ? past.filter((race) => race.finishPosition === 2).length : history?.careerStats?.places ?? null;
  const shows = past.length ? past.filter((race) => race.finishPosition === 3).length : history?.careerStats?.shows ?? null;
  const earnings = history?.careerStats?.earnings ?? card.earnings;
  const claimStarts = Number(String(claim?.entries?.[0]?.record ?? "").match(/(\d+)\s*(?:sts?|starts?)/i)?.[1] ?? "");
  const claimSpanDiffers = Number.isFinite(claimStarts) && claimStarts > 0 && starts != null && claimStarts !== starts;
  const racingId = card.source === "racing" && isUuid(card.id) ? card.id : text(racingHorse?.id) || (await racingIdFor(card.name));
  const sex = card.sex || text(profile?.sex, 20) || text(racingHorse?.sex, 20) || text(entry?.sex, 20) || text(claim?.sex, 20);
  const age = card.age ?? (foalYear ? new Date().getUTCFullYear() - foalYear : null) ?? num(entry?.age) ?? claim?.age ?? null;
  return {
    id: card.id,
    source: card.source,
    name: card.name,
    breed: verified?.breed || breedFrom(card, history),
    sex,
    age,
    foalYear,
    color: card.color || text(racingHorse?.color, 40) || text(details.color, 40),
    status: card.status,
    sire,
    dam,
    damSire: verified?.damSire || card.damSire || salesPack.damSire || text(racingHorse?.dam_sire, 80) || text(claim?.damSire, 80) || text(details.damSire ?? details.dam_sire ?? details.broodmareSire, 80),
    sireSire: text(details.sireSire ?? details.sire_sire ?? details.grandsire, 80),
    sireDam: text(details.sireDam ?? details.sire_dam, 80),
    damDam: text(details.damDam ?? details.dam_dam, 80),
    trainer: text(card.trainer) || text(latest?.trainer) || text(entry?.trainer_name),
    jockey: text(latest?.jockey) || text(entry?.jockey_name),
    owner: verified?.owner || text(details.owner ?? details.ownerName, 80),
    breeder: verified?.breeder || text(racingHorse?.breeder, 80) || text(details.breeder ?? details.breederName, 80),
    country: text(profile?.country, 8),
    career: {
      starts: starts ?? null,
      wins: wins ?? null,
      places: places ?? null,
      shows: shows ?? null,
      earnings: earnings ?? null,
      earningsPerStart: earnings != null && starts && !claimSpanDiffers && history?.careerStats?.starts === starts ? Math.round(earnings / starts) : null,
      bestClass: bestClass(races),
    },
    years: yearRows(races),
    upcoming: races.filter((race) => race.status === "entered"),
    races: historyRows,
    workouts: await loadWorkouts(card.name, racingId),
    sales: salesPack.sales.filter((sale) => sale.sale || sale.price != null),
    photos: uniquePhotos.slice(0, 12),
    raceImages: past.flatMap((race) =>
      race.video?.thumbnailUrl
        ? [{ url: race.video.thumbnailUrl, title: race.video.title || `${race.track ?? ""} ${race.date}`.trim(), credit: "Stayblz TV" }]
        : [],
    ),
    catalog: salesPack.catalog,
    produce: await loadProduce(card.name, sex),
    videoCoverageNote: null,
    claimStored: claim?.stored === true,
    speedFigure: null,
  };
}
