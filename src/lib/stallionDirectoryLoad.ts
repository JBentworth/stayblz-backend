/**
 * Public stallion directory from table reads. stallions_search used to call
 * stallion_runner_count for every card, and each count scanned racing_horses
 * through stallion_key(sire) plus racing_horse_public per horse.
 */
import { stallionKey, type searchInput } from "./stallionInput";
import { fetchAll, fetchInChunksAll, supabase } from "./pageQuery";
import { yieldLoop } from "./yieldLoop";

const STALLION_CARD_COLUMNS = "id,name,breed,foaled_year,color,height_in,country,pedigree,farm,farm_id,location,region,season_year,fee_cents,fee_currency,fee_terms,availability,methods,first_season,owner_name,owner_id,race_record,discipline,featured_until,claimed,status,source,source_url,source_updated_at,photo_url,photo_credit,photo_license_url,photo_page_url,photo_source,published_at,updated_at";

type DirectoryTables = {
  at: number;
  stallions: Row[];
  saves: Row[];
  views: Row[];
  files: Row[];
  claims: Row[];
};
let directoryTables: DirectoryTables | null = null;
let directoryTablesLoad: Promise<DirectoryTables> | null = null;
const DIRECTORY_TABLE_TTL_MS = 30_000;

// Bumped when an edit clears the tables, so a refresh that started earlier can't put the old rows back.
let directoryGeneration = 0;

export function clearStallionDirectoryTables() {
  directoryGeneration += 1;
  directoryTables = null;
  directoryTablesLoad = null;
}

/** Warm published Stallion Directory rows, or null when the cache is cold. */
export function peekPublishedStallionRows() {
  if (!directoryTables) return null;
  if (Date.now() - directoryTables.at >= DIRECTORY_TABLE_TTL_MS) return null;
  return directoryTables.stallions;
}

async function loadDirectoryTables(): Promise<DirectoryTables> {
  const cacheOn = process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
  if (cacheOn && directoryTables && Date.now() - directoryTables.at < DIRECTORY_TABLE_TTL_MS) return directoryTables;
  // Expired (not cleared by an edit): answer with the last rows and refresh behind them, so a search never waits
  // on a full reload (the route gives up after 6 s and says "temporarily unavailable").
  if (cacheOn && directoryTables) {
    if (!directoryTablesLoad) void startDirectoryTablesLoad().catch((error) => console.error("[stallions] directory refresh failed", error?.message ?? error));
    return directoryTables;
  }
  if (cacheOn && directoryTablesLoad) return directoryTablesLoad;
  return startDirectoryTablesLoad();
}

function startDirectoryTablesLoad(): Promise<DirectoryTables> {
  const cacheOn = process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
  const generation = directoryGeneration;
  const work = (async () => {
    const [stallions, saves, views, files, claims] = await Promise.all([
      fetchAll<Row>(() => supabase.from("stallions").select(STALLION_CARD_COLUMNS).eq("status", "published")),
      fetchAll<Row>(() => supabase.from("stallion_saves").select("stallion_id,account_id")),
      fetchAll<Row>(() => supabase.from("stallion_views").select("stallion_id,views,day").gte("day", new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10))),
      fetchAll<Row>(() => supabase.from("stallion_files").select("id,stallion_id,kind,poster_key,position,created_at,owner_id")),
      fetchAll<Row>(() => supabase.from("stallion_claims").select("stallion_id,farm_id,status,scope").eq("status", "pending")),
    ]);
    await yieldLoop();
    const next = { at: Date.now(), stallions, saves, views, files, claims };
    if (cacheOn && generation === directoryGeneration) directoryTables = next;
    return next;
  })();
  if (!cacheOn) return work;
  const load = work.finally(() => {
    if (directoryTablesLoad === load) directoryTablesLoad = null;
  });
  directoryTablesLoad = load;
  return load;
}

type Row = Record<string, unknown>;
type Query = ReturnType<typeof searchInput>;

const PAGE = 24;
const text = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));
const num = (value: unknown) => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};

