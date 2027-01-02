/**
 * Stored career summaries and cited public profile facts for owner horses.
 * Owner-entered rows win over public_web. Unknown stays null.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { horseCareerSummaryOn, horsePublicLookupV2On } from "./features";
import { auctionNameKey, hostAllowed } from "./auction/facts";
import { lookupHorsePublic, type HorsePublicLookupResult } from "./horsePublicLookup";
import { emptyFacts, type HorseLookupFacts, type LookupStatus } from "./horsePublicLookupParse";
import { normalizeHorseColor, normalizeSex, stateCodeFromFoaledIn } from "./stayblzAiPublicFacts";
import { allLimited } from "./limitConcurrency";
import { runAsBackground } from "./dbGate";

type Row = Record<string, any>;

export type CareerSummaryView = {
  starts: number | null;
  wins: number | null;
  seconds: number | null;
  thirds: number | null;
  earningsCents: number | null;
  peakFigure: number | null;
  peakFigureSource: string | null;
  source: string | null;
  citations: unknown[];
  status: LookupStatus | "unknown";
};

const SOURCE_RANK: Record<string, number> = { owner: 4, catalog: 3, licensed: 2, public_web: 1 };

function missing(error: { code?: string; message?: string } | null, key: string) {
  if (error && schemaMissing(error)) {
    warnOnce(key, `${key} is not on this database yet.`);
    return true;
  }
  return !!error;
}

export async function loadCareerSummaries(ids: string[]) {
  const map = new Map<string, Row>();
  if (!ids.length || !horseCareerSummaryOn()) return map;
  const { data, error } = await supabase.from("horse_career_summaries").select("*").in("owner_horse_id", ids);
  if (missing(error, "horse_career_summaries")) return map;
  for (const row of data ?? []) {
    const current = map.get(row.owner_horse_id);
    if (!current || (SOURCE_RANK[row.source_kind] ?? 0) >= (SOURCE_RANK[current.source_kind] ?? 0)) map.set(row.owner_horse_id, row);
  }
  return map;
}

export async function loadPublicProfiles(ids: string[]) {
  const map = new Map<string, Row>();
  if (!ids.length || !horsePublicLookupV2On()) return map;
  const { data, error } = await supabase.from("horse_public_profiles").select("*").in("owner_horse_id", ids);
  if (missing(error, "horse_public_profiles")) return map;
  for (const row of data ?? []) map.set(row.owner_horse_id, row);
  return map;
}

export async function loadSeasons(horseId: string) {
  if (!horseCareerSummaryOn()) return [];
  const { data, error } = await supabase.from("horse_career_seasons").select("*").eq("owner_horse_id", horseId).order("year");
  if (missing(error, "horse_career_seasons")) return [];
  const byYear = new Map<number, Row>();
  for (const row of data ?? []) {
    const current = byYear.get(row.year);
    if (!current || (SOURCE_RANK[row.source_kind] ?? 0) >= (SOURCE_RANK[current.source_kind] ?? 0)) byYear.set(row.year, row);
  }
  return [...byYear.values()].map((row) => ({
    year: row.year,
    age: row.age,
    starts: row.starts,
    wins: row.wins,
    seconds: row.seconds,
    thirds: row.thirds,
    earningsCents: row.earnings_cents,
    peakFigure: row.peak_figure,
    source: row.source_kind,
    citations: row.citations ?? [],
  }));
}

export async function loadHighlights(horseId: string) {
  if (!horseCareerSummaryOn()) return { highlights: [] as Row[], stakes: [] as Row[] };
  const { data, error } = await supabase.from("horse_career_highlights").select("*").eq("owner_horse_id", horseId);
  if (missing(error, "horse_career_highlights")) return { highlights: [], stakes: [] };
  const highlights = (data ?? []).filter((row) => row.kind === "highlight").map((row) => ({
    text: row.text, source: row.source_kind, citations: row.citations ?? [],
  }));
  const stakes = (data ?? []).filter((row) => row.kind === "stakes").map((row) => ({
    race: row.race, grade: row.grade, track: row.track, date: row.race_date, finish: row.finish,
    source: row.source_kind, citations: row.citations ?? [],
  }));
  return { highlights, stakes };
}

export function summaryView(row: Row | undefined, status: LookupStatus | "unknown" = "unknown"): CareerSummaryView {
  if (!row) {
    return { starts: null, wins: null, seconds: null, thirds: null, earningsCents: null, peakFigure: null, peakFigureSource: null, source: null, citations: [], status };
  }
  return {
    starts: row.starts ?? null,
    wins: row.wins ?? null,
    seconds: row.seconds ?? null,
    thirds: row.thirds ?? null,
    earningsCents: row.earnings_cents ?? null,
    peakFigure: row.peak_figure ?? null,
    peakFigureSource: row.peak_figure_source ?? null,
    source: row.source_label || row.source_kind,
    citations: row.citations ?? [],
    status: row.starts == null ? "unknown" : "found",
  };
}

function careerStartKeys(horse: { name?: string | null; formfav_name?: string | null; formfav_code?: string | null; formfav_key?: string | null }) {
  const keys = new Set<string>();
  const stored = String(horse.formfav_key ?? "").trim().toLowerCase();
  if (stored.length >= 3) keys.add(stored);
  const name = String(horse.formfav_name || horse.name || "").trim().replace(/\s+/g, " ").toLowerCase();
  if (name) {
    const code = horse.formfav_code === "harness" ? "harness" : "gallops";
    keys.add(`${code}|${name}`);
    if (horse.formfav_code !== "gallops" && horse.formfav_code !== "harness") keys.add(`harness|${name}`);
  }
  return [...keys];
}

async function loadCareerStartRows(horse: { name?: string | null; formfav_name?: string | null; formfav_code?: string | null; formfav_key?: string | null }) {
  const keys = careerStartKeys(horse);
  if (!keys.length) return [] as Row[];
  // horse_key is indexed. An ilike on horse_name cannot use that index and scans the starts table.
  const named = await supabase.from("horse_career_starts").select("finish_position,race_date,horse_name,horse_key").in("horse_key", keys).limit(500);
  if (named.error) return [];
  return (named.data ?? []) as Row[];
}

function applyCareerStartRows(summary: CareerSummaryView, data: Row[]): CareerSummaryView {
  if (!data.length) return summary;
  if (summary.starts != null && summary.starts >= data.length) return summary;
  const starts = data.length;
  const wins = data.filter((row) => row.finish_position === 1).length;
  const seconds = data.filter((row) => row.finish_position === 2).length;
  const thirds = data.filter((row) => row.finish_position === 3).length;
  return {
    ...summary,
    starts,
    wins,
    seconds,
    thirds,
    source: summary.source ?? "Stored career starts",
    status: "found",
  };
}

export async function mergeCareerStarts(
  horse: { name?: string | null; formfav_name?: string | null; formfav_code?: string | null; formfav_key?: string | null },
  summary: CareerSummaryView,
): Promise<CareerSummaryView> {
  return applyCareerStartRows(summary, await loadCareerStartRows(horse));
}

export function applySummaryToStats(
  stats: { starts: number; wins: number; places: number; shows: number; earnings_cents: number; last_race: string | null },
  summary: CareerSummaryView | null,
): { starts: number | null; wins: number | null; places: number | null; shows: number | null; earnings_cents: number | null; last_race: string | null } {
  if (!horseCareerSummaryOn()) return stats;
  if (summary && summary.starts != null) {
    return {
      starts: summary.starts,
      wins: summary.wins ?? 0,
      places: summary.seconds ?? 0,
      shows: summary.thirds ?? 0,
      earnings_cents: summary.earningsCents ?? stats.earnings_cents,
      last_race: stats.last_race,
    };
  }
  if (stats.starts > 0) return stats;
  return { starts: null, wins: null, places: null, shows: null, earnings_cents: null, last_race: stats.last_race };
}

export function sireFactsPresent(details: unknown) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const row = details as Row;
  const offspring = Array.isArray(row.notableOffspring) ? row.notableOffspring : [];
  return !!(row.name || row.studFee || row.location || row.about || offspring.length);
}

export function pageSireFields(horse: Row, details: unknown) {
  const sire = typeof horse.sire === "string" && horse.sire.trim() ? horse.sire : horse.sire ?? null;
  if (!horsePublicLookupV2On() || !sireFactsPresent(details)) return { sire };
  return { sire, sireFacts: details };
}

export type HorsePageExtras = {
  careerSummary?: CareerSummaryView;
  seasons?: unknown;
  stakes?: unknown;
  highlights?: unknown;
  sales?: unknown;
  catalog?: unknown;
  identity?: unknown;
  pedigree?: unknown;
  sire?: string | null;
  sireFacts?: unknown;
  produce?: unknown;
  covering?: unknown;
  trainers?: unknown;
  racingOwners?: unknown;
  about?: unknown;
  photos?: unknown;
  lookupStatus?: string;
};

export async function horsePageExtras(horseId: string, horse: Row | null | undefined): Promise<HorsePageExtras> {
  if (!horseCareerSummaryOn() && !horsePublicLookupV2On()) return {};
  const safeHorse = horse && typeof horse === "object" ? horse : {};
  const [summaries, profiles, seasons, marks, job, startRows] = await allLimited(2, [
    () => loadCareerSummaries([horseId]),
    () => loadPublicProfiles([horseId]),
    () => loadSeasons(horseId),
    () => loadHighlights(horseId),
    () => horsePublicLookupV2On()
      ? supabase.from("horse_public_lookup_jobs").select("status,reason").eq("owner_horse_id", horseId).order("updated_at", { ascending: false }).limit(1).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    () => loadCareerStartRows(safeHorse),
  ]);
  let summary = summaryView(summaries.get(horseId), "unknown");
  try {
    summary = applyCareerStartRows(summary, startRows);
  } catch (error) {
    const { isDatabaseBusy } = await import("./dbBusy.js");
    if (isDatabaseBusy(error)) throw error;
    summary = summaryView(summaries.get(horseId), "unknown");
  }
  const profile = profiles.get(horseId);
  const pending = job.data?.status === "pending" || job.data?.status === "running";
  if (summary.starts == null && pending) summary = { ...summary, status: "pending" };
  const sales = Array.isArray(profile?.sales) ? profile.sales : [];
  const catalog = profile?.catalog && typeof profile.catalog === "object" ? profile.catalog : { url: null, sale: null, hip: null, book: null, session: null };
  const sireFields = pageSireFields(safeHorse, profile?.sire_details);
  const extras = {
    careerSummary: horseCareerSummaryOn() ? summary : undefined,
    seasons: horseCareerSummaryOn() ? seasons : undefined,
    stakes: horseCareerSummaryOn() ? marks.stakes : undefined,
    highlights: horseCareerSummaryOn() ? marks.highlights : undefined,
    sales: horsePublicLookupV2On() ? sales : undefined,
    catalog: horsePublicLookupV2On() ? catalog : undefined,
    identity: horsePublicLookupV2On() ? profile?.identity ?? emptyFacts().identity : undefined,
    pedigree: horsePublicLookupV2On() ? profile?.pedigree ?? emptyFacts().pedigree : undefined,
    sire: sireFields.sire,
    produce: horsePublicLookupV2On() ? profile?.produce ?? [] : undefined,
    covering: horsePublicLookupV2On() ? profile?.covering ?? emptyFacts().covering : undefined,
    trainers: horsePublicLookupV2On() ? profile?.trainers ?? [] : undefined,
    racingOwners: horsePublicLookupV2On() ? profile?.racing_owners ?? [] : undefined,
    about: horsePublicLookupV2On() ? profile?.about ?? emptyFacts().about : undefined,
    photos: horsePublicLookupV2On() ? profile?.photos ?? [] : undefined,
    lookupStatus: horsePublicLookupV2On() ? (pending ? "pending" : summary.status) : undefined,
  };
  if (sireFields.sireFacts) return { ...extras, sireFacts: sireFields.sireFacts };
  return extras;
}

function blank(value: unknown) {
  return value == null || value === "";
}

export async function saveLookupFacts(horse: Row, facts: HorseLookupFacts, sourceKind: "public_web" | "catalog" | "owner" = "public_web") {
  const horseId = String(horse.id);
  const existing = await supabase.from("horse_career_summaries").select("source_kind").eq("owner_horse_id", horseId).maybeSingle();
  if (!missing(existing.error, "horse_career_summaries") && existing.data?.source_kind !== "owner") {
    await supabase.from("horse_career_summaries").upsert({
      owner_horse_id: horseId,
      starts: facts.career.starts,
      wins: facts.career.wins,
      seconds: facts.career.seconds,
      thirds: facts.career.thirds,
      earnings_cents: facts.career.earningsCents,
      peak_figure: facts.career.peakFigure,
      peak_figure_source: facts.career.peakFigureSource,
      first_race_year: facts.career.firstRaceYear,
      last_race_year: facts.career.lastRaceYear,
      source_kind: sourceKind,
      source_label: sourceKind === "catalog" ? "Sale catalog" : "Public web",
      citations: facts.career.citations,
      season_mismatch: facts.seasonMismatch,
      fetched_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    if (facts.seasons.length) {
      await supabase.from("horse_career_seasons").upsert(
        facts.seasons.map((row) => ({
          owner_horse_id: horseId,
          year: row.year,
          age: row.age,
          starts: row.starts,
          wins: row.wins,
          seconds: row.seconds,
          thirds: row.thirds,
          earnings_cents: row.earningsCents,
          peak_figure: row.peakFigure,
          source_kind: sourceKind,
          citations: row.citations,
          fetched_at: new Date().toISOString(),
        })),
        { onConflict: "owner_horse_id,year,source_kind" },
      );
    }
    await supabase.from("horse_career_highlights").delete().eq("owner_horse_id", horseId).eq("source_kind", sourceKind);
    const marks = [
      ...facts.stakes.map((row) => ({
        owner_horse_id: horseId, kind: "stakes", race: row.race, grade: row.grade, track: row.track, race_date: row.date,
        finish: row.finish, text: [row.finish === 1 ? "Won" : row.finish ? `Finished ${row.finish}` : "Placed", row.race].filter(Boolean).join(" "),
        source_kind: sourceKind, citations: row.citations, fetched_at: new Date().toISOString(),
      })),
      ...facts.highlights.map((row) => ({
        owner_horse_id: horseId, kind: "highlight", race: null, grade: null, track: null, race_date: null, finish: null,
        text: row.text, source_kind: sourceKind, citations: row.citations, fetched_at: new Date().toISOString(),
      })),
    ];
    if (marks.length) await supabase.from("horse_career_highlights").insert(marks);
  }

  const profile = await supabase.from("horse_public_profiles").select("source_kind").eq("owner_horse_id", horseId).maybeSingle();
  if (!missing(profile.error, "horse_public_profiles") && profile.data?.source_kind !== "owner") {
    let sireDetails = facts.sireDetails;
    if (facts.identity.sire) {
      const stallion = await supabase.from("stallions").select("id").ilike("name", facts.identity.sire).limit(1);
      if ((stallion.data ?? []).length) sireDetails = { ...sireDetails, about: sireDetails.about, citations: sireDetails.citations };
    }
    await supabase.from("horse_public_profiles").upsert({
      owner_horse_id: horseId,
      identity: facts.identity,
      pedigree: facts.pedigree,
      sire_details: sireDetails,
      produce: facts.produce,
      covering: facts.covering,
      trainers: facts.trainers,
      racing_owners: facts.racingOwners,
      about: facts.about,
      photos: facts.photos,
      sales: facts.sales,
      catalog: facts.catalog,
      source_kind: sourceKind,
      citations: facts.identity.citations,
      fetched_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }

  if (facts.catalog.url && facts.catalog.hip && facts.identity.sire && facts.identity.dam) {
    const saleCode = facts.catalog.url.match(/\/sales\/([^/]+)\//i)?.[1] ?? "catalog";
    await supabase.from("auction_hip_index").upsert({
      house: hostAllowed(facts.catalog.url, ["keeneland.com"]) ? "keeneland" : hostAllowed(facts.catalog.url, ["fasigtipton.com"]) ? "fasig" : "obs",
      sale_code: saleCode.slice(0, 40),
      sale_name: (facts.catalog.sale || "Sale catalog").slice(0, 160),
      sale_date: null,
      hip: facts.catalog.hip,
      sire: facts.identity.sire,
      dam: facts.identity.dam,
      sire_key: auctionNameKey(facts.identity.sire),
      dam_key: auctionNameKey(facts.identity.dam),
      foaling_year: facts.identity.foalYear,
      sex: facts.identity.sex ?? "",
      color: facts.identity.color ?? "",
      consignor: "",
      catalog_url: facts.catalog.url,
      source_url: facts.catalog.url,
      registered_name: facts.identity.name ?? "",
      name_key: auctionNameKey(facts.identity.name ?? ""),
    }, { onConflict: "house,sale_code,hip" });
  }
}

export type FillReport = { field: string; status: "filled" | "skipped"; reason: string; value?: unknown };

export async function fillEmptyHorseFields(horse: Row, facts: HorseLookupFacts): Promise<{ horse: Row; report: FillReport[] }> {
  const report: FillReport[] = [];
  const patch: Record<string, unknown> = {};
  const consider = (field: string, column: string, value: unknown, current: unknown) => {
    if (blank(value)) {
      report.push({ field, status: "skipped", reason: "unknown" });
      return;
    }
    if (!blank(current)) {
      report.push({ field, status: "skipped", reason: "owner_entered", value: current });
      return;
    }
    patch[column] = value;
    report.push({ field, status: "filled", reason: "blank", value });
  };
  consider("sex", "sex", normalizeSex(facts.identity.sex), horse.sex);
  consider("color", "color", facts.identity.color ? normalizeHorseColor(facts.identity.color) : null, horse.color);
  consider("foaledYear", "foaled_year", facts.identity.foalYear, horse.foaled_year);
  consider("sire", "sire", facts.identity.sire, horse.sire);
  consider("dam", "dam", facts.identity.dam, horse.dam);
  consider("damSire", "dam_sire", facts.identity.damsire ?? facts.pedigree.damsire, horse.dam_sire);
  consider("stateBred", "state_bred", stateCodeFromFoaledIn(facts.identity.bredIn) ?? (typeof facts.identity.bredIn === "string" && /^[A-Za-z]{2}$/.test(facts.identity.bredIn) ? facts.identity.bredIn.toUpperCase() : null), horse.state_bred);
  consider("trainer", "trainer", facts.trainers[0]?.name ?? null, horse.trainer);
  consider("registry", "registry", facts.identity.registry, horse.registry);
  consider("registrationNumber", "registration_number", facts.identity.registrationNumber, horse.registration_number);
  consider("inFoalTo", "in_foal_to", facts.covering.inFoalTo, horse.in_foal_to);
  consider("coverDate", "cover_date", facts.covering.coverDate, horse.cover_date);
  consider("description", "description", facts.about.text, horse.description);
  if (!Object.keys(patch).length) return { horse, report };
  const updated = await supabase.from("owner_horses").update(patch).eq("id", horse.id).select("*").maybeSingle();
  return { horse: updated.data ?? { ...horse, ...patch }, report };
}

export type LookupHorseKind = "owner" | "racing";

export function permanentLookupReason(reason: string | null | undefined) {
  return reason === "horse_required"
    || reason === "gemini_http_401"
    || reason === "xai_http_401"
    || reason === "gemini_http_400"
    || reason === "gemini_key_missing";
}

export function retryableLookupReason(reason: string | null | undefined) {
  if (permanentLookupReason(reason)) return false;
  return reason === "timeout"
    || reason === "empty_research"
    || reason === "gemini_http_402"
    || reason === "gemini_http_403"
    || reason === "gemini_http_429"
    || reason === "xai_http_402"
    || reason === "xai_http_429"
    || reason === "no_grounding";
}

export function recentlyLookedUp(
  job: { status?: string | null; updated_at?: string | null; finished_at?: string | null } | null,
  now = Date.now(),
  windowMs = 7 * 24 * 60 * 60 * 1000,
) {
  if (!job) return false;
  if (job.status !== "found" && job.status !== "partial" && job.status !== "not_found") return false;
  const stamp = Date.parse(String(job.finished_at ?? job.updated_at ?? ""));
  return Number.isFinite(stamp) && now - stamp < windowMs;
}

export function jobNeedsLookup(
  job: { status?: string | null; reason?: string | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null; finished_at?: string | null } | null,
  now = Date.now(),
) {
  if (!job) return true;
  if (recentlyLookedUp(job, now)) return false;
  if (job.status === "found" || job.status === "partial" || job.status === "not_found") return false;
  if (job.status === "error") {
    if (permanentLookupReason(job.reason)) return false;
    if (!job.next_retry_at) return retryableLookupReason(job.reason) || !job.reason;
    const due = Date.parse(job.next_retry_at);
    return !Number.isFinite(due) || due <= now;
  }
  const stamp = Date.parse(String(job.started_at ?? job.updated_at ?? ""));
  if ((job.status === "pending" || job.status === "running") && Number.isFinite(stamp) && now - stamp > 20 * 60_000) return true;
  return job.status !== "pending" && job.status !== "running";
}

export function nextLookupRetryAt(attempts: number, now = Date.now(), reason?: string | null) {
  const paymentOrRate = reason === "gemini_http_402" || reason === "xai_http_402" || reason === "gemini_http_429" || reason === "xai_http_429" || reason === "gemini_http_403";
  const baseMinutes = paymentOrRate ? 60 : 15;
  const minutes = Math.min(12 * 60, baseMinutes * 2 ** Math.max(0, attempts - 1));
  return new Date(now + minutes * 60_000).toISOString();
}

function jobsSchemaGap(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  if (schemaMissing(error)) return true;
  return /racing_horse_id|horse_kind|column .*id/i.test(error.message ?? "");
}

async function readJob(kind: LookupHorseKind, horseId: string) {
  const column = kind === "racing" ? "racing_horse_id" : "owner_horse_id";
  const found = await supabase.from("horse_public_lookup_jobs").select("id,status,reason,attempts,next_retry_at,started_at,updated_at").eq(column, horseId).maybeSingle();
  if (found.error && jobsSchemaGap(found.error)) {
    if (kind === "owner") {
      const legacy = await supabase.from("horse_public_lookup_jobs").select("status,reason,attempts,next_retry_at,started_at,updated_at").eq("owner_horse_id", horseId).maybeSingle();
      if (legacy.error && schemaMissing(legacy.error)) {
        warnOnce("horse-public-lookup-jobs", "horse_public_lookup_jobs is not on this database yet.");
        return { missing: true as const, job: null };
      }
      return { missing: false as const, job: legacy.data };
    }
    warnOnce("horse-public-lookup-jobs-racing", "Racing horse lookup jobs need migration 202701070007.");
    return { missing: true as const, job: null };
  }
  if (found.error && schemaMissing(found.error)) {
    warnOnce("horse-public-lookup-jobs", "horse_public_lookup_jobs is not on this database yet.");
    return { missing: true as const, job: null };
  }
  return { missing: false as const, job: found.data };
}

async function writeJob(kind: LookupHorseKind, horseId: string, patch: Row) {
  const column = kind === "racing" ? "racing_horse_id" : "owner_horse_id";
  const existing = await supabase.from("horse_public_lookup_jobs").select("id").eq(column, horseId).maybeSingle();
  if (existing.error && jobsSchemaGap(existing.error)) {
    if (kind !== "owner") {
      warnOnce("horse-public-lookup-jobs-racing", "Racing horse lookup jobs need migration 202701070007.");
      return existing;
    }
    return supabase.from("horse_public_lookup_jobs").upsert({
      owner_horse_id: horseId,
      status: patch.status,
      reason: patch.reason ?? null,
      attempts: patch.attempts ?? 0,
      next_retry_at: patch.next_retry_at ?? null,
      started_at: patch.started_at ?? null,
      finished_at: patch.finished_at ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: "owner_horse_id" });
  }
  if (existing.error && schemaMissing(existing.error)) {
    warnOnce("horse-public-lookup-jobs", "horse_public_lookup_jobs is not on this database yet.");
    return existing;
  }
  const row = {
    ...patch,
    horse_kind: kind,
    owner_horse_id: kind === "owner" ? horseId : null,
    racing_horse_id: kind === "racing" ? horseId : null,
    updated_at: new Date().toISOString(),
  };
  if (existing.data?.id) return supabase.from("horse_public_lookup_jobs").update(row).eq("id", existing.data.id);
  return supabase.from("horse_public_lookup_jobs").insert(row);
}

export async function enqueueHorseLookup(horse: Row, trigger: "create" | "page_view" | "backfill" | "retry", options: { wait?: boolean; kind?: LookupHorseKind } = {}) {
  // Fire-and-forget lookups started from a page request inherit that request's
  // HTTP gate lane and can fill all 16 PostgREST slots after the response ends.
  if (!options.wait) {
    void runAsBackground(() => enqueueHorseLookup(horse, trigger, { ...options, wait: true })).catch((error) => {
      console.warn("[horse-public-lookup] job failed", error instanceof Error ? error.message : "unknown");
    });
    return;
  }
  if (!horsePublicLookupV2On()) return;
  if (trigger === "backfill" || trigger === "retry") {
    const { backfillLookupsPaused } = await import("./horsePublicBackfill.js");
    if (backfillLookupsPaused()) return;
  }
  const kind = options.kind ?? "owner";
  const name = String(horse.name ?? "").trim();
  if (!name || /^pending\b/i.test(name)) return;
  const year = horse.foaled_year == null ? null : Number(horse.foaled_year);
  if (year && new Date().getUTCFullYear() - year < 2) return;
  const current = await readJob(kind, horse.id);
  if (current.missing) return;
  if (permanentLookupReason(current.job?.reason) || recentlyLookedUp(current.job)) return;
  if (!jobNeedsLookup(current.job) && trigger !== "retry") return;
  const job = await writeJob(kind, horse.id, {
    status: "pending",
    reason: trigger,
    attempts: current.job?.attempts ?? 0,
  });
  if (job.error && schemaMissing(job.error)) {
    warnOnce("horse-public-lookup-jobs", "horse_public_lookup_jobs is not on this database yet.");
    return;
  }
  const run = runHorseLookupJob(horse, trigger === "retry" ? "backfill" : trigger, kind, current.job).catch((error) => {
    console.warn("[horse-public-lookup] job failed", error instanceof Error ? error.message : "unknown");
  });
  if (options.wait) await run;
  else void run;
}

export async function enqueueRacingHorseByName(name: string) {
  if (!horsePublicLookupV2On()) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  const racing = await supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed").ilike("name", trimmed).limit(1).maybeSingle();
  if (racing.data) await enqueueHorseLookup(racing.data, "page_view", { kind: "racing" });
}

export async function enqueuePublicHorsePageView(id: string, name?: string | null) {
  if (!horsePublicLookupV2On()) return;
  if (/^[0-9a-f-]{36}$/i.test(id)) {
    const owner = await supabase.from("owner_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed,status").eq("id", id).maybeSingle();
    if (owner.data) {
      await enqueueHorseLookup(owner.data, "page_view");
      return;
    }
    const racing = await supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex,color,breed").eq("id", id).maybeSingle();
    if (racing.data) {
      await enqueueHorseLookup(racing.data, "page_view", { kind: "racing" });
      return;
    }
  }
  if (name) await enqueueRacingHorseByName(name);
}

export async function runHorseLookupJob(
  horse: Row,
  trigger: "create" | "page_view" | "backfill" | "fill",
  kind: LookupHorseKind = "owner",
  previousJob?: { status?: string | null; reason?: string | null; attempts?: number | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null } | null,
) {
  const current = await readJob(kind, horse.id);
  const before = previousJob === undefined ? current.job : previousJob;
  await writeJob(kind, horse.id, {
    status: "running",
    started_at: new Date().toISOString(),
    attempts: current.job?.attempts ?? 0,
  });
  const retired = ["retired", "breeding"].includes(String(horse.status ?? ""));
  const result = await lookupHorsePublic(
    {
      name: String(horse.name ?? ""),
      sire: horse.sire,
      dam: horse.dam,
      damsire: horse.dam_sire,
      year: horse.foaled_year,
      sex: horse.sex,
      color: horse.color,
      breed: horse.breed,
    },
    { ownerHorseId: kind === "owner" ? horse.id : null, trigger: trigger === "fill" ? "fill" : trigger, retired },
  );
  if (kind === "owner" && (result.status === "found" || result.status === "partial")) {
    await saveLookupFacts(horse, result.facts, "public_web");
    if (trigger === "fill") await fillEmptyHorseFields(horse, result.facts);
  }
  const { isLookupPaymentRequired, pauseBackfillLookups } = await import("./horsePublicBackfill.js");
  const { lastLookupPaymentRequired } = await import("./horsePublicLookup.js");
  const paymentReason = isLookupPaymentRequired(result.reason) ? result.reason : lastLookupPaymentRequired();
  const rateLimited = result.reason === "gemini_http_429" || result.reason === "xai_http_429";
  if (trigger === "backfill" && (paymentReason || rateLimited)) {
    pauseBackfillLookups(paymentReason || result.reason || "rate_limited");
    if (result.status === "error") {
      await restoreJobAfterPaymentPause(kind, horse.id, before);
      return result;
    }
  }
  const retry = result.status === "error" && !permanentLookupReason(result.reason);
  const attempts = retry ? Math.min(1000, Number(before?.attempts ?? current.job?.attempts ?? 0) + 1) : 0;
  await writeJob(kind, horse.id, {
    status: result.status,
    reason: result.reason,
    attempts,
    next_retry_at: retry ? nextLookupRetryAt(attempts, Date.now(), result.reason) : null,
    finished_at: new Date().toISOString(),
  });
  return result;
}

async function restoreJobAfterPaymentPause(
  kind: LookupHorseKind,
  horseId: string,
  previous: { status?: string | null; reason?: string | null; attempts?: number | null; next_retry_at?: string | null; started_at?: string | null; updated_at?: string | null } | null,
) {
  const column = kind === "racing" ? "racing_horse_id" : "owner_horse_id";
  if (!previous) {
    await supabase.from("horse_public_lookup_jobs").delete().eq(column, horseId);
    return;
  }
  await writeJob(kind, horseId, {
    status: previous.status ?? null,
    reason: previous.reason ?? null,
    attempts: previous.attempts ?? 0,
    next_retry_at: previous.next_retry_at ?? null,
    started_at: previous.started_at ?? null,
    finished_at: null,
  });
}

export async function ownerEditSummary(horseId: string, body: Record<string, unknown>) {
  const num = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);
  const row = {
    owner_horse_id: horseId,
    starts: num(body.starts),
    wins: num(body.wins),
    seconds: num(body.seconds),
    thirds: num(body.thirds),
    earnings_cents: num(body.earningsCents),
    peak_figure: num(body.peakFigure),
    peak_figure_source: typeof body.peakFigureSource === "string" ? body.peakFigureSource.slice(0, 80) : null,
    source_kind: "owner",
    source_label: "Owner-entered",
    citations: [{ label: "Owner-entered", url: null }],
    updated_at: new Date().toISOString(),
    fetched_at: new Date().toISOString(),
  };
  const saved = await supabase.from("horse_career_summaries").upsert(row);
  if (saved.error) throw saved.error;
  return summaryView(row, "found");
}

export function needsPublicFill(horse: Row, summary: CareerSummaryView | null, profile: Row | undefined) {
  if (!horsePublicLookupV2On()) return false;
  if (summary?.starts == null) return true;
  if (!profile) return true;
  return false;
}

export type { HorsePublicLookupResult };
