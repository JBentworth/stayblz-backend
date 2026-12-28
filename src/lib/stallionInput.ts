// Stayblz Stallions: fixed choice lists and input checks. Keep the keys in step with the frontend
// (src/components/stallions/options.ts).
import { isUuid } from "../middleware/stable";
import { normalizeRegistry } from "./careNetwork";
import { cleanGenetics, type Genetics } from "./stallionGenetics";
import { MARE_DEPTH, STALLION_DEPTH, pedigreePaths, type Pedigree } from "./stallionPedigree";

export const BREEDS = ["thoroughbred", "quarter_horse", "standardbred", "arabian", "paint", "appaloosa", "warmblood", "other"] as const;
export const DISCIPLINES = ["racing", "barrel", "performance", "other"] as const;
export const AVAILABILITY = ["open", "limited", "full", "private", "closed"] as const;
export const FEE_TERMS = ["live_foal", "return_privilege", "no_guarantee", "other"] as const;
export const METHODS = ["live_cover", "cooled", "frozen"] as const;
export const CURRENCIES = ["USD", "CAD", "GBP", "EUR", "AUD", "NZD", "JPY", "AED", "ZAR"] as const;
export const SORTS = ["popular", "newest", "fee-asc", "fee-desc", "name", "runners", "young"] as const;
export const MARE_STATUS = ["", "maiden", "barren", "in_foal", "foaled", "slipped", "unknown"] as const;
export const REQUEST_STATUS = ["new", "talking", "booked", "declined", "closed"] as const;

const US = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(" ");
const CANADA = "AB BC MB NB NL NS NT NU ON PE QC SK YT".split(" ");
const COUNTRIES = "US CA GB IE FR DE IT AU NZ JP HK AE SA QA ZA AR BR CL UY PE MX KR IN TR".split(" ");
/** "US-KY", "CA-ON", or a country code ("GB"). A plain "US" or "CA" is accepted for the whole country. */
export const REGIONS = new Set([...COUNTRIES, ...US.map((s) => `US-${s}`), ...CANADA.map((p) => `CA-${p}`)]);

/** Thoroughbreds can only be registered from live cover (registry rule). */
export const LIVE_COVER_ONLY = new Set(["thoroughbred"]);

export class StallionInputError extends Error {}
const bad = (message: string) => new StallionInputError(message);

