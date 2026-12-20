/** YouTube uploads via playlistItems (1 unit). Search is not used. Embeds use YouTube's player only. */

export const YOUTUBE_CATEGORIES = ["workouts", "races", "sales", "shows", "handicapping"] as const;
export type YoutubeCategory = (typeof YOUTUBE_CATEGORIES)[number];

export type SeedChannel = {
  channelId: string;
  name: string;
  category: YoutubeCategory;
};

/**
 * Official channels whose embedding was checked with oEmbed on 2026-12-12 (HTTP 200).
 * The uploads playlist id is the channel id with UC replaced by UU.
 */
export const SEEDED_CHANNELS: readonly SeedChannel[] = [
  { channelId: "UCwfDNxjL1VPZ8iFyAVUQqZA", name: "Santa Anita Park", category: "workouts" },
  { channelId: "UCl3m4QcA2-gkGDl3KC9WqFQ", name: "AQHA Triple Crown Report", category: "shows" },
  { channelId: "UCYwI2K0zZuY9MjWZvN7e07g", name: "Ocala Breeders' Sales", category: "sales" },
  { channelId: "UC6wTFTarWdPSV0Gizg7JZhw", name: "RaceView Network", category: "races" },
  { channelId: "UCxRmRUB3kX-X-_9YsNFhq3g", name: "NYRA", category: "races" },
  { channelId: "UCjtpY_CgDJ2GNdRzlXdmiGA", name: "Kentucky Derby", category: "shows" },
  { channelId: "UC3bM6RsgOCI6IKlkzOglUPA", name: "Fasig-Tipton", category: "sales" },
  { channelId: "UC5OHLkjF6EHBqEwgwG7ip2Q", name: "Keeneland", category: "races" },
];

export function uploadsPlaylistId(channelId: string) {
  return channelId.startsWith("UC") ? `UU${channelId.slice(2)}` : "";
}

export type PlaylistVideo = {
  videoId: string;
  title: string;
  published: string;
  channelId: string;
  description: string;
};

export function playlistNextPageToken(json: unknown): string | null {
  const token = obj(json).nextPageToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

export function parsePlaylistItems(json: unknown): PlaylistVideo[] {
  const items = obj(json).items;
  if (!Array.isArray(items)) return [];
  const out: PlaylistVideo[] = [];
  for (const raw of items) {
    const snippet = obj(obj(raw).snippet);
    const resource = obj(snippet.resourceId);
    const videoId = resource.videoId;
    const title = snippet.title;
    const published = snippet.publishedAt;
    const channelId = snippet.channelId;
    const description = typeof snippet.description === "string" ? snippet.description : "";
    if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
    if (typeof title !== "string" || typeof published !== "string" || typeof channelId !== "string") continue;
    out.push({ videoId, title: title.slice(0, 200), published, channelId, description: description.slice(0, 8000) });
  }
  return out;
}

export function youtubeEmbedUrl(videoId: string) {
  return `https://www.youtube-nocookie.com/embed/${videoId}`;
}

export function oembedUrl(videoId: string) {
  return `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
}

/** 200 means the video still exists and YouTube will embed it. Anything else is dropped. */
export function embedStillThere(status: number) {
  return status === 200;
}
