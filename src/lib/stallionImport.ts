// Admin bulk import of unclaimed stallions. The file is CSV text or JSON rows inside a JSON body
// (same pattern as the racing feed import). Rows are checked here; the database writes them in
// batches and matches horses that are already listed.
import {
  AVAILABILITY,
  BREEDS,
  CURRENCIES,
  FEE_TERMS,
  LIVE_COVER_ONLY,
  METHODS,
  REGIONS,
  StallionInputError,
  externalPhotoInput,
  farmContactInput,
  sourceInput,
  stallionInput,
} from "./stallionInput";
import { pedigreePaths } from "./stallionPedigree";

export const IMPORT_BATCH = 200;
/** One request. Larger rosters are split and run again; matching makes the second run an update. */
export const MAX_IMPORT_ROWS = 8000;

const bad = (message: string) => new StallionInputError(message);

const US = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(" ");
const CANADA = "AB BC MB NB NL NS NT NU ON PE QC SK YT".split(" ");
const STATE_NAME: Record<string, string> = {
  alabama: "US-AL", alaska: "US-AK", arizona: "US-AZ", arkansas: "US-AR", california: "US-CA", colorado: "US-CO",
  connecticut: "US-CT", delaware: "US-DE", "district of columbia": "US-DC", florida: "US-FL", georgia: "US-GA",
  hawaii: "US-HI", idaho: "US-ID", illinois: "US-IL", indiana: "US-IN", iowa: "US-IA", kansas: "US-KS",
  kentucky: "US-KY", louisiana: "US-LA", maine: "US-ME", maryland: "US-MD", massachusetts: "US-MA", michigan: "US-MI",
  minnesota: "US-MN", mississippi: "US-MS", missouri: "US-MO", montana: "US-MT", nebraska: "US-NE", nevada: "US-NV",
  "new hampshire": "US-NH", "new jersey": "US-NJ", "new mexico": "US-NM", "new york": "US-NY", "north carolina": "US-NC",
  "north dakota": "US-ND", ohio: "US-OH", oklahoma: "US-OK", oregon: "US-OR", pennsylvania: "US-PA", "rhode island": "US-RI",
  "south carolina": "US-SC", "south dakota": "US-SD", tennessee: "US-TN", texas: "US-TX", utah: "US-UT", vermont: "US-VT",
  virginia: "US-VA", washington: "US-WA", "west virginia": "US-WV", wisconsin: "US-WI", wyoming: "US-WY", "puerto rico": "US-PR",
  alberta: "CA-AB", "british columbia": "CA-BC", manitoba: "CA-MB", "new brunswick": "CA-NB",
  "newfoundland and labrador": "CA-NL", newfoundland: "CA-NL", "nova scotia": "CA-NS", "northwest territories": "CA-NT",
  nunavut: "CA-NU", ontario: "CA-ON", "prince edward island": "CA-PE", quebec: "CA-QC", saskatchewan: "CA-SK", yukon: "CA-YT",
  "united states": "US", "united states of america": "US", usa: "US", canada: "CA", "united kingdom": "GB", uk: "GB",
  "great britain": "GB", england: "GB", ireland: "IE", france: "FR", germany: "DE", italy: "IT", australia: "AU",
  "new zealand": "NZ", japan: "JP",
};

const BREED_ALIAS: Record<string, (typeof BREEDS)[number]> = {
  thoroughbred: "thoroughbred", tb: "thoroughbred", "thoroughbreds": "thoroughbred",
  quarter_horse: "quarter_horse", "quarter horse": "quarter_horse", quarterhorse: "quarter_horse",
  qh: "quarter_horse", "american quarter horse": "quarter_horse", aqha: "quarter_horse",
  standardbred: "standardbred", stb: "standardbred", arabian: "arabian", arab: "arabian",
  paint: "paint", "paint horse": "paint", appaloosa: "appaloosa", warmblood: "warmblood", other: "other",
};

const METHOD_ALIAS: Record<string, (typeof METHODS)[number]> = {
  live_cover: "live_cover", livecover: "live_cover", "live cover": "live_cover", cover: "live_cover", natural: "live_cover",
  cooled: "cooled", "cooled semen": "cooled", shipped: "cooled", "shipped semen": "cooled",
  frozen: "frozen", "frozen semen": "frozen",
};

