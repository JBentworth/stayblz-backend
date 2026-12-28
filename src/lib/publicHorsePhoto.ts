/**
 * Public horse photo for a race-data profile.
 * Stayblz stored photos first. A Wikimedia Commons file is used only after a strict identity check.
 * No generic horse photo, namesake, or agency/stock image is returned.
 */
import { supabase } from "./supabase";
import { dropFreshPrefix } from "./freshCache";
import { horseKey } from "./formFavIndex";
import { schemaMissing } from "./schemaGap";
import { siteOrigin } from "./site";
import { loadVerifiedPhotoForHorse, photoSourceBlocked } from "./horseVerifiedPhoto";

export type PublicHorsePhoto = {
  url: string;
  credit: string | null;
  sourceUrl: string | null;
  verifiedMatch: true;
};

export type PhotoHorse = {
  name: string;
  code?: string | null;
  breed?: string | null;
  sex?: string | null;
  foalYear?: number | null;
  sire?: string | null;
  dam?: string | null;
};

const CACHE_MS = 6 * 60 * 60_000;
const LOOKUP_MS = 8_000;
const cache = new Map<string, { at: number; photo: PublicHorsePhoto | null }>();
let fetchOverride: typeof fetch | null = null;

export function setHorsePhotoFetch(next: typeof fetch | null) {
  fetchOverride = next;
}

export function resetHorsePhotoCache() {
  cache.clear();
}

function fold(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  return /^https:\/\//i.test(url) && url.length <= 1000 ? url : null;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return schemaMissing(error) ? null : null;
    return data;
  } catch {
    return null;
  }
}

function namesMatch(stored: string, wanted: string) {
  return fold(stored) === fold(wanted) && fold(wanted).length >= 2;
}

/**
 * A member's photo counts only when their horse is linked to this race record (formfav_key).
 * Anyone can give a horse a famous name, so a matching name alone is not proof.
 */
export function ownerPhotoLinked(horse: PhotoHorse, formfavKey: unknown): boolean {
  const code = horse.code;
  if (code !== "gallops" && code !== "harness") return false;
  return typeof formfavKey === "string" && formfavKey === horseKey(horse.name.trim(), code).slice(0, 120);
}

async function storedPhoto(horse: PhotoHorse): Promise<PublicHorsePhoto | null> {
  const name = horse.name.trim();
  const verified = await loadVerifiedPhotoForHorse({
    horseName: name,
    sire: horse.sire,
    dam: horse.dam,
    formfavCode: horse.code === "harness" || horse.code === "gallops" ? horse.code : null,
  }).catch(() => null);
  if (verified) {
    return {
      url: verified.url,
      credit: verified.credit,
      sourceUrl: verified.sourceUrl,
      verifiedMatch: true,
    };
  }
  const code = horse.code;
  const owned = code !== "gallops" && code !== "harness"
    ? []
    : await quiet<Record<string, unknown>[]>(() =>
        supabase
          .from("owner_horses")
          .select("id,name,visibility,cover_image_id,formfav_key,owner_id")
          .eq("formfav_key", horseKey(name, code).slice(0, 120))
          .order("id")
          .limit(8),
      );
  for (const row of owned ?? []) {
    if (!ownerPhotoLinked(horse, row.formfav_key) || !row.cover_image_id) continue;
    const visibility = String(row.visibility ?? "inherit");
    if (visibility === "private" || visibility === "followers") continue;
    if (visibility !== "members") {
      const profile = await quiet<{ inventory_visibility?: string }>(() =>
        supabase.from("community_profiles").select("inventory_visibility").eq("user_id", row.owner_id).maybeSingle(),
      );
      if ((profile?.inventory_visibility ?? "members") !== "members") continue;
    }
    const image = await quiet<{ kind?: string }>(() =>
      supabase.from("owner_horse_images").select("kind").eq("id", row.cover_image_id).maybeSingle(),
    );
    if (!image || image.kind === "video") continue;
    return {
      url: `${siteOrigin()}/api/public/horses/${row.id}/photo`,
      credit: "Stayblz",
      sourceUrl: `${siteOrigin()}/api/public/horses/${row.id}/photo`,
      verifiedMatch: true,
    };
  }

  const stallions = await quiet<Record<string, unknown>[]>(() =>
    supabase.from("stallions").select("id,name,status,photo_url,photo_credit,photo_page_url,photo_source,breed,foaled_year").ilike("name", name).limit(5),
  );
  for (const row of stallions ?? []) {
    if (row.status !== "published" || !namesMatch(String(row.name ?? ""), name)) continue;
    const url = httpsUrl(row.photo_url);
    if (!url) continue;
    if (horse.foalYear && row.foaled_year && Number(row.foaled_year) !== horse.foalYear) continue;
    return {
      url,
      credit: typeof row.photo_credit === "string" && row.photo_credit.trim() ? row.photo_credit.trim() : "Stayblz stallion listing",
      sourceUrl: httpsUrl(row.photo_page_url) ?? url,
      verifiedMatch: true,
    };
  }

  const hips = await quiet<Record<string, unknown>[]>(() =>
    supabase.from("auction_hips").select("id,horse_name,breed,sex,foaling_year,sire,dam").ilike("horse_name", name).limit(8),
  );
  for (const hip of hips ?? []) {
    if (!namesMatch(String(hip.horse_name ?? ""), name)) continue;
    if (horse.foalYear && hip.foaling_year && Number(hip.foaling_year) !== horse.foalYear) continue;
    if (horse.sex && hip.sex && fold(String(hip.sex)) && fold(horse.sex) && !fold(String(hip.sex)).includes(fold(horse.sex)) && !fold(horse.sex).includes(fold(String(hip.sex)))) continue;
    const media = await quiet<Record<string, unknown>[]>(() =>
      supabase.from("auction_media_links").select("url,credit,public_ok,type").eq("hip_id", hip.id).eq("type", "photo").limit(4),
    );
    const photo = (media ?? []).find((item) => item.public_ok === true && httpsUrl(item.url));
    if (!photo) continue;
    return {
      url: httpsUrl(photo.url)!,
      credit: typeof photo.credit === "string" && photo.credit.trim() ? photo.credit.trim() : "Auction catalog",
      sourceUrl: httpsUrl(photo.url),
      verifiedMatch: true,
    };
  }
  return null;
}

