/**
 * Disk snapshot of the shared Claim Game board.
 * A deploy or restart can answer Top 20 Picks from this file while the next
 * in-memory build runs. Tests leave it off unless CLAIM_BOARD_SNAPSHOT is on.
 */
import { statSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { yieldLoop } from "./yieldLoop";

const WORKER_PARSE_BYTES = 512 * 1024;

/** Large snapshot files are parsed off the API thread so a board restore cannot stall other requests. */
async function parseSnapshotJson(text: string): Promise<ClaimBoardSnapshot> {
  if (text.length < WORKER_PARSE_BYTES || process.env.NODE_ENV === "test") {
    return JSON.parse(text) as ClaimBoardSnapshot;
  }
  return new Promise<ClaimBoardSnapshot>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "jsonParseWorker.js"));
    const finish = (error: Error | null, value?: ClaimBoardSnapshot) => {
      void worker.terminate();
      if (error) reject(error);
      else resolve(value as ClaimBoardSnapshot);
    };
    worker.once("message", (message: { ok?: boolean; value?: ClaimBoardSnapshot; error?: string }) => {
      if (message?.ok) finish(null, message.value);
      else finish(new Error(message?.error || "parse_failed"));
    });
    worker.once("error", (error) => finish(error));
    worker.postMessage(text);
  }).catch(() => JSON.parse(text) as ClaimBoardSnapshot);
}

/** Written after a rebuild. Version 1 files are still restored so a deploy does not wait on a cold build. */
export const CLAIM_BOARD_SNAPSHOT_VERSION = 2;
export const CLAIM_BOARD_SNAPSHOT_READ_VERSIONS = [1, 2] as const;

export type ClaimBoardSnapshot = {
  version: (typeof CLAIM_BOARD_SNAPSHOT_READ_VERSIONS)[number];
  today: string;
  through: string;
  savedAt: number;
  generation: number;
  reportOnly: boolean;
  entries: unknown[];
};

let parsed: { path: string; mtimeMs: number; size: number; snapshot: ClaimBoardSnapshot } | null = null;
let diskReads = 0;
let loadInflight: Promise<ClaimBoardSnapshot | null> | null = null;

export function claimBoardSnapshotOn() {
  if (process.env.CLAIM_BOARD_SNAPSHOT === "off") return false;
  if (process.env.NODE_ENV === "test") {
    return process.env.CLAIM_BOARD_SNAPSHOT === "on" || !!process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  }
  return true;
}

export function claimBoardSnapshotPath() {
  return process.env.CLAIM_BOARD_SNAPSHOT_PATH || "/tmp/stayblz-claim-board.json";
}

export function claimPicksSnapshotPath() {
  const board = claimBoardSnapshotPath();
  return board.endsWith(".json") ? board.replace(/\.json$/, "-picks.json") : `${board}-picks.json`;
}

/** Tests: how many times the snapshot file was read and parsed. */
export function claimBoardSnapshotDiskReads() {
  return diskReads;
}

export function clearClaimBoardSnapshotMemory() {
  parsed = null;
  diskReads = 0;
  loadInflight = null;
}

function validSnapshot(value: ClaimBoardSnapshot | null): value is ClaimBoardSnapshot {
  return !!value
    && (CLAIM_BOARD_SNAPSHOT_READ_VERSIONS as readonly number[]).includes(value.version)
    && Array.isArray(value.entries)
    && value.entries.length > 0
    && !!value.today
    && !!value.through;
}

function remember(path: string, mtimeMs: number, size: number, snapshot: ClaimBoardSnapshot) {
  parsed = { path, mtimeMs, size, snapshot };
  return snapshot;
}

/** In-memory snapshot only. Disk reads use loadClaimBoardSnapshot so a large file cannot block the event loop. */
export function readClaimBoardSnapshot(): ClaimBoardSnapshot | null {
  if (!claimBoardSnapshotOn()) return null;
  const path = claimBoardSnapshotPath();
  if (parsed && parsed.path === path) return parsed.snapshot;
  return null;
}

export async function loadClaimBoardSnapshot(): Promise<ClaimBoardSnapshot | null> {
  if (!claimBoardSnapshotOn()) return null;
  const path = claimBoardSnapshotPath();
  if (parsed && parsed.path === path) {
    try {
      const info = await stat(path);
      if (parsed.mtimeMs === info.mtimeMs && parsed.size === info.size) return parsed.snapshot;
    } catch {
      parsed = null;
      return null;
    }
  }
  if (loadInflight) return loadInflight;
  loadInflight = (async () => {
    try {
      const info = await stat(path);
      if (parsed && parsed.path === path && parsed.mtimeMs === info.mtimeMs && parsed.size === info.size) {
        return parsed.snapshot;
      }
      diskReads += 1;
      await yieldLoop();
      const text = await readFile(path, "utf8");
      const next = await parseSnapshotJson(text);
      await yieldLoop();
      if (!validSnapshot(next)) {
        parsed = null;
        return null;
      }
      return remember(path, info.mtimeMs, info.size, next);
    } catch {
      parsed = null;
      return null;
    } finally {
      loadInflight = null;
    }
  })();
  return loadInflight;
}

/** Serialize the snapshot in entry batches so a 4,000-horse board cannot freeze the event loop. */
export async function stringifyClaimBoardSnapshot(
  snapshot: Omit<ClaimBoardSnapshot, "version"> & { version: typeof CLAIM_BOARD_SNAPSHOT_VERSION },
) {
  const { entries, ...meta } = snapshot;
  const head = JSON.stringify(meta);
  const parts = [head.slice(0, -1), ',"entries":['];
  for (let index = 0; index < entries.length; index += 1) {
    if (index > 0) parts.push(",");
    parts.push(JSON.stringify(entries[index]));
    if (index > 0 && index % 40 === 0) await yieldLoop();
  }
  parts.push("]}");
  await yieldLoop();
  return parts.join("");
}

export async function writeClaimBoardSnapshot(snapshot: Omit<ClaimBoardSnapshot, "version"> & { version: typeof CLAIM_BOARD_SNAPSHOT_VERSION }) {
  if (!claimBoardSnapshotOn() || snapshot.entries.length === 0) return;
  try {
    const path = claimBoardSnapshotPath();
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await yieldLoop();
    const body = await stringifyClaimBoardSnapshot(snapshot);
    await yieldLoop();
    await writeFile(tmp, body);
    await rename(tmp, path);
    try {
      const info = statSync(path);
      remember(path, info.mtimeMs, info.size, snapshot);
    } catch {
      remember(path, Date.now(), body.length, snapshot);
    }
  } catch {
    // A failed snapshot write leaves the in-memory board in place.
  }
}

export async function writeClaimPicksSnapshot(body: unknown) {
  if (!claimBoardSnapshotOn() || !body || typeof body !== "object") return;
  try {
    const path = claimPicksSnapshotPath();
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ savedAt: Date.now(), body }));
    await rename(tmp, path);
  } catch {
    // A failed picks snapshot leaves the in-memory list in place.
  }
}

export async function loadClaimPicksSnapshot(): Promise<{ savedAt: number; body: unknown } | null> {
  if (!claimBoardSnapshotOn()) return null;
  try {
    const parsed = JSON.parse(await readFile(claimPicksSnapshotPath(), "utf8")) as { savedAt?: number; body?: unknown };
    if (!parsed?.body || typeof parsed.body !== "object") return null;
    return { savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0, body: parsed.body };
  } catch {
    return null;
  }
}