/** Same horse-name key as SQL `stallion_key`: lower case, single spaces, no "(GB)" suffix. */
export function stallionKey(name: string) {
  return name.replace(/\s*\([A-Za-z]{2,3}\)\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function phoneNumber(value: unknown) {
  const clean = line(value, 30, "the phone number");
  if (!clean) return "";
  const digits = clean.replace(/\D/g, "").length;
  if (!/^[0-9+().\-\s]+$/.test(clean) || digits < 7 || digits > 15) throw bad("Check the phone number.");
  return clean;
}

function emailAddress(value: unknown, label: string) {
  const clean = line(value, 120, label);
  if (!clean) return "";
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(clean)) throw bad(`Check ${label}.`);
  return clean.toLowerCase();
}

/** http(s) only. A bare domain gets https://. Empty is allowed. */
function webAddress(value: unknown, label: string) {
  const clean = line(value, 300, label);
  if (!clean) return "";
  const withScheme = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw bad(`Check ${label}.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw bad(`${label[0].toUpperCase()}${label.slice(1)} needs to start with http:// or https://.`);
  if (!parsed.hostname.includes(".")) throw bad(`Check ${label}.`);
  const href = parsed.toString();
  if (href.length > 300) throw bad(`${label[0].toUpperCase()}${label.slice(1)} can be up to 300 characters.`);
  return href;
}

/** Phone, email and website for the farm where a stallion stands. Empty fields are allowed. */
export function farmContactInput(body: any) {
  const source = body && typeof body === "object" ? body : {};
  return {
    phone: phoneNumber(source.farmPhone),
    email: emailAddress(source.farmEmail, "the farm email"),
    website: webAddress(source.farmWebsite, "the farm website"),
  };
}

/** Where the public facts came from (a roster, a farm site). Both may be empty. */
export function sourceInput(body: any) {
  const source = body && typeof body === "object" ? body : {};
  return {
    source: line(source.source, 200, "the source"),
    source_url: webAddress(source.sourceUrl, "the source link"),
  };
}

export const PHOTO_SOURCES = ["wikimedia", "farm"] as const;
export type PhotoSource = (typeof PHOTO_SOURCES)[number];

export interface ExternalPhoto {
  photo_url: string;
  photo_credit: string;
  photo_license_url: string;
  photo_page_url: string;
  photo_source: PhotoSource | "";
}

const PHOTO_KEYS = ["photoUrl", "photo_url", "photoCredit", "photo_credit", "photoLicenseUrl", "photo_license_url", "photoPageUrl", "photo_page_url", "photoSource", "photo_source"];

function httpsLink(value: unknown, label: string) {
  const clean = line(value, 1000, label);
  if (!clean) return "";
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw bad(`Check ${label}.`);
  }
  if (parsed.protocol !== "https:") throw bad(`${label[0].toUpperCase()}${label.slice(1)} needs to start with https://.`);
  if (parsed.username || parsed.password) throw bad(`Check ${label}.`);
  if (!parsed.hostname.includes(".")) throw bad(`Check ${label}.`);
  return parsed.toString();
}

/** https only. Farm CDNs often have no file extension, so the path is not checked. */

function photoSource(value: unknown, required: boolean): PhotoSource | "" {
  const clean = line(value, 20, "the photo source").toLowerCase().replace(/[\s-]+/g, "_");
  if (!clean) {
    if (required) throw bad("Say whether the photo is from Wikimedia or the farm (photo_source: wikimedia or farm).");
    return "";
  }
  if (clean === "wikimedia" || clean === "farm") return clean;
  throw bad("The photo source must be wikimedia or farm.");
}

/**
 * Optional licensed cover. Empty means "no photo in this input".
 * `patch`: the admin sent photo fields. An empty photo link clears the stored photo.
 * `import`: a blank photo link means leave the stored photo alone (the caller skips the write).
 */
export function externalPhotoInput(body: any, mode: "import" | "patch" = "import"): ExternalPhoto | null {
  const source = body && typeof body === "object" ? body : {};
  if (mode === "patch" && !PHOTO_KEYS.some((key) => Object.hasOwn(source, key))) return null;
  const urlValue = source.photoUrl ?? source.photo_url ?? "";
  const creditValue = source.photoCredit ?? source.photo_credit ?? "";
  const licenseValue = source.photoLicenseUrl ?? source.photo_license_url ?? "";
  const pageValue = source.photoPageUrl ?? source.photo_page_url ?? "";
  const sourceValue = source.photoSource ?? source.photo_source ?? "";
  const urlText = line(urlValue, 1000, "the photo link");
  const anyOther = [creditValue, licenseValue, pageValue, sourceValue].some((value) => line(value, 1000, "the photo") !== "");
  if (!urlText) {
    if (mode === "patch" && (Object.hasOwn(source, "photoUrl") || Object.hasOwn(source, "photo_url")))
      return { photo_url: "", photo_credit: "", photo_license_url: "", photo_page_url: "", photo_source: "" };
    if (anyOther) throw bad("Add the photo link, or leave the photo columns blank.");
    return null;
  }
  return {
    photo_url: httpsLink(urlText, "the photo link"),
    photo_credit: line(creditValue, 200, "the photo credit"),
    photo_license_url: httpsLink(licenseValue, "the photo licence link"),
    photo_page_url: httpsLink(pageValue, "the photo page link"),
    photo_source: photoSource(sourceValue, true),
  };
}

/**
 * A farm (or one stallion) claim. The person attests they represent the farm, and leaves something
 * an admin can check: a phone, an email, or a short note.
 */
export function claimInput(body: any) {
  if (!body || typeof body !== "object") throw bad("Fill in the claim.");
  if (body.confirm !== true)
    throw bad("Confirm that you represent this farm and the stallions standing there, and that these details are true.");
  const contactName = line(body.contactName, 120, "your name", 2);
  const roleAtFarm = line(body.roleAtFarm, 80, "your role at the farm", 2);
  const phone = phoneNumber(body.phone);
  const email = emailAddress(body.email, "your email");
  const website = webAddress(body.website, "the website");
  const note = paragraph(body.note, 1000, "the note");
  const evidence = paragraph(body.evidence, 1000, "how we can confirm this");
  if (!phone && !email && !evidence.trim())
    throw bad("Add a phone number, an email, or a short note on how Stayblz can confirm you represent this farm.");
  return { contactName, roleAtFarm, phone, email, website, note, evidence };
}

function line(value: unknown, max: number, label: string, min = 0) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") throw bad(`Check ${label}.`);
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length < min) throw bad(min > 1 ? `${label[0].toUpperCase()}${label.slice(1)} needs at least ${min} characters.` : `Add ${label}.`);
  if (clean.length > max) throw bad(`${label[0].toUpperCase()}${label.slice(1)} can be up to ${max} characters.`);
  if (/[<>]/.test(clean)) throw bad(`${label[0].toUpperCase()}${label.slice(1)} can't contain < or >.`);
  return clean;
}
function paragraph(value: unknown, max: number, label: string) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw bad(`Check ${label}.`);
  const clean = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (clean.length > max) throw bad(`${label[0].toUpperCase()}${label.slice(1)} can be up to ${max.toLocaleString("en-US")} characters.`);
  return clean;
}
function choice<T extends string>(value: unknown, list: readonly T[], label: string, fallback?: T): T {
  if ((value === undefined || value === null || value === "") && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !list.includes(value as T)) throw bad(`Choose ${label}.`);
  return value as T;
}
function whole(value: unknown, min: number, max: number, label: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw bad(`Check ${label}.`);
  return value;
}
/** A horse name: plain text up to 40 characters (racing names are 18; older registries allow more). */
export function horseName(value: unknown, label = "the name", max = 40) {
  return line(value, max, label);
}