const RACING = /\b(thoroughbred|quarter horse|racehorse|race horse|stallion|mare|filly|colt|gelding|racetrack|race track|stakes|jockey|paddock)\b/i;
const GENERIC = /^(horse|horses|thoroughbred|racehorse|race horse|equine)s?$/i;

function breedConflict(text: string, horse: PhotoHorse) {
  const hay = fold(text);
  const breed = fold(horse.breed ?? (horse.code === "harness" ? "standardbred" : horse.code === "gallops" ? "thoroughbred" : ""));
  if (!breed) return false;
  if (breed.includes("thoroughbred") && /\b(quarter horse|standardbred|harness)\b/.test(hay) && !/\bthoroughbred\b/.test(hay)) return true;
  if (breed.includes("quarter") && /\b(thoroughbred|standardbred)\b/.test(hay) && !/\bquarter horse\b/.test(hay)) return true;
  if ((breed.includes("standardbred") || breed.includes("harness")) && /\b(thoroughbred|quarter horse)\b/.test(hay) && !/\b(standardbred|harness)\b/.test(hay)) return true;
  return false;
}

function yearConflict(text: string, foalYear: number | null | undefined) {
  if (!foalYear) return false;
  const years = [...text.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((match) => Number(match[1]));
  if (!years.length) return false;
  return years.every((year) => Math.abs(year - foalYear) > 1 && (year < foalYear || year > foalYear + 12));
}

function sexConflict(text: string, sex: string | null | undefined) {
  if (!sex) return false;
  const wanted = fold(sex);
  const hay = fold(text);
  const female = /\b(filly|mare)\b/.test(hay);
  const male = /\b(colt|gelding|stallion|ridgling)\b/.test(hay);
  if ((wanted === "filly" || wanted === "mare") && male && !female) return true;
  if ((wanted === "colt" || wanted === "gelding" || wanted === "horse" || wanted === "stallion") && female && !male) return true;
  return false;
}

export function commonsPhotoAccepted(input: {
  title: string;
  description: string;
  horse: PhotoHorse;
  mime?: string | null;
}): boolean {
  const title = input.title.replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "");
  const blob = `${title} ${input.description}`;
  if (GENERIC.test(fold(title))) return false;
  if (photoSourceBlocked(blob)) return false;
  if (input.mime && !/^image\/(jpeg|png|webp|gif)$/i.test(input.mime)) return false;
  const exact = new RegExp(`(?:^|[^a-z0-9])${fold(input.horse.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-z0-9]|$)`);
  if (!exact.test(fold(blob))) return false;
  if (!RACING.test(blob)) return false;
  if (breedConflict(blob, input.horse) || yearConflict(blob, input.horse.foalYear) || sexConflict(blob, input.horse.sex)) return false;
  return true;
}

export async function lookupCommonsHorsePhoto(horse: PhotoHorse): Promise<PublicHorsePhoto | null> {
  return commonsPhoto(horse);
}

