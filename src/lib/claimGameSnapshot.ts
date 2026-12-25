/**
 * Disk snapshot of the shared Claim Game board.
 * A deploy or restart can answer Top 20 Picks from this file while the next
 * in-memory build runs. Tests leave it off unless CLAIM_BOARD_SNAPSHOT is on.
 */
import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type ClaimBoardSnapshot = {
  version: 1;
  today: string;
  through: string;
  savedAt: number;
  generation: number;
  reportOnly: boolean;
  entries: unknown[];
};

let parsed: { path: string; mtimeMs: number; size: number; snapshot: ClaimBoardSnapshot } | null = null;
let diskReads = 0;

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

/** Tests: how many times the snapshot file was read and parsed. */
export function claimBoardSnapshotDiskReads() {
  return diskReads;
}

export function clearClaimBoardSnapshotMemory() {
  parsed = null;
  diskReads = 0;
}

function validSnapshot(value: ClaimBoardSnapshot | null): value is ClaimBoardSnapshot {
  return !!value && value.version === 1 && Array.isArray(value.entries) && value.entries.length > 0 && !!value.today && !!value.through;
}

export function readClaimBoardSnapshot(): ClaimBoardSnapshot | null {
  if (!claimBoardSnapshotOn()) return null;
  const path = claimBoardSnapshotPath();
  try {
    const stat = statSync(path);
    if (parsed && parsed.path === path && parsed.mtimeMs === stat.mtimeMs && parsed.size === stat.size) {
      return parsed.snapshot;
    }
    diskReads += 1;
    const next = JSON.parse(readFileSync(path, "utf8")) as ClaimBoardSnapshot;
    if (!validSnapshot(next)) {
      parsed = null;
      return null;
    }
    parsed = { path, mtimeMs: stat.mtimeMs, size: stat.size, snapshot: next };
    return next;
  } catch {
    parsed = null;
    return null;
  }
}

export async function writeClaimBoardSnapshot(snapshot: ClaimBoardSnapshot) {
  if (!claimBoardSnapshotOn() || snapshot.entries.length === 0) return;
  try {
    const path = claimBoardSnapshotPath();
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    const body = JSON.stringify(snapshot);
    await writeFile(tmp, body);
    await rename(tmp, path);
    try {
      const stat = statSync(path);
      parsed = { path, mtimeMs: stat.mtimeMs, size: stat.size, snapshot };
    } catch {
      parsed = { path, mtimeMs: Date.now(), size: body.length, snapshot };
    }
  } catch {
    // A failed snapshot write leaves the in-memory board in place.
  }
}
