/**
 * Official track YouTube channels whose race replays can be attached to horses.
 * Stayblz TV live channels are included, plus other official track channels that
 * post per-race replays or full-day broadcasts. Add a row here, or append JSON
 * through RACE_VIDEO_CHANNELS, to cover another track. Sales channels and
 * unofficial rebroadcasts are left out. Los Alamitos workout clips are never used.
 */
import { TV_CHANNELS, foldTrackName, tracksForChannel, type Breed } from "./tvChannels";

export type RaceVideoChannel = {
  id: string;
  name: string;
  handle: string | null;
  /** Display label, with · between tracks on a shared channel. */
  track: string;
  breed: Breed;
  /** Why this channel is on the list. */
  note: string;
};

const EXTRA_CHANNELS: readonly RaceVideoChannel[] = [
  { id: "UC57A1CdsDYQNwRCi7rwCESA", name: "Oaklawn Hot Springs", handle: "@OaklawnHotSprings", track: "Oaklawn Park", breed: "Thoroughbred", note: "Stakes replays and race-day shows" },
  { id: "UC283mFZQdF5R1N3-XErLcNg", name: "Tampa Bay Downs", handle: "@tampabaydowns7594", track: "Tampa Bay Downs", breed: "Thoroughbred", note: "Per-race replays and full-day streams" },
  { id: "UCG_9e0cpeuNLWVloQvol_Kw", name: "Fair Grounds NOLA", handle: "@fairgroundsnola", track: "Fair Grounds", breed: "Thoroughbred", note: "Race-day shows; match only with a race number or chapters" },
  { id: "UCP55Y2ZDvEXx4FAK2Tif7GA", name: "Golden Gate Fields", handle: "@GoldenGateFields", track: "Golden Gate Fields", breed: "Thoroughbred", note: "Historical per-race replays" },
  { id: "UCXjr9zieU89FXoNK5Q3jeHw", name: "Turfway Park", handle: "@turfwayparkvideos", track: "Turfway Park", breed: "Thoroughbred", note: "Per-race program videos" },
  { id: "UC2LuwLnkv3PGMnTqBgkNX2A", name: "Horseshoe Indianapolis", handle: "@HorseshoeIndianapolisRacing", track: "Horseshoe Indianapolis", breed: "Thoroughbred", note: "Per-race program videos" },
  { id: "UCcngRn-eGTAgYLwtV5T9pkA", name: "Race Charles Town", handle: "@racecharlestown5535", track: "Charles Town", breed: "Thoroughbred", note: "Stakes replays" },
  { id: "UCZZ-MYlkxvYp1b7FGKhZr-A", name: "Remington Park", handle: "@remingtonpark1174", track: "Remington Park", breed: "Thoroughbred", note: "Stakes replays" },
  { id: "UCB4LKkGLN0YwnOszaPzw0rQ", name: "Sam Houston Race Park", handle: "@samhoustonracepark6469", track: "Sam Houston Race Park", breed: "Thoroughbred", note: "Included so a later replay upload can match; current posts are previews" },
  { id: "UCigsMHlfBE4ERlFFBJ5HfTA", name: "Hawthorne Race Course", handle: "@HawthorneRaceCourse", track: "Hawthorne", breed: "Thoroughbred", note: "Included for race-day uploads" },
  { id: "UCFFLRPAXAma3IVypzIj9gvQ", name: "Ellis Park Racing", handle: "@EllisParkRacing", track: "Ellis Park", breed: "Thoroughbred", note: "Historical per-race live videos" },
  { id: "UC6bg5rawedLpHYGMB8SZszg", name: "Grants Pass Downs", handle: "@racingontherogue", track: "Grants Pass Downs", breed: "Quarter Horse", note: "Official per-race replays" },
  { id: "UCC3hF1F9MUXMaO7aoF_5acA", name: "Wyoming Horse Racing at Sweetwater Downs", handle: "@WyomingHorseRacing", track: "Sweetwater Downs", breed: "Quarter Horse", note: "Official full-day live streams and replays" },
  { id: "UCKiZJhmXC8puT_Q-P4fIwjw", name: "307 Horse Racing - Energy Downs", handle: "@307horseracing-energydowns6", track: "Energy Downs", breed: "Quarter Horse", note: "Official per-race replays and live race videos" },
  { id: "UCy2EiiztigQlV5m23T8IJtA", name: "Turf Paradise", handle: "@TurfParadiseArizona", track: "Turf Paradise", breed: "Thoroughbred", note: "Stakes and race highlights" },
  { id: "UCVe4Cuh-WQyeSQJUHj3xHYg", name: "Triple Crown - Ruidoso Downs", handle: "@TripleCrown-RuidosoDowns", track: "Ruidoso Downs", breed: "Quarter Horse", note: "Official Ruidoso Downs channel linked from the track" },
  { id: "UCXapd36GW6CM6P-l_ZPT4UQ", name: "Zia Park Casino Hotel & Racetrack", handle: "@ZiaParkCasino", track: "Zia Park", breed: "Thoroughbred", note: "Track channel; race video only when a title names the race" },
  { id: "UCjik52kCRn3mfG6kA7i6ypg", name: "Louisiana Downs", handle: "@louisianadowns", track: "Louisiana Downs", breed: "Thoroughbred", note: "Track channel" },
  { id: "UCpbvgHvbEPkXIy0Pd5uYyHw", name: "Retama Park", handle: "@retamapark2041", track: "Retama Park", breed: "Quarter Horse", note: "Track channel" },
  { id: "UCttaJhldQdSfQLc5zY2hkJw", name: "Delta Downs", handle: "@DeltaDowns", track: "Delta Downs", breed: "Thoroughbred", note: "Track channel" },
  { id: "UC27N8e5ohp1iMBaFbwtpxmQ", name: "Evangeline Downs", handle: "@EvangelineDowns", track: "Evangeline Downs", breed: "Thoroughbred", note: "Track channel" },
  { id: "UCDRF70vcaFvFOMoJ8gbLR3A", name: "Fonner Park", handle: "@FonnerPark", track: "Fonner Park", breed: "Thoroughbred", note: "Track channel" },
  { id: "UC4aZea9-wCb2oZcNsrHPCbQ", name: "Arapahoe Park", handle: "@ArapahoePark", track: "Arapahoe Park", breed: "Thoroughbred", note: "Track channel" },
  { id: "UCiXgH12SkUv9T1mp7mfplhw", name: "Colonial Downs", handle: "@ColonialDowns", track: "Colonial Downs", breed: "Thoroughbred", note: "Track channel" },
  { id: "UCjb5KkRO4c9NvGZ9j95yq7g", name: "Presque Isle Downs", handle: "@PresqueIsleDowns", track: "Presque Isle Downs", breed: "Thoroughbred", note: "Track channel" },
  { id: "UCc8BX6e9ylEOtceYcKSrZRw", name: "SunRay Park", handle: "@SunRayPark", track: "SunRay Park", breed: "Thoroughbred", note: "Track channel" },
];