/** {s: "Sire", d: "Dam", ds: …} keeping only real positions up to `depth` generations. */
export function pedigreeInput(value: unknown, depth: number): Pedigree {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw bad("Check the pedigree.");
  const allowed = new Set(pedigreePaths(depth));
  const out: Pedigree = {};
  for (const [path, name] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.has(path)) continue;
    const clean = horseName(name, "pedigree names");
    if (clean) out[path] = clean;
  }
  return out;
}

const thisYear = () => new Date().getUTCFullYear();

/**
 * The form for one stallion. Returns the database columns.
 * `attest`: "owner" requires "I own or manage this stallion" (a normal listing). "public" requires the admin
 * to confirm the facts come from the farm's public information (an unclaimed listing). "none" is an admin import
 * row; the upload itself carries that confirmation.
 */
export function stallionInput(body: any, options?: { attest?: "owner" | "public" | "none" }) {
  if (!body || typeof body !== "object") throw bad("Fill in the form.");
  const name = line(body.name, 60, "the stallion's name", 1);
  const breed = choice(body.breed, BREEDS, "a breed");
  const registryName = line(body.registry, 60, "the registry");
  const registryCode = normalizeRegistry(registryName);
  if (registryCode === "JC" && breed !== "thoroughbred") throw bad("Use The Jockey Club only for a Thoroughbred.");
  if (registryCode === "AQHA" && breed !== "quarter_horse") throw bad("Use AQHA only for a Quarter Horse.");
  const methods = Array.isArray(body.methods)
    ? [...new Set((body.methods as unknown[]).filter((m): m is (typeof METHODS)[number] => METHODS.includes(m as any)))]
    : ["live_cover" as const];
  if (!methods.length) throw bad("Choose how he breeds (live cover, cooled or frozen semen).");
  if (LIVE_COVER_ONLY.has(breed) && (methods.length !== 1 || methods[0] !== "live_cover"))
    throw bad("Thoroughbreds can only be registered from live cover. Remove cooled and frozen semen.");
  const region = typeof body.region === "string" ? body.region.trim().toUpperCase() : "";
  if (!REGIONS.has(region)) throw bad("Choose where he stands (state, province or country).");
  const seasonYear = whole(body.seasonYear, thisYear() - 1, thisYear() + 2, "the breeding season");
  if (seasonYear === null) throw bad("Choose the breeding season.");
  const fee = whole(body.fee, 0, 10_000_000, "the fee (whole amounts, up to 10,000,000)");
  const bookingFee = whole(body.bookingFee, 0, 1_000_000, "the booking fee");
  const foaled = whole(body.foaled, 1900, thisYear(), "the year he was foaled");
  const firstSeason = whole(body.firstSeason, 1900, thisYear() + 1, "his first season at stud");
  if (foaled !== null && firstSeason !== null && firstSeason < foaled + 2) throw bad("His first season at stud is before he was 2.");
  const pedigree = pedigreeInput(body.pedigree, STALLION_DEPTH);
  if (pedigree.s && pedigree.s.toLowerCase() === name.toLowerCase()) throw bad("A stallion can't be his own sire.");

  const record = body.raceRecord && typeof body.raceRecord === "object" ? body.raceRecord : {};
  const starts = whole(record.starts, 0, 999, "starts");
  const wins = whole(record.wins, 0, 999, "wins");
  const places = whole(record.places, 0, 999, "seconds");
  const shows = whole(record.shows, 0, 999, "thirds");
  if (starts !== null && (wins ?? 0) + (places ?? 0) + (shows ?? 0) > starts) throw bad("Wins, seconds and thirds add up to more than his starts.");
  const earnings = whole(record.earnings, 0, 1_000_000_000, "earnings (whole amounts)");
  const raceRecord: Record<string, unknown> = {};
  for (const [k, v] of Object.entries({ starts, wins, places, shows })) if (v !== null) raceRecord[k] = v;
  if (earnings !== null) {
    raceRecord.earnings = earnings * 100;
    raceRecord.currency = choice(record.currency, CURRENCIES, "the earnings currency", "USD");
  }

  const highlights = Array.isArray(body.highlights)
    ? (body.highlights as unknown[]).map((h) => line(h, 120, "each race highlight")).filter(Boolean)
    : [];
  if (highlights.length > 8) throw bad("Up to 8 race highlights.");
  const heightIn = whole(body.heightIn, 48, 80, "his height");
  const fertility = whole(body.fertilityRate, 0, 100, "the live foal rate (0 to 100%)");
  const racingHorseId = body.racingHorseId === null || body.racingHorseId === undefined || body.racingHorseId === "" ? null : body.racingHorseId;
  if (racingHorseId !== null && !isUuid(racingHorseId)) throw bad("Pick his racing record again.");
  const country = typeof body.country === "string" ? body.country.trim().toUpperCase() : "";
  if (country && !/^[A-Z]{2}$/.test(country)) throw bad("Check the country he was foaled in.");
  const attest = options?.attest ?? "owner";
  if (attest === "owner" && body.confirm !== true) throw bad("Confirm that you own or manage this stallion and the details are true.");
  if (attest === "public" && body.attestPublic !== true) throw bad("Confirm that these details come from the farm's public information.");
  const farm = line(body.farm, 80, "the farm");
  if (attest !== "owner" && !farm) throw bad("Add the farm where he stands.");
  const disciplineRaw = typeof body.discipline === "string" ? body.discipline.trim().toLowerCase() : "";
  if (disciplineRaw && !DISCIPLINES.includes(disciplineRaw as any)) throw bad("Choose racing, barrel, performance, or other.");
  // Discipline is a Quarter Horse split. Other breeds stay blank.
  const discipline = breed === "quarter_horse" ? disciplineRaw : "";

  return {
    name,
    breed,
    discipline,
    registry: registryName,
    registration: line(body.registration, 40, "the registration number"),
    foaled_year: foaled,
    country,
    color: line(body.color, 30, "the colour"),
    height_in: heightIn,
    farm,
    location: line(body.location, 80, "the location (town and state)", 2),
    region,
    season_year: seasonYear,
    fee_cents: fee === null ? null : fee * 100,
    fee_currency: choice(body.feeCurrency, CURRENCIES, "the fee currency", "USD"),
    fee_terms: choice(body.feeTerms, FEE_TERMS, "the fee terms", "live_foal"),
    fee_note: line(body.feeNote, 300, "the fee note"),
    booking_fee_cents: bookingFee === null ? null : bookingFee * 100,
    availability: choice(body.availability, AVAILABILITY, "whether he's taking bookings", "open"),
    methods,
    shipping_note: line(body.shippingNote, 300, "the shipping note"),
    first_season: firstSeason,
    programs: line(body.programs, 300, "the breeders' programs"),
    pedigree,
    race_record: raceRecord,
    highlights,
    genetics: cleanGenetics(body.genetics),
    fertility_rate: fertility,
    fertility_note: line(body.fertilityNote, 300, "the fertility note"),
    description: paragraph(body.description, 4000, "the description"),
    racing_horse_id: racingHorseId,
    inquiries_open: body.inquiriesOpen !== false,
  };
}