/** Header labels we accept, after lower-casing and turning spaces into underscores. */
const HEADER: Record<string, string> = {
  name: "name", stallion: "name", horse: "name", stallion_name: "name", horse_name: "name",
  breed: "breed",
  discipline: "discipline",
  foaled: "foaled", foaled_year: "foaled", year: "foaled", yob: "foaled", year_of_birth: "foaled", birth_year: "foaled",
  registration: "registration", registration_number: "registration", reg_number: "registration", reg: "registration",
  registry: "registry",
  color: "color", colour: "color",
  country: "country", foaled_country: "country",
  height_in: "heightIn", height_inches: "heightIn",
  farm: "farm", farm_name: "farm", standing_at: "farm", stallion_station: "farm",
  farm_phone: "farmPhone", phone: "farmPhone", farm_email: "farmEmail", email: "farmEmail",
  farm_website: "farmWebsite", website: "farmWebsite", farm_url: "farmWebsite",
  location: "location", town: "location", city: "location",
  region: "region", state: "region", province: "region",
  season: "seasonYear", season_year: "seasonYear", breeding_season: "seasonYear",
  fee: "fee", stud_fee: "fee", fee_currency: "feeCurrency", currency: "feeCurrency",
  fee_terms: "feeTerms", fee_note: "feeNote", booking_fee: "bookingFee",
  availability: "availability", methods: "methods", breeding_methods: "methods",
  shipping_note: "shippingNote", first_season: "firstSeason", programs: "programs",
  description: "description",
  sire: "sire", dam: "dam", dam_sire: "damSire", damsire: "damSire", dams_sire: "damSire",
  sire_sire: "ss", sire_dam: "sd", dam_dam: "dd",
  // Three generations (14 names). dam_sire_sire is the dam's sire's sire (dss). It used to be stored as dds.
  sire_sire_sire: "sss", sire_sire_dam: "ssd", sire_dam_sire: "sds", sire_dam_dam: "sdd",
  dam_sire_sire: "dss", dam_sire_dam: "dsd", dam_dam_sire: "dds", dam_dam_dam: "ddd",
  ggp_1: "sss", ggp_2: "ssd", ggp_3: "sds", ggp_4: "sdd", ggp_5: "dss", ggp_6: "dsd", ggp_7: "dds", ggp_8: "ddd",
  // Fourth generation (16 more names). The short path (ssss, sssd, …) is accepted too.
  sire_sire_sire_sire: "ssss", sire_sire_sire_dam: "sssd", sire_sire_dam_sire: "ssds", sire_sire_dam_dam: "ssdd",
  sire_dam_sire_sire: "sdss", sire_dam_sire_dam: "sdsd", sire_dam_dam_sire: "sdds", sire_dam_dam_dam: "sddd",
  dam_sire_sire_sire: "dsss", dam_sire_sire_dam: "dssd", dam_sire_dam_sire: "dsds", dam_sire_dam_dam: "dsdd",
  dam_dam_sire_sire: "ddss", dam_dam_sire_dam: "ddsd", dam_dam_dam_sire: "ddds", dam_dam_dam_dam: "dddd",
  pedigree_json: "pedigreeJson",
  highlights: "highlights", stakes_graded_wins: "highlights",
  starts: "starts", wins: "wins", places: "places", seconds: "places", shows: "shows", thirds: "shows",
  earnings: "earnings", earnings_usd: "earnings",
  best_speed_figure: "speedFigure", speed_figure: "speedFigure",
  race_record_source_url: "raceRecordSourceUrl", pedigree_source_url: "pedigreeSourceUrl", record_as_of: "recordAsOf",
  progeny_stakes_winners: "progenyStakesWinners", progeny_graded_stakes_winners: "progenyGradedWinners",
  progeny_graded_winners: "progenyGradedWinners", progeny_g1_winners: "progenyG1Winners",
  progeny_earnings_usd: "progenyEarnings", progeny_note: "progenyNote",
  video_urls: "videoUrls", brochure_url: "brochureUrl", genetics_note: "geneticsNote",
  farm_facebook: "farmFacebook", farm_instagram: "farmInstagram", farm_x: "farmX", farm_youtube: "farmYoutube",
  source: "source", source_url: "sourceUrl", source_link: "sourceUrl", attribution: "source",
  photo_url: "photoUrl", photo_credit: "photoCredit", photo_license_url: "photoLicenseUrl",
  photo_page_url: "photoPageUrl", photo_source: "photoSource",
  publish: "publish", inquiries_open: "inquiriesOpen",
};

// A column named with the path itself (s, ds, dds, ssss) still means that ancestor.
for (const path of pedigreePaths(4)) HEADER[path] = path;

