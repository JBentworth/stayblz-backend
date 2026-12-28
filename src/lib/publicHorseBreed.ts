/**
 * Breed for a public gallops horse. FormFav lists Thoroughbreds and Quarter
 * Horses together under "gallops", so the code alone does not say the breed.
 * A Quarter Horse is named only from evidence already on file: an explicit
 * breed, a race class or name that says Quarter Horse, a sire or dam sire that
 * is a published Quarter Horse stallion, or a sprint at a Quarter Horse
 * distance (402 m / 440 y or shorter). A 1,000 y race can be a mixed
 * Thoroughbred race, so yard distances above 440 y do not decide the breed.
 * With no evidence the gallops default stays Thoroughbred.
 */

export type PublicBreed = "Thoroughbred" | "Quarter Horse" | "Standardbred";

export type BreedEvidence = {
  code?: string | null;
  /** Breed stored on a racing or owner record. */
  storedBreed?: string | null;
  /** Breed carried by the /h/ff_ link token. */
  tokenBreed?: string | null;
  raceTexts?: Array<string | null | undefined>;
  distances?: Array<string | null | undefined>;
  sireStallionBreed?: string | null;
  damSireStallionBreed?: string | null;
};

const QH_MAX_METERS = 402;
const QH_MAX_YARDS = 440;
const QUARTER_TEXT = /\b(?:qtr\.?\s*horses?|quarter[\s-]?horses?|qh|aqha)\b/i;
const THOROUGHBRED_TEXT = /\bthoroughbreds?\b/i;

export function namedBreed(value: unknown): PublicBreed | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!raw) return null;
  if (raw === "tb" || THOROUGHBRED_TEXT.test(raw)) return "Thoroughbred";
  if (raw === "qh" || raw === "quarter horse" || QUARTER_TEXT.test(raw)) return "Quarter Horse";
  if (raw === "harness" || raw === "standardbred") return "Standardbred";
  return null;
}

export function mentionsQuarterHorse(value: string | null | undefined): boolean {
  return !!value && QUARTER_TEXT.test(value);
}

/** True for a sprint at 402 m / 440 yards or shorter. Furlongs, miles, and longer yard races are false. */
export function quarterHorseSprint(distance: string | null | undefined): boolean {
  if (!distance) return false;
  const raw = distance.trim().toLowerCase().replace(/,/g, "");
  const yards = raw.match(/^(\d+(?:\.\d+)?)\s*(?:y|yd|yds|yards?)$/);
  if (yards) {
    const n = Number(yards[1]);
    return n > 0 && n <= QH_MAX_YARDS;
  }
  const meters = raw.match(/^(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)$/);
  if (meters) {
    const n = Number(meters[1]);
    // "1m" or "2m" is a mile in some feeds, not meters.
    return n >= 50 && n <= QH_MAX_METERS;
  }
  return false;
}

function furlongOrMile(distance: string | null | undefined): boolean {
  if (!distance) return false;
  const raw = distance.trim().toLowerCase();
  return /\d\s*(?:\.\d+)?\s*(?:½)?\s*f(?:urlongs?)?$/.test(raw) || /\d\s*(?:\d+\/\d+)?\s*miles?$/.test(raw) || (/^\d(?:\.\d+)?m$/.test(raw) && Number(raw.slice(0, -1)) < 10);
}

export function inferPublicBreed(evidence: BreedEvidence): PublicBreed | null {
  const code = (evidence.code ?? "").trim().toLowerCase();
  if (code === "harness") return "Standardbred";
  const stored = namedBreed(evidence.storedBreed);
  const token = namedBreed(evidence.tokenBreed);
  if (stored === "Standardbred" || token === "Standardbred") return "Standardbred";
  if (stored === "Quarter Horse" || token === "Quarter Horse") return "Quarter Horse";
  const texts = evidence.raceTexts ?? [];
  if (texts.some((text) => mentionsQuarterHorse(text))) return "Quarter Horse";
  if (namedBreed(evidence.sireStallionBreed) === "Quarter Horse" || namedBreed(evidence.damSireStallionBreed) === "Quarter Horse") {
    return "Quarter Horse";
  }
  if (stored === "Thoroughbred" || token === "Thoroughbred") return "Thoroughbred";
  const distances = evidence.distances ?? [];
  const thoroughbredRace = distances.some((distance) => furlongOrMile(distance)) || texts.some((text) => !!text && THOROUGHBRED_TEXT.test(text));
  if (!thoroughbredRace && distances.some((distance) => quarterHorseSprint(distance))) return "Quarter Horse";
  if (code === "gallops") return "Thoroughbred";
  return null;
}