/** Publishing needs the basics breeders look for first. Returns what's missing, or null. */
export function publishProblem(row: { pedigree: Pedigree; location: string; farm: string }) {
  if (!row.pedigree.s || !row.pedigree.d) return "Add his sire and dam before publishing.";
  return null;
}

/** Directory filters from the query string (the SQL function reads the same names). */
export function searchInput(query: Record<string, unknown>) {
  const text = (v: unknown, max = 40) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const num = (v: unknown, max: number) => {
    if (typeof v !== "string" || !/^\d{1,10}$/.test(v)) return null;
    const n = Number(v);
    return n <= max ? n : null;
  };
  const flag = (v: unknown) => v === "1" || v === "true";
  const breed = text(query.breed);
  const discipline = text(query.discipline).toLowerCase();
  const region = text(query.region).toUpperCase();
  const availability = text(query.availability);
  const method = text(query.method);
  const sort = text(query.sort);
  const feeMin = num(query.feeMin, 10_000_000);
  const feeMax = num(query.feeMax, 10_000_000);
  return {
    q: text(query.q, 60),
    breed: BREEDS.includes(breed as any) ? breed : "",
    discipline: DISCIPLINES.includes(discipline as any) ? discipline : "",
    region: REGIONS.has(region) ? region : "",
    availability: AVAILABILITY.includes(availability as any) ? availability : "",
    method: METHODS.includes(method as any) ? method : "",
    sire: text(query.sire),
    ancestor: text(query.ancestor),
    // Fees in whole amounts on the page; cents in the database.
    feeMin: feeMin === null ? "" : String(feeMin * 100),
    feeMax: feeMax === null ? "" : String(feeMax * 100),
    privateFee: flag(query.privateFee),
    saved: flag(query.saved),
    video: flag(query.video),
    inData: flag(query.inData),
    sort: SORTS.includes(sort as any) ? sort : "popular",
    page: String(num(query.page, 200) ?? 0),
  };
}

