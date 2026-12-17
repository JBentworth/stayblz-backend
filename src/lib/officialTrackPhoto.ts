/**
 * Finger Lakes, Saratoga, and Tampa Bay Downs photos live on the track's own site.
 * Those hosts are not in the website img-src list. The API streams the exact seed URL
 * from this origin, which img-src already allows as 'self'. An uploaded override still
 * replaces the whole photo before the page asks for this route.
 */
import tracks from "../data/nominationHubTracks.json";

import { supabase } from "./supabase";

/** Hosts the website is already allowed to load in an img tag. Everything else is copied or streamed here. */
const HOTLINK = new Set([
  "commons.wikimedia.org",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
  "live.staticflickr.com",
  "flickr.com",
  "www.flickr.com",
]);

const PUBLIC_BUCKET = "stallion-photos";

const MAX_BYTES = 10 * 1024 * 1024;
const CACHE_MS = 60 * 60 * 1000;

type SeedPhoto = { type?: string; url?: string; takedown?: boolean };
type SeedTrack = { id: string; photo: SeedPhoto | null };

export type OfficialFetch = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export const officialPhotoDeps: { fetch: OfficialFetch; timeoutMs: number } = {
  fetch: (url, init) => fetch(url, init),
  timeoutMs: 15_000,
};

const cache = new Map<string, { at: number; type: string; body: Buffer }>();

export function canHotlink(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return HOTLINK.has(host) || host.endsWith(".supabase.co");
  } catch {
    return false;
  }
}

/** The seed file URL, only when this track's photo is an official-site image that is still shown. */
export function officialSeedUrl(trackId: string): string | null {
  const track = (tracks as SeedTrack[]).find((row) => row.id === trackId);
  const photo = track?.photo;
  if (!photo || photo.takedown || photo.type === "social_embed" || !photo.url) return null;
  if (canHotlink(photo.url)) return null;
  return photo.url;
}

function extOf(contentType: string) {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("gif")) return "gif";
  return "jpg";
}

/** Copy the seed file into the public photo bucket. Null when storage is not set up. */
export async function rehostTrackPhoto(trackId: string, body: Buffer, contentType: string): Promise<string | null> {
  const base = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  if (!base || !process.env.SUPABASE_SECRET_KEY) return null;
  const objectPath = `tracks/${trackId}.${extOf(contentType)}`;
  try {
    const { error } = await supabase.storage.from(PUBLIC_BUCKET).upload(objectPath, body, {
      contentType,
      upsert: true,
      cacheControl: "public, max-age=86400",
    });
    if (error) return null;
  } catch {
    return null;
  }
  return `${base}/storage/v1/object/public/${PUBLIC_BUCKET}/${objectPath}`;
}

export function officialPhotoPath(trackId: string) {
  return `/api/nominations/tracks/${trackId}/official-photo`;
}

export async function loadOfficialTrackPhoto(trackId: string): Promise<{ body: Buffer; contentType: string } | null> {
  const url = officialSeedUrl(trackId);
  if (!url) return null;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return { body: hit.body, contentType: hit.type };
  const response = await officialPhotoDeps.fetch(url, {
    headers: { "User-Agent": "StayblzNominations/1.0 (+https://stayblz-app.com; track directory)", Accept: "image/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(officialPhotoDeps.timeoutMs),
  });
  if (!response.ok) return null;
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!contentType.startsWith("image/")) return null;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) return null;
  const body = Buffer.from(await response.arrayBuffer());
  if (!body.length || body.length > MAX_BYTES) return null;
  cache.set(url, { at: Date.now(), type: contentType, body });
  return { body, contentType };
}
