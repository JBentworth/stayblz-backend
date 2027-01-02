import { Router, type Response } from "express";
import { isUuid } from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { remember } from "../lib/freshCache";
import { supabase } from "../lib/supabase";
import { siteOrigin } from "../lib/site";
import { logStorageFailure, marketplaceFiles } from "../lib/marketplaceMedia";
import { publicMarketplaceListing, publicMarketplacePhotoVisible } from "../lib/marketplaceShare";
import { catalogFromRow, markCatalogColumnsReady, missingCatalogColumn } from "../lib/marketplaceCatalog";
import { listingAge, listingHeightIn, listingKeyword, shownListingLocation } from "../lib/marketplaceDisplay";
import { withoutMetadata } from "../lib/photoMetadata";
import {
  LISTING_CACHE_CONTROL,
  PHOTO_CACHE_CONTROL,
  PUBLIC_SHORT_CACHE,
  etagMatches,
  photoEtag,
  readPhotoCache,
  writePhotoCache,
} from "../lib/marketplacePublicCache";

/**
 * Marketplace, public side (/api/public/marketplace): the listings as cards with one photo each, for the Shopify store
 * and anyone else. The card list has no sign-in and nothing about the seller: no name, no account id, no description
 * or documents (both often hold phone numbers and names). GET /listings/:id is the share-page read: public horse
 * facts, catalog pedigree, race record, videos, papers badges, photos, description, and the seller display name,
 * still without account id, email, phone, billing, documents, or private repository files. Messaging a seller stays
 * in routes/marketplace.ts, signed in.
 */
const router = Router();
const PAGE = 60;
// seller_id, seller_name and description are never read here, so they can't end up in an answer.
const CARD_COLUMNS = "id,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,featured_until,created_at";
const CARD_PEDIGREE_COLUMNS = `${CARD_COLUMNS},sire,dam,broodmare_sire`;
const readLimit = authLimit("marketplace-public", 300, 60_000);
// Each photo is read from storage and rewritten without its metadata: limited per address like the list.
const photoLimit = authLimit("marketplace-public-photo", 600, 60_000);

const unavailable = (res: Response, error: { code?: string; message?: string }) => {
  console.error(`[marketplace] public ${res.req?.path}: ${error.code ?? "?"} ${error.message ?? ""}`);
  return res.status(503).json({ error: "The marketplace is temporarily unavailable. Please try again." });
};
const listingMissing = (res: Response) => res.status(404).json({ error: "Listing not found." });

/** The picture for each listing: its first photo, else the still frame of its first video. */
async function covers(listingIds: string[]) {
  const found = new Map<string, string>();
  if (!listingIds.length) return found;
  const { data, error } = await supabase
    .from("marketplace_files")
    .select("id,listing_id,kind,poster_key")
    .in("listing_id", listingIds)
    .in("kind", ["photo", "video"])
    .order("position", { ascending: true })
    .order("created_at", { ascending: true });
  // The listings still show without pictures.
  if (error) console.error(`[marketplace] public photos couldn't be loaded: ${error.code ?? "?"} ${error.message ?? ""}`);
  const rows = data ?? [];
  for (const f of [...rows.filter((r) => r.kind === "photo"), ...rows.filter((r) => r.kind === "video" && r.poster_key)])
    if (!found.has(f.listing_id)) found.set(f.listing_id, f.id);
  return found;
}

