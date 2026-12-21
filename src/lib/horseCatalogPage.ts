/**
 * Printable catalog-style pedigree page for a horse profile.
 * Every field is copied from Stayblz rows. Missing facts stay null or empty,
 * and dataNotes say what is on file versus still pending. Nothing is invented.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { isUuid } from "../middleware/stable";
import { auctionNameKey } from "./auction/facts";
import { parentForDisplay } from "./parentage";
import { publicHorse, parseRaceKey, publicHorseName } from "./horseShare";
import { nameKey } from "./stallionPedigree";
import { loadPublicHorseHistory } from "./publicHorseHistory";

type DbError = { code?: string; message?: string } | null | undefined;
type Row = Record<string, unknown>;

export type CatalogHorseKind = "racing" | "owner" | "virtual" | "race_data";

export interface ResolvedCatalogHorse {
  kind: CatalogHorseKind;
  id: string;
  horseKey: string;
  lookupKeys: string[];
  name: string;
  foalingYear: number | null;
  sex: string | null;
  color: string | null;
  breed: string | null;
  country: string | null;
  breeder: string | null;
  sire: string | null;
  dam: string | null;
  broodmareSire: string | null;
  racingHorseId: string | null;
  ownerHorseId: string | null;
}

export interface HorseCatalogPageRow {
  id: string;
  horseKey: string;
  horseName: string;
  officialPdfUrl: string | null;
  catalogData: Record<string, unknown>;
  requestedByUserId: string | null;
  generatedAt: string;
  updatedAt: string;
}

const TABLE = "horse_catalog_pages";
const MISSING = "horse-catalog-pages";

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function yearOf(value: unknown): number | null {
  const year = typeof value === "number" ? value : Number(value);
  return Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null;
}

function httpsUrl(value: unknown): string | null {
  const url = text(value, 500);
  return url && url.startsWith("https://") ? url : null;
}

function missingTable(error: DbError): boolean {
  if (!schemaMissing(error)) return false;
  warnOnce(MISSING, "[horse-catalog-page] saved pages skipped (migration not applied)");
  return true;
}

function otherError(error: DbError): boolean {
  return !!error && !schemaMissing(error);
}

/** Canonical key: a horse uuid when we have one, otherwise normalized name plus foaling year. */
export function catalogHorseKey(id: string, name: string, foalingYear: number | null): string {
  if (isUuid(id as unknown)) return id.toLowerCase();
  const folded = auctionNameKey(name);
  if (folded && foalingYear) return `${folded}|${foalingYear}`.slice(0, 200);
  if (folded) return folded.slice(0, 200);
  return id.trim().toLowerCase().slice(0, 200);
}

export function nameYearKey(name: string, foalingYear: number | null): string | null {
  const folded = auctionNameKey(name);
  if (!folded) return null;
  return foalingYear ? `${folded}|${foalingYear}` : folded;
}

function lookupKeysFor(routeId: string, horse: { id: string; name: string; foalingYear: number | null; horseKey: string }): string[] {
  const keys = new Set<string>();
  const add = (value: string | null | undefined) => {
    const key = (value ?? "").trim().toLowerCase();
    if (key) keys.add(key.slice(0, 200));
  };
  add(horse.horseKey);
  add(horse.id);
  add(routeId);
  add(nameYearKey(horse.name, horse.foalingYear));
  add(auctionNameKey(horse.name));
  return [...keys];
}

async function communityVisible(viewer: string, horse: { owner_id: string; visibility: string }): Promise<boolean> {
  if (viewer && viewer === horse.owner_id) return true;
  let level = horse.visibility;
  if (level === "inherit") {
    const profile = await supabase.from("community_profiles").select("inventory_visibility").eq("user_id", horse.owner_id).maybeSingle();
    if (profile.error) throw profile.error;
    level = profile.data?.inventory_visibility ?? "members";
  }
  if (level === "members") return true;
  if (level !== "followers" || !isUuid(viewer)) return false;
  const follow = await supabase.from("community_follows").select("follower_id").eq("follower_id", viewer).eq("followee_id", horse.owner_id).maybeSingle();
  if (follow.error) throw follow.error;
  return !!follow.data;
}

function fromRacing(row: Row): ResolvedCatalogHorse {
  const id = String(row.id);
  const name = text(row.name, 80) ?? "";
  const foalingYear = yearOf(row.foaled_year);
  const horse: ResolvedCatalogHorse = {
    kind: "racing",
    id,
    horseKey: catalogHorseKey(id, name, foalingYear),
    lookupKeys: [],
    name,
    foalingYear,
    sex: text(row.sex, 20),
    color: text(row.color, 40),
    breed: text(row.breed, 40),
    country: text(row.country, 8),
    breeder: text(row.breeder, 80),
    sire: parentForDisplay(name, row.sire) || null,
    dam: parentForDisplay(name, row.dam) || null,
    broodmareSire: text(row.dam_sire, 80),
    racingHorseId: id,
    ownerHorseId: null,
  };
  return horse;
}

