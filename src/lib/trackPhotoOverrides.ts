/**
 * Admin replacements for a hub track's seed photo.
 * Bytes go through the same private store as other member uploads (R2 when it is set up, otherwise
 * the private Supabase bucket). The browser never sees that URL. The page loads
 * `/api/nominations/tracks/:id/photo`, which is same-origin and already allowed by img-src 'self'.
 * The table is additive and is not applied until someone applies the migration.
 */
import { randomUUID } from "node:crypto";
import tracks from "../data/nominationHubTracks.json";
import { communityStorage } from "./communityStorage";
import { supabase } from "./supabase";

const MAX_BYTES = 10 * 1024 * 1024;

const KINDS: Record<string, { ext: string; magic: (body: Buffer) => boolean }> = {
  "image/jpeg": {
    ext: "jpg",
    magic: (body) => body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff,
  },
  "image/png": {
    ext: "png",
    magic: (body) =>
      body.length >= 8 &&
      body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  "image/webp": {
    ext: "webp",
    magic: (body) => body.length >= 12 && body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP",
  },
};

export class TrackPhotoError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export type PhotoOverride = {
  trackId: string;
  storagePath: string;
  contentType: string;
  credit: string | null;
  creditUrl: string | null;
};

const known = new Set((tracks as { id: string }[]).map((row) => row.id));

export function knownHubTrack(id: string) {
  return known.has(id);
}

export function overridePhoto(trackId: string, row: { credit: string | null; creditUrl: string | null }) {
  return {
    type: "file" as const,
    url: `/api/nominations/tracks/${trackId}/photo`,
    credit: row.credit,
    creditUrl: row.creditUrl,
    licence: null,
    takedown: false,
  };
}

function missingTable(error: unknown) {
  const row = error as { code?: string; message?: string };
  const message = String(row?.message ?? error ?? "");
  return row?.code === "42P01" || /does not exist|schema cache|Could not find the table/i.test(message);
}

function fromRow(row: {
  track_id: string;
  storage_path: string;
  content_type: string;
  credit: string | null;
  credit_url: string | null;
}): PhotoOverride {
  return {
    trackId: row.track_id,
    storagePath: row.storage_path,
    contentType: row.content_type,
    credit: row.credit,
    creditUrl: row.credit_url,
  };
}

/** Null when the table is not there yet, so the hub can keep serving seed photos. */
export async function loadPhotoOverrides(): Promise<Map<string, PhotoOverride> | null> {
  const { data, error } = await supabase
    .from("nomination_track_photo_overrides")
    .select("track_id,storage_path,content_type,credit,credit_url");
  if (error) {
    if (missingTable(error)) return null;
    throw new TrackPhotoError(503, "Track photos are unavailable.", "unavailable");
  }
  const map = new Map<string, PhotoOverride>();
  for (const row of data ?? []) map.set(row.track_id, fromRow(row));
  return map;
}

export async function loadTrackPhoto(trackId: string): Promise<PhotoOverride | null> {
  const { data, error } = await supabase
    .from("nomination_track_photo_overrides")
    .select("track_id,storage_path,content_type,credit,credit_url")
    .eq("track_id", trackId)
    .maybeSingle();
  if (error) {
    if (missingTable(error)) throw new TrackPhotoError(503, "The photo table isn't set up yet.", "not_ready");
    throw new TrackPhotoError(503, "Track photos are unavailable.", "unavailable");
  }
  return data ? fromRow(data) : null;
}

export function readTrackPhoto(type: string, body: Buffer, creditRaw: string, sourceRaw: string) {
  if (!Buffer.isBuffer(body) || body.length === 0) {
    throw new TrackPhotoError(400, "Choose a JPG, PNG, or WebP image.", "bad_image");
  }
  if (body.length > MAX_BYTES) throw new TrackPhotoError(413, "That image is over 10 MB.", "too_large");
  const kind = KINDS[type];
  if (!kind || !kind.magic(body)) throw new TrackPhotoError(400, "Use a JPG, PNG, or WebP image.", "bad_image");
  const credit = creditRaw.trim();
  if (credit.length > 160) throw new TrackPhotoError(400, "Keep the credit to 160 characters.", "bad_credit");
  const source = sourceRaw.trim();
  if (source) {
    let parsed: URL;
    try {
      parsed = new URL(source);
    } catch {
      throw new TrackPhotoError(400, "The source link must be an https address.", "bad_source");
    }
    if (parsed.protocol !== "https:" || source.length > 500) {
      throw new TrackPhotoError(400, "The source link must be an https address.", "bad_source");
    }
  }
  return { type, ext: kind.ext, credit: credit || null, creditUrl: source || null };
}

export async function saveTrackPhoto(input: {
  trackId: string;
  type: string;
  body: Buffer;
  credit: string | null;
  creditUrl: string | null;
  uploadedBy: string;
}) {
  if (!knownHubTrack(input.trackId)) throw new TrackPhotoError(404, "That track was not found.", "not_found");
  const previous = await loadTrackPhoto(input.trackId);
  const path = `track-photos/${input.trackId}/${randomUUID()}.${input.type === "image/jpeg" ? "jpg" : input.type === "image/png" ? "png" : "webp"}`;
  try {
    await communityStorage.upload(path, input.body, input.type);
  } catch {
    throw new TrackPhotoError(503, "The photo could not be stored.", "unavailable");
  }
  const now = new Date().toISOString();
  const { error } = await supabase.from("nomination_track_photo_overrides").upsert(
    {
      track_id: input.trackId,
      storage_path: path,
      content_type: input.type,
      credit: input.credit,
      credit_url: input.creditUrl,
      uploaded_by: input.uploadedBy || null,
      updated_at: now,
    },
    { onConflict: "track_id" },
  );
  if (error) {
    await communityStorage.remove([path]).catch(() => undefined);
    if (missingTable(error)) throw new TrackPhotoError(503, "The photo table isn't set up yet.", "not_ready");
    throw new TrackPhotoError(503, "The photo could not be saved.", "unavailable");
  }
  if (previous && previous.storagePath !== path) {
    await communityStorage.remove([previous.storagePath]).catch(() => undefined);
  }
  return { credit: input.credit, creditUrl: input.creditUrl };
}

export async function removeTrackPhoto(trackId: string) {
  if (!knownHubTrack(trackId)) throw new TrackPhotoError(404, "That track was not found.", "not_found");
  const previous = await loadTrackPhoto(trackId);
  if (!previous) throw new TrackPhotoError(404, "This track is already using its original photo.", "not_found");
  const { error } = await supabase.from("nomination_track_photo_overrides").delete().eq("track_id", trackId);
  if (error) {
    if (missingTable(error)) throw new TrackPhotoError(503, "The photo table isn't set up yet.", "not_ready");
    throw new TrackPhotoError(503, "The photo could not be removed.", "unavailable");
  }
  await communityStorage.remove([previous.storagePath]).catch(() => undefined);
}

export async function streamTrackPhoto(trackId: string) {
  const row = await loadTrackPhoto(trackId);
  if (!row || !KINDS[row.contentType]) throw new TrackPhotoError(404, "That photo was not found.", "not_found");
  try {
    const body = await communityStorage.download(row.storagePath);
    return { body, contentType: row.contentType };
  } catch {
    throw new TrackPhotoError(404, "That photo was not found.", "not_found");
  }
}