// "farmPhone" and "farm_phone" are the same column. CSV parsing canonicalizes once, then each row is
// canonicalized again, so the camelCase form has to map back to itself.
const CANON_BY_COMPACT = new Map<string, string>();
for (const [alias, canon] of Object.entries(HEADER)) CANON_BY_COMPACT.set(alias.replace(/_/g, ""), canon);

function canonicalHeader(header: string) {
  const key = header.trim().toLowerCase().replace(/['’]/g, "").replace(/[\s-]+/g, "_");
  if (HEADER[key]) return HEADER[key];
  return CANON_BY_COMPACT.get(key.replace(/_/g, "")) ?? key;
}

/** RFC-style CSV: quoted commas, quotes and newlines. One record is one row even when a quoted cell has a line break. */
export function parseCsv(text: string): Record<string, string>[] {
  const src = text.replace(/^\uFEFF/, "");
  const table: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      table.push(row);
      row = [];
    } else cell += c;
  }
  if (quoted) throw bad("A quoted column is missing its closing quote.");
  if (cell.length || row.length) {
    row.push(cell);
    table.push(row);
  }
  const filled = table.filter((r) => r.some((c) => c.trim()));
  if (!filled.length) throw bad("The file is empty.");
  const headers = filled[0].map((h) => h.trim());
  if (headers.some((h) => !h)) throw bad("The header row has an empty column.");
  const seen = new Map<string, string>();
  const keys = headers.map((h) => {
    const key = canonicalHeader(h);
    const prev = seen.get(key);
    if (prev) throw bad(prev === h ? `The column "${h}" is repeated.` : `"${prev}" and "${h}" are the same column.`);
    seen.set(key, h);
    return key;
  });
  if (!seen.has("name") || !seen.has("breed") || !seen.has("farm")) throw bad("The file needs name, breed and farm columns.");
  return filled.slice(1).map((r) => {
    const out: Record<string, string> = {};
    keys.forEach((key, i) => {
      out[key] = (r[i] ?? "").trim();
    });
    return out;
  });
}

function cell(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (value === undefined || value === null) return "";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "")).filter(Boolean).join("|");
  throw bad("A column has a value this import can't read.");
}

function canonicalize(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("Each row needs to be an object.");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const key = canonicalHeader(k);
    if (key in out) throw bad(`Two fields both mean "${key}".`);
    out[key] = v;
  }
  return out;
}

function regionCode(value: string) {
  const direct = value.trim().toUpperCase().replace(/\s+/g, "");
  const dashed = direct.replace(/_/g, "-");
  if (REGIONS.has(dashed)) return dashed;
  const named = STATE_NAME[value.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, " ")];
  if (named) return named;
  if (/^[A-Z]{2}$/.test(direct) && US.includes(direct) && !REGIONS.has(direct)) return `US-${direct}`;
  if (/^[A-Z]{2}$/.test(direct) && CANADA.includes(direct) && !REGIONS.has(direct)) return `CA-${direct}`;
  return dashed;
}

function breedCode(value: string) {
  const key = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  const underscored = key.replace(/ /g, "_");
  return BREED_ALIAS[key] ?? BREED_ALIAS[underscored] ?? underscored;
}

function methodList(value: string) {
  if (!value.trim()) return ["live_cover"];
  const parts = value.split(/[|,;/]+/).map((p) => p.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ")).filter(Boolean);
  const mapped = [...new Set(parts.map((p) => METHOD_ALIAS[p] ?? METHOD_ALIAS[p.replace(/ /g, "_")]).filter(Boolean))];
  return mapped;
}

function wholeDollars(value: string, label: string) {
  if (!value.trim()) return null;
  const clean = value.replace(/[$,\s]/g, "");
  if (!/^\d{1,10}(\.0+)?$/.test(clean)) throw bad(`Check ${label}. Use a whole amount, or leave it blank for a private fee.`);
  const n = Number(clean.split(".")[0]);
  if (n > 10_000_000) throw bad(`Check ${label}.`);
  return n;
}

function flag(value: string, fallback: boolean, label: string) {
  if (!value.trim()) return fallback;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(v)) return true;
  if (["0", "false", "no", "n"].includes(v)) return false;
  throw bad(`Use yes or no for ${label}.`);
}

function httpsLink(value: string, label: string) {
  const clean = value.trim().replace(/^http:\/\//i, "https://");
  if (!clean) return "";
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw bad(`Check ${label}.`);
  }
  if (parsed.protocol !== "https:") throw bad(`${label[0].toUpperCase()}${label.slice(1)} needs to start with https://.`);
  if (parsed.username || parsed.password || !parsed.hostname.includes(".")) throw bad(`Check ${label}.`);
  return parsed.toString();
}

