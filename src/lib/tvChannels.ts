/**
 * STAYBLZ TV — the official racetrack YouTube channels shown on the TV page.
 *
 * Checked 2026-11-23: each id was resolved from the track's own handle or website link, and the
 * channel was active (recent uploads). `streamsCards` = the track streams live racing on YouTube
 * (whole cards or big race days), so it can show up under Live; the others post race replays and
 * highlights only. Tracks with no official, active channel (or one with only marketing videos) are left out.
 *
 * Extra channels can be added without a code change through TV_YOUTUBE_CHANNELS, and the whole
 * list can be turned off with TV_YOUTUBE_DEFAULTS=off (see lib/youtubeFeed.ts).
 */
export type Breed = "Thoroughbred" | "Quarter Horse" | "Harness";

export interface TvChannel {
  id: string;
  /** The YouTube handle, for people maintaining this list. */
  handle: string | null;
  /** What the page calls the channel. */
  name: string;
  /** The track(s) it covers. */
  track: string;
  breed: Breed;
  streamsCards: boolean;
}

export const TV_CHANNELS: readonly TvChannel[] = [
  // Live racing on YouTube
  { id: "UCzU39Vjjyv2_SXipboFPAsQ", handle: "@losalqh", name: "Los Alamitos", track: "Los Alamitos Race Course", breed: "Quarter Horse", streamsCards: true },
  { id: "UC7NsS9H61hQ51JLeaHHeivA", handle: "@delmarracing", name: "Del Mar", track: "Del Mar", breed: "Thoroughbred", streamsCards: true },
  { id: "UCxRmRUB3kX-X-_9YsNFhq3g", handle: "@TheNYRA", name: "NYRA", track: "Aqueduct · Belmont · Saratoga", breed: "Thoroughbred", streamsCards: true },
  { id: "UCCFE0waoK25hBQJ9qdqRj-A", handle: "@LoneStarPark", name: "Lone Star Park", track: "Lone Star Park", breed: "Thoroughbred", streamsCards: true },
  { id: "UCrz1qpBkxIfPzgirQwLMgtw", handle: "@FingerLakesRacetrack", name: "Finger Lakes", track: "Finger Lakes", breed: "Thoroughbred", streamsCards: true },
  { id: "UCWO_eO7rvP4q_cMp-RAeS2g", handle: "@emeralddowns", name: "Emerald Downs", track: "Emerald Downs", breed: "Thoroughbred", streamsCards: true },
  { id: "UCG0_hb2Wn162aTByGP2dDlw", handle: "@kydownsracing", name: "Kentucky Downs", track: "Kentucky Downs", breed: "Thoroughbred", streamsCards: true },
  { id: "UCbmRDQAke5nnEihWtAgZ8pg", handle: "@canterburypark", name: "Canterbury Park", track: "Canterbury Park", breed: "Thoroughbred", streamsCards: true },
  { id: "UC5OHLkjF6EHBqEwgwG7ip2Q", handle: "@keenelandofficial", name: "Keeneland", track: "Keeneland", breed: "Thoroughbred", streamsCards: true },
  { id: "UCloGJKtSzBFf1nKsUw6Jhhw", handle: "@wyomingdowns307", name: "Wyoming Downs", track: "Wyoming Downs", breed: "Quarter Horse", streamsCards: true },
  { id: "UCC3hF1F9MUXMaO7aoF_5acA", handle: "@WyomingHorseRacing", name: "Wyoming Horse Racing at Sweetwater Downs", track: "Sweetwater Downs", breed: "Quarter Horse", streamsCards: true },
  { id: "UCNhciVK31Coupj7VpFrQSZA", handle: "@thistledownracino", name: "JACK Thistledown", track: "Thistledown", breed: "Thoroughbred", streamsCards: true },
  { id: "UCib1mm9TwPX1G-tc3EsVFoA", handle: "@PrairieMeadowsLiveRacing", name: "Prairie Meadows Live Racing", track: "Prairie Meadows", breed: "Thoroughbred", streamsCards: true },
  { id: "UC0RagnaQvFUM5BJUCIxWKow", handle: null, name: "Woodbine", track: "Woodbine · Mohawk", breed: "Thoroughbred", streamsCards: true },
  { id: "UCnsKaOapfK9PHDaSxGnynhA", handle: "@MeadowlandsRacetrack", name: "Meadowlands", track: "Meadowlands", breed: "Harness", streamsCards: true },
  { id: "UCkhBqbxs8CbO-vYxKROF73g", handle: "@RedShoresRacetrack", name: "Red Shores", track: "Red Shores (Charlottetown)", breed: "Harness", streamsCards: true },
  { id: "UCYXo5h4lHOg3PaiZPUmjr1g", handle: "@TruroRaceway", name: "Truro Raceway", track: "Truro Raceway", breed: "Harness", streamsCards: true },
  // Replays and highlights only (live racing goes to FanDuel TV / TVG / the track's own site)
  { id: "UCe3xqxd95jp8W6m_O93L-hg", handle: "@GulfstreamParkRacing", name: "Gulfstream Park", track: "Gulfstream Park", breed: "Thoroughbred", streamsCards: false },
  { id: "UCjtpY_CgDJ2GNdRzlXdmiGA", handle: "@KentuckyDerby", name: "Churchill Downs", track: "Churchill Downs (Kentucky Derby)", breed: "Thoroughbred", streamsCards: false },
  { id: "UCwfDNxjL1VPZ8iFyAVUQqZA", handle: null, name: "Santa Anita", track: "Santa Anita Park", breed: "Thoroughbred", streamsCards: false },
  { id: "UCZPwm5nBXbeRLYA5QB1OZaQ", handle: "@MarylandRacing", name: "Maryland Racing", track: "Laurel Park · Pimlico", breed: "Thoroughbred", streamsCards: false },
  { id: "UCyw6y9RUXwdU6vQx9bILvHg", handle: "@OfficialParxRacing", name: "Parx Racing", track: "Parx", breed: "Thoroughbred", streamsCards: false },
  { id: "UCRM026djgG4bvetWOWsR1Og", handle: "@MonmouthPark", name: "Monmouth Park", track: "Monmouth Park", breed: "Thoroughbred", streamsCards: false },
  { id: "UCTgvWN_n-Qk0v5Qtebvq7Mw", handle: null, name: "Delaware Park", track: "Delaware Park", breed: "Thoroughbred", streamsCards: false },
  { id: "UCXV1TTnYiXpUeAQi68YnQ9g", handle: "@CenturyMile", name: "Century Mile", track: "Century Mile", breed: "Thoroughbred", streamsCards: false },
  // Horse sales (boss, 2026-11-29: "add the Keeneland sales … and Fasig-Tipton"). Keeneland's channel above already
  // carries its sale livestreams. Fasig-Tipton posts every notable sale (checked 2026-11-30: active, sale clips from
  // the November Sale 2026-11-12); its live sale broadcasts are on its own website.
  { id: "UC3bM6RsgOCI6IKlkzOglUPA", handle: "@FasigTiptonCo", name: "Fasig-Tipton", track: "Horse sales · Saratoga · Kentucky", breed: "Thoroughbred", streamsCards: false },
];

