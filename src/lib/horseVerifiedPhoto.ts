/**
 * Verified exact-horse photos for Claim Game picks and public horse profiles.
 * Stored database rows only. No generic horse, stallion-sire portrait, Getty,
 * AP, wire, stock, or watermarked image is returned.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { horseNameKey } from "./entriesEnrich";
import { auctionNameKey } from "./auction/facts";
import { horseKey } from "./formFavIndex";
import { siteOrigin } from "./site";
import { yieldEvery } from "./yieldLoop";

type Row = Record<string, unknown>;

export type ClaimPickPhoto = {
  url: string;
  credit: string | null;
  sourceUrl: string | null;
  sourceType: string;
  verifiedMatch: true;
};

export type PhotoLookupHorse = {
  horseName: string;
  sire?: string | null;
  dam?: string | null;
  formfavCode?: "gallops" | "harness" | null;
  formfavKey?: string | null;
  verifiedPhoto?: ClaimPickPhoto | null;
};

const PAGE = 1000;
const IN_BATCH = 80;
const VERIFIED_COLUMNS =
  "canonical_name,horse_name,sire,dam,formfav_key,image_url,credit,source_url,source_type,verified_match";
const OWNER_COLUMNS = "id,name,sire,dam,visibility,cover_image_id,formfav_key,owner_id";
const HIP_COLUMNS = "registered_name,name_key,sire,dam,sire_key,dam_key,page_image_url,catalog_url,sex";

const BLOCKED = /\b(getty|gettyimages|associated press|\bap photo\b|apimages|reuters|afp|shutterstock|alamy|adobe stock|istock|dreamstime|depositphotos|stock photo|watermark)\b/i;
const CATALOG_SCAN = /\b(catalog[-_ ]?page|page[-_ ]?scan|hip[-_ ]?page|scanned[-_ ]?page)\b|\.pdf(?:$|[?#])/i;
const SIRE_PORTRAIT = /\b(sire[-_ ]?portrait|stallion[-_ ]?portrait|stud[-_ ]?portrait)\b/i;
const GENERIC_FILE = /(?:^|\/)(?:horse|horses|thoroughbred|racehorse|race-horse|equine)s?(?:[-_]?\d+)?\.(?:jpe?g|png|webp|gif)(?:$|[?#])/i;

export function canonicalHorseName(name: string) {
  return horseNameKey(name) || name.trim().toLowerCase();
}

export function pedigreeKey(value: string | null | undefined) {
  return auctionNameKey(value ?? "");
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  return /^https:\/\//i.test(url) && url.length <= 1000 ? url : null;
}

function photoUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (!url || url.length > 1000) return null;
  if (/^https:\/\//i.test(url)) return url;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  return null;
}

export function photoSourceBlocked(value: string | null | undefined) {
  return BLOCKED.test(String(value ?? ""));
}

export function verifiedPhotoRejected(url: string | null | undefined, credit?: string | null, sourceUrl?: string | null) {
  const blob = `${url ?? ""} ${credit ?? ""} ${sourceUrl ?? ""}`;
  if (!url) return true;
  if (photoSourceBlocked(blob)) return true;
  if (CATALOG_SCAN.test(blob) || SIRE_PORTRAIT.test(blob) || GENERIC_FILE.test(url)) return true;
  return false;
}

export function storedPhotoAccepted(photo: ClaimPickPhoto | null | undefined): photo is ClaimPickPhoto {
  if (!photo || photo.verifiedMatch !== true) return false;
  const url = photo.url.trim();
  const stayblzOwner = photo.sourceType === "owner" && /\/api\/public\/horses\/[0-9a-f-]{36}\/photo$/i.test(url);
  if (!stayblzOwner && !httpsUrl(url) && !photoUrl(url)) return false;
  return !verifiedPhotoRejected(url, photo.credit, photo.sourceUrl);
}

function namesEqual(left: string | null | undefined, right: string | null | undefined) {
  const a = canonicalHorseName(left ?? "");
  const b = canonicalHorseName(right ?? "");
  return a.length >= 2 && a === b;
}

function pedigreeMatches(
  horse: PhotoLookupHorse,
  sire: string | null | undefined,
  dam: string | null | undefined,
) {
  const wantSire = pedigreeKey(horse.sire);
  const wantDam = pedigreeKey(horse.dam);
  const gotSire = pedigreeKey(sire);
  const gotDam = pedigreeKey(dam);
  if (!wantSire || !wantDam || !gotSire || !gotDam) return false;
  return wantSire === gotSire && wantDam === gotDam;
}

function formfavKeyFor(horse: PhotoLookupHorse) {
  if (typeof horse.formfavKey === "string" && horse.formfavKey.length >= 3) return horse.formfavKey.slice(0, 120);
  const code = horse.formfavCode === "harness" ? "harness" : horse.formfavCode === "gallops" ? "gallops" : null;
  if (!code || !horse.horseName.trim()) return null;
  return horseKey(horse.horseName.trim(), code).slice(0, 120);
}

async function readPages(
  build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>,
) {
  const rows: Row[] = [];
  for (let from = 0; from < 20_000; from += PAGE) {
    const result = await build(from, from + PAGE - 1);
    if (result.error) return { rows, error: result.error };
    const page = Array.isArray(result.data) ? (result.data as Row[]) : [];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return { rows, error: null };
}

async function readIn(table: string, column: string, values: string[], fields: string) {
  const rows: Row[] = [];
  const unique = [...new Set(values.filter((value) => value.length >= 2))];
  if (!unique.length) return { rows, error: null };
  for (let index = 0; index < unique.length; index += IN_BATCH) {
    const chunk = unique.slice(index, index + IN_BATCH);
    const page = await readPages((from, to) =>
      supabase.from(table).select(fields).in(column, chunk).order(column).range(from, to),
    );
    if (page.error) return { rows, error: page.error };
    rows.push(...page.rows);
  }
  return { rows, error: null };
}

function photoFromVerified(row: Row): ClaimPickPhoto | null {
  if (row.verified_match !== true) return null;
  const url = httpsUrl(row.image_url);
  const credit = text(row.credit);
  const sourceUrl = httpsUrl(row.source_url);
  if (!url || verifiedPhotoRejected(url, credit, sourceUrl)) return null;
  return {
    url,
    credit,
    sourceUrl,
    sourceType: text(row.source_type) ?? "stayblz",
    verifiedMatch: true,
  };
}

function verifiedRowMatches(row: Row, horse: PhotoLookupHorse) {
  if (!namesEqual(text(row.horse_name) ?? text(row.canonical_name), horse.horseName)
    && canonicalHorseName(String(row.canonical_name ?? "")) !== canonicalHorseName(horse.horseName)) {
    return false;
  }
  const key = formfavKeyFor(horse);
  if (key && text(row.formfav_key) && text(row.formfav_key) !== key) return false;
  const rowSire = text(row.sire);
  const rowDam = text(row.dam);
  if (rowSire && rowDam && horse.sire && horse.dam) return pedigreeMatches(horse, rowSire, rowDam);
  return true;
}

async function loadVerifiedRows(horses: PhotoLookupHorse[]) {
  const names = horses.map((horse) => canonicalHorseName(horse.horseName));
  const keys = horses.map((horse) => formfavKeyFor(horse)).filter((key): key is string => !!key);
  try {
    const byName = await readIn("horse_verified_photos", "canonical_name", names, VERIFIED_COLUMNS);
    if (byName.error) {
      if (schemaMissing(byName.error)) return { rows: [] as Row[], missing: true };
      warnOnce("horse-verified-photos", "[horse-photo] verified photos could not be read.");
      return { rows: [] as Row[], missing: false };
    }
    const seen = new Set(byName.rows.map((row) => String(row.canonical_name ?? "")));
    const missingKeys = keys.filter((key) => !byName.rows.some((row) => text(row.formfav_key) === key));
    if (missingKeys.length) {
      const byKey = await readIn("horse_verified_photos", "formfav_key", missingKeys, VERIFIED_COLUMNS);
      if (!byKey.error) {
        for (const row of byKey.rows) {
          const canonical = String(row.canonical_name ?? "");
          if (canonical && !seen.has(canonical)) {
            byName.rows.push(row);
            seen.add(canonical);
          }
        }
      }
    }
    return { rows: byName.rows, missing: false };
  } catch {
    return { rows: [] as Row[], missing: true };
  }
}

function ownerVisibilityOk(row: Row, profiles: Map<string, string>) {
  const visibility = String(row.visibility ?? "inherit");
  if (visibility === "private" || visibility === "followers") return false;
  if (visibility === "members") return true;
  const ownerId = text(row.owner_id);
  const inventory = ownerId ? profiles.get(ownerId) : undefined;
  return (inventory ?? "members") === "members";
}

async function loadOwnerPhotos(horses: PhotoLookupHorse[]) {
  const keys = horses.map((horse) => formfavKeyFor(horse)).filter((key): key is string => !!key);
  const names = [...new Set(horses.map((horse) => horse.horseName.trim()).filter((name) => name.length >= 2))];
  try {
    const byKey = keys.length ? await readIn("owner_horses", "formfav_key", keys, OWNER_COLUMNS) : { rows: [] as Row[], error: null };
    if (byKey.error && !schemaMissing(byKey.error)) {
      warnOnce("horse-photo-owners", "[horse-photo] owner cover photos could not be read.");
    }
    const byName = names.length ? await readIn("owner_horses", "name", names, OWNER_COLUMNS) : { rows: [] as Row[], error: null };
    const rows = [...(byKey.error ? [] : byKey.rows), ...(byName.error ? [] : byName.rows)];
    const unique = new Map<string, Row>();
    for (const row of rows) {
      const id = text(row.id);
      if (id) unique.set(id, row);
    }
    const owned = [...unique.values()].filter((row) => row.cover_image_id);
    if (!owned.length) return new Map<string, ClaimPickPhoto>();

    const ownerIds = [...new Set(owned.map((row) => text(row.owner_id)).filter((id): id is string => !!id))];
    const imageIds = [...new Set(owned.map((row) => text(row.cover_image_id)).filter((id): id is string => !!id))];
    const [profilesPage, imagesPage] = await Promise.all([
      ownerIds.length ? readIn("community_profiles", "user_id", ownerIds, "user_id,inventory_visibility") : Promise.resolve({ rows: [] as Row[], error: null }),
      imageIds.length ? readIn("owner_horse_images", "id", imageIds, "id,kind") : Promise.resolve({ rows: [] as Row[], error: null }),
    ]);
    const profiles = new Map<string, string>();
    for (const row of profilesPage.rows) {
      const id = text(row.user_id);
      if (id) profiles.set(id, String(row.inventory_visibility ?? "members"));
    }
    const images = new Map<string, string>();
    for (const row of imagesPage.rows) {
      const id = text(row.id);
      if (id) images.set(id, String(row.kind ?? "photo"));
    }

    const photos = new Map<string, ClaimPickPhoto>();
    const ownedByKey = new Map<string, Row[]>();
    const ownedByName = new Map<string, Row[]>();
    for (const row of owned) {
      const formKey = text(row.formfav_key);
      if (formKey) {
        const list = ownedByKey.get(formKey) ?? [];
        list.push(row);
        ownedByKey.set(formKey, list);
      }
      const name = canonicalHorseName(text(row.name) ?? "");
      if (name.length >= 2) {
        const list = ownedByName.get(name) ?? [];
        list.push(row);
        ownedByName.set(name, list);
      }
    }
    let checked = 0;
    for (const horse of horses) {
      await yieldEvery(++checked);
      const key = formfavKeyFor(horse);
      const pool = [
        ...(key ? ownedByKey.get(key) ?? [] : []),
        ...(ownedByName.get(canonicalHorseName(horse.horseName)) ?? []),
      ];
      const match = pool.find((row) => {
        if (key && text(row.formfav_key) === key) return true;
        return namesEqual(text(row.name), horse.horseName) && pedigreeMatches(horse, text(row.sire), text(row.dam));
      });
      if (!match) continue;
      if (!ownerVisibilityOk(match, profiles)) continue;
      const imageId = text(match.cover_image_id);
      if (!imageId || images.get(imageId) === "video") continue;
      const horseId = text(match.id);
      if (!horseId) continue;
      const url = `${siteOrigin()}/api/public/horses/${horseId}/photo`;
      const photo: ClaimPickPhoto = {
        url,
        credit: "Stayblz",
        sourceUrl: url,
        sourceType: "owner",
        verifiedMatch: true,
      };
      if (!storedPhotoAccepted(photo)) continue;
      photos.set(canonicalHorseName(horse.horseName), photo);
    }
    return photos;
  } catch {
    return new Map<string, ClaimPickPhoto>();
  }
}

function catalogImageAccepted(row: Row, horse: PhotoLookupHorse) {
  const registered = text(row.registered_name);
  if (!registered || !namesEqual(registered, horse.horseName)) return false;
  if (!pedigreeMatches(horse, text(row.sire), text(row.dam))) return false;
  if (namesEqual(registered, horse.sire) || namesEqual(registered, text(row.sire))) return false;
  const url = httpsUrl(row.page_image_url);
  if (!url) return false;
  if (verifiedPhotoRejected(url, "Auction catalog", text(row.catalog_url))) return false;
  const sex = text(row.sex);
  if (sex && /stallion/i.test(sex) && horse.horseName && !namesEqual(registered, horse.horseName)) return false;
  return true;
}

async function loadAuctionPhotos(horses: PhotoLookupHorse[]) {
  const keys = [...new Set(horses.map((horse) => auctionNameKey(horse.horseName)).filter((key) => key.length >= 2))];
  if (!keys.length) return new Map<string, ClaimPickPhoto>();
  try {
    const page = await readIn("auction_hip_index", "name_key", keys, HIP_COLUMNS);
    if (page.error) {
      if (!schemaMissing(page.error)) warnOnce("horse-photo-hips", "[horse-photo] auction hip photos could not be read.");
      return new Map<string, ClaimPickPhoto>();
    }
    const photos = new Map<string, ClaimPickPhoto>();
    const hipsByName = new Map<string, Row[]>();
    for (const row of page.rows) {
      const name = canonicalHorseName(text(row.registered_name) ?? "");
      if (name.length < 2) continue;
      const list = hipsByName.get(name) ?? [];
      list.push(row);
      hipsByName.set(name, list);
    }
    let checked = 0;
    for (const horse of horses) {
      await yieldEvery(++checked);
      const hit = (hipsByName.get(canonicalHorseName(horse.horseName)) ?? []).find((row) => catalogImageAccepted(row, horse));
      if (!hit) continue;
      const url = httpsUrl(hit.page_image_url);
      if (!url) continue;
      photos.set(canonicalHorseName(horse.horseName), {
        url,
        credit: "Auction catalog",
        sourceUrl: httpsUrl(hit.catalog_url) ?? url,
        sourceType: "auction",
        verifiedMatch: true,
      });
    }
    return photos;
  } catch {
    return new Map<string, ClaimPickPhoto>();
  }
}

/** One bulk stored-photo pass for every horse on the Claim Game board or picks list. */
export async function bulkLoadStoredHorsePhotos(horses: PhotoLookupHorse[]) {
  const photos = new Map<string, ClaimPickPhoto>();
  if (!horses.length) return photos;
  const verified = await loadVerifiedRows(horses);
  const verifiedByName = new Map<string, Row[]>();
  for (const row of verified.rows) {
    const names = [canonicalHorseName(text(row.horse_name) ?? ""), canonicalHorseName(String(row.canonical_name ?? ""))];
    for (const name of names) {
      if (name.length < 2) continue;
      const list = verifiedByName.get(name) ?? [];
      list.push(row);
      verifiedByName.set(name, list);
    }
  }
  let checked = 0;
  for (const horse of horses) {
    await yieldEvery(++checked);
    const canonical = canonicalHorseName(horse.horseName);
    const row = (verifiedByName.get(canonical) ?? []).find((item) => verifiedRowMatches(item, horse));
    const photo = row ? photoFromVerified(row) : null;
    if (photo) photos.set(canonical, photo);
  }
  const missing = horses.filter((horse) => !photos.has(canonicalHorseName(horse.horseName)));
  if (!missing.length) return photos;
  const [owners, auctions] = await Promise.all([loadOwnerPhotos(missing), loadAuctionPhotos(missing)]);
  checked = 0;
  for (const horse of missing) {
    await yieldEvery(++checked);
    const canonical = canonicalHorseName(horse.horseName);
    const photo = owners.get(canonical) ?? auctions.get(canonical) ?? null;
    if (photo && storedPhotoAccepted(photo)) photos.set(canonical, photo);
  }
  return photos;
}