function countOrNull(value: string, label: string) {
  if (!value.trim()) return null;
  if (!/^\d{1,6}$/.test(value.trim())) throw bad(`Check ${label}.`);
  return Number(value.trim());
}

function linkList(value: string, label: string) {
  if (!value.trim()) return [] as string[];
  const parts = value.split(/[|\n]+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 8) throw bad(`Up to 8 ${label}.`);
  return parts.map((part) => httpsLink(part, label));
}

function choiceOr(value: string, list: readonly string[], fallback: string, label: string) {
  if (!value.trim()) return fallback;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const found = list.find((item) => item.toLowerCase() === key);
  if (found) return found;
  throw bad(`Check ${label}.`);
}

export interface ImportReady {
  row: number;
  name: string;
  breed: string;
  discipline: string;
  registry: string;
  registration: string;
  foaled_year: number | null;
  country: string;
  color: string;
  height_in: number | null;
  farm_name: string;
  farm_phone: string;
  farm_email: string;
  farm_website: string;
  location: string;
  region: string;
  season_year: number;
  fee_cents: number | null;
  fee_currency: string;
  fee_terms: string;
  fee_note: string;
  booking_fee_cents: number | null;
  availability: string;
  methods: string[];
  shipping_note: string;
  first_season: number | null;
  programs: string;
  pedigree: Record<string, string>;
  race_record: Record<string, unknown>;
  highlights: string[];
  genetics: Record<string, unknown>;
  fertility_rate: number | null;
  fertility_note: string;
  description: string;
  inquiries_open: boolean;
  source: string;
  source_url: string;
  photo_url: string;
  photo_credit: string;
  photo_license_url: string;
  photo_page_url: string;
  photo_source: string;
  speed_figure: string;
  race_record_source_url: string;
  pedigree_source_url: string;
  record_as_of: string | null;
  progeny_stakes_winners: number | null;
  progeny_graded_winners: number | null;
  progeny_g1_winners: number | null;
  progeny_earnings_cents: number | null;
  progeny_note: string;
  genetics_note: string;
  video_urls: string[];
  brochure_url: string;
  farm_facebook: string;
  farm_instagram: string;
  farm_x: string;
  farm_youtube: string;
  publish: boolean;
  message: string;
}

