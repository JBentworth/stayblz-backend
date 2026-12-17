/**
 * Nominations hub track pages. City, state, and surfaces come from the English Wikipedia with the
 * article URL kept on `sources`. Photos are Wikimedia Commons files whose licence is CC BY, CC BY-SA,
 * CC0, or public domain. Horsemen links were read from each track's own site (robots.txt, then the page,
 * one request about every 2 seconds, user agent StayblzNominations/1.0). A field that was not found is
 * null. Odds are not stored.
 */
import tracks from "../data/nominationHubTracks.json";
import { meetWindow } from "./nominationMeets";
import { officialStreamUrl, trackTv } from "./nominationTv";
import type { Catalog } from "./nominations";
import { indexedMeetings, type IndexCode } from "./formFavIndex";

/** A Commons or Flickr file, or an official social post embedded in the hero. */
export type HubPhoto =
  | {
      type?: "file";
      url: string;
      credit: string | null;
      creditUrl: string | null;
      licence: string | null;
      takedown: boolean;
    }
  | {
      type: "social_embed";
      platform: "x" | "instagram" | "facebook";
      postUrl: string;
      handle: string;
      credit: string;
      creditUrl?: string | null;
      licence?: string | null;
      takedown: boolean;
    };

export type HubMeet = {
  season: string;
  start_date: string;
  end_date: string;
  label?: string;
  source_url: string;
  verified_at: string;
};

export type HubTrack = {
  id: string;
  name: string;
  city: string | null;
  state: string | null;
  surfaces: string[] | null;
  /** Breeds an official page or condition book stated. Empty when none was found. */
  breeds?: string[];
  breeds_source?: string;
  photo: null | HubPhoto;
  website: string | null;
  racingOffice: string | null;
  horsemen: string | null;
  conditionBook: string | null;
  stallApplication: string | null;
  stakes: string | null;
  association: string | null;
  bookkeeper: string | null;
  phone: string | null;
  contacts?: HubContact[];
  /** Official meet windows. Absent or empty when no official page published dates. */
  meets?: HubMeet[];
  /** A live or replay page on the track's own site. Absent when that page was not found. */
  official_stream_url?: string;
  sources: { city: string | null; state: string | null; surfaces: string | null };
  lastVerified: string | null;
};

export type HubContact = {
  role: string;
  name?: string;
  phone?: string;
  email?: string;
  fax?: string;
  address?: string;
  hours?: string;
  sourceUrl: string;
  lastVerified: string;
  hidden?: boolean;
};

type FieldState = { value: string; hidden: boolean; misses: number };

const overrides = new Map<string, FieldState>();

const overrideKey = (trackId: string, field: string) => `${trackId}\0${field}`;

export function hubOverride(trackId: string, field: string) {
  return overrides.get(overrideKey(trackId, field));
}

export function rememberHubField(trackId: string, field: string, state: FieldState) {
  overrides.set(overrideKey(trackId, field), state);
}

export function resetHubOverrides() {
  overrides.clear();
}

const LINK_FIELDS = ["website", "racingOffice", "horsemen", "conditionBook", "stallApplication", "stakes", "association", "bookkeeper"] as const;

/** The seed plus anything a refresh confirmed. A link hidden after two 404s is left off. */
export function viewTrack(track: HubTrack): HubTrack {
  const next: HubTrack = {
    ...track,
    photo: track.photo ? { ...track.photo } : null,
    contacts: (track.contacts ?? []).map((row) => ({ ...row })),
    meets: (track.meets ?? []).map((row) => ({ ...row })),
  };
  const verified = hubOverride(track.id, "lastVerified");
  if (verified?.value) next.lastVerified = verified.value;
  for (const field of LINK_FIELDS) {
    const state = hubOverride(track.id, field);
    if (!state) continue;
    if (state.hidden) (next as Record<string, unknown>)[field] = null;
    else if (state.value) (next as Record<string, unknown>)[field] = state.value;
  }
  const photo = hubOverride(track.id, "photo");
  if (photo?.hidden) next.photo = null;
  next.contacts = (next.contacts ?? []).map((row, index) => {
    const state = hubOverride(track.id, `contact:${index}`);
    return state?.hidden ? { ...row, hidden: true } : row;
  });
  return next;
}

export type StoredMeeting = {
  date: string;
  name: string | null;
  slug: string;
  country: string;
  code: string;
};

const seed = tracks as HubTrack[];

const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function trackMatchesMeeting(track: HubTrack, meeting: { name: string | null; slug: string }): boolean {
  const name = fold(meeting.name ?? "");
  const slug = fold(meeting.slug);
  const ours = fold(track.name);
  const id = fold(track.id);
  if (slug && (slug === id || slug === ours)) return true;
  if (name && ours && (name === ours || name.includes(ours) || ours.includes(name))) return true;
  return false;
}

