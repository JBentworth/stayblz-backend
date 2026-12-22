/**
 * Admin writes for the nominations calendar. Nothing imported here is published.
 * A deadline reaches members only after it is verified and both it and its race are published.
 *
 * Only two paths publish (Stage 1 safety fix):
 * - verifyDeadline (POST /deadlines/:id/verify) marks a deadline verified from its official source and may publish it.
 * - publishRace (POST /races/:id/publish) publishes a race once it has a verified, published deadline.
 * Generic create and edit can only save drafts or take things offline. A material edit to a verified deadline,
 * or to a published race, takes it offline until it is checked again. The database enforces the same rule.
 */
import { randomUUID } from "crypto";
import { EVENT_KINDS, presentEvent } from "./nominationEvents";
import { NominationError, dbProblem, loadCatalog, presentDeadline, presentRace } from "./nominations";
import { SEXES, type Breed } from "./nominationEligibility";
import { supabase } from "./supabase";
import { utahToday } from "./appTime";
import { isUuid } from "../middleware/stable";
import { isSeedId } from "./nominationStakesSeed";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const KINDS = ["original_nomination", "new_nomination", "sustaining", "late_nomination", "late_payment", "double_payment", "double_late", "supplement", "entry_fee", "trial_entry_fee", "other"];
const SOURCES = ["official", "association_email", "calendar_lead", "owner_suggested", "admin"];
const BASES = ["postmark", "received", "postmark_or_walk_in", "unknown"];
const CONDITIONS = ["always", "only_if_nominated", "only_if_missed_prior", "optional", "late_only"];
const METHODS = ["check_mail", "walk_in", "card", "ach", "online", "horsemens_account"];
const DROP = new Set(["description", "details", "rules", "eligibility", "notes", "summary", "body"]);
const KEEP = [
  "race_name", "year", "grade", "track_name", "region_slugs", "kind", "label", "due_on", "due_note", "amount_cents",
  "deadline_basis", "postmark_grace_days", "latest_postmark_on", "condition", "payee_name", "payable_to",
  "address_line1", "address_line2", "city", "state", "zip", "phone", "form_url", "source_url", "eligibility_breed",
  "foal_year_min", "foal_year_max", "age_min", "age_max", "state_bred", "required_sire", "nominates_unborn",
  "applies_to", "foal_crop_year", "how_to_pay",
];

function bad(message: string): never {
  throw new NominationError(400, message, "invalid");
}

/** Seed races and deadlines are read-only. They can't be edited, verified, published, or deleted here. */
function refuseSeed(kind: "race" | "deadline", id: unknown) {
  if (!isSeedId(kind, id)) return;
  throw new NominationError(
    409,
    kind === "race"
      ? "This race comes from the stakes seed file and is read-only. Add it as a database race, then verify it from its official source."
      : "This deadline comes from the stakes seed file and is read-only. Add it to a database race, then verify it from its official source.",
    "seed_only",
  );
}

function https(value: unknown, label: string) {
  const url = text(value);
  if (!url) return "";
  if (!/^https:\/\//.test(url) || url.length > 500) bad(`${label} needs an https link.`);
  return url;
}

function optionalDay(value: unknown, label: string) {
  if (value == null || value === "") return null;
  const day = text(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) bad(`${label} is YYYY-MM-DD.`);
  return day;
}

function optionalInt(value: unknown, min: number, max: number, label: string) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) bad(`${label} is out of range.`);
  return number;
}

function short(value: unknown, max: number, label: string, required = false) {
  const clean = text(value);
  if (required && !clean) bad(`${label} is required.`);
  if (clean.length > max) bad(`${label} is too long.`);
  return clean;
}

/** Sources a member may rely on. Same list as the database publish guard. */
const OFFICIAL_SOURCES = ["official", "association_email"];

/** Race columns a member relies on. Changing one takes a published race offline until it is published again. */
const RACE_MATERIAL = [
  "name", "year", "grade", "track_id", "payee_id", "distance", "purse_added_cents", "purse_estimated_cents",
  "trials_text", "finals_text", "race_date_start", "race_date_end", "eligibility_note", "form_url", "official_page_url",
  "source_kind", "source_url", "eligibility_breed", "eligibility_sexes", "foal_year_min", "foal_year_max", "age_min",
  "age_max", "state_bred", "required_sire", "requires_sire_nomination", "nominates_unborn",
];

/** Deadline columns a member relies on, including the label. Changing one needs a fresh check of the official source. */
const DEADLINE_MATERIAL = [
  "kind", "label", "due_on", "due_note", "deadline_basis", "postmark_grace_days", "latest_postmark_on", "amount_cents",
  "amount_note", "condition", "payee_id", "payable_to_override", "how_to_pay", "how_to_pay_source_url", "form_url",
  "applies_to", "foal_crop_year", "source_kind", "source_url",
];

/** Compares a new value with the stored one. Dates compare by day, arrays by content, and empty matches null. */
function sameValue(next: unknown, stored: unknown) {
  const norm = (value: unknown) => {
    if (value == null || value === "") return "";
    if (Array.isArray(value)) return JSON.stringify(value);
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return value.slice(0, 10);
    return String(value);
  };
  return norm(next) === norm(stored);
}

function changedColumns(fields: Record<string, unknown>, stored: Record<string, unknown>, columns: string[]) {
  return columns.filter((column) => column in fields && !sameValue(fields[column], stored[column]));
}

function withReason(given: string, added: string) {
  return (given ? `${given}; ${added}` : added).slice(0, 300);
}

