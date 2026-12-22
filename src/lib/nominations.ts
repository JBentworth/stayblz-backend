/**
 * Nominations calendar reads. Writes check horseAccess() and the horse's require_approval flag.
 * Members only receive published races and verified, published deadlines.
 */
import { utahToday } from "./appTime";
import { eventDate, eventLabel, eventType, eventsFor, inRaceIdChunks, parseTypes, presentEvent } from "./nominationEvents";
import { careVisitOpen, horseAccess, ownerIds, type HorseAccess } from "./communityHorses";
import { isProduction } from "./site";
import {
  DISCLAIMER,
  deadlineReason,
  describeRace,
  expectedFoal,
  foalGaps,
  isFoalCrop,
  judge,
  nameKey,
  withFuturityAge,
  namesMatch,
  readBreed,
  readSex,
  stateCode,
  stateName,
  type Breed,
  type HorseFacts,
  type RaceRules,
  type Reason,
} from "./nominationEligibility";
import { notifyAfter } from "./notify";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import { applyNominationSeed, fillSeedBreed } from "./nominationStakesSeed";
import { dropFreshPrefix } from "./freshCache";
import { calendarDay, paymentBlock, raceTiming } from "./nominationSeason";
import { cleanRaceName, raceDedupeKey, trackKey } from "./nominationLabels";
import { horseDisplayName } from "./horseDisplayName";

export const POINTED = new Set(["nominated", "considering", "late_nominated", "supplemented"]);
const NOM_STATUS = ["nominated", "considering", "late_nominated", "supplemented", "withdrawn", "ineligible"];
const PAY_STATUS = ["unpaid", "planned", "mailed", "paid", "confirmed", "not_applicable", "unknown"];
const PAY_METHOD = ["card", "ach", "check", "manual"];
const CLOSED_PAY = ["feeCents", "stayblzFeeCents", "stripePaymentIntentId", "stripeChargeId"];
/** Payment detail fields a client may send. A save that sends none of them is status-only and keeps the stored details. */
const PAY_DETAILS = ["paidOn", "amountCents", "method", "reference", "note", "proofDocumentId"];
const DONE_PAY = new Set(["paid", "confirmed", "not_applicable"]);
/** Nothing more to pay or remind about: done, or a check is in the mail. Mailed still shows as Mailed, never Paid. */
const NO_REMINDER_PAY = new Set([...DONE_PAY, "mailed"]);

export class NominationError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const notFound = () => new NominationError(404, "That horse was not found.", "not_found");
const denied = (message = "You can look, not change nominations.") => new NominationError(403, message, "nomination_access");

type DbError = { code?: string; message?: string } | null;

export function dbProblem(error: DbError) {
  if (!error) return null;
  const code = error.code ?? "";
  const message = String(error.message ?? "");
  if (code === "42P01" || /does not exist/i.test(message)) return "missing" as const;
  if (code === "23505" || /duplicate key/i.test(message)) return "duplicate" as const;
  if (code === "23514") return "check" as const;
  return "error" as const;
}

function throwDb(error: DbError): never {
  if (dbProblem(error) === "missing") throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  throw new NominationError(503, "Nominations are unavailable.", "unavailable");
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const orNull = (value: string) => value || null;
const day = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
const list = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string" && value.startsWith("{")) return value.replace(/[{}"]/g, "").split(",").filter(Boolean);
  return [];
};

export type OpenHorse = {
  horse: {
    id: string;
    owner_id: string;
    name: string;
    breed: string;
    sex: string;
    foaled_year: number | null;
    sire: string;
    dam: string;
    state_bred: string | null;
    in_foal_to: string | null;
    cover_date: string | null;
    require_approval: boolean;
  };
  access: HorseAccess;
  level: "edit" | "view";
};

const HORSE_LIST =
  "id,owner_id,name,breed,sex,foaled_year,sire,dam,state_bred,in_foal_to,cover_date,require_approval";

export async function openHorse(horseId: string, viewer: string): Promise<OpenHorse> {
  if (!isUuid(horseId)) throw notFound();
  const { data, error } = await supabase.from("owner_horses").select(HORSE_LIST).eq("id", horseId).maybeSingle();
  if (error) throwDb(error);
  if (!data) throw notFound();
  const access = await horseAccess(data, viewer);
  if (!access) throw notFound();
  if (access.role === "provider" && access.providerType !== "trainer") {
    throw new NominationError(403, "You can't see nominations for this horse.", "nomination_access");
  }
  const level = access.role === "provider" && access.level === "view" ? "view" : "edit";
  return { horse: data, access, level };
}

async function candidateIds(viewer: string) {
  const [owned, shared, care] = await Promise.all([
    supabase.from("owner_horses").select("id").eq("owner_id", viewer).limit(80),
    supabase.from("owner_horse_members").select("horse_id").eq("account_id", viewer).eq("status", "accepted").limit(80),
    supabase.from("care_providers").select("horse_id").eq("account_id", viewer).eq("status", "active").eq("provider_type", "trainer").limit(80),
  ]);
  if (owned.error) throwDb(owned.error);
  if (shared.error) throwDb(shared.error);
  if (care.error) throwDb(care.error);
  return [
    ...new Set([
      ...(owned.data ?? []).map((row) => row.id as string),
      ...(shared.data ?? []).map((row) => row.horse_id as string),
      ...(care.data ?? []).map((row) => row.horse_id as string),
    ]),
  ].slice(0, 80);
}

function openedHorse(horse: OpenHorse["horse"], access: HorseAccess): OpenHorse {
  const level = access.role === "provider" && access.level === "view" ? "view" : "edit";
  return { horse, access, level };
}

/** Every inventory horse this person can see nominations for, foals included. */
export async function visibleHorses(viewer: string) {
  const ids = await candidateIds(viewer);
  if (!ids.length) return [];
  const { data, error } = await supabase.from("owner_horses").select(HORSE_LIST).in("id", ids).limit(80);
  if (error) throwDb(error);
  const byId = new Map((data ?? []).map((row) => [String(row.id), row]));
  const others = ids.filter((id) => {
    const horse = byId.get(id);
    return !!horse && horse.owner_id !== viewer;
  });
  const memberIds = new Set<string>();
  const grantByHorse = new Map<string, Record<string, unknown>>();
  if (others.length) {
    const [members, care] = await Promise.all([
      supabase.from("owner_horse_members").select("horse_id").in("horse_id", others).eq("account_id", viewer).eq("status", "accepted").limit(80),
      supabase
        .from("care_providers")
        .select("id,horse_id,provider_type,access,paper_ids,record_ids,status,last_record_at,accepted_at,created_at")
        .in("horse_id", others)
        .eq("account_id", viewer)
        .eq("status", "active")
        .limit(80),
    ]);
    if (members.error) throwDb(members.error);
    if (care.error) throwDb(care.error);
    for (const row of members.data ?? []) memberIds.add(String(row.horse_id));
    for (const row of care.data ?? []) grantByHorse.set(String(row.horse_id), row);
  }
  const opened: OpenHorse[] = [];
  for (const id of ids) {
    const horse = byId.get(id);
    if (!horse) continue;
    if (horse.owner_id === viewer) {
      opened.push(openedHorse(horse, { role: "lead", level: "owner", canBill: false }));
      continue;
    }
    if (memberIds.has(id)) {
      opened.push(openedHorse(horse, { role: "coowner", level: "owner", canBill: false }));
      continue;
    }
    const grant = grantByHorse.get(id);
    if (!grant) continue;
    if (
      !careVisitOpen(
        grant as {
          provider_type: string;
          last_record_at?: string | null;
          accepted_at?: string | null;
          created_at?: string | null;
        },
      )
    ) {
      await supabase
        .from("care_providers")
        .update({ status: "ended", ended_at: new Date().toISOString() })
        .eq("id", grant.id as string)
        .eq("status", "active");
      continue;
    }
    if (grant.provider_type !== "trainer") continue;
    const paperIds = Array.isArray(grant.paper_ids) ? (grant.paper_ids as string[]) : [];
    const recordIds = Array.isArray(grant.record_ids) ? (grant.record_ids as string[]) : [];
    opened.push(
      openedHorse(horse, {
        role: "provider",
        level: grant.access as HorseAccess["level"],
        providerId: String(grant.id),
        providerType: grant.provider_type as HorseAccess["providerType"],
        paperIds,
        recordIds,
        canBill: grant.access === "edit_records_and_bill",
      }),
    );
  }
  return opened;
}

function agree(values: string[], keyOf: (value: string) => string) {
  const cleaned = values.map((value) => value.trim()).filter(Boolean);
  const keys = [...new Set(cleaned.map(keyOf).filter(Boolean))];
  if (keys.length > 1) return { value: null as string | null, conflict: true };
  return { value: cleaned[0] ?? null, conflict: false };
}

function factsFrom(horse: OpenHorse["horse"], hips: Record<string, unknown>[]): HorseFacts {
  const hipBreed = agree(
    hips.map((row) => (row.breed === "QH" ? "Quarter Horse" : row.breed === "TB" ? "Thoroughbred" : "")),
    (value) => readBreed(value) ?? "",
  );
  const ownerBreed = readBreed(text(horse.breed));
  const breed = ownerBreed ?? (hipBreed.conflict ? null : readBreed(hipBreed.value ?? ""));
  const ownerSex = readSex(text(horse.sex));
  const hipSex = agree(hips.map((row) => text(row.sex)), (value) => readSex(value));
  const sex = ownerSex || (hipSex.conflict ? "" : readSex(hipSex.value ?? ""));
  const years = hips
    .map((row) => day(row.foaling_date)?.slice(0, 4) || (row.foaling_year == null ? "" : String(row.foaling_year)))
    .filter((value) => /^\d{4}$/.test(value));
  const yearAgree = agree(years, (value) => value);
  const foaledYear = horse.foaled_year ?? (yearAgree.conflict ? null : yearAgree.value ? Number(yearAgree.value) : null);
  const sireAgree = agree(hips.map((row) => text(row.sire)), nameKey);
  const damAgree = agree(hips.map((row) => text(row.dam)), nameKey);
  const ownerState = stateCode(text(horse.state_bred));
  const states = hips.map((row) => stateCode(text(row.state_bred))).filter((value): value is string => !!value);
  const stateUnique = [...new Set(states)];
  const ownerInFoal = text(horse.in_foal_to);
  const inFoal = agree(hips.map((row) => text(row.in_foal_to)), nameKey);
  const ownerCover = day(horse.cover_date);
  const covers = agree(hips.map((row) => day(row.cover_date) ?? ""), (value) => value);
  return {
    id: horse.id,
    name: horse.name,
    breed: breed === "other" ? "other" : breed,
    sex,
    foaledYear,
    sire: text(horse.sire) || (sireAgree.conflict ? "" : sireAgree.value ?? ""),
    dam: text(horse.dam) || (damAgree.conflict ? "" : damAgree.value ?? ""),
    stateBred: ownerState ?? (stateUnique.length === 1 ? stateUnique[0] : null),
    stateConflict: !ownerState && stateUnique.length > 1,
    inFoalTo: ownerInFoal || (inFoal.conflict ? null : inFoal.value),
    coverDate: ownerCover || (covers.conflict ? null : covers.value),
    inFoalConflict: !ownerInFoal && inFoal.conflict,
    coverConflict: !ownerCover && covers.conflict,
  };
}

export async function loadFacts(horse: OpenHorse["horse"]): Promise<HorseFacts> {
  const facts = await loadFactsMany([horse]);
  const row = facts.get(String(horse.id));
  if (!row) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return row;
}

/** Confirmed catalog hips for every horse in one read, capped at 20 hips each. */
export async function loadFactsMany(horses: OpenHorse["horse"][]): Promise<Map<string, HorseFacts>> {
  const out = new Map<string, HorseFacts>();
  if (!horses.length) return out;
  const ids = horses.map((horse) => String(horse.id));
  const { data: matches, error } = await supabase
    .from("hip_matches")
    .select("owner_horse_id,hip_id,confirmed,rejected")
    .in("owner_horse_id", ids)
    .eq("confirmed", true)
    .limit(1600);
  if (error) throwDb(error);
  const hipIdsByHorse = new Map<string, string[]>();
  for (const row of matches ?? []) {
    if (row.rejected === true) continue;
    const horseId = String(row.owner_horse_id);
    const list = hipIdsByHorse.get(horseId) ?? [];
    if (list.length >= 20) continue;
    list.push(String(row.hip_id));
    hipIdsByHorse.set(horseId, list);
  }
  const hipIds = [...new Set([...hipIdsByHorse.values()].flat())];
  const hipById = new Map<string, Record<string, unknown>>();
  if (hipIds.length) {
    const found = await supabase
      .from("auction_hips")
      .select("id,breed,sex,foaling_date,foaling_year,sire,dam,state_bred,in_foal_to,cover_date")
      .in("id", hipIds)
      .limit(hipIds.length);
    if (found.error) throwDb(found.error);
    for (const row of found.data ?? []) hipById.set(String(row.id), row);
  }
  for (const horse of horses) {
    const hips = (hipIdsByHorse.get(String(horse.id)) ?? [])
      .map((id) => hipById.get(id))
      .filter((row): row is Record<string, unknown> => !!row);
    out.set(String(horse.id), factsFrom(horse, hips));
  }
  return out;
}

