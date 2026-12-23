/**
 * Public Marketplace listing card and Facebook / social Open Graph HTML.
 *
 * Signed-out visitors may read an active listing's public horse facts, photos,
 * description, and the seller's display name. Seller account id, email, phone,
 * billing, documents, and internal notes stay off the card.
 *
 * Listings are published as soon as they are saved. A missing listing, a listing
 * whose seller is not an active account, and a bad id all answer as missing.
 * Sire, dam, and foaled year are returned only when those columns exist on the
 * listing row; missing values are never invented.
 */
import { isUuid } from "../middleware/stable";
import { escapeHtml } from "./horseShare";
import { PRODUCTION_SITE, siteOrigin } from "./site";
import { supabase } from "./supabase";

const LISTING_COLUMNS =
  "id,seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,description,featured_until,created_at";

export type PublicMarketplacePhoto = {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
};

export type PublicMarketplaceListing = {
  id: string;
  name: string;
  breed: string;
  discipline: string;
  type: string;
  gender: string;
  color: string;
  age: number;
  foaledYear: number | null;
  sire: string | null;
  dam: string | null;
  heightIn: number;
  location: string;
  price: number;
  description: string;
  photos: PublicMarketplacePhoto[];
  verifiedFacts: { label: string; value: string }[];
  sellerName: string;
  sellerHandle: string | null;
  featured: boolean;
  createdAt: string;
  photoUrl: string | null;
  shareUrl: string;
};

type ListingRow = {
  id: string;
  seller_id: string;
  seller_name: string;
  name: string;
  price: number;
  breed: string;
  discipline: string;
  horse_type: string;
  gender: string;
  color: string;
  age: number;
  height_in: number;
  location: string;
  description: string | null;
  featured_until: string | null;
  created_at: string;
  sire?: string | null;
  dam?: string | null;
  foaled_year?: number | null;
};

type FileRow = {
  id: string;
  listing_id: string | null;
  kind: string;
  poster_key: string | null;
  width: number | null;
  height: number | null;
};

const text = (value: unknown, max = 80) => (typeof value === "string" ? value.trim().slice(0, max) : "");

const optionalText = (value: unknown, max = 80) => {
  const clean = text(value, max);
  return clean || null;
};

const optionalYear = (value: unknown) => {
  const year = typeof value === "number" ? value : Number(value);
  return Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null;
};

export function marketplaceListingUrl(id: string) {
  return `${PRODUCTION_SITE}/marketplace/${encodeURIComponent(id)}`;
}

export function marketplacePhotoUrl(fileId: string) {
  return `${siteOrigin()}/api/public/marketplace/photos/${fileId}`;
}

export function defaultShareImage() {
  return `${siteOrigin()}/api/public/brand.png`;
}

export function isMetaCrawler(userAgent: unknown) {
  const ua = typeof userAgent === "string" ? userAgent : "";
  return /facebookexternalhit|facebot/i.test(ua);
}