export async function attachStoredHorsePhotos<T extends PhotoLookupHorse>(horses: T[]) {
  const photos = await bulkLoadStoredHorsePhotos(horses);
  let attached = 0;
  for (const horse of horses) {
    await yieldEvery(++attached);
    horse.verifiedPhoto = photos.get(canonicalHorseName(horse.horseName)) ?? horse.verifiedPhoto ?? null;
  }
  return photos;
}

export async function loadVerifiedPhotoForHorse(horse: PhotoLookupHorse): Promise<ClaimPickPhoto | null> {
  const photos = await bulkLoadStoredHorsePhotos([horse]);
  return photos.get(canonicalHorseName(horse.horseName)) ?? null;
}

export type VerifiedPhotoWrite = {
  horseName: string;
  sire?: string | null;
  dam?: string | null;
  formfavKey?: string | null;
  imageUrl: string;
  credit?: string | null;
  sourceUrl?: string | null;
  sourceType: "abr" | "wikimedia" | "owner" | "auction" | "stayblz";
  verifiedBy?: string | null;
};

export async function persistVerifiedHorsePhoto(input: VerifiedPhotoWrite) {
  const canonical = canonicalHorseName(input.horseName);
  const url = httpsUrl(input.imageUrl);
  if (canonical.length < 2 || !url || verifiedPhotoRejected(url, input.credit, input.sourceUrl)) return false;
  const row = {
    canonical_name: canonical.slice(0, 180),
    horse_name: input.horseName.trim().slice(0, 200),
    sire: input.sire?.trim().slice(0, 80) || null,
    dam: input.dam?.trim().slice(0, 80) || null,
    formfav_key: input.formfavKey?.trim().slice(0, 120) || null,
    image_url: url,
    credit: input.credit?.trim().slice(0, 200) || null,
    source_url: httpsUrl(input.sourceUrl),
    source_type: input.sourceType,
    verified_match: true,
    verified_at: new Date().toISOString(),
    verified_by: input.verifiedBy?.trim().slice(0, 80) || "claim-game-photo-enricher",
    updated_at: new Date().toISOString(),
  };
  try {
    const saved = await supabase.from("horse_verified_photos").upsert(row, { onConflict: "canonical_name" });
    if (saved.error) {
      if (!schemaMissing(saved.error)) warnOnce("horse-verified-photos-write", "[horse-photo] verified photo could not be stored.");
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function abrSlug(name: string) {
  return canonicalHorseName(name).replace(/\s+/g, "-");
}

export type AbrHorseProfile = {
  name: string;
  sire: string;
  dam: string;
  imageUrl: string;
  credit: string | null;
  sourceUrl: string;
};

function decodeHtml(value: string) {
  return value.replace(/&(?:nbsp|amp|apos|quot|#0*39|#\d+);/gi, (entity) => {
    const name = entity.toLowerCase();
    if (name === "&nbsp;") return " ";
    if (name === "&amp;") return "&";
    if (name === "&apos;" || /^&#0*39;$/.test(name)) return "'";
    if (name === "&quot;") return '"';
    const code = Number(name.slice(2, -1));
    return Number.isInteger(code) && code > 0 && code < 65536 ? String.fromCharCode(code) : entity;
  });
}

function plainText(value: string) {
  const cut = value.indexOf("<");
  return (cut >= 0 ? value.slice(0, cut) : value).replace(/\s+/g, " ").trim();
}

function firstMatch(html: string, pattern: RegExp) {
  const match = html.match(pattern);
  return match?.[1] ? decodeHtml(match[1]).trim() : "";
}

/** Parse an America's Best Racing horse profile. Identity is the printed name plus sire and dam. */
export function parseAbrHorseProfile(html: string, sourceUrl: string): AbrHorseProfile | null {
  if (!html || html.length < 40) return null;
  const name = firstMatch(html, /<h1[^>]*>\s*([^<]+?)\s*<\/h1>/i)
    || firstMatch(html, /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const lineage = firstMatch(html, /<h4[^>]*class=["'][^"']*subtext[^"']*["'][^>]*>\s*([^<]+?)\s*<\/h4>/i)
    || firstMatch(html, /\bby\s+([^<]+?)\s+out of\s+([^<]+)/i);
  const byOut = (lineage || html).match(/\bby\s+(.+?)\s+out of\s+(.+?)(?:<|$)/i);
  const sire = plainText(byOut?.[1] ?? "");
  const dam = plainText(byOut?.[2] ?? "");
  const credit = firstMatch(html, /<div[^>]*class=["'][^"']*caption-credit[^"']*["'][^>]*>\s*([^<]+?)\s*<\/div>/i) || null;
  const gallery = firstMatch(
    html,
    /url\((?:&#039;|['"])(https:\/\/static\.americasbestracing\.net\/[^'")]+)(?:&#039;|['"])\)/i,
  );
  const mobile = firstMatch(html, /<img[^>]+class=["'][^"']*mobile-image[^"']*["'][^>]+src=["'](https:\/\/[^"']+)["']/i);
  const og = firstMatch(html, /<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i);
  const imageUrl = httpsUrl(gallery) ?? httpsUrl(mobile) ?? httpsUrl(og);
  if (!name || !sire || !dam || !imageUrl) return null;
  if (verifiedPhotoRejected(imageUrl, credit, sourceUrl)) return null;
  return { name, sire, dam, imageUrl, credit, sourceUrl };
}

export function abrProfileMatches(profile: AbrHorseProfile, horse: PhotoLookupHorse) {
  if (!namesEqual(profile.name, horse.horseName)) return false;
  return pedigreeMatches(horse, profile.sire, profile.dam);
}