/** Official link and last-verified day for verify and publish. Checked before anything is written. */
function officialProof(body: Record<string, unknown>) {
  const officialUrl = https(body.officialUrl, "Official link");
  if (!officialUrl) bad("The official link is required.");
  const lastVerifiedOn = optionalDay(body.lastVerifiedOn, "Last verified");
  if (!lastVerifiedOn) bad("Last verified is required.");
  const parsed = new Date(`${lastVerifiedOn}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== lastVerifiedOn) bad("Last verified is not a real date.");
  if (lastVerifiedOn > utahToday()) bad("Last verified can't be in the future.");
  return { officialUrl, lastVerifiedOn };
}

/** A failed race or deadline write. The publish guard (check 23514) becomes a 409 the admin can act on. */
function writeFailed(error: unknown): never {
  const problem = error as { code?: string; message?: string } | null;
  if (dbProblem(problem) === "check" && /nomination_publish_guard/.test(String(problem?.message ?? ""))) {
    throw new NominationError(
      409,
      "A published record needs an official source and a last-verified date. Verify it again, or take it offline first.",
      "needs_verification",
    );
  }
  throw new NominationError(503, "Nominations are unavailable.", "unavailable");
}

function wholeNumber(value: unknown, min: number, max: number) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

async function logChange(entity: string, entityId: string, by: string, before: unknown, after: unknown, reason = "") {
  const { error } = await supabase.from("nomination_change_log").insert({
    entity,
    entity_id: entityId,
    changed_by: by,
    before: before ?? {},
    after: after ?? {},
    reason: reason.slice(0, 300),
  });
  if (error && dbProblem(error) !== "duplicate") throw new NominationError(503, "Nominations are unavailable.", "unavailable");
}

function raceFields(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, unknown> = {};
  if (creating || "name" in body) fields.name = short(body.name, 160, "Name", true);
  if (creating || "year" in body) {
    const year = optionalInt(body.year, 1980, 2100, "Year");
    if (year == null) bad("Year is required.");
    fields.year = year;
  }
  if ("grade" in body || creating) fields.grade = short(body.grade, 20, "Grade");
  if ("trackId" in body) fields.track_id = body.trackId && isUuid(body.trackId) ? body.trackId : body.trackId ? bad("That track was not found.") : null;
  if ("payeeId" in body) fields.payee_id = body.payeeId && isUuid(body.payeeId) ? body.payeeId : body.payeeId ? bad("That payee was not found.") : null;
  if ("distance" in body || creating) fields.distance = short(body.distance, 40, "Distance");
  if ("purseAddedCents" in body) fields.purse_added_cents = optionalInt(body.purseAddedCents, 0, 2_000_000_000, "Purse");
  if ("purseEstimatedCents" in body) fields.purse_estimated_cents = optionalInt(body.purseEstimatedCents, 0, 2_000_000_000, "Purse");
  if ("trialsText" in body || creating) fields.trials_text = short(body.trialsText, 120, "Trials");
  if ("finalsText" in body || creating) fields.finals_text = short(body.finalsText, 120, "Finals");
  if ("raceDateStart" in body) fields.race_date_start = optionalDay(body.raceDateStart, "Start date");
  if ("raceDateEnd" in body) fields.race_date_end = optionalDay(body.raceDateEnd, "End date");
  if ("eligibilityNote" in body || creating) fields.eligibility_note = short(body.eligibilityNote, 200, "Eligibility note");
  if ("formUrl" in body || creating) fields.form_url = https(body.formUrl, "Form link");
  if ("officialPageUrl" in body || creating) fields.official_page_url = https(body.officialPageUrl, "Official page");
  if ("status" in body || creating) {
    const status = text(body.status) || "draft";
    if (status === "published") {
      throw new NominationError(400, "Publish a race with its publish action, after a deadline is verified.", "use_publish_endpoint");
    }
    if (!["draft", "archived", "cancelled"].includes(status)) bad("Status is not recognized.");
    fields.status = status;
  }
  if ("sourceKind" in body || creating) {
    const source = text(body.sourceKind) || "admin";
    if (!SOURCES.includes(source)) bad("Source is not recognized.");
    fields.source_kind = source;
  }
  if ("sourceUrl" in body) fields.source_url = https(body.sourceUrl, "Source link");
  if ("sourceLabel" in body) fields.source_label = short(body.sourceLabel, 120, "Source label");
  const eligibility = body.eligibility && typeof body.eligibility === "object" ? (body.eligibility as Record<string, unknown>) : body;
  if ("eligibility" in body || "eligibilityBreed" in eligibility) {
    const breed = text(eligibility.breed ?? eligibility.eligibilityBreed);
    if (breed && breed !== "quarter_horse" && breed !== "thoroughbred") bad("Breed is quarter_horse or thoroughbred.");
    fields.eligibility_breed = breed || null;
  }
  if ("eligibility" in body || "eligibilitySexes" in body || "sexes" in eligibility) {
    const sexes = (eligibility.sexes ?? eligibility.eligibilitySexes ?? []) as unknown;
    if (!Array.isArray(sexes) || sexes.some((item) => !(SEXES as readonly string[]).includes(String(item)))) bad("Sex list is not recognized.");
    fields.eligibility_sexes = sexes;
  }
  for (const [key, column, min, max] of [
    ["foalYearMin", "foal_year_min", 1980, 2100],
    ["foalYearMax", "foal_year_max", 1980, 2100],
    ["ageMin", "age_min", 0, 30],
    ["ageMax", "age_max", 0, 30],
  ] as const) {
    if (key in eligibility || key in body) fields[column] = optionalInt(eligibility[key] ?? body[key], min, max, key);
  }
  if ("stateBred" in eligibility || "stateBred" in body) {
    const state = text(eligibility.stateBred ?? body.stateBred).toUpperCase();
    if (state && !/^[A-Z]{2}$/.test(state)) bad("State-bred is a two-letter code.");
    fields.state_bred = state || null;
  }
  if ("requiredSire" in eligibility || "requiredSire" in body) fields.required_sire = short(eligibility.requiredSire ?? body.requiredSire, 80, "Sire");
  if ("requiresSireNomination" in eligibility || "requiresSireNomination" in body) fields.requires_sire_nomination = (eligibility.requiresSireNomination ?? body.requiresSireNomination) === true;
  if ("nominatesUnborn" in eligibility || "nominatesUnborn" in body) fields.nominates_unborn = (eligibility.nominatesUnborn ?? body.nominatesUnborn) === true;
  if ("seriesKey" in body || creating) {
    const key = text(body.seriesKey).toLowerCase();
    if (key && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) bad("Series key uses lowercase letters, numbers, and hyphens.");
    if (key.length > 80) bad("Series key is too long.");
    fields.series_key = key;
  }
  return fields;
}

/** A stakes race with a date and no trials gets one staged stakes-day row. A trial removes that staged row. */
async function ensureStakesDay(race: Record<string, unknown>) {
  const date = typeof race.race_date_start === "string" ? race.race_date_start.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}/.test(date)) return;
  const key = text(race.series_key);
  let raceIds = [race.id as string];
  if (key) {
    const series = await supabase.from("nomination_races").select("id").eq("series_key", key).limit(50);
    if (series.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    raceIds = (series.data ?? []).map((row) => row.id as string);
  }
  const trials = await supabase.from("nomination_race_events").select("id").in("race_id", raceIds).eq("kind", "trial").limit(1);
  if (trials.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (trials.data?.length) {
    const removed = await supabase.from("nomination_race_events").delete().eq("race_id", race.id).eq("kind", "stakes_day").eq("status", "staged").eq("source_url", "");
    if (removed.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return;
  }
  const existing = await supabase.from("nomination_race_events").select("id").eq("race_id", race.id).eq("kind", "stakes_day").limit(1);
  if (existing.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (existing.data?.length) return;
  let trackName = "";
  if (race.track_id) {
    const track = await supabase.from("nomination_tracks").select("name").eq("id", race.track_id).maybeSingle();
    trackName = text(track.data?.name);
  }
  const { error } = await supabase.from("nomination_race_events").insert({
    race_id: race.id,
    kind: "stakes_day",
    event_date: date,
    track: trackName,
    notes: "",
    source_url: "",
    status: "staged",
  });
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
}

async function setRegions(raceId: string, regionIds: unknown) {
  if (!Array.isArray(regionIds)) return;
  if (regionIds.some((id) => !isUuid(id))) bad("A region was not found.");
  const { error: cleared } = await supabase.from("nomination_race_regions").delete().eq("race_id", raceId);
  if (cleared) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  for (const regionId of regionIds) {
    const { error } = await supabase.from("nomination_race_regions").insert({ race_id: raceId, region_id: regionId });
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
}

export async function createRace(adminId: string, body: Record<string, unknown>) {
  const fields = raceFields(body, true);
  const { data, error } = await supabase.from("nomination_races").insert({ ...fields, created_by: adminId, updated_at: new Date().toISOString() }).select("*").single();
  if (error || !data) writeFailed(error);
  if ("regionIds" in body) await setRegions(data.id as string, body.regionIds);
  await ensureStakesDay(data);
  await logChange("race", data.id as string, adminId, {}, data, "created");
  const saved = await adminRace(data.id as string);
  return { race: saved.race };
}

export async function updateRace(adminId: string, raceId: string, body: Record<string, unknown>) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const current = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That race was not found.", "not_found");
  const fields = raceFields(body, false);
  let reason = text(body.reason);
  const changed = changedColumns(fields, current.data, RACE_MATERIAL);
  if (current.data.status === "published" && changed.length && !("status" in fields)) {
    fields.status = "draft";
    reason = withReason(reason, `changed ${changed.join(", ")}; taken offline until published again`);
  }
  const { data, error } = await supabase.from("nomination_races").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", raceId).select("*").single();
  if (error || !data) writeFailed(error);
  if ("regionIds" in body) await setRegions(raceId, body.regionIds);
  await ensureStakesDay(data);
  await logChange("race", raceId, adminId, current.data, data, reason);
  const saved = await adminRace(raceId);
  return { race: saved.race };
}

/**
 * The only way a race reaches members. Needs the race's own official link and last-verified day, at least one
 * deadline that is verified from an official source and published, and the breed, stored on the race with that check.
 * Calling it on a published race records a new check, which is how a missing breed is added without going offline.
 */
export async function publishRace(adminId: string, raceId: string, body: Record<string, unknown>) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const { officialUrl, lastVerifiedOn } = officialProof(body);
  const checkedBreed = text(body.eligibilityBreed);
  if (checkedBreed && checkedBreed !== "quarter_horse" && checkedBreed !== "thoroughbred") bad("Breed is quarter_horse or thoroughbred.");
  const current = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That race was not found.", "not_found");
  if (current.data.status === "cancelled") throw new NominationError(409, "A cancelled race can't be published.", "race_cancelled");
  const ready = await supabase
    .from("nomination_deadlines")
    .select("id,source_kind,source_url,last_verified_on")
    .eq("race_id", raceId)
    .eq("status", "published")
    .eq("verification", "verified")
    .limit(200);
  if (ready.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const sourced = (ready.data ?? []).some(
    (row) => OFFICIAL_SOURCES.includes(text(row.source_kind)) && /^https:\/\//.test(text(row.source_url)) && !!row.last_verified_on,
  );
  if (!sourced) {
    throw new NominationError(409, "Verify and publish at least one deadline from its official source first.", "no_verified_deadline");
  }
  const breed = checkedBreed || text(current.data.eligibility_breed);
  if (!breed) throw new NominationError(409, "Choose the breed shown on the official form first.", "breed_required");
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("nomination_races")
    .update({
      status: "published",
      eligibility_breed: breed,
      source_kind: "official",
      source_url: officialUrl,
      source_label: short(body.sourceLabel ?? current.data.source_label, 120, "Source label"),
      last_verified_on: lastVerifiedOn,
      verified_by: adminId,
      verified_at: now,
      updated_at: now,
    })
    .eq("id", raceId)
    .select("*")
    .single();
  if (error || !data) writeFailed(error);
  await logChange("race", raceId, adminId, current.data, data, "published");
  const saved = await adminRace(raceId);
  return { race: saved.race };
}

/** Takes a race offline. Its deadlines keep their verification, so publishing again needs only the race check. */
export async function unpublishRace(adminId: string, raceId: string, body: Record<string, unknown>) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const current = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That race was not found.", "not_found");
  if (current.data.status === "published") {
    const { data, error } = await supabase
      .from("nomination_races")
      .update({ status: "draft", updated_at: new Date().toISOString() })
      .eq("id", raceId)
      .select("*")
      .single();
    if (error || !data) writeFailed(error);
    await logChange("race", raceId, adminId, current.data, data, text(body.reason) || "unpublished");
  }
  const saved = await adminRace(raceId);
  return { race: saved.race };
}

export async function deleteRace(adminId: string, raceId: string) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const used = await supabase.from("horse_nominations").select("id").eq("race_id", raceId).limit(1);
  if (used.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (used.data?.length) throw new NominationError(409, "A horse is nominated to this race.", "in_use");
  const current = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (!current.data) throw new NominationError(404, "That race was not found.", "not_found");
  const { error } = await supabase.from("nomination_races").delete().eq("id", raceId);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("race", raceId, adminId, current.data, {}, "deleted");
  return { ok: true };
}

function deadlineFields(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, unknown> = {};
  if (creating || "kind" in body) {
    if (!KINDS.includes(text(body.kind))) bad("Deadline kind is not recognized.");
    fields.kind = text(body.kind);
  }
  if (creating || "label" in body) fields.label = short(body.label, 120, "Label");
  if ("seq" in body || creating) fields.seq = optionalInt(body.seq ?? 1, 1, 100, "Order") ?? 1;
  if ("dueOn" in body) fields.due_on = optionalDay(body.dueOn, "Due date");
  if ("dueNote" in body || creating) fields.due_note = short(body.dueNote, 120, "Due note");
  if ("deadlineBasis" in body || creating) {
    const basis = text(body.deadlineBasis) || "unknown";
    if (!BASES.includes(basis)) bad("Deadline basis is not recognized.");
    fields.deadline_basis = basis;
  }
  if ("postmarkGraceDays" in body) fields.postmark_grace_days = optionalInt(body.postmarkGraceDays, 0, 30, "Grace days");
  if ("postmarkGraceNote" in body) fields.postmark_grace_note = short(body.postmarkGraceNote, 200, "Grace note");
  if ("latestPostmarkOn" in body) fields.latest_postmark_on = optionalDay(body.latestPostmarkOn, "Latest postmark");
  if ("amountCents" in body) fields.amount_cents = optionalInt(body.amountCents, 0, 100_000_000, "Amount");
  if ("amountNote" in body) fields.amount_note = short(body.amountNote, 120, "Amount note");
  if ("condition" in body || creating) {
    const condition = text(body.condition) || "always";
    if (!CONDITIONS.includes(condition)) bad("Condition is not recognized.");
    fields.condition = condition;
  }
  if ("lateOptionNote" in body) fields.late_option_note = short(body.lateOptionNote, 200, "Late note");
  if ("payeeId" in body) fields.payee_id = body.payeeId && isUuid(body.payeeId) ? body.payeeId : body.payeeId ? bad("That payee was not found.") : null;
  if ("payableToOverride" in body) fields.payable_to_override = short(body.payableToOverride, 160, "Payable to");
  if ("howToPay" in body) fields.how_to_pay = short(body.howToPay, 200, "How to pay");
  if ("howToPaySourceUrl" in body) fields.how_to_pay_source_url = https(body.howToPaySourceUrl, "How to pay link");
  if ("formUrl" in body) fields.form_url = https(body.formUrl, "Form link");
  if ("appliesTo" in body || creating) {
    const applies = text(body.appliesTo) || "horse";
    if (applies !== "horse" && applies !== "foal_crop") bad("appliesTo is horse or foal_crop.");
    fields.applies_to = applies;
  }
  if ("foalCropYear" in body) fields.foal_crop_year = optionalInt(body.foalCropYear, 1980, 2100, "Foal crop");
  if ("paySupported" in body) fields.pay_supported = body.paySupported === true;
  if ("payNote" in body) fields.pay_note = body.payNote == null || body.payNote === "" ? null : short(body.payNote, 200, "Pay note");
  if ("sourceKind" in body || creating) {
    const source = text(body.sourceKind) || "admin";
    if (!SOURCES.includes(source)) bad("Source is not recognized.");
    fields.source_kind = source;
  }
  if ("sourceUrl" in body) fields.source_url = https(body.sourceUrl, "Source link");
  if ("sourceLabel" in body) fields.source_label = short(body.sourceLabel, 120, "Source label");
  // Verified and published come only from verifyDeadline, which records the official source.
  if ("verification" in body) {
    if (text(body.verification) === "verified") {
      throw new NominationError(400, "Verify a deadline with its verify action and the official link.", "use_verify_endpoint");
    }
    if (!["unverified", "disputed"].includes(text(body.verification))) bad("Verification is not recognized.");
    fields.verification = text(body.verification);
  }
  if ("status" in body) {
    if (text(body.status) === "published") {
      throw new NominationError(400, "Publish a deadline with its verify action and the official link.", "use_verify_endpoint");
    }
    if (!["draft", "superseded", "cancelled"].includes(text(body.status))) bad("Status is not recognized.");
    fields.status = text(body.status);
  }
  return fields;
}

/**
 * After a due date moves, each person's unsent extra reminders move by the same number of days.
 * Reminders already sent stay as they are. The standard reminder ledger (nomination_reminders_sent) is
 * never cleared here: it is how nominationReminders.ts avoids sending the same step twice.
 */
async function moveReminders(deadlineId: string, oldDue: unknown, newDue: unknown) {
  const failed = () => {
    throw new NominationError(503, "The deadline was saved, but its reminders were not moved. Contact support before publishing it.", "reminders_not_moved");
  };
  const from = typeof oldDue === "string" ? oldDue.slice(0, 10) : "";
  const to = typeof newDue === "string" ? newDue.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return;
  const shift = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  if (!shift) return;
  const extras = await supabase.from("nomination_reminders").select("id,remind_at").eq("deadline_id", deadlineId).is("sent_at", null).limit(1000);
  if (extras.error) failed();
  for (const row of extras.data ?? []) {
    const remindAt = new Date(Date.parse(String(row.remind_at)) + shift).toISOString();
    const moved = await supabase.from("nomination_reminders").update({ remind_at: remindAt }).eq("id", row.id).is("sent_at", null);
    if (moved.error) failed();
  }
}

export async function createDeadline(adminId: string, raceId: string, body: Record<string, unknown>) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const race = await supabase.from("nomination_races").select("id").eq("id", raceId).maybeSingle();
  if (!race.data) throw new NominationError(404, "That race was not found.", "not_found");
  const fields = deadlineFields(body, true);
  const { data, error } = await supabase
    .from("nomination_deadlines")
    .insert({ ...fields, race_id: raceId, created_by: adminId, verification: fields.verification ?? "unverified", status: fields.status ?? "draft", updated_at: new Date().toISOString() })
    .select("*")
    .single();
  if (error || !data) writeFailed(error);
  await logChange("deadline", data.id as string, adminId, {}, data, "created");
  return { deadline: presentDeadline(data, undefined, undefined) };
}

export async function updateDeadline(adminId: string, deadlineId: string, body: Record<string, unknown>) {
  refuseSeed("deadline", deadlineId);
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const current = await supabase.from("nomination_deadlines").select("*").eq("id", deadlineId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That deadline was not found.", "not_found");
  const fields = deadlineFields(body, false);
  let reason = text(body.reason);
  const changed = changedColumns(fields, current.data, DEADLINE_MATERIAL);
  if (changed.length && (current.data.verification === "verified" || current.data.status === "published")) {
    // Members relied on the old values, so the deadline goes back to draft until it is checked again.
    if (!("verification" in fields)) fields.verification = "unverified";
    reason = withReason(reason, `changed ${changed.join(", ")}; needs verification again`);
  }
  const next = { ...current.data, ...fields };
  if (next.status === "published" && next.verification !== "verified") fields.status = "draft";
  const { data, error } = await supabase.from("nomination_deadlines").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", deadlineId).select("*").single();
  if (error || !data) writeFailed(error);
  await logChange("deadline", deadlineId, adminId, current.data, data, reason);
  if (changed.includes("due_on")) await moveReminders(deadlineId, current.data.due_on, data.due_on);
  return { deadline: presentDeadline(data, undefined, undefined) };
}

export async function deleteDeadline(adminId: string, deadlineId: string) {
  refuseSeed("deadline", deadlineId);
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const used = await supabase.from("horse_nomination_payments").select("id").eq("deadline_id", deadlineId).limit(1);
  if (used.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (used.data?.length) throw new NominationError(409, "A payment mark uses this deadline.", "in_use");
  const current = await supabase.from("nomination_deadlines").select("*").eq("id", deadlineId).maybeSingle();
  if (!current.data) throw new NominationError(404, "That deadline was not found.", "not_found");
  const { error } = await supabase.from("nomination_deadlines").delete().eq("id", deadlineId);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("deadline", deadlineId, adminId, current.data, {}, "deleted");
  return { ok: true };
}

/**
 * The only way a deadline becomes verified or published. publish:true publishes this deadline only;
 * its race is published separately with publishRace.
 */
export async function verifyDeadline(adminId: string, deadlineId: string, body: Record<string, unknown>) {
  refuseSeed("deadline", deadlineId);
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const { officialUrl, lastVerifiedOn } = officialProof(body);
  const current = await supabase.from("nomination_deadlines").select("*").eq("id", deadlineId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That deadline was not found.", "not_found");
  if (current.data.status === "cancelled" || current.data.status === "superseded") {
    throw new NominationError(409, "A cancelled or replaced deadline can't be verified.", "deadline_closed");
  }
  const publish = body.publish === true;
  const now = new Date().toISOString();
  const fields = {
    source_kind: "official",
    source_url: officialUrl,
    form_url: current.data.form_url || officialUrl,
    source_label: short(body.sourceLabel ?? current.data.source_label, 120, "Source label"),
    last_verified_on: lastVerifiedOn,
    verified_by: adminId,
    verified_at: now,
    verification: "verified",
    status: publish ? "published" : current.data.status,
    updated_at: now,
  };
  const { data, error } = await supabase.from("nomination_deadlines").update(fields).eq("id", deadlineId).select("*").single();
  if (error || !data) writeFailed(error);
  const source = await supabase.from("nomination_deadline_sources").insert({
    deadline_id: deadlineId,
    source_kind: "official",
    source_url: officialUrl,
    source_label: fields.source_label,
    observed_on: lastVerifiedOn,
    fields: { publish },
    note: "verified",
  });
  if (source.error) {
    throw new NominationError(503, "The deadline was verified, but its source record was not saved. Verify it again.", "source_not_saved");
  }
  await logChange("deadline", deadlineId, adminId, current.data, data, publish ? "verified and published" : "verified");
  return { deadline: presentDeadline(data, undefined, undefined) };
}

/** What a member pays from. Changing one on a verified payee needs a fresh check of the official form. */
const PAYEE_MATERIAL = [
  "name", "payable_to", "address_line1", "address_line2", "city", "state", "zip", "phone", "email", "accepted_methods",
  "notes", "payment_url", "source_url",
];

/**
 * A payee, or its payment link, is verified only from an official link and a last-verified day, like a deadline.
 * A material edit without that proof takes the verification away. Returns the reason for the change log.
 */
function payeeProof(body: Record<string, unknown>, fields: Record<string, unknown>, stored: Record<string, unknown> | null, adminId: string) {
  const changed = stored ? changedColumns(fields, stored, PAYEE_MATERIAL) : [];
  const newStatus = fields.status === "verified" && stored?.status !== "verified";
  const newLink = fields.payment_url_verified === true && stored?.payment_url_verified !== true;
  const claims = fields.status === "verified" || fields.payment_url_verified === true;
  if (newStatus || newLink || (claims && changed.length)) {
    const { officialUrl, lastVerifiedOn } = officialProof(body);
    Object.assign(fields, { source_url: officialUrl, last_verified_on: lastVerifiedOn, verified_at: new Date().toISOString(), verified_by: adminId });
    return "";
  }
  if (!stored || !changed.length || (stored.status !== "verified" && stored.payment_url_verified !== true)) return "";
  if (stored.status === "verified" && !("status" in fields)) fields.status = "draft";
  Object.assign(fields, { payment_url_verified: false, verified_at: null });
  return `changed ${changed.join(", ")}; needs verification again`;
}

function payeeFields(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, unknown> = {};
  if (creating || "name" in body) fields.name = short(body.name, 160, "Name", true);
  if ("payableTo" in body || creating) fields.payable_to = short(body.payableTo, 160, "Payable to");
  for (const [key, column, max] of [
    ["addressLine1", "address_line1", 120],
    ["addressLine2", "address_line2", 120],
    ["city", "city", 80],
    ["state", "state", 40],
    ["zip", "zip", 20],
    ["phone", "phone", 40],
    ["email", "email", 120],
    ["cardFeeNote", "card_fee_note", 200],
  ] as const) {
    if (key in body || creating) fields[column] = short(body[key], max, key);
  }
  if ("acceptedMethods" in body || creating) {
    const methods = Array.isArray(body.acceptedMethods) ? body.acceptedMethods.map(String) : [];
    if (methods.some((method) => !METHODS.includes(method))) bad("A payment method is not recognized.");
    fields.accepted_methods = methods;
  }
  if ("certifiedRecommended" in body) fields.certified_recommended = body.certifiedRecommended === true;
  if ("notes" in body || creating) fields.notes = short(body.notes, 500, "Notes");
  if ("sourceUrl" in body) fields.source_url = https(body.sourceUrl, "Source link");
  if ("paymentUrl" in body || creating) fields.payment_url = https(body.paymentUrl, "Payment link");
  if ("paymentUrlVerified" in body) fields.payment_url_verified = body.paymentUrlVerified === true;
  if ("howToPay" in body || creating) fields.notes = short(body.howToPay ?? body.notes, 500, "How to pay");
  if ("status" in body || creating) {
    const status = text(body.status) || "draft";
    if (!["draft", "verified", "retired"].includes(status)) bad("Status is not recognized.");
    fields.status = status;
  }
  return fields;
}

export async function createPayee(adminId: string, body: Record<string, unknown>) {
  const fields: Record<string, unknown> = { ...payeeFields(body, true), updated_at: new Date().toISOString() };
  payeeProof(body, fields, null, adminId);
  const { data, error } = await supabase.from("nomination_payees").insert(fields).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("payee", data.id as string, adminId, {}, data, "created");
  return { payee: data };
}

export async function updatePayee(adminId: string, id: string, body: Record<string, unknown>) {
  if (!isUuid(id)) throw new NominationError(404, "That payee was not found.", "not_found");
  const current = await supabase.from("nomination_payees").select("*").eq("id", id).maybeSingle();
  if (!current.data) throw new NominationError(404, "That payee was not found.", "not_found");
  const fields: Record<string, unknown> = { ...payeeFields(body, false), updated_at: new Date().toISOString() };
  if (fields.status && fields.status !== "verified") fields.verified_at = null;
  const unverified = payeeProof(body, fields, current.data, adminId);
  const { data, error } = await supabase.from("nomination_payees").update(fields).eq("id", id).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("payee", id, adminId, current.data, data, unverified ? withReason(text(body.reason), unverified) : text(body.reason));
  return { payee: data };
}

export async function deletePayee(adminId: string, id: string) {
  if (!isUuid(id)) throw new NominationError(404, "That payee was not found.", "not_found");
  const [races, deadlines] = await Promise.all([
    supabase.from("nomination_races").select("id").eq("payee_id", id).limit(1),
    supabase.from("nomination_deadlines").select("id").eq("payee_id", id).limit(1),
  ]);
  if (races.error || deadlines.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (races.data?.length || deadlines.data?.length) throw new NominationError(409, "A race or deadline uses this payee.", "in_use");
  const current = await supabase.from("nomination_payees").select("*").eq("id", id).maybeSingle();
  if (!current.data) throw new NominationError(404, "That payee was not found.", "not_found");
  const { error } = await supabase.from("nomination_payees").delete().eq("id", id);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("payee", id, adminId, current.data, {}, "deleted");
  return { ok: true };
}

function trackFields(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, unknown> = {};
  if (creating || "name" in body) fields.name = short(body.name, 120, "Name", true);
  if ("shortName" in body || creating) fields.short_name = short(body.shortName, 20, "Short name");
  if ("city" in body || creating) fields.city = short(body.city, 80, "City");
  if ("state" in body || creating) fields.state = short(body.state, 40, "State");
  if ("timezone" in body || creating) fields.timezone = short(body.timezone, 64, "Timezone");
  if ("officialUrl" in body || creating) fields.official_url = https(body.officialUrl, "Official page");
  return fields;
}

export async function createTrack(adminId: string, body: Record<string, unknown>) {
  const { data, error } = await supabase.from("nomination_tracks").insert(trackFields(body, true)).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("track", data.id as string, adminId, {}, data, "created");
  return { track: data };
}

export async function updateTrack(adminId: string, id: string, body: Record<string, unknown>) {
  if (!isUuid(id)) throw new NominationError(404, "That track was not found.", "not_found");
  const current = await supabase.from("nomination_tracks").select("*").eq("id", id).maybeSingle();
  if (!current.data) throw new NominationError(404, "That track was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_tracks").update(trackFields(body, false)).eq("id", id).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("track", id, adminId, current.data, data, text(body.reason));
  return { track: data };
}

export async function deleteTrack(adminId: string, id: string) {
  if (!isUuid(id)) throw new NominationError(404, "That track was not found.", "not_found");
  const used = await supabase.from("nomination_races").select("id").eq("track_id", id).limit(1);
  if (used.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (used.data?.length) throw new NominationError(409, "A race uses this track.", "in_use");
  const current = await supabase.from("nomination_tracks").select("*").eq("id", id).maybeSingle();
  if (!current.data) throw new NominationError(404, "That track was not found.", "not_found");
  const { error } = await supabase.from("nomination_tracks").delete().eq("id", id);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("track", id, adminId, current.data, {}, "deleted");
  return { ok: true };
}

export function parseCsv(input: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((value) => value.trim())) rows.push(row);
  }
  return rows;
}

export async function importCsv(adminId: string, csv: string, sheetTab: string) {
  if (csv.length > 1_000_000) bad("The file is too large.");
  const rows = parseCsv(csv);
  if (rows.length < 2) bad("The file needs a header and one row.");
  const header = rows[0].map((column) => column.trim().toLowerCase());
  const dropped = [...new Set(header.filter((column) => DROP.has(column)))];
  const batchId = randomUUID();
  let imported = 0;
  for (let index = 1; index < rows.length; index++) {
    const raw: Record<string, string> = {};
    const normalized: Record<string, string> = {};
    header.forEach((column, columnIndex) => {
      if (DROP.has(column)) return;
      const value = (rows[index][columnIndex] ?? "").trim();
      if (!KEEP.includes(column)) return;
      if (column === "how_to_pay" && value.length > 200) {
        dropped.push("how_to_pay");
        return;
      }
      raw[column] = value;
      if (value) normalized[column] = value;
    });
    let state = "new";
    let matchRaceId: string | null = null;
    const name = normalized.race_name ?? "";
    const year = Number(normalized.year);
    if (name && Number.isInteger(year)) {
      const found = await supabase.from("nomination_races").select("id,name,year").eq("year", year).limit(20);
      const match = (found.data ?? []).find((row) => text(row.name).toLowerCase() === name.toLowerCase());
      if (match) {
        matchRaceId = match.id as string;
        state = "matched";
      }
    }
    const { error } = await supabase.from("nomination_import_staging").insert({
      batch_id: batchId,
      sheet_tab: sheetTab.slice(0, 80),
      row_number: index + 1,
      raw,
      normalized,
      match_race_id: matchRaceId,
      state,
    });
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    imported += 1;
  }
  await logChange("staging", batchId, adminId, {}, { imported }, "import");
  return { batchId, imported, droppedColumns: [...new Set(dropped)] };
}

export async function listStaging(batch: string, state: string) {
  let query = supabase.from("nomination_import_staging").select("*").order("row_number").limit(200);
  if (batch) {
    if (!isUuid(batch)) bad("Batch was not found.");
    query = query.eq("batch_id", batch);
  }
  if (state) {
    if (!["new", "matched", "conflict", "skipped"].includes(state)) bad("State is not recognized.");
    query = query.eq("state", state);
  }
  const { data, error } = await query;
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return {
    rows: (data ?? []).map((row) => ({
      id: row.id,
      batchId: row.batch_id,
      sheetTab: row.sheet_tab,
      rowNumber: row.row_number,
      raw: row.raw,
      normalized: row.normalized,
      matchRaceId: row.match_race_id,
      matchDeadlineId: row.match_deadline_id,
      state: row.state,
      note: row.note,
    })),
  };
}

export async function updateStaging(adminId: string, id: string, body: Record<string, unknown>) {
  if (!isUuid(id)) throw new NominationError(404, "That row was not found.", "not_found");
  const current = await supabase.from("nomination_import_staging").select("*").eq("id", id).maybeSingle();
  if (!current.data) throw new NominationError(404, "That row was not found.", "not_found");
  const fields: Record<string, unknown> = {};
  if ("state" in body) {
    if (!["new", "matched", "conflict", "skipped"].includes(text(body.state))) bad("State is not recognized.");
    fields.state = text(body.state);
  }
  if ("note" in body) fields.note = short(body.note, 300, "Note");
  if ("matchRaceId" in body) fields.match_race_id = body.matchRaceId && isUuid(body.matchRaceId) ? body.matchRaceId : body.matchRaceId ? bad("That race was not found.") : null;
  if ("matchDeadlineId" in body) fields.match_deadline_id = body.matchDeadlineId && isUuid(body.matchDeadlineId) ? body.matchDeadlineId : body.matchDeadlineId ? bad("That deadline was not found.") : null;
  const { data, error } = await supabase.from("nomination_import_staging").update(fields).eq("id", id).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("staging", id, adminId, current.data, data, "reviewed");
  return { row: data };
}

export async function promoteStaging(adminId: string, id: string) {
  if (!isUuid(id)) throw new NominationError(404, "That row was not found.", "not_found");
  const current = await supabase.from("nomination_import_staging").select("*").eq("id", id).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That row was not found.", "not_found");
  if (current.data.state === "skipped") throw new NominationError(409, "This row was skipped. Change its state before promoting it.", "staging_skipped");
  // A row that was already promoted keeps its deadline. Promoting again never makes a second copy.
  if (current.data.match_deadline_id) {
    const existing = await supabase.from("nomination_deadlines").select("id,race_id").eq("id", current.data.match_deadline_id).maybeSingle();
    if (existing.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    if (existing.data) return { raceId: existing.data.race_id as string, deadlineId: existing.data.id as string };
  }
  const normalized = (current.data.normalized ?? {}) as Record<string, string>;
  if (!text(normalized.race_name)) bad("The row has no race name.");
  const year = Number(normalized.year);
  if (!Number.isInteger(year) || year < 1980 || year > 2100) bad("The row needs a year.");
  let raceId = current.data.match_race_id as string | null;
  if (!raceId) {
    let trackId: string | null = null;
    if (normalized.track_name) {
      const tracks = await supabase.from("nomination_tracks").select("id,name").limit(200);
      const found = (tracks.data ?? []).find((row) => text(row.name).toLowerCase() === normalized.track_name.toLowerCase());
      if (found) trackId = found.id as string;
      else {
        const created = await supabase.from("nomination_tracks").insert({ name: normalized.track_name.slice(0, 120) }).select("id").single();
        if (created.error || !created.data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
        trackId = created.data.id as string;
      }
    }
    const breed = normalized.eligibility_breed === "quarter_horse" || normalized.eligibility_breed === "thoroughbred" ? normalized.eligibility_breed : null;
    const created = await supabase
      .from("nomination_races")
      .insert({
        name: normalized.race_name.slice(0, 160),
        year,
        grade: (normalized.grade ?? "").slice(0, 20),
        track_id: trackId,
        eligibility_breed: breed as Breed | null,
        foal_year_min: normalized.foal_year_min ? Number(normalized.foal_year_min) : null,
        foal_year_max: normalized.foal_year_max ? Number(normalized.foal_year_max) : null,
        age_min: normalized.age_min ? Number(normalized.age_min) : null,
        age_max: normalized.age_max ? Number(normalized.age_max) : null,
        state_bred: /^[A-Z]{2}$/.test(normalized.state_bred ?? "") ? normalized.state_bred : null,
        required_sire: (normalized.required_sire ?? "").slice(0, 80),
        nominates_unborn: normalized.nominates_unborn === "true" || normalized.nominates_unborn === "1",
        form_url: /^https:\/\//.test(normalized.form_url ?? "") ? normalized.form_url : "",
        source_kind: "calendar_lead",
        source_url: /^https:\/\//.test(normalized.source_url ?? "") ? normalized.source_url : "",
        status: "draft",
        created_by: adminId,
      })
      .select("id")
      .single();
    if (created.error || !created.data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    raceId = created.data.id as string;
    const slugs = (normalized.region_slugs ?? "").split("|").map((slug) => slug.trim()).filter(Boolean);
    if (slugs.length) {
      const regions = await supabase.from("nomination_regions").select("id,slug").limit(50);
      for (const slug of slugs) {
        const region = (regions.data ?? []).find((row) => row.slug === slug);
        if (region) await supabase.from("nomination_race_regions").insert({ race_id: raceId, region_id: region.id });
      }
    }
  }
  const kind = KINDS.includes(normalized.kind) ? normalized.kind : "other";
  const deadline = await supabase
    .from("nomination_deadlines")
    .insert({
      race_id: raceId,
      kind,
      label: (normalized.label ?? "").slice(0, 120),
      due_on: /^\d{4}-\d{2}-\d{2}$/.test(normalized.due_on ?? "") ? normalized.due_on : null,
      due_note: (normalized.due_note ?? "").slice(0, 120),
      amount_cents: wholeNumber(normalized.amount_cents, 0, 100_000_000),
      deadline_basis: BASES.includes(normalized.deadline_basis) ? normalized.deadline_basis : "unknown",
      postmark_grace_days: wholeNumber(normalized.postmark_grace_days, 0, 30),
      latest_postmark_on: /^\d{4}-\d{2}-\d{2}$/.test(normalized.latest_postmark_on ?? "") ? normalized.latest_postmark_on : null,
      condition: CONDITIONS.includes(normalized.condition) ? normalized.condition : "always",
      how_to_pay: (normalized.how_to_pay ?? "").slice(0, 200),
      form_url: /^https:\/\//.test(normalized.form_url ?? "") ? normalized.form_url : "",
      applies_to: normalized.applies_to === "foal_crop" ? "foal_crop" : "horse",
      foal_crop_year: wholeNumber(normalized.foal_crop_year, 1980, 2100),
      source_kind: "calendar_lead",
      source_url: /^https:\/\//.test(normalized.source_url ?? "") ? normalized.source_url : "",
      verification: "unverified",
      status: "draft",
      created_by: adminId,
    })
    .select("id")
    .single();
  if (deadline.error || !deadline.data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const marked = await supabase.from("nomination_import_staging").update({ state: "matched", match_race_id: raceId, match_deadline_id: deadline.data.id }).eq("id", id);
  if (marked.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("staging", id, adminId, current.data, { raceId, deadlineId: deadline.data.id }, "promoted to draft");
  return { raceId, deadlineId: deadline.data.id as string };
}

/**
 * Verify a staging lead. The official link and date are checked before anything is written.
 * publish:true publishes the deadline, then publishes the race through publishRace with the same official
 * link (or raceOfficialUrl when the race has its own page). published says whether members can now see it.
 */
export async function verifyStaging(adminId: string, id: string, body: Record<string, unknown>) {
  if (!isUuid(id)) throw new NominationError(404, "That row was not found.", "not_found");
  officialProof(body);
  const raceProof = { officialUrl: body.raceOfficialUrl ?? body.officialUrl, lastVerifiedOn: body.lastVerifiedOn, sourceLabel: body.sourceLabel, eligibilityBreed: body.eligibilityBreed };
  if (body.publish === true) officialProof(raceProof);
  const promoted = await promoteStaging(adminId, id);
  const verified = await verifyDeadline(adminId, promoted.deadlineId, body);
  const result = { ...verified, raceId: promoted.raceId, published: false, publishProblem: null as string | null };
  if (body.publish !== true) return result;
  const race = await supabase.from("nomination_races").select("status").eq("id", promoted.raceId).maybeSingle();
  if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (race.data?.status === "published") return { ...result, published: true };
  try {
    await publishRace(adminId, promoted.raceId, raceProof);
    return { ...result, published: true };
  } catch (err) {
    if (err instanceof NominationError && err.status < 500) return { ...result, publishProblem: err.message };
    throw err;
  }
}

export async function listCorrections(status: string) {
  const wanted = status || "open";
  if (!["open", "applied", "declined"].includes(wanted)) bad("Status is not recognized.");
  const { data, error } = await supabase.from("nomination_corrections").select("*").eq("status", wanted).order("created_at", { ascending: false }).limit(100);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { corrections: data ?? [] };
}

export async function decideCorrection(adminId: string, id: string, apply: boolean, reason: string) {
  if (!isUuid(id)) throw new NominationError(404, "That correction was not found.", "not_found");
  const current = await supabase.from("nomination_corrections").select("*").eq("id", id).maybeSingle();
  if (!current.data || current.data.status !== "open") throw new NominationError(409, "This correction has already been answered.", "answered");
  const { data, error } = await supabase
    .from("nomination_corrections")
    .update({ status: apply ? "applied" : "declined", decided_by: adminId, decided_at: new Date().toISOString(), decision_reason: reason.slice(0, 300) })
    .eq("id", id)
    .eq("status", "open")
    .select("*")
    .maybeSingle();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("correction", id, adminId, current.data, data, reason);
  return { correction: data };
}

export async function listChanges(entity: string, entityId: string) {
  let query = supabase.from("nomination_change_log").select("*").order("changed_at", { ascending: false }).limit(100);
  if (entity) query = query.eq("entity", entity);
  if (entityId) {
    if (!isUuid(entityId)) bad("That record was not found.");
    query = query.eq("entity_id", entityId);
  }
  const { data, error } = await query;
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return {
    changes: (data ?? []).map((row) => ({
      id: row.id,
      entity: row.entity,
      entityId: row.entity_id,
      changedBy: row.changed_by,
      changedAt: row.changed_at,
      before: row.before,
      after: row.after,
      reason: row.reason,
    })),
  };
}

export async function adminRace(id: string) {
  const catalog = await loadCatalog(true);
  const race = catalog.races.find((row) => row.id === id);
  if (!race) throw new NominationError(404, "That race was not found.", "not_found");
  const track = race.track_id ? catalog.tracks.get(race.track_id as string) : undefined;
  const regions = (catalog.regionIds.get(id) ?? []).map((regionId) => catalog.regions.get(regionId)).filter((row): row is NonNullable<typeof row> => !!row);
  return {
    race: presentRace(race, track, regions),
    deadlines: catalog.deadlines
      .filter((row) => row.race_id === id)
      .map((row) => ({
        ...presentDeadline(row, undefined, undefined),
        seedOnly: row.seed === true || isSeedId("deadline", row.id),
        seedFilled: Array.isArray(row.seed_filled) ? row.seed_filled : [],
      })),
  };
}

async function raceRow(raceId: string) {
  refuseSeed("race", raceId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data) throw new NominationError(404, "That race was not found.", "not_found");
  return data;
}

function eventFields(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, unknown> = {};
  if (creating || "kind" in body) {
    const kind = text(body.kind);
    if (!(EVENT_KINDS as readonly string[]).includes(kind)) bad("Event kind is trial, final, consolation, stakes_day, or entry_box.");
    fields.kind = kind;
  }
  if (creating || "eventDate" in body) fields.event_date = optionalDay(body.eventDate, "Event date");
  if ("track" in body || creating) fields.track = short(body.track, 120, "Track");
  if ("notes" in body || creating) fields.notes = short(body.notes, 300, "Notes");
  if ("sourceUrl" in body || creating) fields.source_url = https(body.sourceUrl, "Source link");
  return fields;
}

export async function listEvents(raceId: string) {
  await raceRow(raceId);
  const { data, error } = await supabase.from("nomination_race_events").select("*").eq("race_id", raceId).order("event_date").limit(100);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { events: (data ?? []).map(presentEvent) };
}

export async function createEvent(adminId: string, raceId: string, body: Record<string, unknown>) {
  const race = await raceRow(raceId);
  const fields = eventFields(body, true);
  const { data, error } = await supabase.from("nomination_race_events").insert({ ...fields, race_id: raceId, status: "staged" }).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (data.kind === "trial") await ensureStakesDay(race);
  await logChange("race_event", data.id as string, adminId, {}, data, "created");
  return { event: presentEvent(data) };
}

export async function updateEvent(adminId: string, raceId: string, eventId: string, body: Record<string, unknown>) {
  await raceRow(raceId);
  if (!isUuid(eventId)) throw new NominationError(404, "That event was not found.", "not_found");
  const current = await supabase.from("nomination_race_events").select("*").eq("id", eventId).eq("race_id", raceId).maybeSingle();
  if (current.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!current.data) throw new NominationError(404, "That event was not found.", "not_found");
  const fields = eventFields(body, false);
  const { data, error } = await supabase.from("nomination_race_events").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", eventId).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("race_event", eventId, adminId, current.data, data, text(body.reason));
  return { event: presentEvent(data) };
}

export async function deleteEvent(adminId: string, raceId: string, eventId: string) {
  await raceRow(raceId);
  if (!isUuid(eventId)) throw new NominationError(404, "That event was not found.", "not_found");
  const current = await supabase.from("nomination_race_events").select("*").eq("id", eventId).eq("race_id", raceId).maybeSingle();
  if (!current.data) throw new NominationError(404, "That event was not found.", "not_found");
  const { error } = await supabase.from("nomination_race_events").delete().eq("id", eventId);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("race_event", eventId, adminId, current.data, {}, "deleted");
  return { ok: true };
}

export async function verifyEvent(adminId: string, raceId: string, eventId: string, body: Record<string, unknown>) {
  await raceRow(raceId);
  if (!isUuid(eventId)) throw new NominationError(404, "That event was not found.", "not_found");
  const officialUrl = https(body.officialUrl, "Official link");
  if (!officialUrl) bad("The official link is required.");
  let lastVerifiedAt = "";
  if (typeof body.lastVerifiedAt === "string" && !Number.isNaN(Date.parse(body.lastVerifiedAt))) lastVerifiedAt = new Date(body.lastVerifiedAt).toISOString();
  else {
    const day = optionalDay(body.lastVerifiedOn, "Last verified");
    if (day) lastVerifiedAt = `${day}T12:00:00.000Z`;
  }
  if (!lastVerifiedAt) bad("Last verified is required.");
  const current = await supabase.from("nomination_race_events").select("*").eq("id", eventId).eq("race_id", raceId).maybeSingle();
  if (!current.data) throw new NominationError(404, "That event was not found.", "not_found");
  const fields = {
    source_url: officialUrl,
    source_label: short(body.sourceLabel ?? current.data.source_label, 120, "Source label"),
    last_verified_at: lastVerifiedAt,
    verified_by: adminId,
    status: body.publish === true ? "published" : "verified",
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase.from("nomination_race_events").update(fields).eq("id", eventId).select("*").single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await logChange("race_event", eventId, adminId, current.data, data, "verified");
  return { event: presentEvent(data), published: data.status === "published" };
}