function rulesOf(race: Record<string, unknown>): RaceRules {
  return {
    year: Number(race.year),
    eligibilityBreed: (race.eligibility_breed as Breed | null) ?? null,
    eligibilitySexes: list(race.eligibility_sexes),
    foalYearMin: race.foal_year_min == null ? null : Number(race.foal_year_min),
    foalYearMax: race.foal_year_max == null ? null : Number(race.foal_year_max),
    ageMin: race.age_min == null ? null : Number(race.age_min),
    ageMax: race.age_max == null ? null : Number(race.age_max),
    stateBred: (race.state_bred as string | null) ?? null,
    requiredSire: text(race.required_sire),
    requiresSireNomination: race.requires_sire_nomination === true,
    nominatesUnborn: race.nominates_unborn === true,
    name: String(race.name ?? ""),
    note: text(race.eligibility_note),
  };
}

function provenance(row: Record<string, unknown>, fallbackUrl = "") {
  const label = text(row.source_label);
  const verified = day(row.last_verified_on);
  const bits = ["Source"];
  if (label) bits.push(label);
  if (verified) bits.push(`Last verified ${verified}`);
  return {
    sourceKind: row.source_kind,
    sourceLabel: label,
    sourceUrl: text(row.source_url) || fallbackUrl || null,
    lastVerifiedOn: verified,
    line: bits.join(" · "),
  };
}

function trackView(track: Record<string, unknown> | undefined, full: boolean) {
  if (!track) return null;
  const base = { id: track.id, name: track.name, shortName: track.short_name ?? "" };
  if (!full) return base;
  return {
    ...base,
    city: track.city ?? "",
    state: stateCode(text(track.state)) || text(track.state),
    slug: text(track.slug),
    timezone: track.timezone ?? "",
    officialUrl: orNull(text(track.official_url)),
  };
}

function eligibilityView(race: Record<string, unknown>) {
  const rules = rulesOf(race);
  return {
    breed: rules.eligibilityBreed,
    sexes: rules.eligibilitySexes,
    foalYearMin: rules.foalYearMin,
    foalYearMax: rules.foalYearMax,
    ageMin: rules.ageMin,
    ageMax: rules.ageMax,
    stateBred: rules.stateBred,
    requiredSire: rules.requiredSire || null,
    requiresSireNomination: rules.requiresSireNomination,
    nominatesUnborn: rules.nominatesUnborn,
  };
}

export function presentRace(race: Record<string, unknown>, track: Record<string, unknown> | undefined, regions: { id: string; slug: string; name: string }[]) {
  return {
    id: race.id,
    name: cleanRaceName(race.name, race.year, track?.name),
    year: race.year,
    grade: race.grade ?? "",
    distance: race.distance ?? "",
    purseAddedCents: race.purse_added_cents ?? null,
    purseEstimatedCents: race.purse_estimated_cents ?? null,
    trialsText: race.trials_text ?? "",
    finalsText: race.finals_text ?? "",
    raceDateStart: day(race.race_date_start),
    raceDateEnd: day(race.race_date_end),
    eligibilityNote: race.eligibility_note ?? "",
    formUrl: orNull(text(race.form_url)),
    seedOnly: race.seed === true,
    officialPageUrl: orNull(text(race.official_page_url)),
    track: trackView(track, true),
    seriesKey: text(race.series_key),
    regions,
    eligibility: eligibilityView(race),
    eligibilitySummary: describeRace(rulesOf(race)).summary,
    status: race.status,
    disclaimer: DISCLAIMER,
    provenance: provenance(race, text(race.official_page_url) || text(race.form_url)),
  };
}

function verifiedPayUrl(payee: Record<string, unknown> | undefined) {
  if (!payee) return null;
  const url = text(payee.payment_url);
  const verified = payee.payment_url_verified === true || payee.status === "verified";
  return verified && /^https:\/\//.test(url) ? url : null;
}

function payeeView(payee: Record<string, unknown> | undefined) {
  if (!payee) return null;
  const verified = payee.payment_url_verified === true || payee.status === "verified";
  return {
    id: payee.id,
    name: payee.name,
    payableTo: payee.payable_to ?? "",
    addressLine1: payee.address_line1 ?? "",
    addressLine2: payee.address_line2 ?? "",
    city: payee.city ?? "",
    state: payee.state ?? "",
    zip: payee.zip ?? "",
    phone: payee.phone ?? "",
    acceptedMethods: list(payee.accepted_methods),
    howToPay: payee.notes ?? "",
    paymentUrl: verifiedPayUrl(payee),
    paymentUrlVerified: verified,
    status: payee.status,
  };
}

function deadlineDateStatus(dueOn: string | null, today = utahToday()): "passed" | "today" | "open" | "" {
  if (!dueOn) return "";
  if (dueOn < today) return "passed";
  if (dueOn === today) return "today";
  return "open";
}

function basisLabel(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw === "unknown") return "";
  if (raw === "received_by") return "Received by";
  if (raw === "postmarked_by") return "Postmarked by";
  return raw.replace(/_/g, " ");
}

function amountLabel(cents: unknown, note: unknown): string {
  if (typeof cents === "number" && Number.isFinite(cents)) {
    return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  }
  return typeof note === "string" ? note.trim() : "";
}

export function presentDeadline(row: Record<string, unknown>, payee: Record<string, unknown> | undefined, racePayee: Record<string, unknown> | undefined) {
  const dueOn = day(row.due_on);
  const amountCents = (row.amount_cents as number | null) ?? null;
  const amountNote = typeof row.amount_note === "string" ? row.amount_note : "";
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    label: row.label ?? "",
    dueOn,
    dueNote: row.due_note ?? "",
    deadlineBasis: row.deadline_basis,
    basisLabel: basisLabel(row.deadline_basis) || (typeof row.due_note === "string" ? row.due_note : ""),
    postmarkGraceDays: row.postmark_grace_days ?? null,
    postmarkGraceNote: row.postmark_grace_note ?? "",
    latestPostmarkOn: day(row.latest_postmark_on),
    amountCents,
    amountNote,
    amountLabel: amountLabel(amountCents, amountNote),
    dateStatus: deadlineDateStatus(dueOn),
    isToday: deadlineDateStatus(dueOn) === "today",
    passed: deadlineDateStatus(dueOn) === "passed",
    condition: row.condition,
    lateOptionNote: row.late_option_note ?? "",
    payableToOverride: row.payable_to_override ?? "",
    howToPay: row.how_to_pay ?? "",
    howToPaySourceUrl: orNull(text(row.how_to_pay_source_url)),
    formUrl: orNull(text(row.form_url)),
    appliesTo: row.applies_to,
    foalCropYear: row.foal_crop_year ?? null,
    raceId: row.race_id,
    payee: payeeView(payee ?? racePayee),
    payeeName: (payee ?? racePayee)?.name ?? "",
    paymentUrl: verifiedPayUrl(payee ?? racePayee),
    paymentUrlVerified: (payee ?? racePayee)?.payment_url_verified === true || (payee ?? racePayee)?.status === "verified",
    paySupported: row.pay_supported === true,
    payNote: row.pay_note ?? null,
    verification: row.verification,
    status: row.status,
    disclaimer: DISCLAIMER,
    provenance: provenance(row, text(row.form_url)),
  };
}

export type Catalog = {
  races: Record<string, unknown>[];
  deadlines: Record<string, unknown>[];
  deadlinesByRace: Map<string, Record<string, unknown>[]>;
  tracks: Map<string, Record<string, unknown>>;
  regions: Map<string, { id: string; slug: string; name: string; sort: number }>;
  regionIds: Map<string, string[]>;
  payees: Map<string, Record<string, unknown>>;
};