function label(value: string) {
  return value
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function photoUrlFor(files: FileRow[]) {
  const photo = files.find((file) => file.kind === "photo");
  if (photo) return marketplacePhotoUrl(photo.id);
  const poster = files.find((file) => file.kind === "video" && file.poster_key);
  return poster ? marketplacePhotoUrl(poster.id) : null;
}

async function sellerIsActive(sellerId: string) {
  const { data, error } = await supabase.from("accounts").select("status").eq("id", sellerId).maybeSingle();
  if (error) throw error;
  return data?.status === "active";
}

async function listingFiles(listingId: string) {
  const { data, error } = await supabase
    .from("marketplace_files")
    .select("id,listing_id,kind,poster_key,width,height")
    .eq("listing_id", listingId)
    .in("kind", ["photo", "video"])
    .order("position", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as FileRow[];
}

function publicListing(row: ListingRow, files: FileRow[]): PublicMarketplaceListing {
  const photos = files
    .filter((file) => file.kind === "photo")
    .map((file) => ({
      id: file.id,
      url: marketplacePhotoUrl(file.id),
      width: file.width ?? null,
      height: file.height ?? null,
    }));
  return {
    id: row.id,
    name: text(row.name),
    breed: text(row.breed, 40),
    discipline: text(row.discipline, 40),
    type: text(row.horse_type, 40),
    gender: text(row.gender, 40),
    color: text(row.color, 40),
    age: row.age,
    foaledYear: optionalYear(row.foaled_year),
    sire: optionalText(row.sire),
    dam: optionalText(row.dam),
    heightIn: row.height_in,
    location: text(row.location),
    price: row.price,
    description: typeof row.description === "string" ? row.description : "",
    photos,
    verifiedFacts: [],
    sellerName: text(row.seller_name, 120) || "Stayblz member",
    sellerHandle: null,
    featured: !!row.featured_until && new Date(row.featured_until).getTime() > Date.now(),
    createdAt: row.created_at,
    photoUrl: photoUrlFor(files),
    shareUrl: marketplaceListingUrl(row.id),
  };
}

/** The public listing, or null when this id is not an active published listing. */
export async function publicMarketplaceListing(id: string): Promise<PublicMarketplaceListing | null> {
  if (!isUuid(id)) return null;
  const { data, error } = await supabase.from("marketplace_listings").select(LISTING_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  const row = data as ListingRow | null;
  if (!row) return null;
  if (!(await sellerIsActive(row.seller_id))) return null;
  let files: FileRow[] = [];
  try {
    files = await listingFiles(row.id);
  } catch (fileError) {
    const err = fileError as { code?: string; message?: string };
    console.error(`[marketplace] public listing photos couldn't be loaded: ${err.code ?? "?"} ${err.message ?? ""}`);
  }
  return publicListing(row, files);
}

export function marketplaceShareTitle(listing: Pick<PublicMarketplaceListing, "name" | "sire" | "dam">) {
  const name = listing.name || "Horse";
  if (listing.sire && listing.dam) return `${name} (${listing.sire} × ${listing.dam}) — Stayblz`;
  if (listing.sire) return `${name} (${listing.sire}) — Stayblz`;
  if (listing.dam) return `${name} (${listing.dam}) — Stayblz`;
  return `${name} — Stayblz`;
}

export function marketplaceShareDescription(listing: Pick<PublicMarketplaceListing, "breed" | "foaledYear" | "age" | "gender" | "location">) {
  const bits = [
    listing.breed ? label(listing.breed) : "",
    listing.foaledYear ? `${listing.foaledYear} foal` : Number.isInteger(listing.age) ? `${listing.age} year${listing.age === 1 ? "" : "s"} old` : "",
    listing.gender ? label(listing.gender) : "",
    listing.location,
  ].filter(Boolean);
  const summary = bits.join(" · ");
  const close = "View full pedigree, race record, photos & details on Stayblz.";
  return (summary ? `${summary}. ${close}` : close).slice(0, 300);
}

export function marketplaceShareHtml(listing: PublicMarketplaceListing, options: { crawler?: boolean } = {}) {
  const title = marketplaceShareTitle(listing);
  const description = marketplaceShareDescription(listing);
  const image = listing.photoUrl ?? defaultShareImage();
  const pageUrl = listing.shareUrl;
  const e = escapeHtml;
  const refresh = options.crawler ? "" : `<meta http-equiv="refresh" content="0;url=${e(pageUrl)}">\n`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Stayblz">
<meta property="og:title" content="${e(title)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:image" content="${e(image)}">
<meta property="og:url" content="${e(pageUrl)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${e(title)}">
<meta name="twitter:description" content="${e(description)}">
<meta name="twitter:image" content="${e(image)}">
${refresh}</head>
<body>
<p><a href="${e(pageUrl)}">${e(listing.name)}</a> on Stayblz</p>
</body>
</html>`;
}
