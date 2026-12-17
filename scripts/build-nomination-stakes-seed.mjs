// Builds src/data/nominationStakesSeed.json from the additions file and fills
// empty hub-track fields. Does not write a database migration.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const additionsPath = process.argv[2];
if (!additionsPath) {
  console.error("Usage: node scripts/build-nomination-stakes-seed.mjs <additions.json>");
  process.exit(1);
}

const additions = JSON.parse(readFileSync(additionsPath, "utf8"));
const hubPath = path.join(root, "src/data/nominationHubTracks.json");
const hubText = readFileSync(hubPath, "utf8");
const hub = JSON.parse(hubText);

const DEADLINE_KINDS = new Set([
  "original_nomination", "new_nomination", "sustaining", "late_nomination", "late_payment",
  "double_payment", "double_late", "supplement", "entry_fee", "trial_entry_fee", "other",
]);
const SOURCE_KINDS = new Set(["official", "association_email", "calendar_lead", "owner_suggested", "admin"]);
const CONDITIONS = new Set(["always", "only_if_nominated", "only_if_missed_prior", "optional", "late_only"]);

const blank = (value) => value == null || (typeof value === "string" && !value.trim());

function normName(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function raceKey(track, name, year) {
  return `${normName(track)}|${normName(name)}|${year}`;
}

function uuidFrom(text) {
  const hex = createHash("sha1").update(`stayblz-nomination-seed:${text}`).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function httpsUrl(value) {
  const url = String(value ?? "").trim();
  if (!url) return null;
  if (!/^https:\/\//i.test(url)) return null;
  return url;
}

function junkPayeeText(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  if (/^pay(?:able|ments) to:?\s*$/i.test(text)) return true;
  if (/for foals of/i.test(text)) return true;
  if (/^\d{5}(?:-\d{4})?$/.test(text)) return true;
  if (/^[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/.test(text)) return true;
  if (/^[A-Za-z .'-]+\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/.test(text)) return true;
  return false;
}

function cleanPayeeText(value) {
  let text = String(value ?? "").trim();
  const prefixed = text.match(/^payable to:\s*(.+)$/i);
  if (prefixed) text = prefixed[1].trim();
  if (!text || junkPayeeText(text)) return "";
  return text;
}

const conflicts = [];
const dropped = [];
let hubFilled = 0;

const hubById = new Map(hub.map((row) => [row.id, row]));

function fillHub(track, field, value, sourceUrl) {
  if (blank(value)) return;
  const current = track[field];
  if (blank(current)) {
    track[field] = value;
    hubFilled += 1;
    return;
  }
  if (String(current).trim() === String(value).trim()) return;
  const existingSource = track.sources?.city || track.sources?.state || track.website || track.phone;
  const official = sourceUrl && /\.pdf(\?|$)/i.test(sourceUrl);
  if (official && !existingSource) {
    conflicts.push({
      where: "hub track",
      id: track.id,
      field,
      kept: value,
      skipped: current,
      reason: "existing field had no source; addition cites an official PDF",
    });
    track[field] = value;
    hubFilled += 1;
    return;
  }
  conflicts.push({
    where: "hub track",
    id: track.id,
    field,
    kept: current,
    skipped: value,
    reason: "existing value kept",
  });
}

for (const row of additions.nomination_tracks ?? []) {
  const existing = hubById.get(row.slug);
  if (!existing) continue;
  fillHub(existing, "city", row.city, row.official_url);
  fillHub(existing, "state", row.state, row.official_url);
  fillHub(existing, "website", httpsUrl(row.official_url), row.official_url);
}

const newHubIds = [];
for (const row of additions.new_hub_tracks ?? []) {
  if (hubById.has(row.id)) continue;
  const contacts = (row.contacts ?? [])
    .filter((contact) => httpsUrl(contact.sourceUrl) && contact.role && (contact.phone || contact.email || contact.address))
    .map((contact) => {
      const out = { role: String(contact.role).trim(), sourceUrl: httpsUrl(contact.sourceUrl), lastVerified: contact.lastVerified || null };
      for (const key of ["name", "phone", "email", "fax", "address", "hours"]) {
        if (!blank(contact[key])) out[key] = String(contact[key]).trim();
      }
      return out;
    });
  const droppedContacts = (row.contacts ?? []).length - contacts.length;
  if (droppedContacts) dropped.push({ kind: "hub contact", id: row.id, reason: "no https source URL, so the hub page would hide it" });
  const track = {
    id: row.id,
    name: row.name,
    city: blank(row.city) ? null : String(row.city).trim(),
    state: blank(row.state) ? null : String(row.state).trim(),
    surfaces: null,
    photo: null,
    website: httpsUrl(row.website),
    racingOffice: httpsUrl(row.racingOffice),
    horsemen: httpsUrl(row.horsemen),
    conditionBook: httpsUrl(row.conditionBook),
    stallApplication: httpsUrl(row.stallApplication),
    stakes: httpsUrl(row.stakes),
    association: httpsUrl(row.association),
    bookkeeper: httpsUrl(row.bookkeeper),
    phone: blank(row.phone) ? null : String(row.phone).trim(),
    sources: {
      city: httpsUrl(row.sources?.city),
      state: httpsUrl(row.sources?.state),
      surfaces: httpsUrl(row.sources?.surfaces),
    },
    lastVerified: blank(row.lastVerified) ? null : String(row.lastVerified),
    contacts,
  };
  hub.push(track);
  hubById.set(track.id, track);
  newHubIds.push(track.id);
}

const payees = [];
const payeeIds = new Map();
for (const row of additions.nomination_payees ?? []) {
  let name = cleanPayeeText(row.name);
  const payable = cleanPayeeText(row.payable_to);
  if (!name && payable) name = payable;
  if (!name) {
    dropped.push({ kind: "payee", id: row.key, reason: `name is not a payee (${JSON.stringify(row.name ?? "")})` });
    continue;
  }
  if (junkPayeeText(row.payable_to) || (row.payable_to && !payable && String(row.payable_to).trim())) {
    dropped.push({ kind: "payee payable_to", id: row.key, reason: JSON.stringify(row.payable_to) });
  }
  const id = uuidFrom(`payee:${row.key}`);
  payeeIds.set(row.key, id);
  payees.push({
    id,
    key: row.key,
    name,
    payable_to: payable,
    address_line1: blank(row.address_line1) ? "" : String(row.address_line1).trim(),
    address_line2: blank(row.address_line2) ? "" : String(row.address_line2).trim(),
    city: blank(row.city) ? "" : String(row.city).trim(),
    state: blank(row.state) ? "" : String(row.state).trim(),
    zip: blank(row.zip) ? "" : String(row.zip).trim(),
    phone: blank(row.phone) ? "" : String(row.phone).trim(),
    email: blank(row.email) ? "" : String(row.email).trim(),
    accepted_methods: Array.isArray(row.accepted_methods) ? row.accepted_methods.filter((item) => String(item).trim()) : [],
    notes: "",
    source_url: httpsUrl(row.source_url) ?? "",
    payment_url: httpsUrl(row.payment_url) ?? "",
    payment_url_verified: false,
    status: "draft",
  });
  if (row.source_url && !httpsUrl(row.source_url)) dropped.push({ kind: "payee source_url", id: row.key, reason: "not https" });
  if (row.payment_url && !httpsUrl(row.payment_url)) dropped.push({ kind: "payee payment_url", id: row.key, reason: "not https" });
}

const races = [];
const seen = new Map();
let mergedRaceFields = 0;
let addedDeadlines = 0;
let droppedDeadlines = 0;

function textOrEmpty(value) {
  const text = blank(value) ? "" : String(value).trim();
  if (/^tbd$/i.test(text) || /^(trials|finals)\s*:\s*tbd$/i.test(text)) return "";
  return text;
}

function fillRace(target, source, label) {
  for (const field of ["grade", "distance", "eligibility_note", "trials_text", "finals_text", "form_url", "source_url", "source_label", "state", "eligibility_breed"]) {
    const next = source[field];
    if (blank(next)) continue;
    if (blank(target[field])) {
      target[field] = next;
      mergedRaceFields += 1;
      continue;
    }
    if (String(target[field]) !== String(next)) {
      conflicts.push({ where: "race", id: label, field, kept: target[field], skipped: next, reason: "same track, name, and year; existing value kept" });
    }
  }
}

for (const row of additions.nomination_races ?? []) {
  const key = raceKey(row.track_slug, row.name, row.year);
  const label = `${row.track_slug} / ${row.name} / ${row.year}`;
  const formUrl = httpsUrl(row.form_url) ?? "";
  const sourceUrl = httpsUrl(row.source_url) ?? "";
  if (row.form_url && !formUrl) dropped.push({ kind: "race form_url", id: label, reason: "not https" });
  if (row.source_url && !sourceUrl) dropped.push({ kind: "race source_url", id: label, reason: "not https" });
  const built = {
    id: uuidFrom(`race:${key}`),
    name: String(row.name ?? "").trim(),
    year: Number(row.year),
    grade: textOrEmpty(row.grade),
    track_slug: row.track_slug,
    state: textOrEmpty(row.state),
    payee_key: payeeIds.has(row.payee_key) ? row.payee_key : null,
    eligibility_note: textOrEmpty(row.eligibility_note),
    distance: textOrEmpty(row.distance),
    purse_added_cents: row.purse_added_cents > 0 ? row.purse_added_cents : null,
    purse_estimated_cents: row.purse_estimated_cents > 0 ? row.purse_estimated_cents : null,
    trials_text: textOrEmpty(row.trials_text),
    finals_text: textOrEmpty(row.finals_text),
    form_url: formUrl,
    official_page_url: "",
    status: "published",
    source_kind: SOURCE_KINDS.has(row.source_kind) ? row.source_kind : "official",
    source_url: sourceUrl,
    source_label: textOrEmpty(row.source_label).slice(0, 120),
    eligibility_breed: row.eligibility_breed === "quarter_horse" || row.eligibility_breed === "thoroughbred" ? row.eligibility_breed : null,
    foal_year_min: Number.isInteger(row.foal_year_min) ? row.foal_year_min : null,
    foal_year_max: Number.isInteger(row.foal_year_max) ? row.foal_year_max : null,
    eligibility_sexes: [],
    age_min: null,
    age_max: null,
    state_bred: null,
    required_sire: "",
    requires_sire_nomination: false,
    nominates_unborn: false,
    series_key: "",
    region_slugs: Array.isArray(row.region_slugs) ? row.region_slugs.filter((slug) => typeof slug === "string" && slug) : [],
    seed: true,
    deadlines: [],
  };
  if (row.purse_added_cents === 0 || row.purse_estimated_cents === 0) {
    dropped.push({ kind: "purse", id: label, reason: "zero purse omitted" });
  }
  const deadlines = [];
  for (const item of row.deadlines ?? []) {
    if (!DEADLINE_KINDS.has(item.kind) || (item.condition && !CONDITIONS.has(item.condition))) {
      droppedDeadlines += 1;
      dropped.push({ kind: "deadline", id: `${label} #${item.seq}`, reason: `kind ${item.kind} or condition ${item.condition}` });
      continue;
    }
    const due = typeof item.due_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.due_on) ? item.due_on : null;
    const amount = Number.isInteger(item.amount_cents) && item.amount_cents > 0 ? item.amount_cents : null;
    if (item.amount_cents === 0) dropped.push({ kind: "deadline amount", id: `${label} #${item.seq}`, reason: "zero amount omitted" });
    const deadlineForm = httpsUrl(item.form_url) ?? formUrl;
    const deadlineSource = httpsUrl(item.source_url) ?? sourceUrl;
    deadlines.push({
      id: uuidFrom(`deadline:${key}:${item.seq}:${item.kind}:${due ?? ""}:${amount ?? ""}`),
      race_id: built.id,
      seq: item.seq,
      kind: item.kind,
      label: textOrEmpty(item.label),
      due_on: due,
      due_note: textOrEmpty(item.due_note),
      deadline_basis: "unknown",
      amount_cents: amount,
      amount_note: "",
      condition: CONDITIONS.has(item.condition) ? item.condition : "always",
      form_url: deadlineForm,
      source_kind: SOURCE_KINDS.has(item.source_kind) ? item.source_kind : built.source_kind,
      source_url: deadlineSource,
      source_label: built.source_label,
      how_to_pay_source_url: payeeIds.has(row.payee_key) ? "" : (httpsUrl((additions.nomination_payees ?? []).find((item) => item.key === row.payee_key)?.payment_url) ?? ""),
      verification: "unverified",
      status: "published",
      pay_supported: false,
    });
    addedDeadlines += 1;
  }
  const prior = seen.get(key);
  if (prior) {
    fillRace(prior, built, label);
    for (const deadline of deadlines) {
      const same = prior.deadlines.some((item) => item.kind === deadline.kind && item.due_on === deadline.due_on && item.amount_cents === deadline.amount_cents && item.label === deadline.label);
      if (same) continue;
      prior.deadlines.push({ ...deadline, race_id: prior.id, seq: prior.deadlines.length + 1 });
    }
    mergedRaceFields += 1;
    continue;
  }
  built.deadlines = deadlines;
  seen.set(key, built);
  races.push(built);
}

const seed = {
  generated: additions.generated,
  tracks: (additions.nomination_tracks ?? []).map((row) => ({
    id: uuidFrom(`track:${row.slug}`),
    slug: row.slug,
    name: row.name,
    city: textOrEmpty(row.city) || textOrEmpty(hubById.get(row.slug)?.city),
    state: textOrEmpty(row.state) || textOrEmpty(hubById.get(row.slug)?.state),
    official_url: httpsUrl(row.official_url) ?? "",
  })),
  payees,
  races,
};

const addedHub = hub.slice(hub.length - newHubIds.length);
if (addedHub.length) {
  const blocks = addedHub.map((track) => JSON.stringify(track, null, 2).replace(/^/gm, "  "));
  const body = hubText.replace(/\n]\s*$/, "");
  writeFileSync(hubPath, `${body},\n${blocks.join(",\n")}\n]\n`);
}
writeFileSync(path.join(root, "src/data/nominationStakesSeed.json"), `${JSON.stringify(seed)}\n`);

const summary = {
  hubTracks: hub.length,
  newHubTracks: newHubIds,
  hubFieldsFilled: hubFilled,
  racesInFile: (additions.nomination_races ?? []).length,
  racesAdded: races.length,
  raceFieldsMerged: mergedRaceFields,
  deadlinesAdded: addedDeadlines,
  deadlinesDropped: droppedDeadlines,
  payeesAdded: payees.length,
  payeesInFile: (additions.nomination_payees ?? []).length,
  conflicts: conflicts.length,
  dropped: dropped.length,
};
console.log(JSON.stringify({ summary, conflicts, dropped }, null, 2));
