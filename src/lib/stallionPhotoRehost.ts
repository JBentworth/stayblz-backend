// Optional stallion-import photo copy. Off unless the admin sends the flags.
// A photo already on the public stallion-photos bucket stays put unless overrideStoredPhotos
// is on. An owner-uploaded photo file is never replaced. sharp is not a dependency, so the
// downloaded bytes are stored as fetched (no resize, no JPEG/WebP re-encode).
import { createHash } from "node:crypto";
import { supabase } from "./supabase";

export const STALLION_PHOTO_BUCKET = "stallion-photos";
export const PHOTO_USER_AGENT = "StayblzStallionImport/1.0";
export const PHOTO_FETCH_MS = 15_000;
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PHOTO_CONCURRENCY = 3;
/** The marker stallion_apply_import_photos uses to leave a copied photo alone. */
export const STORED_PHOTO_MARK = "/storage/v1/object/public/stallion-photos/";

export interface ImportPhotoOptions {
  rehostPhotos: boolean;
  overrideStoredPhotos: boolean;
}

export interface ImportPhotoRow {
  row: number;
  stallionId: string;
  url: string;
  credit: string;
  licenseUrl: string;
  pageUrl: string;
  source: string;
  allow: boolean;
}

export interface PhotoOutcome {
  row: number;
  result: string;
  reason?: string;
}

/** Both stay off unless the JSON value is exactly true. */
export function importPhotoOptions(body: unknown): ImportPhotoOptions {
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  return {
    rehostPhotos: record.rehostPhotos === true,
    overrideStoredPhotos: record.overrideStoredPhotos === true,
  };
}

export function isStoredStallionPhoto(url: string): boolean {
  return url.includes(STORED_PHOTO_MARK);
}

export function publicStallionPhotoUrl(objectPath: string): string {
  const base = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  return `${base}/storage/v1/object/public/${STALLION_PHOTO_BUCKET}/${objectPath}`;
}

type PhotoResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
};

export type PhotoFetcher = (url: string, init: RequestInit) => Promise<PhotoResponse>;

/** Tests replace fetch and timeoutMs. Production uses the platform fetch and 15 seconds. */
export const stallionPhotoDeps: { fetch: PhotoFetcher; timeoutMs: number } = {
  fetch: (url, init) => fetch(url, init),
  timeoutMs: PHOTO_FETCH_MS,
};

class PhotoError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "PhotoError";
  }
}

function mediaType(header: string | null): string {
  return (header ?? "").split(";")[0].trim().toLowerCase();
}

function extensionFor(contentType: string): string {
  const known: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/pjpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
  };
  if (known[contentType]) return known[contentType];
  const sub = contentType.slice("image/".length).split("+")[0].replace(/[^a-z0-9]/g, "");
  if (!sub || sub.length > 8) return "img";
  return sub === "jpeg" ? "jpg" : sub;
}

function timedOut(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("name" in error)) return false;
  const name = String(error.name);
  return name === "AbortError" || name === "TimeoutError";
}

function asReason(error: unknown): string {
  if (error instanceof PhotoError) return error.reason;
  if (timedOut(error)) return "timed out";
  return "download failed";
}

async function readCapped(response: PhotoResponse, max: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new PhotoError("download failed");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new PhotoError("too large");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof PhotoError) throw error;
    if (timedOut(error)) throw new PhotoError("timed out");
    throw new PhotoError("download failed");
  }
  return Buffer.concat(chunks);
}

/** Download one https image. Rejects anything that is not image/*, over 10 MB, or still going after the timeout. */
export async function fetchStallionPhoto(url: string): Promise<{ body: Buffer; contentType: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PhotoError("download failed");
  }
  if (parsed.protocol !== "https:") throw new PhotoError("download failed");
  let response: PhotoResponse;
  try {
    response = await stallionPhotoDeps.fetch(url, {
      headers: { "User-Agent": PHOTO_USER_AGENT, Accept: "image/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(stallionPhotoDeps.timeoutMs),
    });
  } catch (error) {
    if (timedOut(error)) throw new PhotoError("timed out");
    throw new PhotoError("download failed");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new PhotoError(`download failed (${response.status})`);
  }
  const contentType = mediaType(response.headers.get("content-type"));
  if (!contentType.startsWith("image/")) {
    await response.body?.cancel().catch(() => undefined);
    throw new PhotoError("not an image");
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > PHOTO_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new PhotoError("too large");
  }
  const body = await readCapped(response, PHOTO_MAX_BYTES);
  if (!body.length) throw new PhotoError("empty image");
  // sharp is not installed. The bytes are stored with the content type the server sent.
  return { body, contentType };
}

async function uploadPhoto(objectPath: string, body: Buffer, contentType: string): Promise<void> {
  try {
    const { error } = await supabase.storage.from(STALLION_PHOTO_BUCKET).upload(objectPath, body, {
      contentType,
      upsert: true,
      cacheControl: "public, max-age=86400",
    });
    if (error) {
      console.error(`[stallions] photo upload: ${error.message ?? "upload failed"}`);
      throw new PhotoError("upload failed");
    }
  } catch (error) {
    if (error instanceof PhotoError) throw error;
    console.error(`[stallions] photo upload: ${error instanceof Error ? error.message : "upload failed"}`);
    throw new PhotoError("upload failed");
  }
}

type StallionPhotoState = {
  photo_url: string;
  owner_id: string | null;
  claimed: boolean;
  ownerPhoto: boolean;
};

