/**
 * In-process horse photo bytes. Visibility is still checked on every request;
 * this only skips a second object-storage download of the same path.
 * Tests skip the cache so a replaced or deleted file is never served from memory.
 */
import { createHash } from "node:crypto";

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 80;
const MAX_BYTES = 24 * 1024 * 1024;

type Slot = { body: Buffer; type: string; etag: string; at: number };

const slots = new Map<string, Slot>();
const inflight = new Map<string, Promise<Slot>>();
let storedBytes = 0;

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.HORSE_MEDIA_CACHE === "on";
}

function etagFor(path: string, body: Buffer) {
  return `"${createHash("sha1").update(path).update(body).digest("hex")}"`;
}

function evict() {
  while ((slots.size > MAX_ENTRIES || storedBytes > MAX_BYTES) && slots.size) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    const slot = slots.get(oldest);
    slots.delete(oldest);
    if (slot) storedBytes -= slot.body.length;
  }
}

export function horseMediaEtag(path: string, body: Buffer) {
  return etagFor(path, body);
}

export async function rememberHorseMedia(
  path: string,
  type: string,
  load: () => Promise<Buffer>,
): Promise<{ body: Buffer; type: string; etag: string }> {
  if (!cacheOn() || !path) {
    const body = await load();
    return { body, type, etag: etagFor(path, body) };
  }
  const hit = slots.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const running = inflight.get(path);
  if (running) return running;
  const work = load().then((body) => {
    const slot = { body, type, etag: etagFor(path, body), at: Date.now() };
    const previous = slots.get(path);
    if (previous) storedBytes -= previous.body.length;
    slots.set(path, slot);
    storedBytes += body.length;
    evict();
    return slot;
  });
  inflight.set(path, work);
  try {
    return await work;
  } catch (error) {
    const kept = slots.get(path);
    if (kept) return kept;
    throw error;
  } finally {
    if (inflight.get(path) === work) inflight.delete(path);
  }
}

export function forgetHorseMedia(path: string) {
  const slot = slots.get(path);
  if (!slot) return;
  slots.delete(path);
  storedBytes -= slot.body.length;
}

export function clearHorseMediaCache() {
  slots.clear();
  inflight.clear();
  storedBytes = 0;
}