function byRace(rows: Record<string, unknown>[]) {
  const map = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const id = String(row.race_id);
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

const MEMBER_CATALOG_MS = 15_000;
let memberCatalog: { at: number; value: Catalog } | null = null;
let memberCatalogLoad: Promise<Catalog> | null = null;
/** Bumped by forgetNominationCaches. A read that started before an admin write is not stored. */
let catalogGeneration = 0;

export async function loadCatalog(admin: boolean): Promise<Catalog> {
  if (admin || !isProduction()) return readCatalog(admin);
  const hit = memberCatalog;
  if (hit && Date.now() - hit.at < MEMBER_CATALOG_MS) return hit.value;
  if (!memberCatalogLoad) {
    const generation = catalogGeneration;
    const load: Promise<Catalog> = readCatalog(false)
      .then((value) => {
        if (generation === catalogGeneration) memberCatalog = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (memberCatalogLoad === load) memberCatalogLoad = null;
      });
    memberCatalogLoad = load;
  }
  return memberCatalogLoad;
}

/**
 * Forget every member-facing copy of the race list in this process: the shared catalog and the remembered
 * /races and /my-schedule answers. Admin writes call this so a race taken offline stops showing at once.
 */
export function forgetNominationCaches() {
  catalogGeneration += 1;
  memberCatalog = null;
  memberCatalogLoad = null;
  dropFreshPrefix("nominations-races:");
  dropFreshPrefix("my-schedule:");
}

async function readCatalog(admin: boolean): Promise<Catalog> {
  // id is unique, so a table larger than this cap still returns the same races.
  const raceQuery = supabase.from("nomination_races").select("*").order("id").limit(500);
  const [raceResult, regionResult] = await Promise.all([
    admin ? raceQuery : raceQuery.eq("status", "published"),
    supabase.from("nomination_regions").select("id,slug,name,sort").limit(50),
  ]);
  if (raceResult.error) throwDb(raceResult.error);
  if (regionResult.error) throwDb(regionResult.error);
  const races = raceResult.data ?? [];
  const ids = races.map((row) => row.id as string);
  const catalog: Catalog = {
    races,
    deadlines: [],
    deadlinesByRace: new Map(),
    tracks: new Map(),
    regions: new Map(),
    regionIds: new Map(),
    payees: new Map(),
  };
  for (const row of regionResult.data ?? []) {
    catalog.regions.set(row.id as string, {
      id: row.id as string,
      slug: row.slug as string,
      name: row.name as string,
      sort: Number(row.sort ?? 0),
    });
  }
  if (!ids.length) return finishCatalog(catalog, admin);
  const [deadlines, links, tracks] = await Promise.all([
    inRaceIdChunks(ids, (chunk) => {
      const deadlineQuery = supabase.from("nomination_deadlines").select("*").in("race_id", chunk).limit(2000);
      return admin ? deadlineQuery : deadlineQuery.eq("status", "published").eq("verification", "verified");
    }),
    inRaceIdChunks(ids, (chunk) => supabase.from("nomination_race_regions").select("race_id,region_id").in("race_id", chunk).limit(2000)),
    supabase.from("nomination_tracks").select("*").limit(500),
  ]);
  if (deadlines.error) throwDb(deadlines.error);
  if (links.error) throwDb(links.error);
  if (tracks.error) throwDb(tracks.error);
  const visible = new Set(ids);
  const deadlineRows = (deadlines.data ?? []).filter((row) => visible.has(row.race_id));
  const payeeIds = [
    ...new Set(deadlineRows.map((row) => row.payee_id).concat(races.map((row) => row.payee_id)).filter(Boolean)),
  ] as string[];
  if (payeeIds.length) {
    const payees = await supabase.from("nomination_payees").select("*").in("id", payeeIds).limit(500);
    if (payees.error) throwDb(payees.error);
    for (const row of payees.data ?? []) catalog.payees.set(row.id as string, row);
  }
  for (const row of tracks.data ?? []) catalog.tracks.set(row.id as string, row);
  for (const link of links.data ?? []) {
    const listFor = catalog.regionIds.get(link.race_id) ?? [];
    listFor.push(link.region_id);
    catalog.regionIds.set(link.race_id, listFor);
  }
  const withDeadline = new Set(deadlineRows.map((row) => row.race_id));
  catalog.races = admin ? races : races.filter((race) => withDeadline.has(race.id));
  const raceIds = new Set(catalog.races.map((race) => race.id));
  catalog.deadlines = deadlineRows.filter((row) => raceIds.has(row.race_id));
  catalog.deadlinesByRace = byRace(catalog.deadlines);
  return finishCatalog(catalog, admin);
}

/**
 * Members get one card per stakes. Admins see every database row as stored, duplicates included, so a
 * duplicate can be found and fixed, and a deadline is never moved under another race's id. Only admins see the seed
 * file's leads: they are unverified, and one of them must not stand in for a race that was taken offline.
 */
function finishCatalog(catalog: Catalog, admin: boolean): Catalog {
  if (admin) return applyNominationSeed(catalog);
  fillSeedBreed(catalog);
  return dedupeCatalog(catalog);
}

function raceScore(race: Record<string, unknown>, catalog: Catalog): number {
  const deadlines = catalog.deadlinesByRace.get(String(race.id)) ?? [];
  const dated = deadlines.filter((row) => day(row.due_on)).length;
  const amounts = deadlines.filter((row) => row.amount_cents != null).length;
  return (race.seed === true ? 0 : 100) + dated * 2 + amounts;
}

/** One shop card per stakes, track, and season. Year-prefixed titles and alias track names collapse. */
function dedupeCatalog(catalog: Catalog): Catalog {
  const keep = new Map<string, Record<string, unknown>>();
  const drop = new Map<string, string>();
  for (const race of catalog.races) {
    const track = race.track_id ? catalog.tracks.get(String(race.track_id)) : undefined;
    const key = raceDedupeKey(track?.slug || track?.name || "", String(race.name ?? ""), race.year);
    const prior = keep.get(key);
    if (!prior) {
      keep.set(key, race);
      continue;
    }
    const winner = raceScore(race, catalog) > raceScore(prior, catalog) ? race : prior;
    const loser = winner === race ? prior : race;
    keep.set(key, winner);
    drop.set(String(loser.id), String(winner.id));
  }
  if (drop.size) {
    catalog.races = catalog.races.filter((race) => !drop.has(String(race.id)));
    for (const deadline of catalog.deadlines) {
      const next = drop.get(String(deadline.race_id));
      if (next) deadline.race_id = next;
    }
    catalog.deadlinesByRace = byRace(catalog.deadlines);
  }
  const tracks = new Map<string, Record<string, unknown>>();
  const seen = new Set<string>();
  for (const track of catalog.tracks.values()) {
    const key = trackKey(track.name, track.state);
    if (seen.has(key)) continue;
    seen.add(key);
    tracks.set(String(track.id), track);
  }
  for (const race of catalog.races) {
    if (!race.track_id) continue;
    const track = catalog.tracks.get(String(race.track_id));
    if (!track) continue;
    const key = trackKey(track.name, track.state);
    const kept = [...tracks.values()].find((row) => trackKey(row.name, row.state) === key);
    if (kept) race.track_id = kept.id;
  }
  catalog.tracks = tracks.size ? tracks : catalog.tracks;
  return catalog;
}

function deadlinesFor(catalog: Catalog, raceId: string) {
  return catalog.deadlinesByRace.get(raceId) ?? [];
}

function regionsOf(catalog: Catalog, raceId: string) {
  return (catalog.regionIds.get(raceId) ?? [])
    .map((id) => catalog.regions.get(id))
    .filter((row): row is NonNullable<typeof row> => !!row)
    .sort((a, b) => a.sort - b.sort)
    .map(({ id, slug, name }) => ({ id, slug, name }));
}

function seasonFields(race: Record<string, unknown>, deadlines: Record<string, unknown>[], today = utahToday()) {
  const timing = raceTiming(race, deadlines, today, false);
  const past = timing.seasonYear != null && timing.seasonYear < Number(today.slice(0, 4)) && !timing.payable;
  const settled = past ? raceTiming(race, deadlines, today, true) : timing;
  return {
    seasonYear: settled.seasonYear,
    ranOn: settled.ranOn,
    finalDueOn: settled.finalDueOn,
    nominationsClosed: settled.nominationsClosed,
    seasonClosed: settled.seasonClosed,
    payable: settled.payable,
    closedLabel: settled.closedLabel,
  };
}

function nextOpen(deadlines: Record<string, unknown>[], today: string) {
  return deadlines
    .filter((row) => day(row.due_on) && day(row.due_on)! >= today)
    .sort((a, b) => String(a.due_on).localeCompare(String(b.due_on)))[0];
}

function card(catalog: Catalog, race: Record<string, unknown>, today: string) {
  const deadlines = deadlinesFor(catalog, race.id as string);
  const next = nextOpen(deadlines, today);
  const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
  return {
    id: race.id,
    name: cleanRaceName(race.name, race.year, track?.name),
    year: race.year,
    grade: race.grade ?? "",
    trackId: track?.id ?? "",
    trackName: track?.name ?? "",
    state: text(race.state) || stateCode(text(track?.state)) || null,
    track: track
      ? { id: track.id, name: track.name, shortName: track.short_name ?? "", slug: text(track.slug), state: stateCode(text(track.state)) || text(track.state) }
      : null,
    seriesKey: text(race.series_key),
    regionIds: regionsOf(catalog, race.id as string).map((region) => region.id),
    regions: regionsOf(catalog, race.id as string),
    raceDateStart: day(race.race_date_start),
    raceDateEnd: day(race.race_date_end),
    trialsText: orNull(text(race.trials_text)),
    finalsText: orNull(text(race.finals_text)),
    eligibilityNote: orNull(text(race.eligibility_note)),
    purseAddedCents: race.purse_added_cents == null ? null : Number(race.purse_added_cents),
    purseEstimatedCents: race.purse_estimated_cents == null ? null : Number(race.purse_estimated_cents),
    officialPageUrl: orNull(text(race.official_page_url)),
    nextDueOn: day(next?.due_on),
    nextLabel: next?.label ?? "",
    nextAmountCents: next?.amount_cents ?? null,
    deadlines: deadlines.map((row) => ({
      dueOn: day(row.due_on),
      label: row.label ?? "",
      amountCents: row.amount_cents == null ? null : Number(row.amount_cents),
      kind: orNull(text(row.kind)),
      dueNote: orNull(text(row.due_note)),
    })),
    nextDeadline: next
      ? { id: next.id, kind: next.kind, label: next.label ?? "", dueOn: day(next.due_on), amountCents: next.amount_cents ?? null }
      : null,
    deadlineCount: deadlines.length,
    seedOnly: race.seed === true,
    ...seasonFields(race, deadlinesFor(catalog, race.id as string)),
    ...listedFacts(race),
    eligibilitySummary: describeRace(rulesOf(race)).summary,
    disclaimer: DISCLAIMER,
    provenance: provenance(race, text(race.official_page_url) || text(race.form_url)),
    sort: day(next?.due_on) ?? "9999-99-99",
  };
}

function listedFacts(race: Record<string, unknown>) {
  const rules = rulesOf(race);
  const facts: Record<string, unknown> = {};
  if (race.purse_added_cents != null) facts.purseCents = Number(race.purse_added_cents);
  else if (race.purse_estimated_cents != null) facts.purseCents = Number(race.purse_estimated_cents);
  if (text(race.distance)) facts.distance = text(race.distance);
  if (text(race.form_url)) facts.formUrl = text(race.form_url);
  if (rules.ageMin != null || rules.ageMax != null) facts.age = { min: rules.ageMin, max: rules.ageMax };
  if (rules.eligibilitySexes.length) facts.sex = rules.eligibilitySexes;
  return facts;
}

function inRange(race: Record<string, unknown>, deadlines: Record<string, unknown>[], events: Record<string, unknown>[], from: string, to: string) {
  if (!from && !to) return true;
  const dates = [
    day(race.race_date_start),
    day(race.race_date_end),
    ...deadlines.map((row) => day(row.due_on)),
    ...events.map((row) => eventDate(row.event_date)),
  ].filter((value): value is string => !!value);
  return dates.some((date) => (!from || date >= from) && (!to || date <= to));
}

function inWindow(date: string | null, from: string, to: string) {
  if (!from && !to) return true;
  return !!date && (!from || date >= from) && (!to || date <= to);
}

export async function marksForRaces(viewer: string, raceIds: string[]) {
  const ids = [...new Set(raceIds.filter((id) => isUuid(id)))].slice(0, 200);
  if (!ids.length) return [];
  const horses = await supabase.from("owner_horses").select("id,name,sire,dam,foaled_year").eq("owner_id", viewer).limit(80);
  if (horses.error) throwDb(horses.error);
  const horseIds = (horses.data ?? []).map((row) => row.id as string);
  if (!horseIds.length) return [];
  const noms = await supabase.from("horse_nominations").select("id,race_id,horse_id,status").in("horse_id", horseIds).in("race_id", ids).limit(200);
  if (noms.error) throwDb(noms.error);
  const nomIds = (noms.data ?? []).map((row) => row.id as string);
  const pays = nomIds.length
    ? await supabase.from("horse_nomination_payments").select("nomination_id,status").in("nomination_id", nomIds).limit(400)
    : { data: [] as Record<string, unknown>[], error: null };
  if (pays.error) throwDb(pays.error);
  const name = new Map((horses.data ?? []).map((row) => [row.id as string, horseDisplayName(row)]));
  return (noms.data ?? []).map((row) => ({
    raceId: String(row.race_id),
    horse: name.get(row.horse_id as string) ?? "",
    horseId: String(row.horse_id),
    horseName: name.get(row.horse_id as string) ?? "",
    status: String(row.status ?? ""),
    payment: String((pays.data ?? []).find((item) => item.nomination_id === row.id)?.status ?? "unpaid"),
  }));
}

export async function listRegions() {
  const { data, error } = await supabase.from("nomination_regions").select("id,slug,name,sort").order("sort").limit(50);
  if (error) throwDb(error);
  return { regions: data ?? [] };
}

export async function listTracks() {
  const catalog = await loadCatalog(false);
  const tracks = [...catalog.tracks.values()]
    .filter((track) => catalog.races.some((race) => race.track_id === track.id))
    .map((track) => trackView(track, true));
  const seen = new Set<string>();
  return {
    tracks: tracks.filter((track) => {
      const key = trackKey(track?.name, track && "state" in track ? track.state : "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

function many(value: unknown) {
  const raw = Array.isArray(value) ? value : value == null || value === "" ? [] : [value];
  return raw.flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);
}

function raceState(catalog: Catalog, race: Record<string, unknown>) {
  const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
  return text(race.state) || stateCode(text(track?.state)) || "";
}

export async function listFilters(query: Record<string, unknown> = {}) {
  const breed = text(query.breed);
  if (breed && breed !== "quarter_horse" && breed !== "thoroughbred") {
    throw new NominationError(400, "Breed is quarter_horse or thoroughbred.", "invalid");
  }
  const catalog = await loadCatalog(false);
  const states = new Map<string, number>();
  const tracks = new Map<string, number>();
  const unmapped: { id: string; name: string; year: number; missing: string[] }[] = [];
  let unsetBreed = 0;
  for (const race of catalog.races) {
    const raceBreed = text(race.eligibility_breed);
    // A breed filled from the seed file is not stored on the race, so staff still have to set it.
    if (!raceBreed || (Array.isArray(race.seed_filled) && race.seed_filled.includes("eligibility_breed"))) unsetBreed += 1;
    if (breed && raceBreed !== breed) continue;
    const code = raceState(catalog, race);
    const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
    const missing = [...(!track ? ["track"] : []), ...(!code ? ["state"] : [])];
    if (missing.length) unmapped.push({ id: race.id as string, name: String(race.name), year: Number(race.year), missing });
    if (code) states.set(code, (states.get(code) ?? 0) + 1);
    if (track) tracks.set(track.id as string, (tracks.get(track.id as string) ?? 0) + 1);
  }
  return {
    states: [...states.entries()]
      .map(([code, count]) => ({ state: code, name: stateName(code), count }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    tracks: [...tracks.entries()]
      .map(([id, count]) => {
        const track = catalog.tracks.get(id)!;
        return {
          id,
          slug: text(track.slug),
          name: String(track.name),
          state: stateCode(text(track.state)) || text(track.state),
          count,
        };
      })
      .filter((track, _index, all) => all.findIndex((item) => trackKey(item.name, item.state) === trackKey(track.name, track.state)) === _index)
      .sort((a, b) => a.name.localeCompare(b.name)),
    unmapped,
    unsetBreed,
  };
}

/** Dates from today still fit. The rows that used to fill this cap were older than today. */
const CALENDAR_ITEM_CAP = 500;

export async function listRaces(query: Record<string, unknown>, viewer = "") {
  const month = text(query.month);
  const askedFrom = text(query.from);
  const askedTo = text(query.to);
  let from = askedFrom;
  let to = askedTo;
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new NominationError(400, "Month is YYYY-MM.", "invalid");
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) {
    throw new NominationError(400, "Dates are YYYY-MM-DD.", "invalid");
  }
  if (month) {
    const [year, mon] = month.split("-").map(Number);
    const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
    const start = `${month}-01`;
    const end = `${month}-${String(last).padStart(2, "0")}`;
    from = from && from > start ? from : start;
    to = to && to < end ? to : end;
  }
  const region = text(query.region);
  const trackValues = many(query.track);
  const trackIds = new Set<string>();
  const trackSlugs = new Set<string>();
  for (const value of trackValues) {
    if (isUuid(value)) trackIds.add(value);
    else if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) trackSlugs.add(value);
    else throw new NominationError(400, "Track was not found.", "invalid");
  }
  const states = many(query.state).map((value) => (/^[A-Za-z]{2}$/.test(value) ? stateCode(value) ?? "" : ""));
  if (states.some((value) => !value)) throw new NominationError(400, "State is a two-letter code.", "invalid");
  const stateSet = new Set(states);
  const breed = text(query.breed);
  if (breed && breed !== "quarter_horse" && breed !== "thoroughbred") throw new NominationError(400, "Breed is quarter_horse or thoroughbred.", "invalid");
  const q = text(query.q).toLowerCase();
  if (q.length > 80) throw new NominationError(400, "Search is too long.", "invalid");
  const limitRaw = text(query.limit);
  const offsetRaw = text(query.offset);
  const limit = limitRaw ? Number(limitRaw) : 50;
  const offset = offsetRaw ? Number(offsetRaw) : 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new NominationError(400, "Limit is 1 to 100.", "invalid");
  if (!Number.isInteger(offset) || offset < 0) throw new NominationError(400, "Offset is zero or more.", "invalid");
  const picked = parseTypes(text(query.types));
  if (picked.error) throw new NominationError(400, picked.error, "invalid");
  const catalog = await loadCatalog(false);
  const today = utahToday();
  const horsePromise = viewer ? visibleHorses(viewer) : Promise.resolve([]);
  const loaded = await eventsFor(catalog.races.map((race) => race.id as string), true);
  if (loaded.error) throwDb(loaded.error);
  const events = groupEvents(loaded.rows);
  const matched = catalog.races.filter((race) => {
    const deadlines = deadlinesFor(catalog, race.id as string);
    const raceEvents = events.get(race.id as string) ?? [];
    const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
    if (trackIds.size || trackSlugs.size) {
      const idHit = trackIds.size > 0 && trackIds.has(String(race.track_id ?? ""));
      const slugHit = trackSlugs.size > 0 && trackSlugs.has(text(track?.slug));
      if (!idHit && !slugHit) return false;
    }
    if (stateSet.size && !stateSet.has(raceState(catalog, race))) return false;
    if (breed && text(race.eligibility_breed) !== breed) return false;
    if (q) {
      const hay = [race.name, track?.name, track?.short_name, track?.slug, raceState(catalog, race), stateName(raceState(catalog, race))]
        .map((value) => text(value).toLowerCase())
        .join(" ");
      if (!hay.includes(q)) return false;
    }
    if (region && !regionsOf(catalog, race.id as string).some((item) => item.slug === region)) return false;
    return inRange(race, deadlines, raceEvents, from, to);
  });
  const ordered = matched
    .map((race) => card(catalog, race, today))
    .sort((a, b) => a.sort.localeCompare(b.sort) || String(a.name).localeCompare(String(b.name)));
  const page = ordered.slice(offset, offset + limit).map(({ sort: _sort, ...race }) => race);
  const pageIds = page.map((race) => race.id as string);
  const [counts, horses] = await Promise.all([raceDocumentCounts(pageIds), horsePromise]);
  const fits = await fitsByRace(viewer, catalog, pageIds, horses);
  const withCounts = page.map((race) => ({
    ...race,
    documentCount: counts.get(race.id as string) ?? 0,
    fitsHorseCount: fits.get(race.id as string)?.eligible ?? 0,
    fitsYourHorses: (fits.get(race.id as string)?.eligible ?? 0) > 0,
  }));
  // A from, to, or month keeps that window. Otherwise items start today, so the cap is the next dates.
  const windowAsked = Boolean(month || askedFrom || askedTo);
  const items = calendarItems(
    catalog,
    events,
    matched.map((race) => race.id as string),
    windowAsked ? from : today,
    windowAsked ? to : "",
  )
    .filter((item) => !picked.types || picked.types.has(item.type))
    .slice(0, CALENDAR_ITEM_CAP);
  return { races: withCounts, items, total: matched.length, limit, offset };
}

function groupEvents(rows: Record<string, unknown>[]) {
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const id = String(row.race_id ?? "");
    const list = grouped.get(id);
    if (list) list.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

function calendarItems(catalog: Catalog, events: Map<string, Record<string, unknown>[]>, raceIds: string[], from: string, to: string) {
  const wanted = new Set(raceIds);
  const items: { type: string; date: string; raceId: string; raceName: string; seriesKey: string; trackName: string; id: string; kind: string; label: string }[] = [];
  for (const race of catalog.races) {
    if (!wanted.has(race.id as string)) continue;
    const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
    const base = {
      raceId: race.id as string,
      raceName: String(race.name),
      seriesKey: text(race.series_key),
      trackName: text(track?.name),
    };
    for (const deadline of deadlinesFor(catalog, race.id as string)) {
      const date = day(deadline.due_on);
      if (!inWindow(date, from, to) || !date) continue;
      items.push({ ...base, type: "deadline", date, id: deadline.id as string, kind: String(deadline.kind), label: String(deadline.label ?? "") });
    }
    for (const event of events.get(race.id as string) ?? []) {
      const date = eventDate(event.event_date);
      if (!inWindow(date, from, to) || !date) continue;
      items.push({ ...base, type: eventType(String(event.kind)), date, id: event.id as string, kind: String(event.kind), label: eventLabel(String(event.kind)), trackName: text(event.track) || base.trackName });
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date) || a.raceName.localeCompare(b.raceName));
}

async function fitsByRace(viewer: string, catalog: Catalog, raceIds: string[], openedHorses?: OpenHorse[]) {
  const counts = new Map<string, { eligible: number }>();
  for (const id of raceIds) counts.set(id, { eligible: 0 });
  if (!viewer || !raceIds.length) return counts;
  const horses = openedHorses ?? (await visibleHorses(viewer));
  const facts = await loadFactsMany(horses.map((opened) => opened.horse));
  const wanted = new Set(raceIds);
  for (const opened of horses) {
    const fact = facts.get(String(opened.horse.id));
    if (!fact) continue;
    for (const race of catalog.races) {
      if (!wanted.has(race.id as string)) continue;
      if (judge(fact, rulesOf(race), "", false, false).bucket !== "eligible") continue;
      const row = counts.get(race.id as string);
      if (row) row.eligible += 1;
    }
  }
  return counts;
}

async function raceDocumentCounts(raceIds: string[]) {
  const counts = new Map<string, number>();
  if (!raceIds.length) return counts;
  const { data, error } = await supabase.from("nomination_documents").select("race_id").in("race_id", raceIds).limit(5000);
  if (error) throwDb(error);
  for (const row of data ?? []) counts.set(row.race_id as string, (counts.get(row.race_id as string) ?? 0) + 1);
  return counts;
}

export async function raceDetail(raceId: string, admin: boolean) {
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const catalog = await loadCatalog(admin);
  const race = catalog.races.find((row) => row.id === raceId);
  if (!race) throw new NominationError(404, "That race was not found.", "not_found");
  const deadlines = deadlinesFor(catalog, raceId)
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map((row) => presentDeadline(row, row.payee_id ? catalog.payees.get(row.payee_id as string) : undefined, race.payee_id ? catalog.payees.get(race.payee_id as string) : undefined));
  const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
  const presented = { ...presentRace(race, track, regionsOf(catalog, raceId)), ...seasonFields(race, deadlinesFor(catalog, raceId)) };
  const counts = await raceDocumentCounts([raceId]);
  const loaded = await eventsFor([raceId], !admin);
  if (loaded.error) throwDb(loaded.error);
  const events = loaded.rows.map(presentEvent);
  return { race: { ...presented, deadlines, events, documentCount: counts.get(raceId) ?? 0 }, deadlines, events };
}

export async function raceTimeline(raceId: string) {
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const catalog = await loadCatalog(false);
  const race = catalog.races.find((row) => row.id === raceId);
  if (!race) throw new NominationError(404, "That race was not found.", "not_found");
  const seriesKey = text(race.series_key);
  const series = seriesKey ? catalog.races.filter((row) => text(row.series_key) === seriesKey) : [race];
  const loaded = await eventsFor(series.map((row) => row.id as string), true);
  if (loaded.error) throwDb(loaded.error);
  const timeline: { type: string; date: string | null; id: string; raceId: string; raceName: string; kind: string; label: string; amountCents?: number | null; track?: string; notes?: string }[] = [];
  for (const member of series) {
    for (const deadline of deadlinesFor(catalog, member.id as string)) {
      timeline.push({
        type: "deadline",
        date: day(deadline.due_on),
        id: deadline.id as string,
        raceId: member.id as string,
        raceName: String(member.name),
        kind: String(deadline.kind),
        label: String(deadline.label ?? ""),
        amountCents: (deadline.amount_cents as number | null) ?? null,
      });
    }
  }
  for (const event of loaded.rows) {
    const member = series.find((row) => row.id === event.race_id);
    timeline.push({
      type: eventType(String(event.kind)),
      date: eventDate(event.event_date),
      id: event.id as string,
      raceId: String(event.race_id),
      raceName: String(member?.name ?? ""),
      kind: String(event.kind),
      label: eventLabel(String(event.kind)),
      track: text(event.track),
      notes: text(event.notes),
    });
  }
  timeline.sort((a, b) => String(a.date ?? "9999-99-99").localeCompare(String(b.date ?? "9999-99-99")) || a.label.localeCompare(b.label));
  return { raceId, seriesKey, timeline };
}

function presentNomination(row: Record<string, unknown>, horseName: string, race?: Record<string, unknown>, payments: Record<string, unknown>[] = []) {
  const subject = row.subject === "expected_foal" ? "expected_foal" : "horse";
  const label = subject === "expected_foal" ? `${horseName} ${row.foal_year} foal` : horseName;
  return {
    id: row.id,
    horseId: row.horse_id,
    raceId: row.race_id,
    subject,
    foalYear: row.foal_year ?? null,
    label,
    status: row.status,
    nominatedOn: day(row.nominated_on),
    note: row.note ?? "",
    updatedAt: row.updated_at,
    ...(race ? { race: { id: race.id, name: race.name, year: race.year } } : {}),
    ...(payments.length || race ? { payments: payments.map(presentPayment) } : {}),
  };
}

export function presentPayment(row: Record<string, unknown>) {
  return {
    id: row.id,
    nominationId: row.nomination_id,
    deadlineId: row.deadline_id,
    status: row.status,
    paidOn: day(row.paid_on),
    amountCents: row.amount_cents ?? null,
    feeCents: null,
    stayblzFeeCents: null,
    method: row.method ?? null,
    reference: row.reference ?? "",
    proofDocumentId: row.proof_document_id ?? null,
    note: row.note ?? "",
    stripePaymentIntentId: null,
    stripeChargeId: null,
    markedAt: row.marked_at ?? null,
  };
}

/**
 * My Schedule answers are kept per person for up to 10 minutes (routes/nominations.ts, key my-schedule:<id>:...).
 * After a write on a horse, the writer's are dropped at once, and every owner's and trainer's as soon as they're known.
 * If that lookup fails, every schedule in this process is dropped instead. Other API processes keep theirs until they
 * expire. Routes that give or end access to a horse drop that person's own.
 */
function forgetSchedules(horse: { id: string; owner_id: string }, viewer: string) {
  dropFreshPrefix(`my-schedule:${viewer}:`);
  dropFreshPrefix(`my-schedule:${horse.owner_id}:`);
  const trainers = supabase.from("care_providers").select("account_id").eq("horse_id", horse.id).eq("status", "active").eq("provider_type", "trainer");
  void Promise.all([ownerIds(horse), trainers])
    .then(([owners, found]) => {
      if (found.error) throw found.error;
      for (const id of [...owners, ...(found.data ?? []).map((row) => row.account_id)]) dropFreshPrefix(`my-schedule:${id}:`);
    })
    .catch(() => dropFreshPrefix("my-schedule:"));
}

/** Every member write on a horse (save, paid mark, request, accepted request) tells its owners and clears their schedules. */
function tell(horse: { id: string; owner_id: string; name: string }, actor: string, title: string, body: string) {
  forgetSchedules(horse, actor);
  notifyAfter(async () => ({
    kind: "nomination",
    to: await ownerIds(horse),
    actor,
    title,
    body,
    link: `/community/horses/${horse.id}`,
    ref: `nom:${horse.id}:${Date.now()}`,
  }));
}

async function propose(
  horse: OpenHorse["horse"],
  viewer: string,
  kind: "nomination" | "payment",
  raceId: string,
  deadlineId: string | null,
  subject: string,
  payload: Record<string, unknown>,
) {
  // One waiting request per horse, race, kind and subject (and deadline, for a paid mark). No unique index backs this,
  // so two requests sent in the same instant could still both be stored; each is still answered on its own.
  let query = supabase
    .from("horse_nomination_changes")
    .select("*")
    .eq("horse_id", horse.id)
    .eq("race_id", raceId)
    .eq("kind", kind)
    .eq("subject", subject)
    .eq("status", "pending");
  query = deadlineId ? query.eq("deadline_id", deadlineId) : query.is("deadline_id", null);
  const { data: waiting, error: waitingError } = await query.limit(20);
  if (waitingError) throwDb(waitingError);
  if ((waiting ?? []).some((row) => row.proposed_by !== viewer)) {
    throw new NominationError(
      409,
      kind === "payment"
        ? "Another owner already asked to change this payment. Accept or decline that request first."
        : "Another owner already asked to change this race. Accept or decline that request first.",
      "change_waiting",
    );
  }
  // The same request again (a double tap, a retry) answers with the one already waiting.
  const same = (waiting ?? []).find((row) => samePayload(row.payload, payload));
  if (same) return { pending: true as const, change: presentChange(same) };
  // A new request from the same person replaces their older one for this race, so only the latest can be accepted.
  const older = (waiting ?? []).map((row) => row.id as string);
  if (older.length) {
    const replaced = await supabase
      .from("horse_nomination_changes")
      .update({ status: "declined", decided_by: viewer, decided_at: new Date().toISOString() })
      .in("id", older)
      .eq("status", "pending");
    if (replaced.error) throwDb(replaced.error);
  }
  const { data, error } = await supabase
    .from("horse_nomination_changes")
    .insert({
      horse_id: horse.id,
      race_id: raceId,
      deadline_id: deadlineId,
      proposed_by: viewer,
      kind,
      subject,
      payload,
      // The API's clock, like updated_at on the nominations and payments it is compared with (closedReason).
      created_at: new Date().toISOString(),
    })
    .select("*")
    .single();
  if (error || !data) throwDb(error);
  tell(horse, viewer, "Nomination change to approve", `${horse.name}: a change is waiting for your OK.`);
  return { pending: true as const, change: presentChange(data) };
}

function presentChange(data: Record<string, unknown>) {
  return {
    id: data.id,
    horseId: data.horse_id,
    raceId: data.race_id,
    deadlineId: data.deadline_id,
    kind: data.kind,
    subject: data.subject,
    payload: data.payload,
    createdAt: data.created_at,
  };
}

/** Postgres jsonb reorders keys, so compare with sorted keys. */
function samePayload(stored: unknown, next: Record<string, unknown>) {
  const sorted = (value: unknown) =>
    JSON.stringify(
      Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))),
    );
  return sorted(stored) === sorted(next);
}

/**
 * A check marked mailed can still be marked paid or confirmed after the deadline (or after the race), because the
 * money was sent in time. This is the only change paymentBlock lets through; every other one is still refused.
 */
function settlesMailed(current: unknown, next: unknown) {
  return current === "mailed" && (next === "paid" || next === "confirmed");
}

/** The stored paid mark for one horse on one deadline, or null when there is none. */
async function currentPaymentStatus(horseId: string, raceId: string, deadlineId: string, subject: string): Promise<string | null> {
  const nomination = await supabase
    .from("horse_nominations")
    .select("id")
    .eq("horse_id", horseId)
    .eq("race_id", raceId)
    .eq("subject", subject)
    .maybeSingle();
  if (nomination.error) throwDb(nomination.error);
  if (!nomination.data) return null;
  const payment = await supabase
    .from("horse_nomination_payments")
    .select("status")
    .eq("nomination_id", nomination.data.id as string)
    .eq("deadline_id", deadlineId)
    .maybeSingle();
  if (payment.error) throwDb(payment.error);
  return payment.data ? String(payment.data.status) : null;
}

/** Saved after the request was made. Both times come from the API's clock (saveNomination, writePayment, propose). */
function changedSince(row: Record<string, unknown> | null | undefined, change: Record<string, unknown>) {
  const saved = Date.parse(String(row?.updated_at ?? ""));
  const asked = Date.parse(String(change.created_at ?? ""));
  return Number.isFinite(saved) && Number.isFinite(asked) && saved > asked;
}

/**
 * Why a waiting request can no longer be accepted, or null. Checked before it is accepted:
 * a newer direct save wins over an older request, and a paid mark still needs its nomination and an open deadline.
 */
async function closedReason(change: Record<string, unknown>, horse: OpenHorse["horse"]): Promise<{ message: string; code: string } | null> {
  const subject = change.subject === "expected_foal" ? "expected_foal" : "horse";
  if (change.kind === "nomination") {
    const current = await supabase
      .from("horse_nominations")
      .select("id,updated_at")
      .eq("horse_id", horse.id)
      .eq("race_id", String(change.race_id))
      .eq("subject", subject)
      .maybeSingle();
    if (current.error) throwDb(current.error);
    if (changedSince(current.data, change)) {
      return { message: "This race was changed after the request was made, so the request was closed. Ask again if it's still needed.", code: "changed_since" };
    }
    return null;
  }
  const payload = (change.payload ?? {}) as Record<string, unknown>;
  const nominationId = text(payload.nominationId);
  const nomination = isUuid(nominationId)
    ? await supabase.from("horse_nominations").select("id,horse_id,race_id").eq("id", nominationId).maybeSingle()
    : { data: null, error: null };
  if (nomination.error) throwDb(nomination.error);
  if (!nomination.data || nomination.data.horse_id !== horse.id || nomination.data.race_id !== change.race_id) {
    return { message: "The nomination this payment belongs to is no longer on file, so the request was closed.", code: "nomination_missing" };
  }
  const catalog = await loadCatalog(false);
  const deadline = catalog.deadlines.find((row) => row.id === change.deadline_id);
  if (!deadline || deadline.race_id !== change.race_id) {
    return { message: "That deadline is no longer listed, so the request was closed.", code: "not_found" };
  }
  const race = catalog.races.find((row) => row.id === deadline.race_id);
  const payment = await supabase
    .from("horse_nomination_payments")
    .select("id,status,updated_at")
    .eq("nomination_id", nominationId)
    .eq("deadline_id", String(change.deadline_id))
    .maybeSingle();
  if (payment.error) throwDb(payment.error);
  const block = paymentBlock(race ?? {}, deadlinesFor(catalog, String(deadline.race_id)), calendarDay(deadline.due_on), utahToday());
  if (block && !settlesMailed(payment.data?.status, payload.status)) {
    return { message: `${block.message} The request was closed.`, code: block.code };
  }
  if (changedSince(payment.data, change)) {
    return { message: "This payment was changed after the request was made, so the request was closed. Ask again if it's still needed.", code: "changed_since" };
  }
  return null;
}

function nominationInput(body: Record<string, unknown>, facts: HorseFacts) {
  const status = text(body.status);
  if (!NOM_STATUS.includes(status)) throw new NominationError(400, "Choose a nomination status.", "invalid");
  const subject = body.subject === "expected_foal" ? "expected_foal" : "horse";
  const note = text(body.note);
  if (note.length > 500) throw new NominationError(400, "The note is too long.", "invalid");
  const nominatedOn = body.nominatedOn == null || body.nominatedOn === "" ? null : day(body.nominatedOn);
  if (body.nominatedOn && !nominatedOn) throw new NominationError(400, "Nominated on is YYYY-MM-DD.", "invalid");
  let foalYear: number | null = null;
  if (subject === "expected_foal") {
    const foal = expectedFoal(facts);
    if (!foal) throw new NominationError(409, "This mare has no expected foal on file.", "no_expected_foal");
    foalYear = foal.foalYear;
  }
  return { status, subject, note, nominatedOn, foalYear };
}

export async function saveNomination(viewer: string, horseId: string, raceId: string, body: Record<string, unknown>, force = false) {
  const opened = await openHorse(horseId, viewer);
  if (opened.level !== "edit") throw denied();
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const catalog = await loadCatalog(false);
  const race = catalog.races.find((row) => row.id === raceId);
  if (!race) throw new NominationError(404, "That race was not found.", "not_found");
  if (race.seed === true) return { seedOnly: true as const, formUrl: orNull(text(race.form_url)) };
  const facts = await loadFacts(opened.horse);
  const input = nominationInput(body, facts);
  if (!force && opened.access.role === "coowner" && opened.horse.require_approval) {
    return propose(opened.horse, viewer, "nomination", raceId, null, input.subject, input);
  }
  const existing = await supabase
    .from("horse_nominations")
    .select("*")
    .eq("horse_id", horseId)
    .eq("race_id", raceId)
    .eq("subject", input.subject)
    .maybeSingle();
  if (existing.error) throwDb(existing.error);
  const now = new Date().toISOString();
  const saved = existing.data
    ? await supabase
        .from("horse_nominations")
        .update({
          status: input.status,
          nominated_on: input.nominatedOn,
          note: input.note,
          foal_year: input.foalYear,
          updated_by: viewer,
          updated_at: now,
        })
        .eq("id", existing.data.id)
        .select("*")
        .single()
    : await supabase
        .from("horse_nominations")
        .insert({
          horse_id: horseId,
          race_id: raceId,
          subject: input.subject,
          foal_year: input.foalYear,
          status: input.status,
          nominated_on: input.nominatedOn,
          note: input.note,
          created_by: viewer,
          updated_by: viewer,
          updated_at: now,
        })
        .select("*")
        .single();
  if (saved.error || !saved.data) throwDb(saved.error);
  tell(opened.horse, viewer, "Nomination updated", `${opened.horse.name}: ${input.status.replaceAll("_", " ")}.`);
  return { nomination: presentNomination(saved.data, opened.horse.name) };
}

async function paymentInput(horseId: string, body: Record<string, unknown>) {
  for (const key of CLOSED_PAY) if (key in body) throw new NominationError(400, "That field is not set here.", "invalid");
  const status = text(body.status);
  if (!PAY_STATUS.includes(status)) throw new NominationError(400, "Choose a paid status.", "invalid");
  const method = body.method == null || body.method === "" ? null : text(body.method);
  if (method && !PAY_METHOD.includes(method)) throw new NominationError(400, "Method is card, ach, check, or manual.", "invalid");
  const paidOn = body.paidOn == null || body.paidOn === "" ? null : day(body.paidOn);
  if (body.paidOn && !paidOn) throw new NominationError(400, "Paid on is YYYY-MM-DD.", "invalid");
  const amount = body.amountCents == null || body.amountCents === "" ? null : Number(body.amountCents);
  if (amount != null && (!Number.isInteger(amount) || amount < 0 || amount > 100_000_000)) {
    throw new NominationError(400, "Amount is cents.", "invalid");
  }
  const note = text(body.note);
  const reference = text(body.reference);
  if (note.length > 500 || reference.length > 80) throw new NominationError(400, "That note is too long.", "invalid");
  let proof: string | null = null;
  if (body.proofDocumentId) {
    if (!isUuid(body.proofDocumentId)) throw new NominationError(400, "That document was not found.", "invalid");
    const doc = await supabase.from("horse_documents").select("id,horse_id,deleted_at").eq("id", body.proofDocumentId).maybeSingle();
    if (doc.error) throwDb(doc.error);
    if (!doc.data || doc.data.horse_id !== horseId || doc.data.deleted_at) throw new NominationError(400, "That document was not found.", "invalid");
    proof = doc.data.id as string;
  }
  const details = PAY_DETAILS.some((key) => key in body);
  return { status, method, paidOn, amount, note, reference, proof, details, subject: body.subject === "expected_foal" ? "expected_foal" : "horse" };
}

export async function savePayment(viewer: string, horseId: string, deadlineId: string, body: Record<string, unknown>) {
  const opened = await openHorse(horseId, viewer);
  if (opened.level !== "edit") throw denied();
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const input = await paymentInput(horseId, body);
  const catalog = await loadCatalog(false);
  const deadline = catalog.deadlines.find((row) => row.id === deadlineId);
  if (!deadline) throw new NominationError(404, "That deadline was not found.", "not_found");
  const race = catalog.races.find((row) => row.id === deadline.race_id);
  const block = paymentBlock(race ?? {}, deadlinesFor(catalog, String(deadline.race_id)), calendarDay(deadline.due_on), utahToday());
  if (block && !settlesMailed(await currentPaymentStatus(horseId, String(deadline.race_id), deadlineId, input.subject), input.status)) {
    throw new NominationError(409, block.message, block.code);
  }
  const nomination = await supabase
    .from("horse_nominations")
    .select("*")
    .eq("horse_id", horseId)
    .eq("race_id", deadline.race_id)
    .eq("subject", input.subject)
    .maybeSingle();
  if (nomination.error) throwDb(nomination.error);
  if (!nomination.data) throw new NominationError(404, "That deadline was not found.", "not_found");
  if (opened.access.role === "coowner" && opened.horse.require_approval) {
    return propose(opened.horse, viewer, "payment", deadline.race_id as string, deadlineId, input.subject, { ...input, nominationId: nomination.data.id });
  }
  const payment = await writePayment(nomination.data.id as string, deadlineId, viewer, input);
  tell(opened.horse, viewer, "Payment mark updated", `${opened.horse.name}: ${input.status.replaceAll("_", " ")}.`);
  return { payment };
}

async function writePayment(
  nominationId: string,
  deadlineId: string,
  viewer: string,
  input: { status: string; method: string | null; paidOn: string | null; amount: number | null; note: string; reference: string; proof: string | null; details: boolean },
) {
  const existing = await supabase.from("horse_nomination_payments").select("*").eq("nomination_id", nominationId).eq("deadline_id", deadlineId).maybeSingle();
  if (existing.error) throwDb(existing.error);
  const now = new Date().toISOString();
  // Sent details replace the stored ones (an empty value clears that field). A status-only save,
  // such as Mark as paid on a mailed check, leaves the stored details as they are.
  const details = input.details || !existing.data
    ? {
        paid_on: input.paidOn,
        amount_cents: input.amount,
        method: input.method,
        reference: input.reference,
        proof_document_id: input.proof,
        note: input.note,
      }
    : {};
  const fields = {
    status: input.status,
    ...details,
    marked_by: viewer,
    marked_at: now,
    updated_at: now,
  };
  const saved = existing.data
    ? await supabase.from("horse_nomination_payments").update(fields).eq("id", existing.data.id).select("*").single()
    : await supabase.from("horse_nomination_payments").insert({ nomination_id: nominationId, deadline_id: deadlineId, ...fields }).select("*").single();
  if (saved.error || !saved.data) throwDb(saved.error);
  return presentPayment(saved.data);
}

/**
 * A check Stayblz mailed marks its own payment as mailed. Safe to repeat: a payment that is already mailed, paid,
 * confirmed, or not applicable stays as it is, and so does one a person saved after the check went out.
 * Stored details are kept. Nothing is written when the horse, race, and deadline don't lead to exactly one payment.
 */
export async function markMailedPayment(mail: { horseId: string; raceId: string; deadlineId: string; accountId: string; mailedAt: string | null }) {
  const nominations = await supabase.from("horse_nominations").select("id").eq("horse_id", mail.horseId).eq("race_id", mail.raceId).limit(2);
  if (nominations.error) throwDb(nominations.error);
  // A mailing names the horse only. With both the mare and her expected foal nominated, which one it paid for is unknown.
  if (nominations.data?.length !== 1) return;
  const nominationId = nominations.data[0].id as string;
  const deadline = await supabase.from("nomination_deadlines").select("id").eq("id", mail.deadlineId).eq("race_id", mail.raceId).maybeSingle();
  if (deadline.error) throwDb(deadline.error);
  if (!deadline.data) return;
  const existing = await supabase.from("horse_nomination_payments").select("id,status,updated_at").eq("nomination_id", nominationId).eq("deadline_id", mail.deadlineId).maybeSingle();
  if (existing.error) throwDb(existing.error);
  const now = new Date().toISOString();
  const fields = { status: "mailed", marked_by: mail.accountId, marked_at: now, updated_at: now };
  if (existing.data) {
    if (!["unpaid", "planned", "unknown"].includes(String(existing.data.status))) return;
    if (Date.parse(String(existing.data.updated_at)) > Date.parse(String(mail.mailedAt))) return;
    // The status check keeps a mark saved a moment ago, such as paid, from being overwritten.
    const saved = await supabase.from("horse_nomination_payments").update(fields).eq("id", existing.data.id).eq("status", existing.data.status);
    if (saved.error) throwDb(saved.error);
  } else {
    const saved = await supabase.from("horse_nomination_payments").insert({ nomination_id: nominationId, deadline_id: mail.deadlineId, ...fields });
    if (saved.error) throwDb(saved.error);
  }
  const horse = await supabase.from("owner_horses").select("id,owner_id").eq("id", mail.horseId).maybeSingle();
  if (horse.data) forgetSchedules({ id: horse.data.id as string, owner_id: horse.data.owner_id as string }, mail.accountId);
}

export async function listHorseNominations(viewer: string, horseId: string) {
  const opened = await openHorse(horseId, viewer);
  const bundle = await horseBundle(viewer, horseId);
  const catalog = await loadCatalog(false);
  return {
    canEdit: opened.level === "edit",
    nominations: bundle.nominations.map((nomination) => {
      const race = catalog.races.find((row) => row.id === nomination.raceId);
      const track = race?.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
      const payments = new Map((nomination.payments ?? []).map((payment) => [payment.deadlineId, payment.status]));
      const deadlines = deadlinesFor(catalog, String(nomination.raceId))
        .map((row) => ({
          ...presentDeadline(row, row.payee_id ? catalog.payees.get(row.payee_id as string) : undefined, race?.payee_id ? catalog.payees.get(race.payee_id as string) : undefined),
          paymentStatus: payments.get(row.id as string) ?? "unpaid",
        }));
      return {
        raceId: nomination.raceId,
        raceName: nomination.race?.name ?? race?.name ?? "",
        trackName: track?.name ?? "",
        status: nomination.status,
        pointed: POINTED.has(String(nomination.status)),
        horseId,
        horseName: horseDisplayName(opened.horse),
        deadlines,
      };
    }),
    nominationSummary: {
      pointedCount: bundle.nominations.filter((nomination) => POINTED.has(String(nomination.status))).length,
      nominatedCount: bundle.nominations.filter((nomination) => POINTED.has(String(nomination.status))).length,
    },
  };
}

export async function horseBundle(viewer: string, horseId: string) {
  const opened = await openHorse(horseId, viewer);
  const nominations = await supabase.from("horse_nominations").select("*").eq("horse_id", horseId).limit(200);
  if (nominations.error) throwDb(nominations.error);
  const ids = (nominations.data ?? []).map((row) => row.id as string);
  const payments = ids.length
    ? await supabase.from("horse_nomination_payments").select("*").in("nomination_id", ids).limit(500)
    : { data: [], error: null };
  if (payments.error) throwDb(payments.error);
  const raceIds = [...new Set((nominations.data ?? []).map((row) => row.race_id as string))];
  const races = raceIds.length ? await supabase.from("nomination_races").select("id,name,year").in("id", raceIds).limit(200) : { data: [], error: null };
  if (races.error) throwDb(races.error);
  const raceMap = new Map((races.data ?? []).map((row) => [row.id as string, row]));
  const pending = opened.access.role === "provider"
    ? []
    : await (async () => {
        const changes = await supabase.from("horse_nomination_changes").select("*").eq("horse_id", horseId).eq("status", "pending").order("created_at", { ascending: false }).limit(50);
        if (changes.error) throwDb(changes.error);
        return (changes.data ?? []).map((row) => ({
          id: row.id,
          horseId: row.horse_id,
          raceId: row.race_id,
          deadlineId: row.deadline_id,
          kind: row.kind,
          subject: row.subject,
          payload: row.payload,
          createdAt: row.created_at,
        }));
      })();
  return {
    horse: {
      id: opened.horse.id,
      name: horseDisplayName(opened.horse),
      breed: opened.horse.breed,
      sex: opened.horse.sex,
      foaledYear: opened.horse.foaled_year,
      sire: opened.horse.sire,
      dam: opened.horse.dam,
    },
    nominationSummary: {
      pointedCount: (nominations.data ?? []).filter((row) => POINTED.has(String(row.status))).length,
      nominatedCount: (nominations.data ?? []).filter((row) => POINTED.has(String(row.status))).length,
    },
    nominations: (nominations.data ?? []).map((row) =>
      presentNomination(
        row,
        opened.horse.name,
        raceMap.get(row.race_id as string),
        (payments.data ?? []).filter((payment) => payment.nomination_id === row.id),
      ),
    ),
    pendingChanges: pending,
  };
}

async function applyChange(change: Record<string, unknown>, viewer: string, horse: OpenHorse["horse"]) {
  const payload = (change.payload ?? {}) as Record<string, unknown>;
  if (change.kind === "nomination") {
    const saved = await saveNomination(viewer, horse.id, change.race_id as string, {
      ...payload,
      subject: change.subject,
    }, true);
    return saved;
  }
  const nominationId = text(payload.nominationId);
  const deadlineId = change.deadline_id as string;
  const payment = await writePayment(nominationId, deadlineId, viewer, {
    status: text(payload.status),
    method: payload.method == null ? null : text(payload.method),
    paidOn: payload.paidOn == null ? null : day(payload.paidOn),
    amount: payload.amount == null ? null : Number(payload.amount),
    note: text(payload.note),
    reference: text(payload.reference),
    proof: payload.proof == null ? null : text(payload.proof),
    // Proposals saved before this flag existed always replaced the details, so they still do.
    details: payload.details !== false,
  });
  tell(horse, viewer, "Payment mark updated", `${horse.name}: ${text(payload.status).replaceAll("_", " ")}.`);
  return { payment };
}

export async function decideChange(viewer: string, horseId: string, changeId: string, accept: boolean) {
  const opened = await openHorse(horseId, viewer);
  if (opened.access.role === "provider") throw denied();
  if (!isUuid(changeId)) throw new NominationError(404, "That change was not found.", "not_found");
  const { data: change, error } = await supabase.from("horse_nomination_changes").select("*").eq("id", changeId).eq("horse_id", horseId).maybeSingle();
  if (error) throwDb(error);
  if (!change || change.status !== "pending") throw new NominationError(409, "This change has already been answered.", "answered");
  if (accept && change.proposed_by === viewer) throw new NominationError(403, "Another owner needs to accept your change.", "not_your_decision");
  if (accept) {
    const reason = await closedReason(change, opened.horse);
    if (reason) {
      const closed = await supabase
        .from("horse_nomination_changes")
        .update({ status: "declined", decided_by: viewer, decided_at: new Date().toISOString() })
        .eq("id", changeId)
        .eq("status", "pending");
      if (closed.error) throwDb(closed.error);
      forgetSchedules(opened.horse, viewer);
      throw new NominationError(409, reason.message, reason.code);
    }
  }
  const claimed = await supabase
    .from("horse_nomination_changes")
    .update({ status: accept ? "accepted" : "declined", decided_by: viewer, decided_at: new Date().toISOString() })
    .eq("id", changeId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (claimed.error) throwDb(claimed.error);
  if (!claimed.data) throw new NominationError(409, "This change has already been answered.", "answered");
  if (!accept) {
    forgetSchedules(opened.horse, viewer);
    return { ok: true };
  }
  try {
    const applied = await applyChange(claimed.data, viewer, opened.horse);
    return { ok: true, ...applied };
  } catch (err) {
    await supabase.from("horse_nomination_changes").update({ status: "pending", decided_by: null, decided_at: null }).eq("id", changeId);
    throw err;
  }
}

/**
 * Pending co-owner changes on one horse, oldest first, for the horse's owners to accept or decline.
 * Owners only (lead or accepted co-owner), the same people decideChange allows. A trainer gets 403.
 */
export async function listChanges(viewer: string, horseId: string) {
  const opened = await openHorse(horseId, viewer);
  if (opened.access.role === "provider") throw denied();
  const { data, error } = await supabase
    .from("horse_nomination_changes")
    .select("id,race_id,deadline_id,proposed_by,kind,subject,payload,created_at")
    .eq("horse_id", horseId)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) throwDb(error);
  const rows = data ?? [];
  const unique = (values: unknown[]) => [...new Set(values.filter((value): value is string => typeof value === "string" && !!value))];
  const raceIds = unique(rows.map((row) => row.race_id));
  const deadlineIds = unique(rows.map((row) => row.deadline_id));
  const people = unique(rows.map((row) => row.proposed_by));
  const [races, deadlines, accounts] = await Promise.all([
    raceIds.length ? supabase.from("nomination_races").select("id,name,year").in("id", raceIds) : Promise.resolve({ data: [], error: null }),
    deadlineIds.length
      ? supabase.from("nomination_deadlines").select("id,label,due_on").in("id", deadlineIds)
      : Promise.resolve({ data: [], error: null }),
    people.length ? supabase.from("accounts").select("id,first_name,last_name").in("id", people) : Promise.resolve({ data: [], error: null }),
  ]);
  if (races.error) throwDb(races.error);
  if (deadlines.error) throwDb(deadlines.error);
  if (accounts.error) throwDb(accounts.error);
  const raceById = new Map((races.data ?? []).map((row: Record<string, unknown>) => [String(row.id), row]));
  const deadlineById = new Map((deadlines.data ?? []).map((row: Record<string, unknown>) => [String(row.id), row]));
  const nameById = new Map(
    (accounts.data ?? []).map((row: Record<string, unknown>) => [
      String(row.id),
      [text(row.first_name), text(row.last_name)].filter(Boolean).join(" ") || "A co-owner",
    ]),
  );
  return {
    changes: rows.map((row) => {
      const race = raceById.get(String(row.race_id));
      const deadline = row.deadline_id ? deadlineById.get(String(row.deadline_id)) : undefined;
      const mine = row.proposed_by === viewer;
      return {
        id: row.id,
        horseId,
        raceId: row.race_id,
        raceName: text(race?.name),
        raceYear: race?.year ?? null,
        deadlineId: row.deadline_id ?? null,
        deadlineLabel: deadline ? text(deadline.label) : null,
        dueOn: deadline ? day(deadline.due_on) : null,
        kind: row.kind,
        subject: row.subject,
        payload: row.payload ?? {},
        proposedBy: { id: row.proposed_by, name: mine ? "You" : nameById.get(String(row.proposed_by)) ?? "A co-owner" },
        mine,
        canAccept: !mine,
        canDecline: true,
        createdAt: row.created_at,
      };
    }),
  };
}

async function pointedNameMap(viewer: string) {
  const horses = await visibleHorses(viewer);
  const ids = horses.map((opened) => opened.horse.id);
  const map = new Map<string, string[]>();
  if (!ids.length) return map;
  const { data, error } = await supabase.from("horse_nominations").select("race_id,horse_id,status,subject").in("horse_id", ids).limit(500);
  if (error) throwDb(error);
  const names = new Map(horses.map((opened) => [opened.horse.id, opened.horse.name]));
  for (const row of data ?? []) {
    if (!POINTED.has(row.status) || row.subject === "expected_foal") continue;
    const listFor = map.get(row.race_id) ?? [];
    listFor.push(names.get(row.horse_id) ?? "");
    map.set(row.race_id, listFor);
  }
  return map;
}

function suggestionRow(
  catalog: Catalog,
  race: Record<string, unknown>,
  facts: HorseFacts,
  href: string,
  sireNames: Map<string, string[]>,
  nominations: Record<string, unknown>[],
  today: string,
  subject: "horse" | "expected_foal",
  unborn: boolean,
) {
  const deadlines = deadlinesFor(catalog, race.id as string);
  const rules = withFuturityAge(rulesOf(race), String(race.name ?? ""));
  // A race that only nominates a foal is not a suggestion for the horse already on the ground.
  if (
    !unborn &&
    rules.nominatesUnborn &&
    rules.foalYearMin == null &&
    rules.foalYearMax == null &&
    rules.ageMin == null &&
    rules.ageMax == null
  ) {
    return null;
  }
  const sireNominated = (sireNames.get(race.id as string) ?? []).some((name) => namesMatch(name, facts.sire));
  const judged = judge(facts, rules, href, sireNominated, unborn);
  if (judged.bucket === "ineligible") return null;
  const next = nextOpen(deadlines, today);
  const reasons: Reason[] = [...judged.reasons];
  const open = deadlineReason(today, day(next?.due_on));
  if (open) reasons.push(open);
  const alreadyNominated = nominations.some((row) => row.race_id === race.id && row.subject === subject && POINTED.has(String(row.status)));
  const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
  return {
    bucket: judged.bucket,
    sort: day(next?.due_on) ?? "9999-99-99",
    raceId: race.id,
    raceName: cleanRaceName(race.name, race.year, track?.name),
    trackName: track?.name ?? "",
    year: race.year,
    race: { id: race.id, name: cleanRaceName(race.name, race.year, track?.name), year: race.year },
    reasons,
    summary: judged.summary,
    alreadyNominated,
    seedOnly: race.seed === true,
    formUrl: orNull(text(race.form_url)),
    ...seasonFields(race, deadlines, today),
    nextDeadline: next
      ? { id: next.id, label: next.label ?? "", dueOn: day(next.due_on), daysUntil: day(next.due_on) ? Math.max(0, Math.round((Date.parse(`${day(next.due_on)}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000)) : null }
      : null,
  };
}

export async function suggestions(viewer: string, horseId: string) {
  const opened = await openHorse(horseId, viewer);
  const facts = await loadFacts(opened.horse);
  const catalog = await loadCatalog(false);
  const today = utahToday();
  const href = `/community/horses/${horseId}`;
  const noms = await supabase.from("horse_nominations").select("race_id,status,subject").eq("horse_id", horseId).limit(200);
  if (noms.error) throwDb(noms.error);
  const sireNames = await pointedNameMap(viewer);
  const rows = catalog.races
    .map((race) => suggestionRow(catalog, race, facts, href, sireNames, noms.data ?? [], today, "horse", false))
    .filter((row): row is NonNullable<typeof row> => !!row);
  const publish = (row: NonNullable<ReturnType<typeof suggestionRow>>) => {
    const fixes = row.reasons
      .filter((reason) => reason.field)
      .map((reason) => ({ horseId, field: reason.field as string, label: reason.text }));
    return {
      raceId: row.raceId,
      raceName: row.raceName,
      trackName: row.trackName,
      year: row.year,
      reasons: row.reasons.map((reason) => reason.text),
      eligibilitySummary: row.summary,
      fixes,
      alreadyNominated: row.alreadyNominated,
      seedOnly: row.seedOnly === true,
      formUrl: row.formUrl,
      payable: row.payable,
      closedLabel: row.closedLabel,
      nextDeadline: row.nextDeadline,
      race: row.race,
    };
  };
  const sort = (bucket: "eligible" | "unknown") =>
    rows
      .filter((row) => row.bucket === bucket)
      .sort((a, b) => a.sort.localeCompare(b.sort) || String(a.raceName).localeCompare(String(b.raceName)))
      .map(publish);
  const foal = expectedFoal(facts);
  let expected: Record<string, unknown> | null = null;
  if (foal) {
    const foalRows = catalog.races
      .filter((race) => isFoalCrop(rulesOf(race), deadlinesFor(catalog, race.id as string).map((row) => ({ appliesTo: String(row.applies_to), foalCropYear: row.foal_crop_year == null ? null : Number(row.foal_crop_year) }))))
      .map((race) => suggestionRow(catalog, race, foal.facts, href, sireNames, noms.data ?? [], today, "expected_foal", true))
      .filter((row): row is NonNullable<typeof row> => !!row);
    const take = (bucket: "eligible" | "unknown") =>
      foalRows
        .filter((row) => row.bucket === bucket)
        .sort((a, b) => a.sort.localeCompare(b.sort))
        .map(publish);
    expected = {
      expectedFoal: true,
      label: foal.label,
      damName: foal.damName,
      foalYear: foal.foalYear,
      coveringStallion: foal.coveringStallion,
      eligible: take("eligible"),
      unclear: take("unknown"),
    };
  }
  const eligible = sort("eligible");
  const unclear = sort("unknown");
  const profileFixes = foalGaps(facts, href).map((gap) => ({ horseId, field: gap.field ?? "", label: gap.text }));
  return {
    horse: { id: opened.horse.id, name: opened.horse.name, foaledYear: opened.horse.foaled_year },
    eligible,
    unclear,
    unknown: unclear,
    fixes: [...profileFixes, ...[...eligible, ...unclear].flatMap((row) => row.fixes)],
    expectedFoal: expected,
    gaps: profileFixes,
  };
}

function subjectView(horse: OpenHorse["horse"], nomination: Record<string, unknown> | null, foalLabel: string | null) {
  if (nomination?.subject === "expected_foal") {
    return {
      kind: "expected_foal" as const,
      horseId: horse.id,
      name: horse.name,
      label: foalLabel ?? `${horse.name} ${nomination.foal_year} foal`,
      foalYear: nomination.foal_year ?? null,
    };
  }
  return { kind: "horse" as const, horseId: horse.id, name: horse.name, label: horse.name, foalYear: null };
}

const shiftDay = (start: string, days: number) => new Date(Date.parse(`${start}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

function flatItem(
  item: Record<string, unknown>,
  horse: OpenHorse["horse"],
  expected: boolean,
  damName: string,
  foalYear: number | null,
  payee: Record<string, unknown> | undefined,
) {
  const race = item.race as { id: string; name: string; year?: unknown };
  const deadline = item.deadline as { id?: string; label?: string; dueOn?: string | null; amountCents?: number | null } | null;
  return {
    ...item,
    horseId: horse.id,
    horseName: horse.name,
    expectedFoal: expected,
    damName: expected ? damName : "",
    foalYear: expected ? foalYear : null,
    ageBand: expected ? "expected_foal" : "",
    raceId: race.id,
    raceName: cleanRaceName(race.name, race.year, (item.trackName as string) || ""),
    deadlineId: deadline?.id ?? "",
    label: deadline?.label || (typeof item.label === "string" && item.label ? item.label : race.name),
    dueOn: (item.date as string | null) ?? null,
    deadlineDate: deadline?.dueOn ?? (item.kind === "event" ? (item.date as string | null) : null),
    amountCents: deadline?.amountCents ?? null,
    payeeName: text(payee?.name),
    paymentUrl: verifiedPayUrl(payee),
    howToPay: text(payee?.notes) || "",
    paymentStatus: item.kind === "event" ? null : (item.paymentStatus ?? "unpaid"),
  };
}

export async function scheduleFor(viewer: string, horseId: string | null, window = "", types = "", month = "") {
  const horsesPromise = horseId ? openHorse(horseId, viewer).then((opened) => [opened]) : visibleHorses(viewer);
  const catalogPromise = loadCatalog(false);
  const horses = await horsesPromise.catch((err) => {
    catalogPromise.catch(() => undefined);
    throw err;
  });
  const today = utahToday();
  const items: Record<string, unknown>[] = [];
  const horseIds = horses.map((opened) => opened.horse.id as string);
  const factsPromise = loadFactsMany(horses.map((opened) => opened.horse));
  const nominationsPromise = horseIds.length
    ? supabase.from("horse_nominations").select("id,horse_id,race_id,status,subject,foal_year").in("horse_id", horseIds).limit(500)
    : Promise.resolve({ data: [] as Record<string, unknown>[], error: null });
  const [catalog, factsByHorse, nominations] = await Promise.all([catalogPromise, factsPromise, nominationsPromise]);
  if (nominations.error) throwDb(nominations.error);
  const nomIds = (nominations.data ?? []).map((row) => row.id as string);
  const pointedRaceIds = [...new Set((nominations.data ?? []).filter((row) => POINTED.has(String(row.status))).map((row) => row.race_id as string))];
  const [payments, loadedEvents] = await Promise.all([
    nomIds.length
      ? supabase.from("horse_nomination_payments").select("nomination_id,deadline_id,status").in("nomination_id", nomIds).limit(1000)
      : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
    eventsFor(pointedRaceIds, true),
  ]);
  if (payments.error) throwDb(payments.error);
  if (loadedEvents.error) throwDb(loadedEvents.error);
  const calendarMonth = /^\d{4}-\d{2}$/.test(month) ? month : "";
  if (month && !calendarMonth) throw new NominationError(400, "Month is YYYY-MM.", "invalid");
  const picked = parseTypes(types);
  if (picked.error) throw new NominationError(400, picked.error, "invalid");
  const wanted = window === "week" || window === "month" || window === "unpaid" ? window : "";
  if (window && !wanted) throw new NominationError(400, "Window is week, month, or unpaid.", "invalid");
  const weekEnd = shiftDay(today, 7);
  const monthEnd = shiftDay(today, 30);
  type HorseMark = {
    id: string;
    name: string;
    status: "nominated" | "eligible" | "paid" | "mailed";
    check?: string;
    expectedFoal?: boolean;
    foalYear?: number | null;
    damName?: string;
  };
    type DeadlineGroup = {
    date: string;
    race: { id: string; name: string; year: unknown; grade: string; trackName: string };
    deadline: { id: string; label: string; kind: unknown; dueOn: string; amountCents: unknown };
    payee: Record<string, unknown> | undefined;
    horses: Map<string, HorseMark>;
    summary: string;
    seedOnly: boolean;
    formUrl: string | null;
    payable: boolean;
    closedLabel: string;
  };
  const groups = new Map<string, DeadlineGroup>();
  const skipped = { unsetBreed: 0, unsetFoalYear: 0 };
  const prompts = new Map<string, { horseId: string; name: string; field: string; text: string }>();
  const remember = (horseId: string, name: string, judged: { reasons: { field?: string; text: string }[] }) => {
    for (const reason of judged.reasons) {
      if (!reason.field || reason.field === "stateBred") continue;
      prompts.set(`${horseId}:${reason.field}`, { horseId, name, field: reason.field, text: reason.text });
    }
  };
  const knownBreed = (facts: HorseFacts) => facts.breed === "quarter_horse" || facts.breed === "thoroughbred";
  const payStatus = (nominationId: string, deadlineId: string) => {
    const payment = (payments.data ?? []).find((row) => row.nomination_id === nominationId && row.deadline_id === deadlineId);
    const status = String(payment?.status ?? "unpaid");
    if (status === "mailed") return "mailed";
    return DONE_PAY.has(status) ? "paid" : "nominated";
  };
  const stepsFor = (race: Record<string, unknown>, foalOnly: boolean) => {
    const rows = deadlinesFor(catalog, race.id as string).filter((row) => {
      if (!foalOnly) return true;
      return row.applies_to === "foal_crop" || row.foal_crop_year != null || rulesOf(race).nominatesUnborn;
    });
    const dated = rows
      .map((row) => ({ row, due: day(row.due_on) }))
      .filter((entry): entry is { row: Record<string, unknown>; due: string } => !!entry.due)
      .sort((a, b) => a.due.localeCompare(b.due));
    if (calendarMonth) return dated.filter((entry) => entry.due.startsWith(calendarMonth));
    const next = dated.find((entry) => entry.due >= today);
    return next ? [next] : [];
  };
  const addHorse = (
    race: Record<string, unknown>,
    deadline: Record<string, unknown>,
    due: string,
    mark: HorseMark,
  ) => {
    const id = String(deadline.id);
    let group = groups.get(id);
    if (!group) {
      const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
      const payee =
        (deadline.payee_id ? catalog.payees.get(deadline.payee_id as string) : undefined) ??
        (race.payee_id ? catalog.payees.get(race.payee_id as string) : undefined);
      group = {
        date: due,
        race: { id: race.id as string, name: String(race.name), year: race.year, grade: String(race.grade ?? ""), trackName: text(track?.name) },
        deadline: {
          id,
          label: String(deadline.label ?? ""),
          kind: deadline.kind,
          dueOn: due,
          amountCents: deadline.amount_cents ?? null,
        },
        payee,
        horses: new Map(),
        summary: describeRace(rulesOf(race)).summary,
        seedOnly: race.seed === true,
        formUrl: orNull(text(race.form_url)),
        payable: seasonFields(race, deadlinesFor(catalog, race.id as string), today).payable,
        closedLabel: seasonFields(race, deadlinesFor(catalog, race.id as string), today).closedLabel,
      };
      groups.set(id, group);
    }
    const key = mark.expectedFoal ? `${mark.id}:foal` : mark.id;
    // A check in the mail outranks a bare nomination; a paid mark outranks both.
    const rank = { eligible: 0, nominated: 1, mailed: 2, paid: 3 };
    const previous = group.horses.get(key);
    if (!previous || rank[mark.status] >= rank[previous.status]) group.horses.set(key, mark);
  };
  for (const opened of horses) {
    const facts = factsByHorse.get(String(opened.horse.id));
    if (!facts) continue;
    const breedOk = knownBreed(facts);
    const yearOk = facts.foaledYear != null;
    if (!breedOk) skipped.unsetBreed += 1;
    if (!yearOk) skipped.unsetFoalYear += 1;
    const foal = expectedFoal(facts);
    const mine = (nominations.data ?? []).filter((row) => row.horse_id === opened.horse.id);
    const href = `/community/horses/${opened.horse.id}`;
    for (const nomination of mine.filter((row) => POINTED.has(String(row.status)))) {
      const race = catalog.races.find((row) => row.id === nomination.race_id);
      if (!race) continue;
      const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
      const subject = subjectView(opened.horse, nomination, foal?.label ?? null);
      const foalNom = nomination.subject === "expected_foal";
      for (const step of stepsFor(race, foalNom)) {
        if (foalNom && step.row.applies_to === "horse" && !isFoalCrop(rulesOf(race), [{ appliesTo: String(step.row.applies_to), foalCropYear: step.row.foal_crop_year == null ? null : Number(step.row.foal_crop_year) }])) continue;
        addHorse(race, step.row, step.due, {
          id: opened.horse.id as string,
          name: foalNom ? foal?.label ?? horseDisplayName(opened.horse) : horseDisplayName(opened.horse),
          status: payStatus(nomination.id as string, step.row.id as string) as HorseMark["status"],
          ...(foalNom ? { expectedFoal: true, foalYear: (nomination.foal_year as number | null) ?? foal?.foalYear ?? null, damName: foal?.damName ?? opened.horse.name } : {}),
        });
      }
      const start = day(race.race_date_start);
      if (start && start >= today && !calendarMonth) {
        items.push({
          date: start,
          type: "race",
          kind: "race",
          pointed: true,
          subject,
          race: { id: race.id, name: cleanRaceName(race.name, race.year, track?.name), year: race.year, grade: race.grade ?? "", trackName: track?.name ?? "" },
          nominationStatus: nomination.status,
          deadline: null,
          paymentStatus: null,
          amountDueCents: null,
        });
      }
      if (!calendarMonth) {
        for (const event of loadedEvents.rows.filter((row) => row.race_id === race.id)) {
          const when = eventDate(event.event_date);
          items.push(flatItem({
            date: when,
            type: eventType(String(event.kind)),
            kind: "event",
            pointed: true,
            subject,
            race: { id: race.id, name: cleanRaceName(race.name, race.year, text(event.track) || track?.name || ""), year: race.year, grade: race.grade ?? "", trackName: text(event.track) || track?.name || "" },
            nominationStatus: nomination.status,
            deadline: null,
            eventId: event.id,
            label: eventLabel(String(event.kind)),
            notes: text(event.notes),
            seriesKey: text(race.series_key),
            paymentStatus: null,
            amountDueCents: null,
          }, opened.horse, foalNom, foal?.damName ?? opened.horse.name, (nomination.foal_year as number | null) ?? foal?.foalYear ?? null, undefined));
        }
      }
    }
    if (breedOk) {
      for (const race of catalog.races) {
        if (mine.some((row) => row.race_id === race.id && row.subject !== "expected_foal" && POINTED.has(String(row.status)))) continue;
        const judged = judge(facts, rulesOf(race), href, false, false);
        if (judged.bucket === "unknown") remember(opened.horse.id as string, opened.horse.name, judged);
        if (judged.bucket !== "eligible" && !judged.checkState) continue;
        for (const step of stepsFor(race, false)) {
          addHorse(race, step.row, step.due, {
            id: opened.horse.id as string,
            name: horseDisplayName(opened.horse),
            status: "eligible",
            ...(judged.checkState ? { check: "Check state-bred eligibility" } : {}),
          });
        }
      }
    }
    if (foal && knownBreed(foal.facts)) {
      let extra = 0;
      for (const race of catalog.races) {
        if (extra >= 40) break;
        if (mine.some((row) => row.race_id === race.id && row.subject === "expected_foal" && POINTED.has(String(row.status)))) continue;
        const rules = rulesOf(race);
        const shaped = deadlinesFor(catalog, race.id as string).map((row) => ({ appliesTo: String(row.applies_to), foalCropYear: row.foal_crop_year == null ? null : Number(row.foal_crop_year) }));
        if (!isFoalCrop(rules, shaped)) continue;
        const judged = judge(foal.facts, rules, href, false, true);
        if (judged.bucket !== "eligible" && !judged.checkState) continue;
        const steps = stepsFor(race, true);
        if (!steps.length) continue;
        for (const step of steps) {
          addHorse(race, step.row, step.due, {
            id: opened.horse.id as string,
            name: foal.label,
            status: "eligible",
            ...(judged.checkState ? { check: "Check state-bred eligibility" } : {}),
            expectedFoal: true,
            foalYear: foal.foalYear,
            damName: foal.damName,
          });
        }
        extra += 1;
      }
    }
  }
  const deadlineItems = [...groups.values()].flatMap((group) => {
    let horsesOn = [...group.horses.values()];
    let itemStatus: "passed" | undefined;
    if (calendarMonth) {
      if (!group.date.startsWith(calendarMonth)) return [];
      if (group.payable === false && group.date >= today) return [];
      if (group.date < today) itemStatus = "passed";
    } else if (group.date < today || group.payable === false) return [];
    else if (wanted === "week" && group.date > weekEnd) return [];
    else if (wanted === "month" && group.date > monthEnd) return [];
    if (wanted === "unpaid" && !calendarMonth) horsesOn = horsesOn.filter((horse) => horse.status === "nominated");
    if (!horsesOn.length) return [];
    horsesOn.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const foalHorse = horsesOn.find((horse) => horse.expectedFoal);
    const payee = group.payee;
    return [{
      date: group.date,
      dueOn: group.date,
      type: "deadline",
      kind: "deadline",
      pointed: horsesOn.some((horse) => horse.status !== "eligible"),
      raceId: group.race.id,
      raceName: group.race.name,
      deadlineId: group.deadline.id,
      label: group.deadline.label,
      amountCents: group.deadline.amountCents,
      race: group.race,
      deadline: group.deadline,
      eligibilitySummary: group.summary,
      eligibleHorses: horsesOn,
      nominatedHorses: horsesOn.filter((horse) => horse.status !== "eligible"),
      count: horsesOn.length,
      nominatedCount: horsesOn.filter((horse) => horse.status !== "eligible").length,
      ...(itemStatus ? { status: itemStatus } : {}),
      ...(foalHorse ? { expectedFoal: true, damName: foalHorse.damName ?? "", foalYear: foalHorse.foalYear ?? null } : {}),
      // Paid when every nominated horse is paid; mailed when none still owes but a check is in the mail.
      paymentStatus: horsesOn.some((horse) => horse.status !== "eligible")
        ? horsesOn.filter((horse) => horse.status !== "eligible").every((horse) => horse.status === "paid")
          ? "paid"
          : horsesOn.some((horse) => horse.status === "nominated")
            ? "unpaid"
            : "mailed"
        : null,
      unpaid: horsesOn.some((horse) => horse.status === "nominated"),
      payeeName: text(payee?.name),
      paymentUrl: verifiedPayUrl(payee),
      howToPay: text(payee?.notes) || "",
      seedOnly: group.seedOnly === true,
      formUrl: group.formUrl,
      payable: group.payable,
      closedLabel: group.closedLabel,
    }];
  });
  items.push(...deadlineItems);
  items.sort((a, b) => String(a.date ?? "9999-99-99").localeCompare(String(b.date ?? "9999-99-99")) || String(a.raceName ?? "").localeCompare(String(b.raceName ?? "")));
  const filtered = items.filter((item) => {
    if (picked.types && !picked.types.has(String(item.type ?? ""))) return false;
    if (item.kind === "deadline") return true;
    if (calendarMonth) return false;
    if (wanted === "unpaid") return false;
    const due = item.date as string | null;
    if (!due || due < today) return false;
    if (wanted === "week") return due <= weekEnd;
    if (wanted === "month") return due <= monthEnd;
    return true;
  });
  const raceKey = (item: Record<string, unknown>) => {
    if (typeof item.raceId === "string" && item.raceId) return item.raceId;
    const race = item.race as { id?: string } | null;
    return race?.id ?? "";
  };
  const counts = await raceDocumentCounts(filtered.map(raceKey));
  const schedule: Record<string, unknown>[] = filtered.map((item) => ({ ...item, documentCount: counts.get(raceKey(item)) ?? 0 }));
  const nominated = schedule.flatMap((item) => {
    const horses = Array.isArray(item.nominatedHorses) ? item.nominatedHorses as Array<Record<string, unknown>> : [];
    return horses.map((horse) => ({
      horseId: horse.id,
      horseName: horse.name,
      raceId: item.raceId,
      raceName: item.raceName,
      deadlineId: item.deadlineId,
      dueOn: item.dueOn ?? item.date,
      amountCents: item.amountCents ?? null,
      status: horse.status,
      paymentStatus: horse.status === "paid" ? "paid" : horse.status === "mailed" ? "mailed" : "unpaid",
      payable: item.payable === true && horse.status === "nominated",
      unpaid: horse.status === "nominated",
    }));
  });
  return { schedule, items: schedule, nominations: nominated, skipped, prompts: [...prompts.values()] };
}

export async function upcoming(viewer: string) {
  const { schedule } = await scheduleFor(viewer, null);
  return {
    deadlines: schedule
      .filter((item) => item.pointed === true && item.kind === "deadline")
      .slice(0, 200)
      .map((item) => ({
        date: item.date,
        subject: item.subject,
        race: { id: (item.race as { id: string }).id, name: (item.race as { name: string }).name, year: (item.race as { year: number }).year },
        nominationStatus: item.nominationStatus,
        deadline: item.deadline,
        paymentStatus: item.paymentStatus,
        amountDueCents: item.amountDueCents,
      })),
  };
}

const REMINDER_DAYS = [14, 7, 2, 1, 0];
const REMINDER_DEFAULT = [14, 7, 1];

/** Stored lead days, or 14, 7, and 1 when the account has not chosen any. */
export function reminderDays(value: unknown): number[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.replace(/[{}]/g, "").split(",").filter(Boolean)
      : [];
  const days = [...new Set(raw.map(Number))].filter((day) => REMINDER_DAYS.includes(day));
  return days.length ? days.sort((a, b) => b - a) : [...REMINDER_DEFAULT];
}

function chosenReminderDays(value: unknown): number[] {
  if (!Array.isArray(value)) throw new NominationError(400, "Automatic reminders are 14, 7, 2, 1, or the day of the deadline.", "invalid");
  const days = [...new Set(value.map(Number))];
  if (!days.length || days.length > 5 || days.some((day) => !REMINDER_DAYS.includes(day))) {
    throw new NominationError(400, "Automatic reminders are 14, 7, 2, 1, or the day of the deadline.", "invalid");
  }
  return days.sort((a, b) => b - a);
}

export async function getReminders(accountId: string) {
  const { data, error } = await supabase.from("nomination_reminder_prefs").select("*").eq("account_id", accountId).maybeSingle();
  if (error) throwDb(error);
  if (!data) return { enabled: true, daysBefore: [...REMINDER_DEFAULT], remindTrainers: false, timezone: "America/Denver" };
  return {
    enabled: data.enabled !== false,
    daysBefore: reminderDays(data.days_before),
    remindTrainers: data.remind_trainers === true,
    timezone: data.timezone || "America/Denver",
  };
}

export async function setReminders(accountId: string, body: Record<string, unknown>) {
  const enabled = body.enabled !== false;
  const remindTrainers = body.remindTrainers === true;
  const timezone = typeof body.timezone === "string" && body.timezone.trim() ? body.timezone.trim() : "America/Denver";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new NominationError(400, "That timezone was not recognized.", "invalid");
  }
  const existing = await supabase.from("nomination_reminder_prefs").select("account_id,days_before").eq("account_id", accountId).maybeSingle();
  if (existing.error) throwDb(existing.error);
  const days = Object.prototype.hasOwnProperty.call(body, "daysBefore")
    ? chosenReminderDays(body.daysBefore)
    : existing.data
      ? reminderDays(existing.data.days_before)
      : [...REMINDER_DEFAULT];
  const fields = { enabled, days_before: days, remind_trainers: remindTrainers, timezone, updated_at: new Date().toISOString() };
  const saved = existing.data
    ? await supabase.from("nomination_reminder_prefs").update(fields).eq("account_id", accountId).select("*").single()
    : await supabase.from("nomination_reminder_prefs").insert({ account_id: accountId, ...fields }).select("*").single();
  if (saved.error || !saved.data) throwDb(saved.error);
  return {
    enabled: saved.data.enabled !== false,
    daysBefore: reminderDays(saved.data.days_before),
    remindTrainers: saved.data.remind_trainers === true,
    timezone: saved.data.timezone,
  };
}

const CORRECTION_FIELDS = new Set(["dueOn", "amountCents", "label", "formUrl", "payableTo"]);

export async function suggestCorrection(viewer: string, body: Record<string, unknown>) {
  const raceId = text(body.raceId);
  const deadlineId = text(body.deadlineId);
  if (!raceId && !deadlineId) throw new NominationError(400, "Name a race or a deadline.", "invalid");
  if (raceId && !isUuid(raceId)) throw new NominationError(400, "That race was not found.", "invalid");
  if (deadlineId && !isUuid(deadlineId)) throw new NominationError(400, "That deadline was not found.", "invalid");
  const message = text(body.message);
  if (message.length < 1 || message.length > 500) throw new NominationError(400, "Write a short note, up to 500 characters.", "invalid");
  const suggested: Record<string, unknown> = {};
  if (body.suggestedFields && typeof body.suggestedFields === "object" && !Array.isArray(body.suggestedFields)) {
    for (const [key, value] of Object.entries(body.suggestedFields as Record<string, unknown>)) {
      if (CORRECTION_FIELDS.has(key)) suggested[key] = value;
    }
  }
  const catalog = await loadCatalog(false);
  if (raceId && !catalog.races.some((row) => row.id === raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  if (deadlineId && !catalog.deadlines.some((row) => row.id === deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const { data, error } = await supabase
    .from("nomination_corrections")
    .insert({
      race_id: raceId || null,
      deadline_id: deadlineId || null,
      suggested_by: viewer,
      message,
      suggested_fields: suggested,
    })
    .select("id,status,created_at")
    .single();
  if (error || !data) throwDb(error);
  return { correction: { id: data.id, status: data.status, createdAt: data.created_at } };
}

export { DISCLAIMER, DONE_PAY, NO_REMINDER_PAY, POINTED as pointedStatuses };
