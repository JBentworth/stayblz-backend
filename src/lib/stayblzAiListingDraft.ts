/**
 * Listing and Feed drafts stay grounded in the facts given to Stayblz AI.
 * A name-only or generic model reply is replaced with a short multi-sentence draft.
 * The whole listing request is capped so a hung lookup cannot sit open.
 */

export const LISTING_WRITER_TIMEOUT_MS = 12_000;
export const LISTING_MODEL_TIMEOUT_MS = 8_000;
export const LISTING_WEB_BUDGET_MS = 0;

export type ListingDraftFormat = "sale_listing" | "syndicate_update" | "share_post";

export type ListingDraftFacts = {
  format: ListingDraftFormat;
  name: string;
  breed?: string | null;
  sex?: string | null;
  color?: string | null;
  age?: number | null;
  foaledYear?: number | null;
  sire?: string | null;
  dam?: string | null;
  damSire?: string | null;
  location?: string | null;
  price?: string | null;
  trainer?: string | null;
  status?: string | null;
  description?: string | null;
  category?: string | null;
  discipline?: string | null;
  height?: string | null;
  notes?: string | null;
  careerRecord?: string | null;
  careerEarnings?: string | null;
  latestRace?: string | null;
};

export type EnteredListingFacts = {
  name: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  breed: string | null;
  age: number | null;
  foaledYear: number | null;
  color: string | null;
  location: string | null;
  description: string | null;
  price: string | null;
  trainer: string | null;
  status: string | null;
  category: string | null;
  discipline: string | null;
  height: string | null;
  notes: string | null;
};

type Row = Record<string, unknown>;

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function asRecord(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Row;
}

function firstPresent(...values: unknown[]) {
  for (const value of values) {
    if (value == null || value === "") continue;
    if (typeof value === "string" && !value.trim()) continue;
    return value;
  }
  return undefined;
}

function wholeNumber(value: unknown) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function currentYear() {
  return new Date().getUTCFullYear();
}

/** Marketplace slugs such as `flat-racing` read as `Flat racing` in a draft. */
export function listingDisplayText(value: unknown, max = 80) {
  const raw = text(value, max);
  if (!raw) return null;
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(raw) || /^[a-z]+$/.test(raw)) {
    return raw
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return raw;
}

/**
 * Copy nested Marketplace `horse` / `listing` objects and alias keys onto the
 * flat fields the listing writer already reads. Top-level values win.
 */
export function flattenListingBody(input: Row): Row {
  const body: Row = { ...input };
  const nested = [asRecord(input.horse), asRecord(input.listing), asRecord(input.fields), asRecord(input.form), asRecord(input.horseDetails)];
  for (const obj of nested) {
    if (!obj) continue;
    for (const [key, value] of Object.entries(obj)) {
      if (body[key] == null || body[key] === "") body[key] = value;
    }
  }
  const horseObj = asRecord(input.horse);
  if (horseObj) {
    const nestedName = firstPresent(horseObj.name, horseObj.horseName, horseObj.horse_name, horseObj.horse);
    if ((body.horse == null || body.horse === "" || asRecord(body.horse)) && nestedName != null) body.horse = nestedName;
    if ((body.name == null || body.name === "") && nestedName != null) body.name = nestedName;
  }
  const listingObj = asRecord(input.listing);
  if (listingObj) {
    if ((body.price == null || body.price === "") && listingObj.price != null) body.price = listingObj.price;
    if ((body.location == null || body.location === "") && listingObj.location != null) body.location = listingObj.location;
  }
  return body;
}

export function listingWriterTimeoutMs() {
  const raw = Number(process.env.LISTING_WRITER_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 60_000) return raw;
  return LISTING_WRITER_TIMEOUT_MS;
}

export function listingModelTimeoutMs(remainingMs: number) {
  const raw = Number(process.env.LISTING_WRITER_MODEL_TIMEOUT_MS);
  const budget = Number.isFinite(raw) && raw >= 50 && raw <= 25_000 ? raw : LISTING_MODEL_TIMEOUT_MS;
  return Math.max(50, Math.min(budget, Math.max(50, remainingMs)));
}