/** One file row, already checked, in the shape the import function stores. `row` is the file row (header is row 1). */
export function normalizeImportRecord(input: unknown, row: number, defaults: { source: string; sourceUrl: string }): ImportReady {
  const record = canonicalize(input);
  const text = (key: string) => cell(record, key);
  const breed = breedCode(text("breed"));
  const methods = methodList(text("methods"));
  if (LIVE_COVER_ONLY.has(breed) && (methods.length !== 1 || methods[0] !== "live_cover"))
    throw bad("Thoroughbreds can only be registered from live cover. Remove cooled and frozen semen.");
  const pedigree: Record<string, string> = {};
  const pedSource = record.pedigree && typeof record.pedigree === "object" && !Array.isArray(record.pedigree) ? (record.pedigree as Record<string, unknown>) : {};
  const columns: Record<string, string> = { s: "sire", d: "dam", ds: "damSire" };
  for (const path of pedigreePaths(4)) {
    const fromColumn = text(columns[path] ?? path);
    const fromObject = typeof pedSource[path] === "string" ? pedSource[path].trim() : "";
    if (fromColumn || fromObject) pedigree[path] = fromColumn || fromObject;
  }
  // pedigree_json is the full chart. It wins over a column, including the old dam_sire_sire cell.
  const rawPedigree = record.pedigreeJson;
  if (rawPedigree !== undefined && rawPedigree !== null && rawPedigree !== "") {
    let parsed: unknown = rawPedigree;
    if (typeof rawPedigree === "string") {
      if (rawPedigree.trim()) {
        try {
          parsed = JSON.parse(rawPedigree);
        } catch {
          throw bad("Check the pedigree.");
        }
      } else parsed = null;
    }
    if (parsed) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) throw bad("Check the pedigree.");
      const allowed = new Set(pedigreePaths(4));
      for (const [path, name] of Object.entries(parsed as Record<string, unknown>)) {
        if (!allowed.has(path) || typeof name !== "string" || !name.trim()) continue;
        pedigree[path] = name.trim();
      }
    }
  }
  const recordAsOf = text("recordAsOf");
  if (recordAsOf && !/^\d{4}-\d{2}-\d{2}$/.test(recordAsOf)) throw bad("Check the record date. Use a date like 2026-12-11.");
  const highlights = text("highlights")
    ? text("highlights").split(/[|;\n]+/).map((h) => h.trim()).filter(Boolean)
    : Array.isArray(record.highlights)
      ? (record.highlights as unknown[]).filter((h): h is string => typeof h === "string")
      : [];
  const race: Record<string, unknown> = {};
  for (const key of ["starts", "wins", "places", "shows", "earnings"] as const) {
    const raw = text(key);
    if (raw) {
      if (!/^\d{1,12}$/.test(raw)) throw bad(`Check ${key}.`);
      race[key] = Number(raw);
    }
  }
  const publishCell = text("publish");
  let publish = flag(publishCell, !!(pedigree.s && pedigree.d), "publish");
  let message = "";
  if (publish && (!pedigree.s || !pedigree.d)) {
    publish = false;
    message = "Saved as a draft because his sire and dam are missing.";
  }
  const registration = text("registration");
  const foaledRaw = text("foaled");
  if (!registration && !foaledRaw) throw bad("Add the year he was foaled or a registration number so the same horse isn't listed twice.");
  const seasonRaw = text("seasonYear");
  const feeCurrency = choiceOr(text("feeCurrency"), CURRENCIES, "USD", "the fee currency");
  if (race.earnings !== undefined) race.currency = feeCurrency;
  const body = {
    name: text("name"),
    breed,
    discipline: text("discipline"),
    registry: text("registry"),
    registration,
    foaled: foaledRaw ? Number(foaledRaw) : null,
    country: text("country"),
    color: text("color"),
    heightIn: text("heightIn") ? Number(text("heightIn")) : null,
    farm: text("farm"),
    location: text("location"),
    region: regionCode(text("region")),
    seasonYear: seasonRaw ? Number(seasonRaw) : new Date().getUTCFullYear(),
    fee: wholeDollars(text("fee"), "the fee"),
    feeCurrency,
    feeTerms: choiceOr(text("feeTerms"), FEE_TERMS, "live_foal", "the fee terms"),
    feeNote: text("feeNote"),
    bookingFee: wholeDollars(text("bookingFee"), "the booking fee"),
    availability: choiceOr(text("availability"), AVAILABILITY, "open", "whether he's taking bookings"),
    methods,
    shippingNote: text("shippingNote"),
    firstSeason: text("firstSeason") ? Number(text("firstSeason")) : null,
    programs: text("programs"),
    pedigree,
    raceRecord: race,
    highlights,
    description: text("description"),
    inquiriesOpen: flag(text("inquiriesOpen"), true, "inquiries_open"),
  };
  const fields = stallionInput(body, { attest: "none" });
  const contact = farmContactInput({ farmPhone: text("farmPhone"), farmEmail: text("farmEmail"), farmWebsite: text("farmWebsite") });
  const source = sourceInput({ source: text("source") || defaults.source, sourceUrl: text("sourceUrl") || defaults.sourceUrl });
  const photo = externalPhotoInput({
    photoUrl: text("photoUrl"),
    photoCredit: text("photoCredit"),
    photoLicenseUrl: text("photoLicenseUrl"),
    photoPageUrl: text("photoPageUrl"),
    photoSource: text("photoSource"),
  });
  return {
    row,
    name: fields.name,
    breed: fields.breed,
    discipline: fields.discipline,
    registry: fields.registry,
    registration: fields.registration,
    foaled_year: fields.foaled_year,
    country: fields.country,
    color: fields.color,
    height_in: fields.height_in,
    farm_name: fields.farm,
    farm_phone: contact.phone,
    farm_email: contact.email,
    farm_website: contact.website,
    location: fields.location,
    region: fields.region,
    season_year: fields.season_year,
    fee_cents: fields.fee_cents,
    fee_currency: fields.fee_currency,
    fee_terms: fields.fee_terms,
    fee_note: fields.fee_note,
    booking_fee_cents: fields.booking_fee_cents,
    availability: fields.availability,
    methods: fields.methods,
    shipping_note: fields.shipping_note,
    first_season: fields.first_season,
    programs: fields.programs,
    pedigree: fields.pedigree,
    race_record: fields.race_record,
    highlights: fields.highlights,
    genetics: fields.genetics,
    fertility_rate: fields.fertility_rate,
    fertility_note: fields.fertility_note,
    description: fields.description,
    inquiries_open: fields.inquiries_open,
    source: source.source,
    source_url: source.source_url,
    photo_url: photo?.photo_url ?? "",
    photo_credit: photo?.photo_credit ?? "",
    photo_license_url: photo?.photo_license_url ?? "",
    photo_page_url: photo?.photo_page_url ?? "",
    photo_source: photo?.photo_source ?? "",
    speed_figure: text("speedFigure").slice(0, 80),
    race_record_source_url: httpsLink(text("raceRecordSourceUrl"), "the race record source"),
    pedigree_source_url: httpsLink(text("pedigreeSourceUrl"), "the pedigree source"),
    record_as_of: recordAsOf || null,
    progeny_stakes_winners: countOrNull(text("progenyStakesWinners"), "progeny stakes winners"),
    progeny_graded_winners: countOrNull(text("progenyGradedWinners"), "progeny graded stakes winners"),
    progeny_g1_winners: countOrNull(text("progenyG1Winners"), "progeny Grade 1 winners"),
    progeny_earnings_cents: text("progenyEarnings") ? wholeDollars(text("progenyEarnings"), "progeny earnings")! * 100 : null,
    progeny_note: text("progenyNote").slice(0, 300),
    genetics_note: text("geneticsNote").slice(0, 300),
    video_urls: linkList(text("videoUrls"), "video links"),
    brochure_url: httpsLink(text("brochureUrl"), "the brochure link"),
    farm_facebook: httpsLink(text("farmFacebook"), "the farm's Facebook link"),
    farm_instagram: httpsLink(text("farmInstagram"), "the farm's Instagram link"),
    farm_x: httpsLink(text("farmX"), "the farm's X link"),
    farm_youtube: httpsLink(text("farmYoutube"), "the farm's YouTube link"),
    publish,
    message,
  };
}