let runnerCache: { at: number; counts: Map<string, number> } | null = null;
let runnerLoad: Promise<Map<string, number>> | null = null;
const RUNNER_TTL_MS = 5 * 60_000;

function likeMatch(hay: string, needle: string) {
  return hay.toLowerCase().includes(needle.toLowerCase());
}

function emptyFarmContact() {
  return {
    id: null,
    name: "",
    phone: "",
    email: "",
    website: "",
    facebook: "",
    instagram: "",
    x: "",
    youtube: "",
    location: "",
    region: "",
    claimed: false,
  };
}

function farmContact(farm: Row | undefined, stallion: Row) {
  if (!stallion.farm_id) {
    return { ...emptyFarmContact(), name: text(stallion.farm), location: text(stallion.location), region: text(stallion.region) };
  }
  if (!farm) return emptyFarmContact();
  return {
    id: farm.id ?? null,
    name: text(farm.name),
    phone: text(farm.phone),
    email: text(farm.email),
    website: text(farm.website),
    facebook: text(farm.facebook),
    instagram: text(farm.instagram),
    x: text(farm.x_url),
    youtube: text(farm.youtube),
    location: text(farm.location),
    region: text(farm.region),
    claimed: farm.owner_id != null,
  };
}

function externalPhoto(stallion: Row, files: Row[]) {
  if (!text(stallion.photo_url).trim()) return null;
  if (stallion.owner_id && files.some((file) => file.kind === "photo" && file.owner_id === stallion.owner_id)) return null;
  return {
    url: stallion.photo_url,
    credit: text(stallion.photo_credit).trim() || null,
    licenseUrl: text(stallion.photo_license_url).trim() || null,
    pageUrl: text(stallion.photo_page_url).trim() || null,
    source: text(stallion.photo_source).trim() || null,
  };
}

function refreshRunnerCounts() {
  if (!runnerLoad) {
    void startRunnerCountLoad().catch((error) => console.error("[stallions] runner count refresh failed", error?.message ?? error));
  }
}

let runnerCountsReadyForTest: boolean | null = null;

/** Tests: pretend the first runner-count scan has or has not finished. */
export function setRunnerCountsReadyForTest(value: boolean | null) {
  runnerCountsReadyForTest = value;
}

/** True once the first runner-count scan has finished. */
export function runnerCountsReady() {
  if (runnerCountsReadyForTest != null) return runnerCountsReadyForTest;
  return !!runnerCache;
}

/** Remember a directory page only after runner counts exist. Tests keep the old remember path unless a test forces the cold state. */
export function directoryPageCacheReady() {
  if (runnerCountsReady()) return true;
  return process.env.NODE_ENV === "test" && runnerCountsReadyForTest == null;
}

async function publicRunnerCounts(waitForFirst = false) {
  const cacheOn = process.env.NODE_ENV !== "test";
  if (cacheOn && runnerCache && Date.now() - runnerCache.at < RUNNER_TTL_MS) return runnerCache.counts;
  // The count walks every published race day, race and runner (tens of seconds). Keep answering with the last
  // counts while it refreshes. The first search after a restart must not wait either: that wait exceeded the
  // directory timeout and returned 503 for every cold filter.
  if (cacheOn && runnerCache) {
    refreshRunnerCounts();
    return runnerCache.counts;
  }
  if (cacheOn && !waitForFirst) {
    refreshRunnerCounts();
    return runnerCache?.counts ?? new Map<string, number>();
  }
  if (cacheOn && runnerLoad) return runnerLoad;
  return startRunnerCountLoad();
}

/** Warm-up waits for the first runner-count scan so saved directory pages include real counts. */
export async function warmPublicRunnerCounts() {
  await publicRunnerCounts(true);
}