const SKIP_TV = /horse sales/i;

function fromTv(): RaceVideoChannel[] {
  return TV_CHANNELS.filter((channel) => !SKIP_TV.test(channel.track)).map((channel) => ({
    id: channel.id,
    name: channel.name,
    handle: channel.handle,
    track: channel.track,
    breed: channel.breed,
    note: channel.streamsCards ? "Stayblz TV live channel" : "Stayblz TV replay channel",
  }));
}

function parseExtra(raw: string | undefined): RaceVideoChannel[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RaceVideoChannel[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== "object") continue;
      const item = row as Record<string, unknown>;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const track = typeof item.track === "string" ? item.track.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : track;
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(id) || !track) continue;
      const breed = item.breed === "Harness" || item.breed === "Quarter Horse" ? item.breed : "Thoroughbred";
      out.push({
        id,
        name: name.slice(0, 80) || track,
        handle: typeof item.handle === "string" ? item.handle : null,
        track: track.slice(0, 160),
        breed,
        note: typeof item.note === "string" ? item.note.slice(0, 160) : "Added through RACE_VIDEO_CHANNELS",
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Built-in official channels, then any extra rows from RACE_VIDEO_CHANNELS. */
export function raceVideoChannels(env: NodeJS.ProcessEnv = process.env): RaceVideoChannel[] {
  const seen = new Set<string>();
  const out: RaceVideoChannel[] = [];
  for (const channel of [...fromTv(), ...EXTRA_CHANNELS, ...parseExtra(env.RACE_VIDEO_CHANNELS)]) {
    if (seen.has(channel.id)) continue;
    seen.add(channel.id);
    out.push(channel);
  }
  return out;
}

export function raceVideoChannel(id: string, env: NodeJS.ProcessEnv = process.env): RaceVideoChannel | undefined {
  return raceVideoChannels(env).find((channel) => channel.id === id);
}

const TRACK_ALIASES: Record<string, string[]> = {
  aqueduct: ["aqueduct", "aqu"],
  belmont: ["belmont", "belmont park", "bel"],
  saratoga: ["saratoga", "saratoga race course", "sar"],
  "santa anita": ["santa anita", "santa anita park", "sa"],
  gulfstream: ["gulfstream", "gulfstream park", "gp"],
  churchill: ["churchill", "churchill downs", "cd"],
  "del mar": ["del mar", "dmr"],
  keeneland: ["keeneland", "kee"],
  "lone star": ["lone star", "lone star park", "ls"],
  "los alamitos": ["los alamitos", "los alamitos race course", "la"],
  "finger lakes": ["finger lakes", "fl"],
  emerald: ["emerald", "emerald downs", "emd"],
  "kentucky downs": ["kentucky downs", "kd"],
  canterbury: ["canterbury", "canterbury park", "cby"],
  woodbine: ["woodbine", "wo"],
  mohawk: ["mohawk", "woodbine mohawk park"],
  meadowlands: ["meadowlands", "med"],
  "red shores": ["red shores", "charlottetown", "cdp"],
  truro: ["truro", "truro raceway"],
  laurel: ["laurel", "laurel park", "lrl"],
  pimlico: ["pimlico", "pim"],
  parx: ["parx", "parx racing", "prx"],
  monmouth: ["monmouth", "monmouth park", "mth"],
  delaware: ["delaware", "delaware park", "del"],
  "century mile": ["century mile", "cmd"],
  oaklawn: ["oaklawn", "oaklawn park", "op"],
  "tampa bay downs": ["tampa bay downs", "tampa bay", "tampa", "tam"],
  "fair grounds": ["fair grounds", "fair grounds race course", "fg"],
  "golden gate": ["golden gate", "golden gate fields", "gg"],
  turfway: ["turfway", "turfway park", "tp"],
  "horseshoe indianapolis": ["horseshoe indianapolis", "indiana grand", "ind"],
  "charles town": ["charles town", "charles town races", "ct"],
  remington: ["remington", "remington park", "rp"],
  "sam houston": ["sam houston", "sam houston race park", "hou"],
  "prairie meadows": ["prairie meadows", "prm"],
  hawthorne: ["hawthorne", "hawthorne race course", "haw"],
  "ellis park": ["ellis park", "ellis", "elp"],
  "grants pass": ["grants pass", "grants pass downs", "racing on the rogue"],
  "wyoming downs": ["wyoming downs"],
  "sweetwater downs": ["sweetwater downs", "sweetwater"],
  "energy downs": ["energy downs", "307 horse racing"],
  thistledown: ["thistledown", "jack thistledown"],
  "turf paradise": ["turf paradise"],
  ruidoso: ["ruidoso", "ruidoso downs"],
  "zia park": ["zia park", "zia"],
  "louisiana downs": ["louisiana downs"],
  retama: ["retama", "retama park"],
  "delta downs": ["delta downs"],
  "evangeline downs": ["evangeline downs", "evangeline"],
  "fonner park": ["fonner park", "fonner"],
  "arapahoe park": ["arapahoe park", "arapahoe"],
  "colonial downs": ["colonial downs", "colonial"],
  "presque isle downs": ["presque isle downs", "presque isle"],
  "sunray park": ["sunray park", "sunray"],
  "gillespie county": ["gillespie county", "gillespie county fair", "gillespie"],
};

export function tracksForRaceChannel(channel: RaceVideoChannel): string[] {
  return channel.track
    .split(/[·,|/]/)
    .map((part) => part.replace(/\(.*?\)/g, " ").trim())
    .filter(Boolean);
}

/** Canonical key used to join a stored race track to a video. */
export function canonicalTrackKey(track: string): string {
  const folded = foldTrackName(track);
  if (!folded) return "";
  let best = "";
  let bestLen = 0;
  for (const [canonical, aliases] of Object.entries(TRACK_ALIASES)) {
    for (const alias of [canonical, ...aliases]) {
      if (alias.length < 4 && folded !== alias) continue;
      if (folded === alias || folded.startsWith(alias + " ") || folded.endsWith(" " + alias) || folded.includes(" " + alias + " ")) {
        if (alias.length > bestLen) {
          best = canonical;
          bestLen = alias.length;
        }
      }
    }
  }
  return best || folded;
}

export function channelCoversRaceTrack(channel: RaceVideoChannel, track: string): boolean {
  const wanted = canonicalTrackKey(track);
  if (!wanted) return false;
  return tracksForRaceChannel(channel).some((covered) => canonicalTrackKey(covered) === wanted);
}

export function raceChannelsForTrack(track: string, env: NodeJS.ProcessEnv = process.env): RaceVideoChannel[] {
  return raceVideoChannels(env).filter((channel) => channelCoversRaceTrack(channel, track));
}

/** Track named in a title, limited to the tracks this channel covers. */
export function trackNamedInText(channel: RaceVideoChannel, text: string): string | null {
  const folded = foldTrackName(text);
  if (!folded) return null;
  const covered = tracksForRaceChannel(channel);
  const hits: { track: string; len: number }[] = [];
  for (const track of covered) {
    const key = canonicalTrackKey(track);
    const aliases = TRACK_ALIASES[key] ?? [key];
    let bestLen = 0;
    for (const alias of [key, ...aliases, foldTrackName(track)]) {
      if (alias.length < 4) continue;
      if (folded === alias || folded.includes(alias)) bestLen = Math.max(bestLen, alias.length);
    }
    if (bestLen) hits.push({ track, len: bestLen });
  }
  if (hits.length === 1) return hits[0].track;
  if (hits.length > 1) {
    const label = foldTrackName(channel.track);
    if (folded === label || covered.every((track) => folded.includes(foldTrackName(track)))) {
      const first = hits
        .map((hit) => ({ ...hit, at: folded.indexOf(canonicalTrackKey(hit.track)) }))
        .filter((hit) => hit.at >= 0)
        .sort((a, b) => a.at - b.at || b.len - a.len)[0];
      // A channel label that lists every track is not a race title.
      if (folded === label || /·/.test(text)) return null;
      return first?.track ?? null;
    }
  }
  return covered.length === 1 ? covered[0] : null;
}

export { foldTrackName, tracksForChannel };