export function nextRaceDays(track: HubTrack, meetings: StoredMeeting[]) {
  const seen = new Set<string>();
  const days = [];
  for (const meeting of meetings) {
    if (!trackMatchesMeeting(track, meeting)) continue;
    const key = `${meeting.date}|${meeting.slug}|${meeting.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    days.push({ date: meeting.date, name: meeting.name, slug: meeting.slug, country: meeting.country, code: meeting.code });
  }
  days.sort((a, b) => a.date.localeCompare(b.date) || a.slug.localeCompare(b.slug));
  return days;
}

function iso(offset: number) {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + offset);
  return at.toISOString().slice(0, 10);
}

/** Upcoming days already held in the FormFav index. This does not call FormFav. */
export function storedMeetings(days = 16): StoredMeeting[] {
  const out: StoredMeeting[] = [];
  for (let i = 0; i < days; i++) {
    const date = iso(i);
    const held = indexedMeetings(date);
    if (!held) continue;
    for (const meeting of held) {
      out.push({
        date,
        name: meeting.track,
        slug: meeting.slug,
        country: meeting.country,
        code: meeting.code as IndexCode,
      });
    }
  }
  return out;
}

function hasLink(track: HubTrack) {
  return [track.website, track.racingOffice, track.horsemen, track.conditionBook, track.stallApplication, track.stakes, track.association, track.bookkeeper, track.phone].some(Boolean);
}

export function filledLinkCount(rows: HubTrack[] = seed) {
  return rows.filter(hasLink).length;
}

/** Wikipedia titles carry a qualifier such as "(race track)" or "(casino)". The source URL stays on `sources`. */
const BREED_IDS = new Set(["thoroughbred", "quarter_horse", "paint", "appaloosa", "arabian"]);

export function publishedBreeds(track: { breeds?: string[]; breeds_source?: string }) {
  const breeds = (track.breeds ?? []).filter((breed) => BREED_IDS.has(breed));
  const source = typeof track.breeds_source === "string" && track.breeds_source.startsWith("https://") ? track.breeds_source : null;
  return { breeds, breedsSource: breeds.length ? source : null };
}

export function trackDisplayName(name: string) {
  const stripped = name.replace(/\s+\([^)]*\)\s*$/, "").trim();
  return stripped || name;
}

export function listHubTracks(query: string, meetings: StoredMeeting[], today: string) {
  const needle = fold(query);
  return seed
    .filter((track) => !needle || fold(track.name).includes(needle) || fold(track.city ?? "").includes(needle) || fold(track.state ?? "").includes(needle))
    .map((row) => viewTrack(row))
    .map((track) => ({
      id: track.id,
      name: trackDisplayName(track.name),
      city: track.city,
      state: track.state,
      surfaces: track.surfaces,
      ...publishedBreeds(track),
      photo: track.photo,
      sources: track.sources,
      lastVerified: track.lastVerified,
      meetWindow: meetWindow(track.meets, today),
      tv: trackTv(track.id),
      official_stream_url: officialStreamUrl(track.official_stream_url),
      nextRaceDays: nextRaceDays(track, meetings),
    }));
}

/** Confirmed 2027 windows, or an estimate derived from past official seasons. Not stored in the seed. */
export function publishedMeets(today: string) {
  return seed.map((track) => ({
    id: track.id,
    name: trackDisplayName(track.name),
    meetWindow: meetWindow(track.meets, today),
    tv: trackTv(track.id),
    official_stream_url: officialStreamUrl(track.official_stream_url),
  }));
}

function day(value: unknown) {
  return typeof value === "string" && value ? value.slice(0, 10) : null;
}

export function upcomingStakes(track: HubTrack, catalog: Catalog, today: string) {
  const stakes = [];
  for (const race of catalog.races) {
    const stored = race.track_id ? catalog.tracks.get(String(race.track_id)) : undefined;
    const name = String(stored?.name ?? "");
    if (!trackMatchesMeeting(track, { name, slug: String(stored?.slug ?? "") })) continue;
    const deadlines = (catalog.deadlinesByRace.get(String(race.id)) ?? [])
      .map((row) => ({ id: String(row.id), label: String(row.label ?? ""), dueOn: day(row.due_on) }))
      .filter((row) => row.dueOn && row.dueOn >= today);
    if (!deadlines.length) continue;
    deadlines.sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)));
    stakes.push({ id: String(race.id), name: String(race.name ?? ""), deadlines });
  }
  stakes.sort((a, b) => String(a.deadlines[0]?.dueOn).localeCompare(String(b.deadlines[0]?.dueOn)) || a.name.localeCompare(b.name));
  return stakes;
}

const contactFields = ["name", "phone", "email", "fax", "address", "hours"] as const;

/** Published contacts only. A blank field is left off the response. */
export function publicContacts(track: HubTrack) {
  return (track.contacts ?? [])
    .filter((row) => !row.hidden && row.role && row.sourceUrl && (row.phone || row.email || row.address))
    .map((row) => {
      const out: Record<string, string> = { role: row.role, sourceUrl: row.sourceUrl, lastVerified: row.lastVerified };
      for (const key of contactFields) {
        const value = row[key];
        if (typeof value === "string" && value.trim()) out[key] = value.trim();
      }
      return out;
    });
}

export function hubTrackDetail(id: string, catalog: Catalog, meetings: StoredMeeting[], today: string) {
  const found = seed.find((row) => row.id === id);
  if (!found) return null;
  const track = viewTrack(found);
  return {
    id: track.id,
    name: trackDisplayName(track.name),
    city: track.city,
    state: track.state,
    surfaces: track.surfaces,
    ...publishedBreeds(track),
    photo: track.photo,
    website: track.website,
    racingOffice: track.racingOffice,
    horsemen: track.horsemen,
    conditionBook: track.conditionBook,
    stallApplication: track.stallApplication,
    stakes: track.stakes,
    association: track.association,
    bookkeeper: track.bookkeeper,
    phone: track.phone,
    contacts: publicContacts(track),
    sources: track.sources,
    lastVerified: track.lastVerified,
    meetWindow: meetWindow(track.meets, today),
    tv: trackTv(track.id),
    official_stream_url: officialStreamUrl(track.official_stream_url),
    nextRaceDays: nextRaceDays(track, meetings),
    upcomingStakes: upcomingStakes(track, catalog, today),
  };
}

export { seed as hubTracks };
