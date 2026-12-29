/**
 * Nominations hub track pages. City, state, and surfaces come from the English Wikipedia with the
 * article URL kept on `sources`. Photos are Wikimedia Commons files whose licence is CC BY, CC BY-SA,
 * CC0, or public domain. Horsemen links were read from each track's own site (robots.txt, then the page,
 * one request about every 2 seconds, user agent StayblzNominations/1.0). A field that was not found is
 * null. Odds are not stored.
 */
import tracks from "../data/nominationHubTracks.json";
import type { Catalog } from "./nominations";
import { trackSeasons, type SeasonRace } from "./nominationSeason";
import { cleanRaceName, trackKey } from "./nominationLabels";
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

export type HubTrack = {
  id: string;
  name: string;
  city: string | null;
  state: string | null;
  surfaces: string[] | null;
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

/** Match a Claim Game track name to a hub track. A short name such as Mahoning Valley matches the stored full name. */
export function hubTrackByName(name: string): HubTrack | null {
  const needle = fold(name);
  if (!needle) return null;
  const found = seed.find((track) => trackMatchesMeeting(track, { name, slug: needle }));
  return found ? viewTrack(found) : null;
}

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
export function trackDisplayName(name: string) {
  const stripped = name.replace(/\s+\([^)]*\)\s*$/, "").trim();
  return stripped || name;
}

export function listHubTracks(query: string, meetings: StoredMeeting[]) {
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
      photo: track.photo,
      sources: track.sources,
      lastVerified: track.lastVerified,
      nextRaceDays: nextRaceDays(track, meetings),
    }))
    .filter((track, _index, all) => all.findIndex((item) => trackKey(item.name, item.state) === trackKey(track.name, track.state)) === _index);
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
    stakes.push({ id: String(race.id), name: cleanRaceName(race.name, race.year, name), deadlines });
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
    nextRaceDays: nextRaceDays(track, meetings),
    upcomingStakes: upcomingStakes(track, catalog, today),
    ...seasonBoard(track, catalog, today),
  };
}

function seasonBoard(track: HubTrack, catalog: Catalog, today: string) {
  const races: SeasonRace[] = [];
  for (const race of catalog.races) {
    const stored = race.track_id ? catalog.tracks.get(String(race.track_id)) : undefined;
    if (!trackMatchesMeeting(track, { name: String(stored?.name ?? ""), slug: String(stored?.slug ?? "") })) continue;
    races.push({
      id: race.id,
      name: cleanRaceName(race.name, race.year, stored?.name),
      year: race.year,
      race_date_start: race.race_date_start,
      race_date_end: race.race_date_end,
      trials_text: race.trials_text,
      finals_text: race.finals_text,
      form_url: race.form_url,
      purse_added_cents: race.purse_added_cents,
      purse_estimated_cents: race.purse_estimated_cents,
      deadlines: catalog.deadlinesByRace.get(String(race.id)) ?? [],
    });
  }
  const board = trackSeasons(races, today);
  return { defaultSeason: board.defaultYear, seasons: board.seasons };
}

export { seed as hubTracks };
