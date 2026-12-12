import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { supabase } from "../supabase";

export const CATALOG_BUCKET = "auction-catalogs";
export const PHOTO_BUCKET = "auction-photos";
export const SIGNED_URL_SECONDS = 120;

export type AuctionBucket = typeof CATALOG_BUCKET | typeof PHOTO_BUCKET;

export type AuctionStore = {
  put(bucket: AuctionBucket, objectPath: string, body: Buffer, contentType: string): Promise<void>;
  signedUrl(bucket: AuctionBucket, objectPath: string, seconds: number): Promise<string | null>;
};

const IMAGE_MAGIC: Record<string, (body: Buffer) => boolean> = {
  "image/jpeg": (body) => body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff,
  "image/png": (body) => body.length > 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (body) => body.length > 12 && body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP",
  "image/gif": (body) => body.length > 6 && /^GIF8[79]a$/.test(body.subarray(0, 6).toString("ascii")),
};

export function imageType(body: Buffer): { contentType: string; extension: string } | null {
  for (const [contentType, looksRight] of Object.entries(IMAGE_MAGIC)) {
    if (!looksRight(body)) continue;
    const extension = contentType === "image/jpeg" ? "jpg" : contentType.slice("image/".length);
    return { contentType, extension: extension === "jpeg" ? "jpg" : extension };
  }
  return null;
}

export function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function supabaseStore(): AuctionStore {
  return {
    async put(bucket, objectPath, body, contentType) {
      const { error } = await supabase.storage.from(bucket).upload(objectPath, body, {
        contentType,
        upsert: true,
        cacheControl: "private, max-age=0",
      });
      if (error) throw new Error("The private archive could not store that file.");
    },
    async signedUrl(bucket, objectPath, seconds) {
      const { data, error } = await supabase.storage.from(bucket).createSignedUrl(objectPath, seconds);
      if (error || !data?.signedUrl) return null;
      return data.signedUrl;
    },
  };
}

/** Files under a directory, for a dry run that must not touch Supabase Storage. Signed URLs are not minted. */
export function directoryAuctionStore(root: string): AuctionStore {
  return {
    async put(bucket, objectPath, body) {
      const full = path.join(root, bucket, objectPath);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body);
    },
    async signedUrl() {
      return null;
    },
  };
}

let store: AuctionStore = supabaseStore();

export function auctionStore(): AuctionStore {
  return store;
}

export function setAuctionStore(next: AuctionStore | null) {
  store = next ?? supabaseStore();
}

export function memoryAuctionStore(): AuctionStore & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  return {
    files,
    async put(bucket, objectPath, body) {
      files.set(`${bucket}/${objectPath}`, Buffer.from(body));
    },
    async signedUrl(bucket, objectPath) {
      return files.has(`${bucket}/${objectPath}`) ? `https://signed.test/${bucket}/${objectPath}` : null;
    },
  };
}