async function loadStates(ids: string[]): Promise<Map<string, StallionPhotoState>> {
  const unique = [...new Set(ids)];
  const { data, error } = await supabase.from("stallions").select("id, photo_url, owner_id, claimed").in("id", unique);
  if (error) throw error;
  const files = await supabase.from("stallion_files").select("stallion_id, owner_id, kind").in("stallion_id", unique).eq("kind", "photo");
  if (files.error) throw files.error;
  const owned = new Set<string>();
  for (const file of files.data ?? []) {
    if (file.kind === "photo" && file.owner_id && file.stallion_id) owned.add(`${file.stallion_id}:${file.owner_id}`);
  }
  const states = new Map<string, StallionPhotoState>();
  for (const row of data ?? []) {
    const ownerId = row.owner_id ? String(row.owner_id) : null;
    states.set(String(row.id), {
      photo_url: typeof row.photo_url === "string" ? row.photo_url : "",
      owner_id: ownerId,
      claimed: row.claimed === true,
      ownerPhoto: !!ownerId && owned.has(`${row.id}:${ownerId}`),
    });
  }
  return states;
}

/** Same skips as stallion_apply_import_photos, plus the bucket rule unless this import is allowed to replace it. */
function blocked(state: StallionPhotoState | undefined, photo: ImportPhotoRow, options: ImportPhotoOptions): string | null {
  if (!state) return "missing";
  if (state.ownerPhoto) return "skipped_owner_photo";
  if (state.claimed && !photo.allow) return "claimed";
  if (!options.overrideStoredPhotos && isStoredStallionPhoto(state.photo_url)) return "kept";
  return null;
}

function photoColumns(url: string, photo: ImportPhotoRow) {
  const source = photo.source.trim();
  return {
    photo_url: url.slice(0, 1000),
    photo_credit: photo.credit.trim().slice(0, 200),
    photo_license_url: photo.licenseUrl.trim().slice(0, 1000),
    photo_page_url: photo.pageUrl.trim().slice(0, 1000),
    photo_source: source === "wikimedia" || source === "farm" ? source : "",
    updated_at: new Date().toISOString(),
  };
}

async function writePhoto(photo: ImportPhotoRow, url: string, result: string): Promise<PhotoOutcome> {
  const saved = await supabase.from("stallions").update(photoColumns(url, photo)).eq("id", photo.stallionId).select("id");
  if (saved.error) {
    console.error(`[stallions] photo save: ${saved.error.code ?? "?"} ${saved.error.message ?? ""}`);
    return { row: photo.row, result: "failed", reason: "could not save the photo" };
  }
  const rows = saved.data as { id: string }[] | null;
  if (!rows?.length) return { row: photo.row, result: "missing" };
  return { row: photo.row, result };
}

async function storeOne(photo: ImportPhotoRow, options: ImportPhotoOptions): Promise<PhotoOutcome> {
  let url = photo.url;
  if (options.rehostPhotos) {
    try {
      const file = await fetchStallionPhoto(photo.url);
      const objectPath = `${photo.stallionId}/${createHash("sha1").update(photo.url).digest("hex")}.${extensionFor(file.contentType)}`;
      await uploadPhoto(objectPath, file.body, file.contentType);
      url = publicStallionPhotoUrl(objectPath);
    } catch (error) {
      return { row: photo.row, result: "failed", reason: asReason(error) };
    }
  }
  return writePhoto(photo, url, options.rehostPhotos ? "rehosted" : "set");
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
}

function sqlRows(data: unknown): { row: number; result: string }[] {
  let parsed = data;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? (parsed as { row: number; result: string }[]) : [];
}

/** The database function. A bucket URL comes back as kept. An owner file comes back as owner_photo. */
async function applyWithSql(photos: ImportPhotoRow[]): Promise<PhotoOutcome[]> {
  const applied = await supabase.rpc("stallion_apply_import_photos", { p_rows: photos });
  if (applied.error) throw applied.error;
  return sqlRows(applied.data).map((item) => ({
    row: Number(item.row),
    result: item.result === "owner_photo" ? "skipped_owner_photo" : item.result,
  }));
}

/**
 * Store the photos for one import batch.
 * With both flags off, the SQL function decides (and still returns kept for a bucket URL).
 * rehostPhotos copies each image into stallion-photos, three at a time, and writes that public URL.
 * overrideStoredPhotos writes the columns from here, so a URL already on the bucket can be replaced.
 * An owner-uploaded photo is left as it is on every path.
 */
export async function applyImportPhotos(photos: ImportPhotoRow[], options: ImportPhotoOptions): Promise<PhotoOutcome[]> {
  if (!photos.length) return [];
  if (!options.rehostPhotos && !options.overrideStoredPhotos) return applyWithSql(photos);
  const states = await loadStates(photos.map((photo) => photo.stallionId));
  const outcomes: PhotoOutcome[] = new Array(photos.length);
  const jobs: { index: number; photo: ImportPhotoRow }[] = [];
  photos.forEach((photo, index) => {
    const reason = blocked(states.get(photo.stallionId), photo, options);
    if (reason) outcomes[index] = { row: photo.row, result: reason };
    else jobs.push({ index, photo });
  });
  await mapLimit(jobs, PHOTO_CONCURRENCY, async (job) => {
    outcomes[job.index] = await storeOne(job.photo, options);
  });
  return outcomes;
}

export function photoTotals(results: { photo?: string }[]) {
  const count = (photo: string) => results.filter((row) => row.photo === photo).length;
  return {
    rehosted: count("rehosted"),
    failed: count("failed"),
    skipped_owner_photo: count("skipped_owner_photo"),
    kept: count("kept"),
  };
}