function fromOwner(row: Row): ResolvedCatalogHorse {
  const id = String(row.id);
  const name = text(row.name, 80) ?? "";
  const foalingYear = yearOf(row.foaled_year);
  return {
    kind: "owner",
    id,
    horseKey: catalogHorseKey(id, name, foalingYear),
    lookupKeys: [],
    name,
    foalingYear,
    sex: text(row.sex, 20),
    color: text(row.color, 40),
    breed: text(row.breed, 40),
    country: null,
    breeder: null,
    sire: parentForDisplay(name, row.sire) || null,
    dam: parentForDisplay(name, row.dam) || null,
    broodmareSire: text(row.dam_sire, 80),
    racingHorseId: null,
    ownerHorseId: id,
  };
}

async function uniqueRacingByName(name: string, foalingYear: number | null): Promise<Row | null> {
  const found = await supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,country,breeder").ilike("name", name).limit(8);
  if (found.error || !found.data?.length) return null;
  const key = auctionNameKey(name);
  const matches = (found.data as Row[]).filter((row) => auctionNameKey(row.name) === key && (foalingYear == null || yearOf(row.foaled_year) == null || yearOf(row.foaled_year) === foalingYear));
  return matches.length === 1 ? matches[0]! : null;
}

async function fillFromFormFav(horse: ResolvedCatalogHorse): Promise<ResolvedCatalogHorse> {
  const key = auctionNameKey(horse.name);
  if (!key) return horse;
  const profiles = await supabase
    .from("formfav_horse_profiles")
    .select("horse_key,horse_name,sex,sire,dam,country,career_prize")
    .ilike("horse_name", horse.name)
    .limit(8);
  if (profiles.error) {
    if (!schemaMissing(profiles.error)) throw profiles.error;
    return horse;
  }
  const match = ((profiles.data ?? []) as Row[]).find((row) => auctionNameKey(row.horse_name) === key);
  if (!match) return horse;
  return {
    ...horse,
    sex: horse.sex ?? text(match.sex, 20),
    sire: horse.sire ?? (parentForDisplay(horse.name, match.sire) || null),
    dam: horse.dam ?? (parentForDisplay(horse.name, match.dam) || null),
    country: horse.country ?? text(match.country, 8),
  };
}

/**
 * Resolve a profile id from `/h/:id`, `/horses/:id`, or `/api/horses/:id`.
 * A racing uuid, a community horse the viewer may see, a Virtual Stable id, or a race-data key.
 */
export async function resolveCatalogHorse(routeId: string, viewer: string): Promise<{ horse: ResolvedCatalogHorse | null; error: DbError }> {
  const raw = decodeURIComponentSafe(routeId).trim();
  if (!raw) return { horse: null, error: null };

  if (isUuid(raw)) {
    const racing = await supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,country,breeder").eq("id", raw).maybeSingle();
    if (racing.error) return { horse: null, error: racing.error };
    if (racing.data) {
      const horse = fromRacing(racing.data as Row);
      horse.lookupKeys = lookupKeysFor(raw, horse);
      return { horse, error: null };
    }
    const owner = await supabase.from("owner_horses").select("id,owner_id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,visibility").eq("id", raw).maybeSingle();
    if (owner.error) return { horse: null, error: owner.error };
    if (owner.data) {
      const visible = await communityVisible(viewer, owner.data as { owner_id: string; visibility: string });
      if (!visible) return { horse: null, error: null };
      const horse = fromOwner(owner.data as Row);
      const racingMatch = horse.name ? await uniqueRacingByName(horse.name, horse.foalingYear) : null;
      if (racingMatch) {
        const canonical = fromRacing(racingMatch);
        canonical.ownerHorseId = horse.id;
        canonical.sire = canonical.sire ?? horse.sire;
        canonical.dam = canonical.dam ?? horse.dam;
        canonical.broodmareSire = canonical.broodmareSire ?? horse.broodmareSire;
        canonical.lookupKeys = lookupKeysFor(raw, canonical).concat(horse.id.toLowerCase());
        return { horse: canonical, error: null };
      }
      horse.lookupKeys = lookupKeysFor(raw, horse);
      return { horse, error: null };
    }
    const virtual = await supabase
      .from("virtual_horses")
      .select("id,name,breed,sex,foaled_year,color,sire,dam,racing_horse_id,community_horse_id,formfav_name,formfav_code,formfav_key")
      .eq("id", raw)
      .maybeSingle();
    if (virtual.error && !schemaMissing(virtual.error)) return { horse: null, error: virtual.error };
    if (virtual.data) {
      if (isUuid(virtual.data.racing_horse_id)) {
        return resolveCatalogHorse(String(virtual.data.racing_horse_id), viewer);
      }
      if (isUuid(virtual.data.community_horse_id)) {
        return resolveCatalogHorse(String(virtual.data.community_horse_id), viewer);
      }
      const name = text(virtual.data.formfav_name) ?? text(virtual.data.name, 80) ?? "";
      const racingMatch = name ? await uniqueRacingByName(name, yearOf(virtual.data.foaled_year)) : null;
      if (racingMatch) {
        const horse = fromRacing(racingMatch);
        horse.lookupKeys = lookupKeysFor(raw, horse);
        return { horse, error: null };
      }
      const foalingYear = yearOf(virtual.data.foaled_year);
      const horse: ResolvedCatalogHorse = {
        kind: "virtual",
        id: raw,
        horseKey: catalogHorseKey(raw, name, foalingYear),
        lookupKeys: [],
        name,
        foalingYear,
        sex: text(virtual.data.sex, 20),
        color: text(virtual.data.color, 40),
        breed: text(virtual.data.breed, 40),
        country: null,
        breeder: null,
        sire: parentForDisplay(name, virtual.data.sire) || null,
        dam: parentForDisplay(name, virtual.data.dam) || null,
        broodmareSire: null,
        racingHorseId: null,
        ownerHorseId: null,
      };
      horse.lookupKeys = lookupKeysFor(raw, horse);
      return { horse: await fillFromFormFav(horse), error: null };
    }
    return { horse: null, error: null };
  }

  const card = await publicHorse(raw).catch(() => null);
  const race = parseRaceKey(raw);
  const tokenName = publicHorseName(raw);
  const name = card?.name || race?.name || tokenName || "";
  if (!name && !card) return { horse: null, error: null };
  const foalingYear = card?.foalYear ?? null;
  const racingMatch = name ? await uniqueRacingByName(name, foalingYear) : null;
  if (racingMatch) {
    const horse = fromRacing(racingMatch);
    horse.lookupKeys = lookupKeysFor(raw, horse);
    return { horse, error: null };
  }
  if (!card && !name) return { horse: null, error: null };
  const horse: ResolvedCatalogHorse = {
    kind: "race_data",
    id: raw,
    horseKey: catalogHorseKey(raw, name || raw, foalingYear),
    lookupKeys: [],
    name: name || raw,
    foalingYear,
    sex: card?.sex || null,
    color: card?.color || null,
    breed: card?.breed || null,
    country: null,
    breeder: null,
    sire: card?.sire ? parentForDisplay(name, card.sire) || null : null,
    dam: card?.dam ? parentForDisplay(name, card.dam) || null : null,
    broodmareSire: card?.damSire || null,
    racingHorseId: null,
    ownerHorseId: null,
  };
  horse.lookupKeys = lookupKeysFor(raw, horse);
  return { horse: await fillFromFormFav(horse), error: null };
}

