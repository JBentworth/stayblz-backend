/**
 * Finger Lakes, Saratoga, and Tampa Bay Downs photos live on the track's own site.
 * Those hosts are not in the website img-src list. The API streams the exact seed URL
 * from this origin, which img-src already allows as 'self'. An uploaded override still
 * replaces the whole photo before the page asks for this route.
 */
import tracks from "../data/nominationHubTracks.json";

const HOSTS = new Set([
  "fingerlakesgaming.com",
  "www.fingerlakesgaming.com",
  "nyra.com",
  "www.nyra.com",
  "assetsv2.nyra.com",
  "tampabaydowns.com",
  "www.tampabaydowns.com",
]);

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

export function isOfficialTrackHost(url: string) {
  try {
    return HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The seed file URL, only when this track's photo is an official-site image that is still shown. */
export function officialSeedUrl(trackId: string): string | null {
  const track = (tracks as SeedTrack[]).find((row) => row.id === trackId);
  const photo = track?.photo;
  if (!photo || photo.takedown || photo.type === "social_embed" || !photo.url) return null;
  if (!isOfficialTrackHost(photo.url)) return null;
  return photo.url;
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
