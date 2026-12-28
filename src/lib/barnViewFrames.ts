/** JPEG/PNG/WebP stall frames from Spare Phone, Barn Bridge, or a snapshot relay. */

export const MAX_FRAME_BYTES = 6 * 1024 * 1024;

export type FrameGrab =
  | { ok: true; bytes: Buffer; mimeType: string; source: string }
  | { ok: false; error: string };

function asFrameBytes(value: unknown): Buffer | null {
  if (!Buffer.isBuffer(value) || !value.length) return null;
  return Buffer.from(value);
}

export function sniffMime(value: unknown): string | null {
  const bytes = asFrameBytes(value);
  if (!bytes) return null;
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length > 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

export function decodeUploadedFrame(input: { imageBase64?: unknown; mimeType?: unknown; raw?: unknown }): FrameGrab {
  const uploaded = asFrameBytes(input.raw);
  if (uploaded) {
    const mime = sniffMime(uploaded);
    if (!mime) return { ok: false, error: "Upload a JPG, PNG, or WebP stall frame." };
    if (uploaded.length > MAX_FRAME_BYTES) return { ok: false, error: "That frame is too large." };
    return { ok: true, bytes: uploaded, mimeType: mime, source: "upload" };
  }
  const raw = typeof input.imageBase64 === "string" ? input.imageBase64.replace(/^data:[^;]+;base64,/, "") : "";
  if (!raw) return { ok: false, error: "Send a stall frame." };
  let bytes: Buffer;
  try {
    bytes = Buffer.from(raw, "base64");
  } catch {
    return { ok: false, error: "That frame could not be read." };
  }
  return decodeUploadedFrame({ raw: bytes });
}