/** A mare, typed in a mating check or a breeding request, or saved under My mares. */
export function mareInput(body: any, { needName = true } = {}) {
  if (!body || typeof body !== "object") throw bad("Tell us about the mare.");
  const name = line(body.name, 60, "the mare's name", needName ? 1 : 0);
  const pedigree = pedigreeInput(body.pedigree, MARE_DEPTH);
  // The simple form sends sire / dam / dam's sire separately.
  for (const [field, path] of [["sire", "s"], ["dam", "d"], ["damSire", "ds"]] as const)
    if (typeof body[field] === "string" && body[field].trim() && !pedigree[path]) pedigree[path] = horseName(body[field], "the mare's pedigree");
  const racingHorseId = body.racingHorseId && isUuid(body.racingHorseId) ? (body.racingHorseId as string) : null;
  return {
    name,
    breed: choice(body.breed, BREEDS, "the mare's breed", "thoroughbred"),
    foaled_year: whole(body.foaled, 1980, thisYear(), "the year she was foaled"),
    color: line(body.color, 30, "her colour"),
    registration: line(body.registration, 40, "her registration number"),
    racing_horse_id: racingHorseId,
    pedigree,
    genetics: cleanGenetics(body.genetics) as Genetics,
    notes: paragraph(body.notes, 500, "the notes"),
  };
}

/** A breeding request: the message plus the mare's details. */
export function requestInput(body: any) {
  const message = paragraph(body?.message, 1000, "the message");
  if (!message) throw bad("Write a short message to the owner.");
  if (!isUuid(body?.clientId)) throw bad("Something went wrong. Try again.");
  const mare = mareInput(body?.mare ?? {}, { needName: true });
  const status = choice(body?.mare?.status, MARE_STATUS, "the mare's status", "");
  const season = whole(body?.seasonYear, thisYear() - 1, thisYear() + 2, "the season");
  const method = body?.method ? choice(body.method, METHODS, "how you'd like to breed") : "";
  return {
    message,
    clientId: body.clientId as string,
    season,
    method,
    mare: {
      name: mare.name,
      breed: mare.breed,
      foaled: mare.foaled_year,
      sire: mare.pedigree.s ?? "",
      dam: mare.pedigree.d ?? "",
      damSire: mare.pedigree.ds ?? "",
      registration: mare.registration,
      status,
    },
  };
}
