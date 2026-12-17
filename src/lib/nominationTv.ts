/**
 * Which nominations-hub tracks have a STAYBLZ TV channel.
 * The channel list lives in lib/tvChannels.ts. This map only joins a hub track id to that channel.
 * A track with no official channel is omitted, including when several tracks share one channel.
 */
import { tvChannel } from "./tvChannels";

const TRACK_CHANNELS: Readonly<Record<string, string>> = {
  "los-alamitos": "UCzU39Vjjyv2_SXipboFPAsQ",
  "del-mar": "UC7NsS9H61hQ51JLeaHHeivA",
  belmont: "UCxRmRUB3kX-X-_9YsNFhq3g",
  saratoga: "UCxRmRUB3kX-X-_9YsNFhq3g",
  "lone-star": "UCCFE0waoK25hBQJ9qdqRj-A",
  "finger-lakes-gaming-and-race-track": "UCrz1qpBkxIfPzgirQwLMgtw",
  "emerald-downs": "UCWO_eO7rvP4q_cMp-RAeS2g",
  "kentucky-downs": "UCG0_hb2Wn162aTByGP2dDlw",
  "canterbury-park": "UCbmRDQAke5nnEihWtAgZ8pg",
  keeneland: "UC5OHLkjF6EHBqEwgwG7ip2Q",
  "meadowlands-racetrack": "UCnsKaOapfK9PHDaSxGnynhA",
  gulfstream: "UCe3xqxd95jp8W6m_O93L-hg",
  "churchill-downs": "UCjtpY_CgDJ2GNdRzlXdmiGA",
  "santa-anita": "UCwfDNxjL1VPZ8iFyAVUQqZA",
  "laurel-park-race-track": "UCZPwm5nBXbeRLYA5QB1OZaQ",
  pimlico: "UCZPwm5nBXbeRLYA5QB1OZaQ",
  "parx-casino-and-racing": "UCyw6y9RUXwdU6vQx9bILvHg",
  "monmouth-park-racetrack": "UCRM026djgG4bvetWOWsR1Og",
  "delaware-park-casino": "UCTgvWN_n-Qk0v5Qtebvq7Mw",
};

export type TrackTv = { channelId: string; name: string };

/** The STAYBLZ TV channel for this hub track, or null when TV has no feed for it. */
export function trackTv(trackId: string): TrackTv | null {
  const channelId = TRACK_CHANNELS[trackId];
  if (!channelId) return null;
  const channel = tvChannel(channelId);
  if (!channel) return null;
  return { channelId: channel.id, name: channel.name };
}

/** An https page on the track's own site. Anything else stays null. */
export function officialStreamUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.toString();
}