/** GET /?page=0 — newest first, 60 at a time. A listing is published as soon as it's saved; there are no drafts. */
router.get(
  "/",
  readLimit,
  asyncRoute(async (req, res) => {
    const asked = req.query.page ?? "0";
    if (typeof asked !== "string" || !/^\d{1,3}$/.test(asked)) return res.status(400).json({ error: "That page isn't valid." });
    const keyword = listingKeyword(req.query.q);
    const from = Number(asked) * PAGE;
    try {
      const body = await remember(`marketplace:${asked}:${keyword ?? ""}`, { ttlMs: 20_000, staleMs: 5 * 60_000, timeoutMs: 8_000 }, async () => {
        // One extra row says whether there's another page.
        const readCards = (columns: string) => {
          let query = supabase
            .from("marketplace_listings")
            .select(columns)
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, from + PAGE);
          if (keyword) query = query.or(`name.ilike.%${keyword}%,location.ilike.%${keyword}%,description.ilike.%${keyword}%`);
          return query;
        };
        let { data, error } = await readCards(CARD_PEDIGREE_COLUMNS);
        if (error && missingCatalogColumn(error)) {
          markCatalogColumnsReady(false);
          ({ data, error } = await readCards(CARD_COLUMNS));
        }
        if (error) throw error;
        const rows = ((data ?? []) as Record<string, any>[]).slice(0, PAGE);
        const photos = await covers(rows.map((r) => r.id));
        return {
      listings: rows.map((r) => ({
        id: r.id,
        name: r.name,
        price: r.price,
        breed: r.breed,
        discipline: r.discipline,
        type: r.horse_type,
        gender: r.gender,
        color: r.color,
        age: listingAge(r),
        heightIn: listingHeightIn(r),
        location: shownListingLocation(r.location),
        featured: !!r.featured_until && new Date(r.featured_until).getTime() > Date.now(),
        createdAt: r.created_at,
        sire: catalogFromRow(r).sire,
        dam: catalogFromRow(r).dam,
        damSire: catalogFromRow(r).broodmareSire,
        broodmareSire: catalogFromRow(r).broodmareSire,
        // A full address, so it works on other websites too.
          photoUrl: photos.has(r.id) ? `${siteOrigin()}/api/public/marketplace/photos/${photos.get(r.id)}` : null,
        })),
        more: (data ?? []).length > PAGE,
      };
    });
      res.set("Cache-Control", PUBLIC_SHORT_CACHE);
      res.json(body);
    } catch (error) {
      return unavailable(res, error as { code?: string; message?: string });
    }
  }),
);

/**
 * GET /listings/:id — one active listing for a signed-out visitor or a share page.
 * GET /api/marketplace/listings/:id stays signed-in and still returns the member gallery, including documents.
 */
router.get(
  "/listings/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return listingMissing(res);
    try {
      const listing = await publicMarketplaceListing(req.params.id);
      if (!listing) return listingMissing(res);
      res.set("Cache-Control", LISTING_CACHE_CONTROL);
      res.json({ listing });
    } catch (error) {
      return unavailable(res, error as { code?: string; message?: string });
    }
  }),
);

/** GET /photos/:file — a listing's photo (or a video's still frame). Never documents, videos or unsaved uploads. */
router.get(
  "/photos/:file",
  photoLimit,
  asyncRoute(async (req, res) => {
    const missing = () => res.status(404).json({ error: "Photo not found." });
    const fileId = typeof req.params.file === "string" ? req.params.file : "";
    if (!isUuid(fileId)) return missing();
    const sendPhoto = (type: string, photo: Buffer, etag: string) => {
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("Cache-Control", PHOTO_CACHE_CONTROL);
      res.setHeader("ETag", etag);
      // Listing photos are public: other sites (the Shopify store) may show them in a plain <img>, which the API-wide
      // same-site rule in app.ts would block. Only this successful photo answer; errors stay same-site.
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.status(304).end();
        return;
      }
      res.setHeader("Content-Length", String(photo.byteLength));
      res.end(photo);
    };
    const cached = readPhotoCache(fileId);
    if (cached) {
      sendPhoto(cached.type, cached.bytes, cached.etag);
      return;
    }
    const { data: f, error } = await supabase
      .from("marketplace_files")
      .select("listing_id,kind,storage_key,poster_key,content_type")
      .eq("id", fileId)
      .maybeSingle();
    if (error) return unavailable(res, error);
    if (!f?.listing_id || typeof f.listing_id !== "string") return missing();
    try {
      if (!(await publicMarketplacePhotoVisible(f.listing_id))) return missing();
    } catch (listingError) {
      return unavailable(res, listingError as { code?: string; message?: string });
    }
    const key = f.kind === "photo" ? f.storage_key : f.kind === "video" ? f.poster_key : null;
    if (!key) return missing();
    const type = f.kind === "photo" ? f.content_type : "image/jpeg";
    let stored;
    try {
      stored = await marketplaceFiles.get(key);
    } catch (e) {
      if (logStorageFailure("public photo", e) === "not_found") return missing();
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    const photo = withoutMetadata(stored.body, type);
    if (!photo || !Buffer.isBuffer(photo)) return missing();
    const etag = photoEtag(photo);
    writePhotoCache(fileId, f.listing_id, type, photo, etag);
    sendPhoto(type, photo, etag);
  }),
);

export default router;