export interface ImportFile {
  format: "csv" | "json";
  rows: ImportReady[];
  errors: { row: number; message: string }[];
}

/** Splits a request body into rows worth saving and rows to report. Does not write anything. */
export function readImportFile(body: any): ImportFile {
  if (!body || typeof body !== "object") throw bad("Send a CSV file or a list of stallions.");
  if (body.attestPublic !== true) throw bad("Confirm that these details come from the farms' public information.");
  const parsedSource = sourceInput({ source: body.source, sourceUrl: body.sourceUrl });
  const defaults = { source: parsedSource.source, sourceUrl: parsedSource.source_url };
  let format: "csv" | "json";
  let records: unknown[];
  let rowNumber: (index: number) => number;
  if (typeof body.csv === "string") {
    format = "csv";
    const parsed = parseCsv(body.csv);
    records = parsed;
    rowNumber = (index) => index + 2;
  } else if (Array.isArray(body.rows)) {
    format = "json";
    records = body.rows;
    rowNumber = (index) => index + 1;
  } else throw bad("Send a CSV file or a list of stallions.");
  if (!records.length) throw bad("The file has no stallions in it.");
  if (records.length > MAX_IMPORT_ROWS) throw bad(`Import up to ${MAX_IMPORT_ROWS.toLocaleString("en-US")} stallions at a time. Split the file and run it again.`);
  const rows: ImportReady[] = [];
  const errors: { row: number; message: string }[] = [];
  records.forEach((record, index) => {
    const row = rowNumber(index);
    try {
      rows.push(normalizeImportRecord(format === "csv" ? record : record, row, defaults));
    } catch (e) {
      errors.push({ row, message: e instanceof StallionInputError ? e.message : "Check this row." });
    }
  });
  return { format, rows, errors };
}

const PHOTO_WRITE = new Set(["created", "created_assigned", "updated", "updated_assigned"]);

/** Photos to store after a batch. Blank links are omitted so a re-import does not clear one. Claimed rows are omitted. */
export function photosFromImport(rows: ImportReady[], results: { row: number; status: string; stallionId?: string }[]) {
  const byRow = new Map(results.map((result) => [result.row, result]));
  return rows.flatMap((row) => {
    const found = byRow.get(row.row);
    if (!row.photo_url || !found?.stallionId || !PHOTO_WRITE.has(found.status)) return [];
    return [{
      row: row.row,
      stallionId: found.stallionId,
      url: row.photo_url,
      credit: row.photo_credit,
      licenseUrl: row.photo_license_url,
      pageUrl: row.photo_page_url,
      source: row.photo_source,
      allow: true,
    }];
  });
}