export function listingWebBudgetMs(remainingMs: number) {
  const raw = Number(process.env.LISTING_WRITER_WEB_TIMEOUT_MS);
  const budget = Number.isFinite(raw) && raw >= 0 && raw <= 25_000 ? raw : LISTING_WEB_BUDGET_MS;
  if (budget <= 0) return 0;
  return Math.max(50, Math.min(budget, Math.max(50, remainingMs)));
}

export async function withDeadline<T>(work: Promise<T>, ms: number, label = "listing_timeout"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label);
      (error as Error & { code?: string }).code = label;
      reject(error);
    }, Math.max(1, ms));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function remainingMs(deadline: number) {
  return Math.max(0, deadline - Date.now());
}

export function listingPriceText(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }
  const raw = text(value, 40);
  if (!raw) return null;
  const digits = raw.replace(/[^\d.]/g, "");
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount <= 0) return raw.startsWith("$") ? raw : null;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

export function enteredListingFacts(body: Row): EnteredListingFacts {
  const flat = flattenListingBody(body);
  const foaledYear =
    wholeNumber(flat.foaledYear) ??
    wholeNumber(flat.foaled_year) ??
    wholeNumber(flat.yearFoaled) ??
    wholeNumber(flat.year_foaled) ??
    wholeNumber(flat.year);
  const age = wholeNumber(flat.age);
  const derivedYear = foaledYear ?? (age != null && age >= 0 && age <= 40 ? currentYear() - age : null);
  const heightRaw = firstPresent(flat.height, flat.heightIn, flat.height_in, flat.heightHands, flat.height_hands);
  return {
    name: text(firstPresent(flat.name, flat.horseName, flat.horse_name, typeof flat.horse === "string" ? flat.horse : null), 80),
    sire: text(flat.sire, 80),
    dam: text(flat.dam, 80),
    damSire: text(firstPresent(flat.damSire, flat.dam_sire, flat.damsire, flat.broodmareSire), 80),
    sex: listingDisplayText(firstPresent(flat.sex, flat.gender), 40),
    breed: listingDisplayText(flat.breed, 60),
    age: age != null && age >= 0 && age <= 40 ? age : derivedYear != null ? Math.max(0, currentYear() - derivedYear) : null,
    foaledYear: derivedYear != null && derivedYear >= 1980 && derivedYear <= currentYear() + 1 ? derivedYear : null,
    color: listingDisplayText(firstPresent(flat.color, flat.colour), 40),
    location: text(flat.location, 80),
    description: text(flat.description, 1000),
    price: listingPriceText(firstPresent(flat.price, flat.askingPrice, flat.asking_price)),
    trainer: text(flat.trainer, 80),
    status: listingDisplayText(flat.status, 40),
    category: listingDisplayText(firstPresent(flat.category, flat.type, flat.listingType, flat.listing_type), 80),
    discipline: listingDisplayText(flat.discipline, 80),
    height: text(heightRaw, 20),
    notes: text(firstPresent(flat.notes, flat.note, flat.prompt, flat.update, flat.caption), 1000),
  };
}

export function enteredListingOverride(entered: EnteredListingFacts) {
  return !!(
    entered.name ||
    entered.sire ||
    entered.dam ||
    entered.breed ||
    entered.sex ||
    entered.color ||
    entered.age != null ||
    entered.foaledYear != null ||
    entered.location ||
    entered.price ||
    entered.category ||
    entered.discipline ||
    entered.trainer ||
    entered.status ||
    entered.notes ||
    entered.description ||
    entered.height
  );
}

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function sentences(value: string) {
  return value
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function nameOnly(body: string, names: Array<string | null | undefined>) {
  const folded = fold(body);
  if (!folded) return true;
  for (const name of names) {
    const want = fold(String(name ?? ""));
    if (want && folded === want) return true;
  }
  return false;
}

function mentions(body: string, value: string | number | null | undefined) {
  if (value == null || value === "") return true;
  const hay = fold(body);
  const needle = fold(String(value));
  if (!needle) return true;
  if (hay.includes(needle)) return true;
  const digits = String(value).replace(/[^\d]/g, "");
  return digits.length >= 3 && hay.replace(/[^\d]/g, "").includes(digits);
}

/** A Marketplace or Feed draft must be more than the horse name. */
export function thinListingDraft(body: string, names: Array<string | null | undefined>) {
  const trimmed = body.trim();
  if (!trimmed) return true;
  if (nameOnly(trimmed, names)) return true;
  if (trimmed.length < 80) return true;
  if (sentences(trimmed).length < 2 && trimmed.length < 160) return true;
  return false;
}

/** True when the model ignored facts the member already entered. */
export function listingDraftOmitsFacts(body: string, facts: ListingDraftFacts) {
  if (thinListingDraft(body, [facts.name])) return true;
  if (/only the name|request more information directly from the seller|details provided include only/i.test(body)) return true;
  const required: Array<string | number | null | undefined> = [
    facts.breed,
    facts.sex,
    facts.color,
    facts.location,
    facts.price,
    facts.category,
    facts.discipline,
    facts.notes,
  ];
  if (required.some((value) => !mentions(body, value ?? null))) return true;
  if (facts.age != null && !mentions(body, facts.age) && !mentions(body, facts.foaledYear)) return true;
  return false;
}

function firstText(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean).join(" ");
      if (joined) return joined;
    }
  }
  return "";
}

