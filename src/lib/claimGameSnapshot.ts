/**
 * Disk snapshot of the shared Claim Game board.
 * A deploy or restart can answer Top 20 Picks from this file while the next
 * in-memory build runs. Tests leave it off unless CLAIM_BOARD_SNAPSHOT is on.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

export function readClaimBoardSnapshot(): ClaimBoardSnapshot | null {
  if (!claimBoardSnapshotOn()) return null;
  try {
    const parsed = JSON.parse(readFileSync(claimBoardSnapshotPath(), "utf8")) as ClaimBoardSnapshot;
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length === 0) return null;
    if (!parsed.today || !parsed.through) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeClaimBoardSnapshot(snapshot: ClaimBoardSnapshot) {
  if (!claimBoardSnapshotOn() || snapshot.entries.length === 0) return;
  try {
    const path = claimBoardSnapshotPath();
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot));
    renameSync(tmp, path);
  } catch {
    // A failed snapshot write leaves the in-memory board in place.
  }
}
