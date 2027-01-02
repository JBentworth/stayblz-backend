/**
 * Official track-site video that Stayblz does not embed.
 * A YouTube or other public video id on the track site is indexed separately.
 * Site-hosted players (Wowza, Vimeo, Livestream, BoxCast, custom HLS) stay outbound links.
 */
import { canonicalTrackKey } from "./raceVideoChannels";

export type SiteWatch = {
  track: string;
  trackKey: string;
  label: string;
  url: string;
  provider: string;
  kind: "live" | "replays" | "live_and_replays";
  embedPermissionCandidate: boolean;
  note: string;
};

const SITE_WATCH: readonly SiteWatch[] = [
  {
    track: "Sweetwater Downs",
    trackKey: "sweetwater downs",
    label: "Watch on Sweetwater Downs's site",
    url: "https://www.horsepalace.win/live-racing",
    provider: "Wix site player",
    kind: "live",
    embedPermissionCandidate: false,
    note: "Race-day streams are also on the official YouTube channel @WyomingHorseRacing. The Horse Palace page remains an outbound link.",
  },
  {
    track: "Grants Pass Downs",
    trackKey: "grants pass",
    label: "Watch on Grants Pass Downs's site",
    url: "https://racingontherogue.org/live-stream",
    provider: "Wowza",
    kind: "live",
    embedPermissionCandidate: true,
    note: "The live page embeds a Wowza player. Per-race replays are on the official YouTube channel.",
  },
  {
    track: "Los Alamitos",
    trackKey: "los alamitos",
    label: "Watch on Los Alamitos's site",
    url: "https://www.losalamitos.com/",
    provider: "track website",
    kind: "live_and_replays",
    embedPermissionCandidate: false,
    note: "The track site also streams cards. Official YouTube VODs are the indexed source.",
  },
  {
    track: "Wyoming Downs",
    trackKey: "wyoming downs",
    label: "Watch on Wyoming Downs's site",
    url: "https://wydowns.com/",
    provider: "track website",
    kind: "live",
    embedPermissionCandidate: true,
    note: "Live cards are also on the official YouTube channel @wyomingdowns307.",
  },
];

export function siteWatchForTrack(track: string | null | undefined): SiteWatch | null {
  const key = canonicalTrackKey(track ?? "");
  if (!key) return null;
  return SITE_WATCH.find((row) => row.trackKey === key || canonicalTrackKey(row.track) === key) ?? null;
}

export function siteWatchCatalog(): SiteWatch[] {
  return [...SITE_WATCH];
}