export function parseListingModelDraft(json: Row, fallbackTitle: string) {
  const title = firstText(json.title, json.headline, json.name, fallbackTitle).slice(0, 200);
  const body = firstText(json.body, json.description, json.summary, json.text, json.draft, json.listing).slice(0, 2000);
  return { title, body };
}

function article(word: string) {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

function horseKind(facts: ListingDraftFacts) {
  const bits = [facts.age != null ? `${facts.age}-year-old` : null, facts.color, facts.breed, facts.sex]
    .map((value) => (typeof value === "number" ? String(value) : text(value, 60)))
    .filter((value): value is string => !!value);
  if (!bits.length) return "horse";
  return bits.join(" ");
}

function pedigreeLine(facts: ListingDraftFacts) {
  const sire = text(facts.sire, 80);
  const dam = text(facts.dam, 80);
  if (sire && dam) return `${facts.name} is by ${sire} out of ${dam}.`;
  if (sire) return `${facts.name} is by ${sire}.`;
  if (dam) return `${facts.name} is out of ${dam}.`;
  return null;
}

function latestRaceLine(facts: ListingDraftFacts) {
  return text(facts.latestRace, 200);
}

function roleLine(facts: ListingDraftFacts) {
  const category = text(facts.category, 80);
  const discipline = text(facts.discipline, 80);
  if (category && discipline) return `${facts.name} is listed as ${category} for ${discipline}.`;
  if (category) return `${facts.name} is listed as ${category}.`;
  if (discipline) return `${facts.name} is listed for ${discipline}.`;
  return null;
}

/** Grounded Marketplace copy. Missing facts stay out. */
export function fallbackListingDraft(facts: ListingDraftFacts) {
  const name = text(facts.name, 80) || "This horse";
  const kind = horseKind({ ...facts, name });
  const price = listingPriceText(facts.price);
  const location = text(facts.location, 80);
  const sentencesOut: string[] = [];

  if (facts.format === "sale_listing") {
    sentencesOut.push(`${name} is ${article(kind)} ${kind} offered on Stayblz Marketplace.`);
    const role = roleLine({ ...facts, name });
    if (role) sentencesOut.push(role);
    if (price && location) sentencesOut.push(`The asking price is ${price}, and the horse is located in ${location}.`);
    else if (price) sentencesOut.push(`The asking price is ${price}.`);
    else if (location) sentencesOut.push(`${name} is located in ${location}.`);
    const pedigree = pedigreeLine({ ...facts, name });
    if (pedigree) sentencesOut.push(pedigree);
    const notes = text(facts.notes ?? facts.description, 240);
    if (notes && sentencesOut.length < 4) sentencesOut.push(notes.endsWith(".") ? notes : `${notes}.`);
    const record = text(facts.careerRecord, 120);
    const earnings = text(facts.careerEarnings, 40);
    if (record && earnings) sentencesOut.push(`The career record on file is ${record}, with earnings of ${earnings}.`);
    else if (record) sentencesOut.push(`The career record on file is ${record}.`);
    const race = latestRaceLine(facts);
    if (race && sentencesOut.length < 4) sentencesOut.push(`The latest stored start is ${race}.`);
    if (sentencesOut.length < 3) {
      sentencesOut.push("This draft uses only the facts entered or already on file, and it does not add a race record, pedigree, or vet result that was not provided.");
    }
    if (sentencesOut.length < 2) {
      sentencesOut.push("Review the listing details before publishing.");
    }
  } else {
    const notes = text(facts.notes, 400);
    if (notes) sentencesOut.push(notes.endsWith(".") || notes.endsWith("!") || notes.endsWith("?") ? notes : `${notes}.`);
    sentencesOut.push(`${name} is ${article(kind)} ${kind} on Stayblz.`);
    const trainer = text(facts.trainer, 80);
    const status = text(facts.status, 40);
    if (trainer && location) sentencesOut.push(`${name} is with ${trainer} in ${location}.`);
    else if (trainer) sentencesOut.push(`${name} is with trainer ${trainer}.`);
    else if (location) sentencesOut.push(`${name} is located in ${location}.`);
    else if (status) sentencesOut.push(`The status on file is ${status}.`);
    const pedigree = pedigreeLine({ ...facts, name });
    if (pedigree && sentencesOut.length < 3) sentencesOut.push(pedigree);
    const race = latestRaceLine(facts);
    if (race && sentencesOut.length < 3) sentencesOut.push(`The latest stored start is ${race}.`);
    if (sentencesOut.length < 2) {
      sentencesOut.push("This Feed update uses only the horse facts already on file.");
    }
    if (sentencesOut.length < 3) {
      sentencesOut.push("Race results and other details that were not on file were left out.");
    }
  }

  return sentencesOut.slice(0, facts.format === "sale_listing" ? 4 : 3).join(" ");
}

export function listingMissingFields(facts: ListingDraftFacts) {
  const missing: string[] = [];
  if (!facts.sire) missing.push("sire");
  if (!facts.dam) missing.push("dam");
  if (!facts.sex) missing.push("sex");
  if (!facts.breed) missing.push("breed");
  if (facts.foaledYear == null && facts.age == null) missing.push("Foaled year");
  if (!facts.color) missing.push("color");
  if (!facts.location) missing.push("location");
  if (!facts.description && !facts.notes) missing.push("description");
  if (facts.format === "sale_listing" && !facts.price) missing.push("price");
  if (!facts.trainer) missing.push("trainer");
  if (!facts.status) missing.push("status");
  if (facts.format === "sale_listing" && !facts.category) missing.push("category");
  if (facts.format === "sale_listing" && !facts.discipline) missing.push("discipline");
  return missing;
}

export function listingDraftPrompt(format: ListingDraftFormat) {
  const kind =
    format === "sale_listing"
      ? "Marketplace listing description of 2 to 4 sentences"
      : format === "syndicate_update"
        ? "Feed update of 2 to 3 sentences"
        : "share post of 2 to 3 sentences";
  return [
    `Write a ${kind}.`,
    "The body must be complete sentences a buyer or follower can read.",
    "Never return only the horse name, a title, or a highlight chip as the body.",
    "Keep body within 2000 characters.",
    "Facts labeled onFile are stored in Stayblz.",
    "Facts labeled enteredByMember were typed for this draft and are not a registry check.",
    "Use every enteredByMember and onFile fact that is present, including name, breed, sex, color, age, foaledYear, price, location, category, discipline, sire, dam, trainer, status, and notes.",
    "When enteredByMember includes a value, use those typed values for this draft even if onFile is present.",
    "Facts labeled publicFacts were read from Stayblz public tables, and each one names its source.",
    "Use a publicFacts value only when it is listed.",
    "JSON: { title: string, body: string, highlights: string[], notChecked: string[] }.",
    "Do not invent a price, a buyer, a result, earnings, a pedigree, or a race time.",
    "If a price, result, pedigree, or earnings figure is not in the given facts, leave it out.",
    "notChecked may name only fields that are actually absent from enteredByMember, onFile, and publicFacts.",
    "Do not say that only the name was provided when other facts are present.",
  ].join(" ");
}

export function latestRaceText(records: Array<{ raceDate?: unknown; track?: unknown; raceName?: unknown; finish?: unknown }>) {
  const row = records[0];
  if (!row) return null;
  const parts = [text(row.raceDate, 10), text(row.track, 80), text(row.raceName, 120), row.finish != null && row.finish !== "" ? `finish ${row.finish}` : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}
