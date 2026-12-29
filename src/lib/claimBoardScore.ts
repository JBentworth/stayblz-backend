import { utahToday } from "./appTime";
import { peekClaimBoardEntries, type BoardEntry } from "./claimGame";
import { claimHorseToken, sanitizeClaimText } from "./claimGamePolish";
import { displayedClaimPickCard } from "./claimPicks";
import type { ClaimPickCard } from "./claimPickScore";
import { stripHorseNameSuffixes } from "./entriesEnrich";

function claimMatchToken(value: string | null | undefined) {
  const clean = sanitizeClaimText(value ?? "") ?? "";
  const stripped = stripHorseNameSuffixes(clean) || clean;
  return claimHorseToken(stripped);
}

/** Cache fragment so a fallback score saved while the board was cold is not reused after the board is warm. */
export async function claimBoardScoreCacheTag() {
  const entries = await peekClaimBoardEntries();
  return entries.length ? `warm:${entries.length}` : "cold";
}

/**
 * Find the default shared-board entry for a horse.
 * Restores a saved snapshot when the board is not in memory, bounded, and does not build a board.
 * Name, sire, and dam ignore country suffixes and punctuation, using the board token.
 * Several entries for the same horse keep the earliest upcoming board row.
 */
export async function peekClaimBoardEntry(input: {
  name: string;
  code: "gallops" | "harness";
  sire?: string | null;
  dam?: string | null;
}): Promise<BoardEntry | null> {
  const wantName = claimMatchToken(input.name);
  if (!wantName) return null;
  const wantSire = claimMatchToken(input.sire);
  const wantDam = claimMatchToken(input.dam);
  const entries = await peekClaimBoardEntries();
  const matches = entries.filter((entry) => {
    if (claimMatchToken(entry.horseName) !== wantName) return false;
    const code = entry.formfavCode === "harness" ? "harness" : entry.formfavCode === "gallops" ? "gallops" : null;
    if (code !== input.code) return false;
    if (wantSire && entry.sire && claimMatchToken(entry.sire) !== wantSire) return false;
    if (wantDam && entry.dam && claimMatchToken(entry.dam) !== wantDam) return false;
    return true;
  });
  if (!matches.length) return null;
  const today = utahToday();
  const upcoming = matches.filter((entry) => String(entry.raceDate ?? "") >= today);
  const pool = upcoming.length ? upcoming : matches;
  pool.sort((left, right) => String(left.raceDate ?? "").localeCompare(String(right.raceDate ?? "")) || String(left.trackName ?? "").localeCompare(String(right.trackName ?? "")) || (left.raceNumber ?? 0) - (right.raceNumber ?? 0));
  return pool[0] ?? null;
}

/** The Stayblz Score card /picks shows for the matched default-board entry. */
export async function peekDisplayedClaimPickCard(input: {
  name: string;
  code: "gallops" | "harness";
  sire?: string | null;
  dam?: string | null;
}): Promise<ClaimPickCard | null> {
  const entry = await peekClaimBoardEntry(input);
  return entry ? displayedClaimPickCard(entry) : null;
}