async function commonsPhoto(horse: PhotoHorse): Promise<PublicHorsePhoto | null> {
  if (process.env.NODE_ENV === "test" && !fetchOverride) return null;
  if (process.env.HORSE_PHOTO_LOOKUP?.trim().toLowerCase() === "off") return null;
  const key = `${horse.code ?? ""}|${fold(horse.name)}|${horse.foalYear ?? ""}|${horse.sex ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.photo;
  const query = `${horse.name} ${horse.code === "harness" ? "standardbred" : "racehorse"}`;
  const url =
    "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
    "&generator=search&gsrnamespace=6&gsrlimit=8" +
    `&gsrsearch=${encodeURIComponent(query)}` +
    "&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=960";
  let photo: PublicHorsePhoto | null = null;
  try {
    const fetchFn = fetchOverride ?? fetch;
    const response = await fetchFn(url, {
      headers: { "User-Agent": "StayblzHorsePhoto/1.0 (https://stayblz-app.com; public horse profiles)" },
      signal: AbortSignal.timeout(LOOKUP_MS),
    });
    if (response.ok) {
      const body = (await response.json()) as { query?: { pages?: Record<string, any> } };
      for (const page of Object.values(body.query?.pages ?? {})) {
        const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
        const title = String(page.title ?? "");
        const description = String(info?.extmetadata?.ImageDescription?.value ?? info?.extmetadata?.ObjectName?.value ?? "").replace(/<[^>]+>/g, " ");
        const license = String(info?.extmetadata?.LicenseShortName?.value ?? "");
        if (!commonsPhotoAccepted({ title, description: `${description} ${license}`, horse, mime: info?.mime })) continue;
        if (license && !/cc|public domain|pd-|cc0/i.test(license)) continue;
        const fileUrl = httpsUrl(info?.thumburl) ?? httpsUrl(info?.url);
        if (!fileUrl) continue;
        photo = {
          url: fileUrl,
          credit: String(info?.extmetadata?.Artist?.value ?? "Wikimedia Commons").replace(/<[^>]+>/g, " ").trim().slice(0, 160) || "Wikimedia Commons",
          sourceUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
          verifiedMatch: true,
        };
        break;
      }
    }
  } catch {
    photo = null;
  }
  cache.set(key, { at: Date.now(), photo });
  return photo;
}

const photoLookups = new Set<string>();

function photoKey(horse: PhotoHorse) {
  return `${horse.code ?? ""}|${fold(horse.name)}|${horse.foalYear ?? ""}|${horse.sex ?? ""}`;
}

export function horsePhotoRefreshing(horse: PhotoHorse) {
  return photoLookups.has(photoKey(horse));
}

/** Stored photos return at once. A Commons lookup fills the cache in the background. */
export async function loadPublicHorsePhoto(horse: PhotoHorse): Promise<PublicHorsePhoto | null> {
  if (!horse.name.trim()) return null;
  const stored = await storedPhoto(horse);
  if (stored) return stored;
  const key = photoKey(horse);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.photo;
  if (!photoLookups.has(key)) {
    photoLookups.add(key);
    void commonsPhoto(horse).finally(() => {
      photoLookups.delete(key);
      dropFreshPrefix(`horse-history:${horse.code ?? ""}:${horse.name.trim().toLowerCase()}`);
    });
  }
  return null;
}

/** Every public photo Stayblz can show for this horse. Empty when none pass the identity check. */
export async function loadPublicHorsePhotos(horse: PhotoHorse): Promise<PublicHorsePhoto[]> {
  if (!horse.name.trim()) return [];
  const photos: PublicHorsePhoto[] = [];
  const seen = new Set<string>();
  const add = (photo: PublicHorsePhoto | null) => {
    if (!photo?.url || seen.has(photo.url)) return;
    seen.add(photo.url);
    photos.push(photo);
  };
  add(await storedPhoto(horse));
  const owned = await quiet<Record<string, unknown>[]>(() =>
    supabase.from("owner_horses").select("id,name,visibility,owner_id").ilike("name", horse.name.trim()).limit(8),
  );
  for (const row of owned ?? []) {
    if (!namesMatch(String(row.name ?? ""), horse.name) || !row.id) continue;
    const visibility = String(row.visibility ?? "inherit");
    if (visibility === "private" || visibility === "followers") continue;
    if (visibility !== "members") {
      const profile = await quiet<{ inventory_visibility?: string }>(() =>
        supabase.from("community_profiles").select("inventory_visibility").eq("user_id", row.owner_id).maybeSingle(),
      );
      if ((profile?.inventory_visibility ?? "members") !== "members") continue;
    }
    const images = await quiet<Record<string, unknown>[]>(() =>
      supabase.from("owner_horse_images").select("id,kind").eq("horse_id", row.id).limit(12),
    );
    for (const image of images ?? []) {
      if (!image.id || image.kind === "video") continue;
      add({
        url: `${siteOrigin()}/api/public/horses/${row.id}/photo?image=${encodeURIComponent(String(image.id))}`,
        credit: "Stayblz",
        sourceUrl: `${siteOrigin()}/api/public/horses/${row.id}/photo`,
        verifiedMatch: true,
      });
    }
  }
  add(await commonsPhoto(horse));
  return photos.slice(0, 12);
}