function decodeURIComponentSafe(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pageFromRow(row: Row): HorseCatalogPageRow {
  return {
    id: String(row.id),
    horseKey: String(row.horse_key),
    horseName: String(row.horse_name),
    officialPdfUrl: httpsUrl(row.official_pdf_url),
    catalogData: row.catalog_data && typeof row.catalog_data === "object" && !Array.isArray(row.catalog_data) ? (row.catalog_data as Record<string, unknown>) : {},
    requestedByUserId: text(row.requested_by_user_id, 80),
    generatedAt: String(row.generated_at),
    updatedAt: String(row.updated_at),
  };
}

export async function readSavedCatalogPage(horse: ResolvedCatalogHorse): Promise<{ page: HorseCatalogPageRow | null; missing: boolean; error: DbError }> {
  for (const key of horse.lookupKeys) {
    const found = await supabase.from(TABLE).select("*").eq("horse_key", key).maybeSingle();
    if (found.error) {
      if (missingTable(found.error)) return { page: null, missing: true, error: null };
      return { page: null, missing: false, error: found.error };
    }
    if (found.data) return { page: pageFromRow(found.data as Row), missing: false, error: null };
  }
  const byName = await supabase.from(TABLE).select("*").ilike("horse_name", horse.name).limit(20);
  if (byName.error) {
    if (missingTable(byName.error)) return { page: null, missing: true, error: null };
    return { page: null, missing: false, error: byName.error };
  }
  const year = horse.foalingYear;
  const match = ((byName.data ?? []) as Row[]).find((row) => {
    if (auctionNameKey(row.horse_name) !== auctionNameKey(horse.name)) return false;
    const data = row.catalog_data && typeof row.catalog_data === "object" ? (row.catalog_data as Row) : {};
    const savedYear = yearOf(data.foalingYear);
    return year == null || savedYear == null || savedYear === year;
  });
  return { page: match ? pageFromRow(match) : null, missing: false, error: null };
}

type SaleFact = {
  saleName: string | null;
  saleDate: string | null;
  hip: string | null;
  status: string | null;
  price: number | null;
  currency: string | null;
  buyer: string | null;
  consignor: string | null;
  officialPdfUrl: string | null;
  source: string;
};

async function auctionSalesFor(horse: ResolvedCatalogHorse): Promise<{ sales: SaleFact[]; officialPdfUrl: string | null; hip: Row | null; error: DbError }> {
  const sales: SaleFact[] = [];
  let officialPdfUrl: string | null = null;
  let hipRow: Row | null = null;
  const hipIds = new Set<string>();

  const historyColumn = horse.ownerHorseId && !horse.racingHorseId ? "owner_horse_id" : horse.racingHorseId ? "horse_id" : null;
  const historyId = horse.racingHorseId ?? horse.ownerHorseId;
  if (historyColumn && historyId) {
    const history = await supabase.from("sales_history").select("hip_id,sale_id,sale_date,hip,status,price,currency,buyer,consignor,source").eq(historyColumn, historyId).limit(50);
    if (history.error && !schemaMissing(history.error)) return { sales, officialPdfUrl, hip: hipRow, error: history.error };
    for (const row of (history.data ?? []) as Row[]) hipIds.add(String(row.hip_id));
    const matches = await supabase.from("hip_matches").select("hip_id").eq(historyColumn, historyId).eq("confirmed", true).eq("rejected", false).limit(50);
    if (matches.error && !schemaMissing(matches.error)) return { sales, officialPdfUrl, hip: hipRow, error: matches.error };
    for (const row of (matches.data ?? []) as Row[]) hipIds.add(String(row.hip_id));
  }

  const name = auctionNameKey(horse.name);
  if (name) {
    const hips = await supabase
      .from("auction_hips")
      .select("id,sale_id,hip,horse_name,name_key,sire,dam,damsire,foaling_year,sex,color,consignor,source_pdf_url,sire_summary,dam_produce,family_black_type")
      .eq("name_key", name)
      .limit(40);
    if (hips.error && !schemaMissing(hips.error)) return { sales, officialPdfUrl, hip: hipRow, error: hips.error };
    for (const row of (hips.data ?? []) as Row[]) {
      const year = yearOf(row.foaling_year);
      if (horse.foalingYear && year && year !== horse.foalingYear) continue;
      hipIds.add(String(row.id));
      if (!hipRow) hipRow = row;
    }
  }

  if (hipIds.size) {
    const hips = await supabase
      .from("auction_hips")
      .select("id,sale_id,hip,horse_name,sire,dam,damsire,foaling_year,sex,color,consignor,source_pdf_url,sire_summary,dam_produce,family_black_type")
      .in("id", [...hipIds])
      .limit(50);
    if (hips.error && !schemaMissing(hips.error)) return { sales, officialPdfUrl, hip: hipRow, error: hips.error };
    const saleIds = [...new Set(((hips.data ?? []) as Row[]).map((row) => String(row.sale_id)))];
    const salesRows = saleIds.length ? await supabase.from("auction_sales").select("id,name,start_date,catalog_url,year").in("id", saleIds).limit(50) : { data: [], error: null };
    if (salesRows.error && !schemaMissing(salesRows.error)) return { sales, officialPdfUrl, hip: hipRow, error: salesRows.error };
    const saleById = new Map(((salesRows.data ?? []) as Row[]).map((row) => [String(row.id), row]));
    const history = historyColumn && historyId
      ? await supabase.from("sales_history").select("hip_id,sale_date,hip,status,price,currency,buyer,consignor,source").eq(historyColumn, historyId).limit(50)
      : { data: [], error: null };
    const historyByHip = new Map(((history.data ?? []) as Row[]).map((row) => [String(row.hip_id), row]));
    for (const hip of (hips.data ?? []) as Row[]) {
      if (!hipRow) hipRow = hip;
      const sale = saleById.get(String(hip.sale_id));
      const result = historyByHip.get(String(hip.id));
      const pdf = httpsUrl(hip.source_pdf_url) ?? httpsUrl(sale?.catalog_url);
      if (pdf && !officialPdfUrl) officialPdfUrl = pdf;
      sales.push({
        saleName: text(sale?.name, 160),
        saleDate: text(result?.sale_date ?? sale?.start_date, 10),
        hip: text(result?.hip ?? hip.hip, 8),
        status: text(result?.status, 20),
        price: result?.price == null || result?.price === "" ? null : Number(result.price),
        currency: text(result?.currency, 3),
        buyer: text(result?.buyer, 160),
        consignor: text(result?.consignor ?? hip.consignor, 160),
        officialPdfUrl: pdf,
        source: text(result?.source, 32) ?? "auction_hips",
      });
    }
  }

  if (!officialPdfUrl) {
    const indexRows: Row[] = [];
    if (name) {
      const byName = await supabase
        .from("auction_hip_index")
        .select("catalog_url,source_url,foaling_year,sale_name,sale_date,hip,sire,dam,name_key,registered_name")
        .eq("name_key", name)
        .limit(20);
      if (byName.error && !schemaMissing(byName.error) && !/name_key|registered_name/.test(String(byName.error.message ?? "")))
        return { sales, officialPdfUrl, hip: hipRow, error: byName.error };
      if (!byName.error) indexRows.push(...((byName.data ?? []) as Row[]));
    }
    if (horse.sire && horse.dam) {
      const keyed = await supabase
        .from("auction_hip_index")
        .select("catalog_url,source_url,foaling_year,sale_name,sale_date,hip,sire,dam,sire_key,dam_key")
        .eq("sire_key", auctionNameKey(horse.sire))
        .eq("dam_key", auctionNameKey(horse.dam))
        .limit(20);
      if (keyed.error && !schemaMissing(keyed.error)) return { sales, officialPdfUrl, hip: hipRow, error: keyed.error };
      indexRows.push(...((keyed.data ?? []) as Row[]));
    }
    for (const row of indexRows) {
      const year = yearOf(row.foaling_year);
      if (horse.foalingYear && year && year !== horse.foalingYear) continue;
      const pdf = httpsUrl(row.catalog_url) ?? httpsUrl(row.source_url);
      if (pdf && !officialPdfUrl) officialPdfUrl = pdf;
      if (!sales.some((sale) => sale.hip === text(row.hip, 8) && sale.saleName === text(row.sale_name, 160))) {
        sales.push({
          saleName: text(row.sale_name, 160),
          saleDate: text(row.sale_date, 10),
          hip: text(row.hip, 8),
          status: null,
          price: null,
          currency: null,
          buyer: null,
          consignor: null,
          officialPdfUrl: pdf,
          source: "auction_hip_index",
        });
      }
    }
  }

  sales.sort((a, b) => (b.saleDate ?? "").localeCompare(a.saleDate ?? ""));
  return { sales, officialPdfUrl, hip: hipRow, error: null };
}

export async function officialPdfUrlFor(horse: ResolvedCatalogHorse): Promise<{ url: string | null; error: DbError }> {
  const found = await auctionSalesFor(horse);
  return { url: found.officialPdfUrl, error: found.error };
}

type StartFact = {
  date: string | null;
  track: string | null;
  raceName: string | null;
  raceType: string | null;
  grade: number | null;
  finish: number | null;
  earnings: number | null;
  source: string;
};

async function racingStarts(horseId: string): Promise<{ starts: StartFact[]; error: DbError }> {
  const runners = await supabase.from("racing_runners").select("race_id,finish_position,earnings,scratched").eq("horse_id", horseId).limit(200);
  if (runners.error) return { starts: [], error: runners.error };
  const rows = ((runners.data ?? []) as Row[]).filter((row) => !row.scratched);
  if (!rows.length) return { starts: [], error: null };
  const races = await supabase.from("racing_races").select("id,status,day_id,name,race_type,grade").in("id", [...new Set(rows.map((row) => String(row.race_id)))]).limit(200);
  if (races.error) return { starts: [], error: races.error };
  const official = ((races.data ?? []) as Row[]).filter((row) => row.status === "official");
  const days = official.length
    ? await supabase.from("racing_days").select("id,status,race_date,track_id").in("id", [...new Set(official.map((row) => String(row.day_id)))]).limit(200)
    : { data: [], error: null };
  if (days.error) return { starts: [], error: days.error };
  const published = ((days.data ?? []) as Row[]).filter((row) => row.status === "published");
  const trackIds = [...new Set(published.map((row) => String(row.track_id)))];
  const tracks = trackIds.length ? await supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(200) : { data: [], error: null };
  if (tracks.error) return { starts: [], error: tracks.error };
  const dayById = new Map(published.map((row) => [String(row.id), row]));
  const trackById = new Map(((tracks.data ?? []) as Row[]).map((row) => [String(row.id), text(row.name, 80)]));
  const raceById = new Map(official.map((row) => [String(row.id), row]));
  const starts: StartFact[] = [];
  for (const runner of rows) {
    const race = raceById.get(String(runner.race_id));
    if (!race) continue;
    const day = dayById.get(String(race.day_id));
    if (!day) continue;
    starts.push({
      date: text(day.race_date, 10),
      track: trackById.get(String(day.track_id)) ?? null,
      raceName: text(race.name, 100),
      raceType: text(race.race_type, 40),
      grade: typeof race.grade === "number" ? race.grade : null,
      finish: typeof runner.finish_position === "number" ? runner.finish_position : null,
      earnings: runner.earnings == null ? null : Number(runner.earnings),
      source: "racing_runners",
    });
  }
  starts.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return { starts, error: null };
}

async function ownerStarts(horseId: string): Promise<{ starts: StartFact[]; error: DbError }> {
  const records = await supabase.from("owner_horse_records").select("race_date,track,race_name,finish,earnings_cents").eq("horse_id", horseId).limit(200);
  if (records.error) return { starts: [], error: records.error };
  const starts = ((records.data ?? []) as Row[])
    .filter((row) => !/^(?:life[\s-]*time|career|total|overall)\s*earnings$|^earnings$/i.test(String(row.race_name ?? "").trim()))
    .map((row) => ({
      date: text(row.race_date, 10),
      track: text(row.track, 80),
      raceName: text(row.race_name, 120),
      raceType: null,
      grade: null,
      finish: typeof row.finish === "number" ? row.finish : null,
      earnings: row.earnings_cents == null ? null : Math.round(Number(row.earnings_cents) / 100),
      source: "owner_horse_records",
    }));
  starts.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return { starts, error: null };
}

function recordFromStarts(starts: StartFact[]) {
  const ran = starts.filter((start) => start.finish != null);
  if (!ran.length) return null;
  const earningsKnown = ran.filter((start) => typeof start.earnings === "number");
  return {
    starts: ran.length,
    wins: ran.filter((start) => start.finish === 1).length,
    places: ran.filter((start) => start.finish === 2).length,
    shows: ran.filter((start) => start.finish === 3).length,
    earnings: earningsKnown.length ? earningsKnown.reduce((sum, start) => sum + (start.earnings ?? 0), 0) : null,
    currency: earningsKnown.length ? "USD" : null,
    source: ran[0]?.source ?? null,
  };
}

function blackTypeFromStarts(starts: StartFact[]) {
  const stakes = starts.filter((start) => start.raceType === "stakes" && start.finish != null);
  return {
    wins: stakes
      .filter((start) => start.finish === 1)
      .map((start) => ({ raceName: start.raceName, date: start.date, track: start.track, grade: start.grade, source: start.source })),
    places: stakes
      .filter((start) => start.finish === 2 || start.finish === 3)
      .map((start) => ({ raceName: start.raceName, date: start.date, track: start.track, grade: start.grade, finish: start.finish, source: start.source })),
  };
}

async function namedHorseFacts(name: string | null): Promise<{ sire: string | null; dam: string | null; damSire: string | null; pedigree: Record<string, string> }> {
  const empty = { sire: null, dam: null, damSire: null, pedigree: {} as Record<string, string> };
  if (!name) return empty;
  const racing = await supabase.from("racing_horses").select("name,sire,dam,dam_sire").ilike("name", name).limit(5);
  const racingMatch = ((racing.data ?? []) as Row[]).find((row) => auctionNameKey(row.name) === auctionNameKey(name));
  const stallion = await supabase.from("stallions").select("name,pedigree,status").ilike("name", name).limit(5);
  const stallionMatch = ((stallion.data ?? []) as Row[]).find((row) => nameKey(row.name) === nameKey(name) && row.status === "published");
  const pedigree: Record<string, string> = {};
  if (stallionMatch?.pedigree && typeof stallionMatch.pedigree === "object" && !Array.isArray(stallionMatch.pedigree)) {
    for (const [path, value] of Object.entries(stallionMatch.pedigree as Record<string, unknown>)) {
      const named = text(value, 80);
      if (named) pedigree[path] = named;
    }
  }
  return {
    sire: racingMatch ? parentForDisplay(name, racingMatch.sire) || text(pedigree.s, 80) : text(pedigree.s, 80),
    dam: racingMatch ? parentForDisplay(name, racingMatch.dam) || text(pedigree.d, 80) : text(pedigree.d, 80),
    damSire: racingMatch ? text(racingMatch.dam_sire, 80) : text(pedigree.ds, 80),
    pedigree,
  };
}

async function relativesByDam(horse: ResolvedCatalogHorse): Promise<{ siblings: Row[]; produce: Row[] }> {
  const siblings: Row[] = [];
  const produce: Row[] = [];
  const seen = new Set<string>([auctionNameKey(horse.name)]);
  const dam = horse.dam;
  if (dam) {
    const racing = await supabase.from("racing_horses").select("id,name,sire,dam,foaled_year,sex").ilike("dam", dam).limit(40);
    for (const row of (racing.data ?? []) as Row[]) {
      const key = auctionNameKey(row.name);
      if (!key || seen.has(key) || auctionNameKey(row.dam) !== auctionNameKey(dam)) continue;
      seen.add(key);
      siblings.push({
        name: text(row.name, 80),
        sire: text(row.sire, 80),
        foalingYear: yearOf(row.foaled_year),
        sex: text(row.sex, 20),
        source: "racing_horses",
      });
    }
    const owned = await supabase.from("owner_horses").select("id,name,sire,dam,foaled_year,sex,visibility").ilike("dam", dam).limit(40);
    for (const row of (owned.data ?? []) as Row[]) {
      const key = auctionNameKey(row.name);
      if (!key || seen.has(key) || auctionNameKey(row.dam) !== auctionNameKey(dam)) continue;
      if (row.visibility === "private") continue;
      seen.add(key);
      siblings.push({
        name: text(row.name, 80),
        sire: text(row.sire, 80),
        foalingYear: yearOf(row.foaled_year),
        sex: text(row.sex, 20),
        source: "owner_horses",
      });
    }
    const hips = await supabase.from("auction_hips").select("horse_name,sire,dam,foaling_year,sex,dam_key").eq("dam_key", auctionNameKey(dam)).limit(40);
    if (!hips.error) {
      for (const row of (hips.data ?? []) as Row[]) {
        const key = auctionNameKey(row.horse_name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        siblings.push({
          name: text(row.horse_name, 80),
          sire: text(row.sire, 80),
          foalingYear: yearOf(row.foaling_year),
          sex: text(row.sex, 20),
          source: "auction_hips",
        });
      }
    }
  }

  const mare = horse.sex === "mare" || horse.sex === "filly";
  if (mare || !horse.sex) {
    const asDam = horse.name;
    const racing = await supabase.from("racing_horses").select("id,name,sire,dam,foaled_year,sex").ilike("dam", asDam).limit(40);
    const produceSeen = new Set<string>();
    for (const row of (racing.data ?? []) as Row[]) {
      const key = auctionNameKey(row.name);
      if (!key || produceSeen.has(key) || auctionNameKey(row.dam) !== auctionNameKey(asDam)) continue;
      produceSeen.add(key);
      produce.push({
        name: text(row.name, 80),
        sire: text(row.sire, 80),
        foalingYear: yearOf(row.foaled_year),
        sex: text(row.sex, 20),
        source: "racing_horses",
      });
    }
  }
  return { siblings, produce };
}

async function stallionOnFile(sire: string | null) {
  if (!sire) return null;
  const found = await supabase.from("stallions").select("id,name,status,foaled_year,pedigree,race_record,farm,fee_cents,fee_currency").ilike("name", sire).limit(5);
  if (found.error) return null;
  const match = ((found.data ?? []) as Row[]).find((row) => nameKey(row.name) === nameKey(sire) && row.status === "published");
  if (!match) return null;
  const pedigree = match.pedigree && typeof match.pedigree === "object" && !Array.isArray(match.pedigree) ? match.pedigree : {};
  const race = match.race_record && typeof match.race_record === "object" && !Array.isArray(match.race_record) ? match.race_record : null;
  return {
    id: String(match.id),
    name: text(match.name, 80),
    foalingYear: yearOf(match.foaled_year),
    farm: text(match.farm, 80),
    feeCents: typeof match.fee_cents === "number" ? match.fee_cents : match.fee_cents == null ? null : Number(match.fee_cents),
    feeCurrency: text(match.fee_currency, 3),
    pedigree,
    raceRecord: race,
    source: "stallions",
  };
}

function catalogFamilyNotes(hip: Row | null) {
  if (!hip) return { sireSummary: null, damProduce: null, familyBlackType: null };
  const objectOrNull = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length ? value : null);
  const arrayOrNull = (value: unknown) => (Array.isArray(value) && value.length ? value : null);
  return {
    sireSummary: objectOrNull(hip.sire_summary),
    damProduce: objectOrNull(hip.dam_produce),
    familyBlackType: arrayOrNull(hip.family_black_type),
  };
}

/** Assemble a catalog page from stored Stayblz facts only. */
export async function assembleCatalogData(horse: ResolvedCatalogHorse): Promise<{ data: Record<string, unknown>; officialPdfUrl: string | null; error: DbError }> {
  const notes: string[] = [];
  const auction = await auctionSalesFor(horse);
  if (auction.error) return { data: {}, officialPdfUrl: null, error: auction.error };

  let starts: StartFact[] = [];
  if (horse.racingHorseId) {
    const racing = await racingStarts(horse.racingHorseId);
    if (racing.error) return { data: {}, officialPdfUrl: auction.officialPdfUrl, error: racing.error };
    starts = racing.starts;
  } else if (horse.ownerHorseId) {
    const owned = await ownerStarts(horse.ownerHorseId);
    if (owned.error) return { data: {}, officialPdfUrl: auction.officialPdfUrl, error: owned.error };
    starts = owned.starts;
  }
  if (!starts.length && horse.name) {
    const race = parseRaceKey(horse.id);
    const codes = race ? [race.code] : (["gallops", "harness"] as const);
    for (const code of codes) {
      const history = await loadPublicHorseHistory(code, horse.name).catch(() => null);
      const finished = (history?.races ?? []).filter((row) => row.status === "finished" && row.finishPosition != null);
      if (!finished.length) continue;
      starts = finished.map((row) => ({
        date: row.date,
        track: row.track,
        raceName: row.raceClass,
        raceType: null,
        grade: null,
        finish: row.finishPosition,
        earnings: null,
        source: "stored_race_history",
      }));
      break;
    }
  }

  const raceRecord = recordFromStarts(starts);
  const blackType = blackTypeFromStarts(starts);
  const sireFacts = await namedHorseFacts(horse.sire);
  const damFacts = await namedHorseFacts(horse.dam);
  const broodmareSire = horse.broodmareSire ?? damFacts.sire ?? text(auction.hip?.damsire, 80);
  const relatives = await relativesByDam(horse);
  const stallion = await stallionOnFile(horse.sire);
  const family = catalogFamilyNotes(auction.hip);

  const generations: Record<string, string | null> = {
    s: horse.sire,
    d: horse.dam,
    ds: broodmareSire,
    ss: sireFacts.sire,
    sd: sireFacts.dam,
    dd: damFacts.dam,
  };
  for (const [path, value] of Object.entries(sireFacts.pedigree)) generations[`s${path}`] = generations[`s${path}`] ?? value;
  for (const [path, value] of Object.entries(damFacts.pedigree)) generations[`d${path}`] = generations[`d${path}`] ?? value;
  for (const key of Object.keys(generations)) {
    if (!generations[key]) generations[key] = null;
  }

  if (!horse.sire) notes.push("Sire is not on file.");
  else notes.push(`Sire on file: ${horse.sire}.`);
  if (!horse.dam) notes.push("Dam is not on file.");
  else notes.push(`Dam on file: ${horse.dam}.`);
  if (!broodmareSire) notes.push("Broodmare sire is not on file.");
  else notes.push(`Broodmare sire on file: ${broodmareSire}.`);
  if (!sireFacts.sire && !sireFacts.dam) notes.push("Second-generation sire-side ancestors are not on file.");
  if (!damFacts.sire && !damFacts.dam) notes.push("Second-generation dam-side ancestors are not fully on file.");
  if (!raceRecord) notes.push("No official published starts, wins, places, shows, or earnings are on file.");
  else notes.push(`Race record on file: ${raceRecord.starts} starts, ${raceRecord.wins} wins, ${raceRecord.places} places, ${raceRecord.shows} shows.`);
  if (!blackType.wins.length && !blackType.places.length) notes.push("No stakes wins or stakes placings from official Stayblz results are on file.");
  if (!relatives.siblings.length) notes.push("No siblings sharing this dam are on file.");
  else notes.push(`${relatives.siblings.length} sibling${relatives.siblings.length === 1 ? "" : "s"} sharing this dam ${relatives.siblings.length === 1 ? "is" : "are"} on file.`);
  if (!relatives.produce.length) notes.push("No produce for this horse is on file.");
  if (!auction.sales.length) notes.push("No auction or hip sales history is on file.");
  else notes.push(`${auction.sales.length} auction or hip sale row${auction.sales.length === 1 ? "" : "s"} ${auction.sales.length === 1 ? "is" : "are"} on file.`);
  if (!auction.officialPdfUrl) notes.push("No official sales catalog PDF is on file for this horse.");
  else notes.push("An official sales catalog PDF is on file.");
  if (!horse.breeder) notes.push("Breeder is not on file.");
  if (!stallion) notes.push("This sire is not a published Stayblz stallion.");
  notes.push("Stayblz does not invent black type, race records, pedigree ancestors, breeders, or produce.");

  const data = {
    horseId: horse.id,
    horseKey: horse.horseKey,
    horseName: horse.name,
    foalingYear: horse.foalingYear,
    sex: horse.sex,
    color: horse.color,
    breed: horse.breed,
    country: horse.country,
    breeder: horse.breeder,
    header: [horse.color, horse.sex, horse.foalingYear ? `foaled ${horse.foalingYear}` : null].filter(Boolean).join(" ") || null,
    pedigreeLine: horse.sire && horse.dam ? `${horse.sire} × ${horse.dam}${broodmareSire ? ` (${broodmareSire})` : ""}` : horse.sire || horse.dam,
    pedigree: {
      sire: horse.sire,
      dam: horse.dam,
      broodmareSire,
      sireSire: generations.ss,
      sireDam: generations.sd,
      damSire: broodmareSire,
      damDam: generations.dd,
      generations,
    },
    raceRecord,
    starts,
    blackType,
    siblings: relatives.siblings,
    produce: relatives.produce,
    sales: auction.sales,
    officialPdfUrl: auction.officialPdfUrl,
    stallion,
    catalogFamily: family,
    dataNotes: notes,
    sources: ["Stayblz database"],
  };
  return { data, officialPdfUrl: auction.officialPdfUrl, error: null };
}

export async function saveCatalogPage(input: {
  horse: ResolvedCatalogHorse;
  catalogData: Record<string, unknown>;
  officialPdfUrl: string | null;
  requestedByUserId: string | null;
  existingId?: string | null;
}): Promise<{ page: HorseCatalogPageRow | null; missing: boolean; error: DbError }> {
  const now = new Date().toISOString();
  const row = {
    horse_key: input.horse.horseKey,
    horse_name: input.horse.name,
    official_pdf_url: input.officialPdfUrl,
    catalog_data: input.catalogData,
    requested_by_user_id: input.requestedByUserId,
    generated_at: now,
    updated_at: now,
  };
  if (input.existingId) {
    const updated = await supabase.from(TABLE).update(row).eq("id", input.existingId).select("*").maybeSingle();
    if (updated.error) {
      if (missingTable(updated.error)) return { page: null, missing: true, error: null };
      return { page: null, missing: false, error: updated.error };
    }
    if (updated.data) return { page: pageFromRow(updated.data as Row), missing: false, error: null };
  }
  const saved = await supabase.from(TABLE).upsert(row, { onConflict: "horse_key" }).select("*").maybeSingle();
  if (saved.error) {
    if (missingTable(saved.error)) return { page: null, missing: true, error: null };
    return { page: null, missing: false, error: saved.error };
  }
  return { page: saved.data ? pageFromRow(saved.data as Row) : null, missing: false, error: saved.data ? null : { message: "save failed" } };
}

export function catalogPageUnavailable() {
  return {
    error: "Saved horse catalog pages aren't set up on this database yet.",
    code: "catalog_page_unavailable",
  };
}

export { otherError };