function startRunnerCountLoad(): Promise<Map<string, number>> {
  const cacheOn = process.env.NODE_ENV !== "test";
  const work = (async () => {
    const now = new Date().toISOString();
    const days = await fetchAll<Row>(() =>
      supabase.from("racing_days").select("id,status,published_at").eq("status", "published").lte("published_at", now),
    );
    const dayIds = days.map((day) => text(day.id));
    const races = dayIds.length
      ? await fetchInChunksAll<Row>(dayIds, (chunk) => supabase.from("racing_races").select("id,day_id").in("day_id", chunk))
      : [];
    const raceIds = races.map((race) => text(race.id));
    const [runners, workouts] = await Promise.all([
      raceIds.length
        ? fetchInChunksAll<Row>(raceIds, (chunk) => supabase.from("racing_runners").select("horse_id").in("race_id", chunk))
        : Promise.resolve([] as Row[]),
      fetchAll<Row>(() => supabase.from("racing_workouts").select("horse_id,status,published_at").eq("status", "published").lte("published_at", now)),
    ]);
    const publicIds = [...new Set<string>([
      ...runners.map((row) => text(row.horse_id)),
      ...workouts.map((row) => text(row.horse_id)),
    ].filter(Boolean))];
    const horses = publicIds.length
      ? await fetchInChunksAll<Row>(publicIds, (chunk) => supabase.from("racing_horses").select("id,sire").in("id", chunk))
      : [];
    const counts = new Map<string, number>();
    for (const horse of horses) {
      const key = stallionKey(text(horse.sire));
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    await yieldLoop();
    if (cacheOn) runnerCache = { at: Date.now(), counts };
    return counts;
  })();
  if (!cacheOn) return work;
  runnerLoad = work.finally(() => {
    runnerLoad = null;
  });
  return runnerLoad;
}

function matches(stallion: Row, q: Query, savedIds: Set<string>, videoIds: Set<string>, runners: number) {
  if (q.breed && stallion.breed !== q.breed) return false;
  if (q.discipline) {
    const discipline = text(stallion.discipline);
    if (discipline !== q.discipline && !(q.discipline === "racing" && discipline === "")) return false;
  }
  if (q.region && stallion.region !== q.region && !text(stallion.region).startsWith(`${q.region}-`)) return false;
  if (q.availability) {
    const availability = text(stallion.availability);
    if (q.availability === "open") {
      if (availability !== "open" && availability !== "limited") return false;
    } else if (availability !== q.availability) return false;
  }
  if (q.method && !(Array.isArray(stallion.methods) && stallion.methods.includes(q.method))) return false;
  const feeMin = q.feeMin ? Number(q.feeMin) : null;
  const feeMax = q.feeMax ? Number(q.feeMax) : null;
  const fee = stallion.fee_cents == null ? null : Number(stallion.fee_cents);
  if (feeMin != null && !((stallion.fee_currency === "USD" && fee != null && fee >= feeMin) || (q.privateFee && fee == null))) return false;
  if (feeMax != null && !((stallion.fee_currency === "USD" && fee != null && fee <= feeMax) || (q.privateFee && fee == null))) return false;
  if (q.privateFee && feeMin == null && feeMax == null && fee != null) return false;
  const pedigree = stallion.pedigree && typeof stallion.pedigree === "object" ? (stallion.pedigree as Record<string, unknown>) : {};
  if (q.sire && stallionKey(text(pedigree.s)) !== stallionKey(q.sire)) return false;
  if (q.ancestor) {
    const wanted = stallionKey(q.ancestor);
    const hit = Object.values(pedigree).some((value) => stallionKey(text(value)) === wanted);
    if (!hit) return false;
  }
  if (q.saved && !savedIds.has(text(stallion.id))) return false;
  if (q.video && !videoIds.has(text(stallion.id))) return false;
  if (q.q) {
    const needle = q.q;
    const hay = [stallion.name, stallion.farm, stallion.location, pedigree.s].map(text).join(" ");
    if (!likeMatch(hay, needle)) return false;
  }
  if (q.inData && runners <= 0) return false;
  return true;
}

function sortRows(rows: Array<Row & { saves_n: number; views_n: number; runners_n: number; featured_now: boolean }>, sort: string) {
  return [...rows].sort((a, b) => {
    if (sort === "popular") {
      const featured = Number(b.featured_now) - Number(a.featured_now);
      if (featured) return featured;
      const score = b.saves_n * 5 + b.views_n - (a.saves_n * 5 + a.views_n);
      if (score) return score;
    }
    if (sort === "fee-asc" || sort === "fee-desc") {
      const rank = (row: typeof a) => (row.fee_cents == null ? 2 : row.fee_currency === "USD" ? 0 : 1);
      const feeRank = rank(a) - rank(b);
      if (feeRank) return feeRank;
      const currency = text(a.fee_currency).localeCompare(text(b.fee_currency));
      if (currency) return currency;
      const feeA = a.fee_cents == null ? (sort === "fee-asc" ? Number.MAX_SAFE_INTEGER : -1) : Number(a.fee_cents);
      const feeB = b.fee_cents == null ? (sort === "fee-asc" ? Number.MAX_SAFE_INTEGER : -1) : Number(b.fee_cents);
      if (feeA !== feeB) return sort === "fee-asc" ? feeA - feeB : feeB - feeA;
    }
    if (sort === "name") {
      const names = text(a.name).toLowerCase().localeCompare(text(b.name).toLowerCase());
      if (names) return names;
    }
    if (sort === "runners" && b.runners_n !== a.runners_n) return b.runners_n - a.runners_n;
    if (sort === "young") {
      const year = (row: typeof a) => num(row.first_season) || num(row.foaled_year) + 4;
      if (year(b) !== year(a)) return year(b) - year(a);
    }
    const published = text(b.published_at).localeCompare(text(a.published_at));
    if (published) return published;
    return text(a.id).localeCompare(text(b.id));
  });
}

export async function loadStallionDirectoryFast(who: string, q: Query) {
  const page = Math.max(0, Math.min(Number(q.page) || 0, 200));
  const { stallions, saves, views, files, claims } = await loadDirectoryTables();
  const needsRunners = q.inData || q.sort === "runners";
  const runnerCounts = await publicRunnerCounts(needsRunners);
  const savesBy = new Map<string, number>();
  const savedIds = new Set<string>();
  for (const row of saves) {
    const id = text(row.stallion_id);
    savesBy.set(id, (savesBy.get(id) ?? 0) + 1);
    if (who && row.account_id === who) savedIds.add(id);
  }
  const cutoff = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const viewsBy = new Map<string, number>();
  for (const row of views) {
    if (text(row.day) <= cutoff) continue;
    const id = text(row.stallion_id);
    viewsBy.set(id, (viewsBy.get(id) ?? 0) + num(row.views));
  }
  const filesBy = new Map<string, Row[]>();
  const videoIds = new Set<string>();
  for (const file of files) {
    const id = text(file.stallion_id);
    const list = filesBy.get(id) ?? [];
    list.push(file);
    filesBy.set(id, list);
    if (file.kind === "video") videoIds.add(id);
  }
  const pendingStallions = new Set(claims.filter((row) => row.scope === "stallion").map((row) => text(row.stallion_id)));
  const pendingFarms = new Set(claims.filter((row) => row.scope === "farm").map((row) => text(row.farm_id)));

  const decorated = stallions.map((stallion) => {
    const runners = runnerCounts.get(stallionKey(text(stallion.name))) ?? 0;
    return {
      ...stallion,
      saves_n: savesBy.get(text(stallion.id)) ?? 0,
      views_n: viewsBy.get(text(stallion.id)) ?? 0,
      runners_n: runners,
      featured_now: !!stallion.featured_until && text(stallion.featured_until) > new Date().toISOString(),
    };
  });
  const kept = decorated.filter((stallion) => matches(stallion, q, savedIds, videoIds, stallion.runners_n));
  const ordered = sortRows(kept, q.sort || "popular");
  const slice = ordered.slice(page * PAGE, (page + 1) * PAGE);
  const farmIds = [...new Set(slice.map((row) => text(row.farm_id)).filter(Boolean))];
  const farms = farmIds.length
    ? await fetchInChunksAll<Row>(farmIds, (chunk) =>
        supabase.from("stallion_farms").select("id,name,phone,email,website,facebook,instagram,x_url,youtube,location,region,owner_id").in("id", chunk),
      )
    : [];
  const farmById = new Map(farms.map((farm) => [text(farm.id), farm]));

  const cards = slice.map((stallion) => {
    const media = (filesBy.get(text(stallion.id)) ?? [])
      .filter((file) => file.kind === "photo" || file.kind === "video")
      .sort((a, b) => num(a.position) - num(b.position) || text(a.created_at).localeCompare(text(b.created_at)));
    const cover = media[0]
      ? { id: media[0].id, kind: media[0].kind, poster: media[0].poster_key != null }
      : null;
    const photo = externalPhoto(stallion, filesBy.get(text(stallion.id)) ?? []);
    const claimed = stallion.claimed !== false;
    return {
      id: stallion.id,
      name: stallion.name,
      breed: stallion.breed,
      foaled: stallion.foaled_year,
      color: stallion.color,
      heightIn: stallion.height_in,
      country: stallion.country,
      sire: text((stallion.pedigree as Record<string, unknown> | undefined)?.s),
      dam: text((stallion.pedigree as Record<string, unknown> | undefined)?.d),
      damSire: text((stallion.pedigree as Record<string, unknown> | undefined)?.ds),
      farm: stallion.farm,
      location: stallion.location,
      region: stallion.region,
      seasonYear: stallion.season_year,
      fee: stallion.fee_cents,
      feeCurrency: stallion.fee_currency,
      feeTerms: stallion.fee_terms,
      availability: stallion.availability,
      methods: stallion.methods,
      firstSeason: stallion.first_season,
      ownerName: claimed ? stallion.owner_name : "",
      raceRecord: stallion.race_record,
      discipline: stallion.discipline ?? "",
      featured: stallion.featured_now,
      saves: stallion.saves_n,
      saved: !!who && savedIds.has(text(stallion.id)),
      mine: !!who && claimed && stallion.owner_id === who,
      status: stallion.status,
      unclaimed: !claimed,
      listedBy: claimed ? "owner" : "stayblz",
      claimPending: !claimed && (pendingStallions.has(text(stallion.id)) || (stallion.farm_id != null && pendingFarms.has(text(stallion.farm_id)))),
      farmContact: farmContact(farmById.get(text(stallion.farm_id)), stallion),
      source: stallion.source,
      sourceUrl: stallion.source_url,
      sourceUpdatedAt: stallion.source_updated_at,
      photo,
      cover,
      photoCount: (filesBy.get(text(stallion.id)) ?? []).filter((file) => file.kind === "photo").length,
      videoCount: (filesBy.get(text(stallion.id)) ?? []).filter((file) => file.kind === "video").length,
      publishedAt: stallion.published_at,
      updatedAt: stallion.updated_at,
      runners: stallion.runners_n,
    };
  });

  const facets =
    page === 0
      ? {
          breeds: countBy(stallions, (row) => text(row.breed)).sort((a, b) => b.count - a.count),
          regions: countBy(stallions, (row) => text(row.region)).sort((a, b) => a.value.localeCompare(b.value)),
          total: stallions.length,
        }
      : undefined;

  return {
    stallions: cards,
    total: ordered.length,
    page,
    more: ordered.length > (page + 1) * PAGE,
    facets,
  };
}

function countBy(rows: Row[], keyOf: (row: Row) => string) {
  const map = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return [...map.entries()].map(([value, count]) => ({ value, count }));
}

/** Saved and owned stallion ids for one viewer, from the shared directory tables. */
export async function directoryViewerFlags(who: string) {
  const savedIds = new Set<string>();
  const mineIds = new Set<string>();
  if (!who) return { savedIds, mineIds };
  const { stallions, saves } = await loadDirectoryTables();
  for (const row of saves) {
    if (row.account_id === who) savedIds.add(text(row.stallion_id));
  }
  for (const stallion of stallions) {
    if (stallion.claimed !== false && stallion.owner_id === who) mineIds.add(text(stallion.id));
  }
  return { savedIds, mineIds };
}

export function clearStallionRunnerCache() {
  runnerCache = null;
  runnerLoad = null;
  clearStallionDirectoryTables();
}
