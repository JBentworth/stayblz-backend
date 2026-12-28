import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { FormFavError, isNorthAmerica, search } from "./formFav";
import * as idx from "./formFavIndex";
import { historyHorse } from "./formFavHistory";
import { findLocalHorseForFollow } from "./searchUpcomingEntries";
import { searchUpcomingEntries1223On } from "./features";

/**
 * Linking a Stayblz horse to a race-data horse (FormFav, through the A–Z index in lib/formFavIndex.ts): Virtual
 * Stayblz horses (added from the Racing horses tab, or typed in by hand and linked) and owned horses.
 * Migration 202611240001_virtual_racing_horses.sql; the sync that keeps linked horses up to date and sends their
 * alerts is lib/formFavSync.ts.
 *
 * A race-data horse is known by its name and code only (FormFav has no id for it in meeting results), keyed as
 * idx.horseKey(name, code) — the same key everywhere (formfav_key columns, follower counts, alerts).
 */

export class LinkError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Database columns race data keeps up to date (and the API locks) while a horse is linked. */
export const LOCKED_COLUMNS = ["trainer", "sire", "dam", "sex", "foaled_year", "breed"] as const;

const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
/** A person's name for comparing (shared with the index and the race history). */
export const personKey = idx.personKey;

/** The same UUID for the same text every time (SHA-1, version 5 layout): one per race start or event. */
export function refFor(text: string) {
  const b = createHash("sha1").update(`stayblz-formfav:${text}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** One race start of one horse. */
export const startBase = (s: idx.Start, name: string) => `${s.code}|${s.date}|${s.slug}|${s.raceNumber ?? 0}|${fold(name)}`;

/**
 * Harness is Standardbred. Gallops is not a breed: FormFav files Thoroughbreds and Quarter Horses
 * together, and the horse page label for that code is chosen in the website
 * (stayblz-frontend src/components/community/RaceDataLink.tsx, CODE_LABEL.gallops = "Thoroughbreds").
 * Sync does not copy this onto an owned horse.
 */
/** Harness is Standardbred. Gallops covers Thoroughbreds and Quarter Horses, so the code alone is not a breed. */
export const breedFor = (code: string) => (code === "harness" ? "Standardbred" : "");

export function breedLabelFromRacing(breed: unknown): string {
  const raw = typeof breed === "string" ? breed.trim().toLowerCase() : "";
  if (raw === "quarter_horse" || raw === "qh" || raw === "quarter horse") return "Quarter Horse";
  if (raw === "thoroughbred" || raw === "tb") return "Thoroughbred";
  if (raw === "harness" || raw === "standardbred") return "Standardbred";
  return "";
}

const SEXES: Record<string, string> = {
  c: "colt",
  colt: "colt",
  f: "filly",
  filly: "filly",
  m: "mare",
  mare: "mare",
  g: "gelding",
  gelding: "gelding",
  h: "stallion",
  horse: "stallion",
  stallion: "stallion",
  r: "ridgling",
  rig: "ridgling",
  ridgling: "ridgling",
};
/** FormFav's "Filly" / "G" / "Horse" → Stayblz's sexes, or null when it's something else. */
export const sexFrom = (v: unknown) => (typeof v === "string" ? (SEXES[v.trim().toLowerCase()] ?? null) : null);

/** North American racing ages roll over on 1 January, so the foaling year is the race's year minus the age. */
export function foaledFrom(age: unknown, raceDate: string) {
  if (typeof age !== "number" || !Number.isInteger(age) || age < 1 || age > 30) return null;
  const year = Number(raceDate.slice(0, 4)) - age;
  return year >= 1980 && year <= new Date().getUTCFullYear() ? year : null;
}

/**
 * US racing distances, no metres (boss, 2026-11-29): "1207m" → "6f", "1308m" → "6½f", "1710m" → "1 1/16m",
 * "1673m" → "1m 70y", "320m" → "350y"; anything else as it is. Same rules as the frontend's
 * components/stayblz-data/usDistance.ts (which also redraws rows saved earlier as "6½f (1,308 m)") — change both.
 */
const HALF_FURLONG = 100.584; // metres; also a sixteenth of a mile
const YARD = 0.9144;
/** Within 0.7% of a standard distance = that distance (FormFav's metric buckets sit 0.58% under 6f, 1m…). */
const NEAR = 0.007;
function milesText(sixteenths: number) {
  const whole = Math.floor(sixteenths / 16);
  let num = sixteenths % 16;
  let den = 16;
  while (num && num % 2 === 0) {
    num /= 2;
    den /= 2;
  }
  return num ? `${whole} ${num}/${den}m` : `${whole}m`;
}
const yardsText = (yards: number) => `${(Math.round(yards / 10) * 10).toLocaleString("en-US")}y`;
export function distanceLabel(d: string | null | undefined) {
  if (!d) return "";
  const m = /^(\d{3,5})\s*m$/i.exec(d.trim());
  if (!m) return d.trim().slice(0, 40);
  const metres = Number(m[1]);
  const yards = metres / YARD;
  if (yards < 875) return yardsText(yards);
  const halves = Math.round(metres / HALF_FURLONG);
  if (Math.abs(metres - halves * HALF_FURLONG) <= metres * NEAR) {
    return halves < 16 ? `${Math.floor(halves / 2)}${halves % 2 ? "½" : ""}f` : milesText(halves);
  }
  const below = Math.floor(metres / HALF_FURLONG);
  if (below < 16) return yardsText(yards);
  return `${milesText(below)} ${Math.round((yards - below * 110) / 10) * 10}y`;
}

export interface RacingTarget {
  /** Race data's own spelling. */
  name: string;
  code: idx.IndexCode;
  key: string;
  /** In the 30-day window: what the index has on it (null for an older horse). */
  horse: ReturnType<typeof idx.getHorse>;
  /** Its latest trainer, from the window or the race history (null when only FormFav's profile is known). */
  trainer: string | null;
  /** FormFav's runner id, when the horse was found by FormFav's runner search. */
  runnerId: number | null;
}

/**
 * What a member picked ({name, code, runnerId?}). A US/Canada horse in the 30-day window, or an older one: in the
 * Stayblz race history, or found by FormFav's runner search (exact name, US or Canada; `runnerId` picks one of
 * several). Older horses get their race log and alerts as soon as they run again (their key matches the index then).
 */
export async function resolveRacingHorse(body: { name?: unknown; code?: unknown; runnerId?: unknown }): Promise<RacingTarget> {
  const code = body.code;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!(idx.INDEX_CODES as readonly unknown[]).includes(code) || !name || name.length > 100)
    throw new LinkError(400, "Choose a racing horse.");
  const c = code as idx.IndexCode;
  idx.ensureIndex();
  const horse = idx.getHorse(name, c);
  if (horse) return { name: horse.name, code: c, key: idx.horseKey(horse.name, c), horse, trainer: horse.trainer, runnerId: null };

  const older = await historyHorse(idx.horseKey(name, c), null);
  if (older)
    return { name: older.name, code: c, key: idx.horseKey(older.name, c), horse: null, trainer: older.starts[0]?.trainer ?? null, runnerId: null };

  if (searchUpcomingEntries1223On()) {
    const local = await findLocalHorseForFollow(c, name);
    if (local) return { name: local.name, code: c, key: local.key, horse: null, trainer: local.trainer, runnerId: local.runnerId };
  }

  if (idx.indexStatus().building) throw new LinkError(503, "Race data is still loading. Try again in a minute.");

  let found;
  try {
    found = await search("runner", name.slice(0, 100), c);
  } catch (e) {
    if (e instanceof FormFavError && e.status === 404) found = { results: [] as any[] };
    else throw new LinkError(503, "Race data isn't available right now.");
  }
  const wanted = typeof body.runnerId === "number" && Number.isInteger(body.runnerId) ? body.runnerId : null;
  const exact = (found.results as any[])
    .filter((r) => r.id !== null && typeof r.name === "string" && fold(r.name) === fold(name) && isNorthAmerica(r.country))
    .sort((a, b) => String(b.lastRaceDate ?? "").localeCompare(String(a.lastRaceDate ?? "")));
  const pick = wanted !== null ? exact.find((r) => r.id === wanted) : exact[0];
  if (!pick) throw new LinkError(404, "Stayblz Racing Data has no United States horse by that name.");
  return { name: pick.name, code: c, key: idx.horseKey(pick.name, c), horse: null, trainer: null, runnerId: pick.id };
}

/** The link columns for a newly linked horse. */
export function linkColumns(target: { name: string; code: string; key: string; runnerId?: number | null }) {
  return {
    formfav_name: target.name.slice(0, 100),
    formfav_code: target.code,
    formfav_key: target.key.slice(0, 120),
    formfav_linked_at: new Date().toISOString(),
    formfav_synced_at: null,
    // Found by FormFav's runner search (an older horse): its id; otherwise the sync fills it in.
    ...(target.runnerId ? { formfav_runner_id: target.runnerId } : {}),
  };
}

/** The link as the API shows it (null when not linked). */
export const linkView = (h: any) =>
  h?.formfav_key
    ? {
        name: h.formfav_name as string,
        code: h.formfav_code as string,
        runnerId: h.formfav_runner_id === null || h.formfav_runner_id === undefined ? null : Number(h.formfav_runner_id),
        linkedAt: h.formfav_linked_at as string,
        syncedAt: (h.formfav_synced_at as string | null) ?? null,
      }
    : null;

/** Live race data for a linked horse: the index summary and its runs in the window (null when it has none now). */
export function liveRaceData(link: { name: string; code: string }) {
  idx.ensureIndex();
  const status = idx.indexStatus();
  const horse = idx.getHorse(link.name, link.code as idx.IndexCode);
  return { building: status.building, coverage: status.coverage, updatedAt: status.updatedAt, horse };
}

// ── follower counts ─────────────────────────────────────────────────────────────────────────────────────────────────
let counts: { until: number; map: Map<string, number> } | null = null;
/** Distinct people tracking each race-data horse (only horses someone tracks), cached for a minute. */
export async function followerCounts() {
  if (counts && Date.now() < counts.until) return counts.map;
  const { data, error } = await supabase.rpc("formfav_follower_counts", {});
  if (error) throw error;
  const map = new Map<string, number>();
  for (const row of Array.isArray(data) ? data : []) if (typeof row?.key === "string") map.set(row.key, Number(row.followers) || 0);
  counts = { until: Date.now() + 60_000, map };
  return map;
}
/** After a horse is added, removed, linked or unlinked. */
export function bustFollowerCounts() {
  counts = null;
}