const BY_ID = new Map(TV_CHANNELS.map((c) => [c.id, c]));

export function tvChannel(id: string): TvChannel | undefined {
  return BY_ID.get(id);
}

/** Fold a track or channel label for matching. */
export function foldTrackName(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const TRACK_ALIASES: Record<string, string[]> = {
  aqueduct: ["aqueduct", "aqu"],
  belmont: ["belmont", "belmont park", "bel"],
  saratoga: ["saratoga", "saratoga race course", "sar"],
  "santa anita": ["santa anita", "santa anita park", "sa"],
  "gulfstream": ["gulfstream", "gulfstream park", "gp"],
  "churchill": ["churchill", "churchill downs", "cd"],
  "del mar": ["del mar", "dmr"],
  keeneland: ["keeneland", "kee"],
  "lone star": ["lone star", "lone star park", "ls"],
  "los alamitos": ["los alamitos", "los alamitos race course", "la"],
  "finger lakes": ["finger lakes", "fl"],
  "emerald": ["emerald", "emerald downs", "emd"],
  "kentucky downs": ["kentucky downs", "kd"],
  canterbury: ["canterbury", "canterbury park", "cby"],
  woodbine: ["woodbine", "wo"],
  mohawk: ["mohawk"],
  meadowlands: ["meadowlands", "med"],
  "red shores": ["red shores", "charlottetown"],
  truro: ["truro", "truro raceway"],
  laurel: ["laurel", "laurel park", "lrl"],
  pimlico: ["pimlico", "pim"],
  parx: ["parx", "parx racing", "prx"],
  monmouth: ["monmouth", "monmouth park", "mth"],
  delaware: ["delaware", "delaware park", "del"],
  "century mile": ["century mile", "cmd"],
  "wyoming downs": ["wyoming downs"],
  "sweetwater downs": ["sweetwater downs", "sweetwater"],
  thistledown: ["thistledown", "jack thistledown"],
  "prairie meadows": ["prairie meadows", "prm"],
};

function aliasKeys(folded: string): string[] {
  const keys = new Set<string>([folded]);
  for (const [canonical, aliases] of Object.entries(TRACK_ALIASES)) {
    const names = [canonical, ...aliases];
    if (names.some((name) => folded === name || folded.startsWith(name + " ") || folded.endsWith(" " + name))) {
      keys.add(canonical);
      for (const alias of aliases) keys.add(alias);
    }
  }
  return [...keys];
}

/** Track names a TV channel covers. NYRA covers Aqueduct, Belmont, and Saratoga. */
export function tracksForChannel(channel: TvChannel): string[] {
  return channel.track
    .split(/[·,|/]/)
    .map((part) => part.replace(/\(.*?\)/g, " ").trim())
    .filter(Boolean);
}

export function channelCoversTrack(channel: TvChannel, track: string): boolean {
  const wanted = foldTrackName(track);
  if (!wanted) return false;
  const wantedKeys = aliasKeys(wanted);
  for (const covered of tracksForChannel(channel)) {
    const folded = foldTrackName(covered);
    if (!folded) continue;
    if (wanted === folded || wanted.startsWith(folded + " ") || folded.startsWith(wanted + " ")) return true;
    const coveredKeys = aliasKeys(folded);
    if (wantedKeys.some((key) => coveredKeys.includes(key) && key.length >= 4)) return true;
  }
  return false;
}

/** Channel ids whose listed tracks include this race track. Sales channels are left out. */
export function channelIdsForTrack(track: string): string[] {
  return TV_CHANNELS.filter((channel) => !/horse sales/i.test(channel.track) && channelCoversTrack(channel, track)).map((channel) => channel.id);
}
