/**
 * Background verified-photo enrichment for Top 20 and graded/stakes Claim Game picks.
 * Looks up America's Best Racing and Wikimedia Commons off the /picks request.
 * Rate-limited. A missing horse_verified_photos table is a no-op.
 */
import { horseKey } from "./formFavIndex";
import {
  abrProfileMatches,
  abrSlug,
  attachStoredHorsePhotos,
  canonicalHorseName,
  parseAbrHorseProfile,
  persistVerifiedHorsePhoto,
  storedPhotoAccepted,
  verifiedPhotoRejected,
  type ClaimPickPhoto,
  type PhotoLookupHorse,
} from "./horseVerifiedPhoto";
import { lookupCommonsHorsePhoto, setHorsePhotoFetch } from "./publicHorsePhoto";

export type EnrichablePickHorse = PhotoLookupHorse & {
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
  highestStakesGrade?: string | null;
  ownBlackType?: boolean | null;
  rank?: number | null;
};

const LOOKUP_MS = 8_000;
const GAP_MS = 800;
const HORSE_CAP = 8;
const PASS_MS = 10 * 60_000;

let fetchOverride: typeof fetch | null = null;
let running = false;
let lastPass = 0;
const attempted = new Set<string>();

export function setClaimPickPhotoFetch(next: typeof fetch | null) {
  fetchOverride = next;
  setHorsePhotoFetch(next);
}

export function resetClaimPickPhotoEnrichment() {
  attempted.clear();
  lastPass = 0;
  running = false;
}

function lookupOn() {
  if (process.env.HORSE_PHOTO_LOOKUP?.trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test" && !fetchOverride) return false;
  return true;
}

function gradedOrStakes(horse: EnrichablePickHorse) {
  if (horse.ownStakesWinner === true || horse.ownStakesPlaced === true || horse.ownBlackType === true) return true;
  const grade = String(horse.highestStakesGrade ?? "");
  return grade === "G1" || grade === "G2" || grade === "G3" || grade === "Listed" || grade === "Black-Type";
}

export function horsesNeedingVerifiedPhotos(horses: EnrichablePickHorse[], topLimit = 20) {
  const ranked = horses.slice().sort((left, right) => (left.rank ?? 999) - (right.rank ?? 999));
  const top = new Set(ranked.slice(0, topLimit).map((horse) => canonicalHorseName(horse.horseName)));
  const wanted: EnrichablePickHorse[] = [];
  const seen = new Set<string>();
  for (const horse of ranked) {
    const key = canonicalHorseName(horse.horseName);
    if (!key || seen.has(key) || attempted.has(key)) continue;
    if (storedPhotoAccepted(horse.verifiedPhoto ?? null)) continue;
    if (!top.has(key) && !gradedOrStakes(horse)) continue;
    seen.add(key);
    wanted.push(horse);
  }
  return wanted.slice(0, HORSE_CAP);
}

async function fetchText(url: string) {
  const fetchFn = fetchOverride ?? fetch;
  const response = await fetchFn(url, {
    headers: { "User-Agent": "StayblzHorsePhoto/1.0 (https://stayblz-app.com; verified horse photos)" },
    signal: AbortSignal.timeout(LOOKUP_MS),
  });
  if (!response.ok) return null;
  return response.text();
}

async function lookupAbrPhoto(horse: EnrichablePickHorse): Promise<ClaimPickPhoto | null> {
  if (!horse.sire || !horse.dam) return null;
  const slug = abrSlug(horse.horseName);
  if (slug.length < 2) return null;
  const sourceUrl = `https://www.americasbestracing.net/horses/${slug}`;
  try {
    const html = await fetchText(sourceUrl);
    if (!html) return null;
    const profile = parseAbrHorseProfile(html, sourceUrl);
    if (!profile || !abrProfileMatches(profile, horse)) return null;
    if (verifiedPhotoRejected(profile.imageUrl, profile.credit, sourceUrl)) return null;
    return {
      url: profile.imageUrl,
      credit: profile.credit,
      sourceUrl,
      sourceType: "abr",
      verifiedMatch: true,
    };
  } catch {
    return null;
  }
}

async function lookupCommonsPhoto(horse: EnrichablePickHorse): Promise<ClaimPickPhoto | null> {
  const photo = await lookupCommonsHorsePhoto({
    name: horse.horseName,
    code: horse.formfavCode ?? "gallops",
    foalYear: null,
    sex: null,
  });
  if (!photo) return null;
  if (verifiedPhotoRejected(photo.url, photo.credit, photo.sourceUrl)) return null;
  return {
    url: photo.url,
    credit: photo.credit,
    sourceUrl: photo.sourceUrl,
    sourceType: "wikimedia",
    verifiedMatch: true,
  };
}

async function enrichOne(horse: EnrichablePickHorse) {
  const key = canonicalHorseName(horse.horseName);
  attempted.add(key);
  const abr = await lookupAbrPhoto(horse);
  const photo = abr ?? (await lookupCommonsPhoto(horse));
  if (!photo) return null;
  const code = horse.formfavCode === "harness" ? "harness" : "gallops";
  const saved = await persistVerifiedHorsePhoto({
    horseName: horse.horseName,
    sire: horse.sire,
    dam: horse.dam,
    formfavKey: horse.formfavKey ?? horseKey(horse.horseName.trim(), code).slice(0, 120),
    imageUrl: photo.url,
    credit: photo.credit,
    sourceUrl: photo.sourceUrl,
    sourceType: photo.sourceType === "wikimedia" ? "wikimedia" : "abr",
    verifiedBy: photo.sourceType === "wikimedia" ? "wikimedia-commons" : "americas-best-racing",
  });
  if (!saved) return null;
  horse.verifiedPhoto = photo;
  return photo;
}

/** Rate-limited background pass. Safe to call after a board build or picks read. */
export async function enrichClaimPickPhotos(horses: EnrichablePickHorse[]) {
  if (!lookupOn() || running || !horses.length) return 0;
  if (Date.now() - lastPass < 15_000 && process.env.NODE_ENV !== "test") return 0;
  running = true;
  lastPass = Date.now();
  let stored = 0;
  try {
    await attachStoredHorsePhotos(horses);
    const missing = horsesNeedingVerifiedPhotos(horses);
    for (const horse of missing) {
      const photo = await enrichOne(horse);
      if (photo) stored += 1;
      await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    }
  } catch {
    stored = 0;
  } finally {
    running = false;
  }
  return stored;
}

export function startClaimPickPhotoEnrichment(loadHorses: () => EnrichablePickHorse[]) {
  if (process.env.NODE_ENV === "test") return false;
  if ((process.env.CLAIM_PICK_PHOTO_ENRICH ?? "on").trim().toLowerCase() === "off") return false;
  const run = () => {
    void enrichClaimPickPhotos(loadHorses()).catch(() => undefined);
  };
  setTimeout(run, 20_000).unref?.();
  setInterval(run, PASS_MS).unref?.();
  return true;
}

export function queueClaimPickPhotoEnrichment(horses: EnrichablePickHorse[]) {
  if (!horses.length) return;
  void enrichClaimPickPhotos(horses).catch(() => undefined);
}
