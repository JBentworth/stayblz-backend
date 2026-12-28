/**
 * Stayblz racing is United States only.
 * Country codes decide first. Blank or missing codes stay US unless the track is a known
 * Canadian or foreign oval: production stores some US tracks (and two Canadian ones) with
 * a blank racing_tracks.country.
 */

const US_COUNTRY = new Set(["us", "usa"]);
const CA_COUNTRY = new Set(["ca", "can", "canada"]);

/** US state and DC codes. Horse profiles sometimes store these instead of "us". */
export const US_STATE_CODES = new Set(
  "al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy".split(" "),
);

/** Canadian province codes that FormFav sometimes writes on horse profiles. */
const CA_PROVINCE_CODES = new Set("ab bc mb nb nl ns nt nu on pe qc sk yt".split(" "));

const CANADIAN_TRACK_CODES = new Set([
  "WO", "FE", "HST", "ASD", "AJX", "WOH", "MOH", "CMD", "CTM", "GPR", "RED", "TRR", "NP", "LBG",
]);

const CANADIAN_TRACK_SLUGS = new Set([
  "woodbine",
  "woodbine-mohawk",
  "woodbine-mohawk-park",
  "mohawk",
  "fort-erie",
  "hastings",
  "hastings-park",
  "hastings-racecourse",
  "century-mile",
  "century-downs",
  "assiniboia-downs",
  "assiniboia",
  "ajax-downs",
  "flamboro-downs",
  "flamboro",
  "western-fair",
  "western-fair-raceway",
  "red-shores",
  "truro-raceway",
  "truro",
  "georgian-downs",
  "grand-river-raceway",
  "rideau-carleton",
  "rideau-carleton-raceway",
  "fraser-downs",
  "northlands-park",
  "northlands",
  "marquis-downs",
  "hippodrome-3r",
  "trois-rivieres",
]);

const CANADIAN_TRACK_NAMES = [
  "woodbine",
  "mohawk",
  "fort erie",
  "hastings",
  "century mile",
  "century downs",
  "assiniboia",
  "ajax downs",
  "flamboro",
  "western fair",
  "red shores",
  "truro",
  "georgian downs",
  "grand river",
  "rideau carleton",
  "fraser downs",
  "northlands",
  "marquis downs",
  "hippodrome",
  "charlottetown",
];

const FOREIGN_NAME = /^(hong kong|australia|japan|france|great britain|united kingdom|england|ireland|new zealand|germany|south africa|dubai|united arab emirates|saudi arabia|argentina|chile|brazil|korea|south korea|singapore|macau|mexico)\b/i;
const FOREIGN_SLUG = /^(hong-kong|australia|japan|france|great-britain|united-kingdom|england|ireland|new-zealand|germany|south-africa|dubai|saudi|argentina|chile|brazil|korea|singapore|macau|mexico)(?:-|$)/;

function fold(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function slugOf(value: string) {
  return fold(value).replace(/ /g, "-");
}

export function normalizeCountry(country: unknown): string {
  if (typeof country !== "string") return "";
  return country.trim().toLowerCase();
}

/** FormFav / meetings country: us, usa, or a US state code. Canada and every other country are false. */
export function isUsCountry(country: unknown): boolean {
  const code = normalizeCountry(country);
  if (!code) return false;
  if (US_COUNTRY.has(code)) return true;
  if (CA_COUNTRY.has(code) || CA_PROVINCE_CODES.has(code)) return false;
  return US_STATE_CODES.has(code) && code !== "ca";
}

export function isCanadianCountry(country: unknown): boolean {
  const code = normalizeCountry(country);
  return CA_COUNTRY.has(code) || CA_PROVINCE_CODES.has(code);
}

export function isCanadianTrack(input: { code?: string | null; name?: string | null; slug?: string | null }): boolean {
  const code = String(input.code ?? "").trim().toUpperCase();
  if (code && CANADIAN_TRACK_CODES.has(code)) return true;
  const slug = slugOf(String(input.slug ?? input.name ?? ""));
  if (slug && CANADIAN_TRACK_SLUGS.has(slug)) return true;
  const name = fold(String(input.name ?? input.slug ?? ""));
  if (!name) return false;
  return CANADIAN_TRACK_NAMES.some((token) => name === token || name.startsWith(token + " ") || name.includes(" " + token));
}

export function isForeignTrack(input: { code?: string | null; name?: string | null; slug?: string | null }): boolean {
  const slug = slugOf(String(input.slug ?? ""));
  const name = String(input.name ?? "").trim();
  if (slug && FOREIGN_SLUG.test(slug)) return true;
  if (name && FOREIGN_NAME.test(name)) return true;
  return false;
}

/**
 * Keep a racing track when:
 * - country is US / USA, or
 * - country is blank and the track is not Canadian or foreign.
 * Drop CA, GB, FR, IE, HK, AU, and every other non-US country, including Canadian tracks
 * stored with a blank country (Woodbine, Fort Erie).
 */
export function isUsTrack(input: {
  country?: string | null;
  code?: string | null;
  name?: string | null;
  slug?: string | null;
}): boolean {
  if (isCanadianTrack(input) || isForeignTrack(input)) return false;
  const country = normalizeCountry(input.country);
  if (!country) return true;
  if (isCanadianCountry(country)) return false;
  if (US_COUNTRY.has(country) || country === "us") return true;
  if (country.length === 2 && US_STATE_CODES.has(country) && country !== "ca") return true;
  return false;
}

/** FormFav meeting / card country. Blank country uses the track slug or name. */
export function isUsFormFavMeeting(input: {
  country?: string | null;
  slug?: string | null;
  track?: string | null;
  name?: string | null;
}): boolean {
  const country = normalizeCountry(input.country);
  if (country === "usa") return isUsTrack({ ...input, country: "us", name: input.track ?? input.name });
  if (country === "can") return false;
  if (country) return isUsCountry(country) && !isCanadianTrack({ slug: input.slug, name: input.track ?? input.name });
  return isUsTrack({ country: "", slug: input.slug, name: input.track ?? input.name });
}

/** Horse-profile country. Blank stays; US states stay; Canada (`ca`) and foreign codes go. */
export function isUsHorseProfileCountry(country: unknown): boolean {
  const code = normalizeCountry(country);
  if (!code) return true;
  if (code === "ca" || code === "can") return false;
  return isUsCountry(code);
}

export function usOnlyCountries(): ["us"] {
  return ["us"];
}
