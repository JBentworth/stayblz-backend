import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { featureAccess } from "../lib/billing/engine";
import { tvSettings, youtubeEmbed } from "../lib/tv";
import { CHANNEL_ID, youtubeChannels } from "../lib/youtubeFeed";
import { youtubeBroadcasts, youtubeStatus } from "../lib/youtubeLive";
import { rememberUser } from "../lib/userCache";
import { broadcastHorseName, chooseMatch, horseSlug, type MatchHorse } from "../lib/workoutMatch";
import { loadHorses } from "../lib/workoutIngest";

/**
 * STAYBLZ TV (signed-in only).
 *  - GET /status            what is on: live, upcoming or off air, plus every track channel live on
 *                           YouTube right now (latest start first), the next scheduled one and the latest
 *                           finished broadcast. Never includes the featured stream's address.
 *  - GET /playback          the featured broadcast (our own stream, TV_ON_AIR) while live. Behind the
 *                           STAYBLZ TV Pass when paywalls are on.
 *  - GET /playback?channel= a track's live YouTube stream. Free for every member: YouTube's terms don't
 *                           allow charging for access to YouTube videos.
 *  - GET /youtube           past broadcasts and replays from the track channels (lib/youtubeFeed.ts).
 * Settings: lib/tv.ts (featured broadcast), lib/youtubeLive.ts (YOUTUBE_API_KEY), lib/tvChannels.ts.
 */
const router = Router();
router.use(requireAuth);

const earliest = (...times: (string | null)[]) => times.filter((t): t is string => !!t).sort()[0] ?? null;

function horseOnTitle(title: string | null | undefined, horses: MatchHorse[]) {
  const horse_name = title ? broadcastHorseName(title) : null;
  if (!horse_name) return { horse_name: null, horseId: null, horseSlug: null };
  const match = chooseMatch({ name: horse_name }, horses);
  if (match.status !== "suggested" || !match.horse) return { horse_name, horseId: null, horseSlug: null };
  return { horse_name, horseId: match.horse.id, horseSlug: horseSlug(match.horse.name) };
}

async function horsesForTitles(titles: (string | null | undefined)[]) {
  if (!titles.some((title) => title && broadcastHorseName(title))) return [];
  return loadHorses();
}

// access: whether this person may watch the featured broadcast (always true while paywalls are off).
router.get(
  "/status",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    const started = Date.now();
    const body = await rememberUser(user.id, `tv-status:${user.role}`, async () => {
      const featured = tvSettings();
      const [access, yt] = await Promise.all([featureAccess(user, "tv.watch"), youtubeStatus()]);
      const featuredLive = featured.state === "live";
      const state = featuredLive || yt.live.length ? "live" : featured.state === "upcoming" || yt.upcoming ? "upcoming" : "off_air";
      // The featured broadcast's own "next" time wins over a track's when it is sooner.
      const startsAt = state === "upcoming" ? earliest(featured.startsAt, yt.upcoming?.startsAt ?? null) : null;
      const title =
        state === "live"
          ? featuredLive
            ? featured.title
            : yt.live[0].title
          : state === "upcoming"
            ? startsAt === featured.startsAt
              ? featured.title
              : yt.upcoming?.title ?? null
            : null;
      return {
        state,
        title,
        startsAt,
        access: { allowed: access.allowed, reason: access.reason, plan: "tv_monthly" },
        featured: featuredLive,
        // Track streams are free, so their video ids may be listed (for thumbnails); the featured stream's address never is.
        live: yt.live.map(({ channelId, channelName, track, videoId, title, startedAt, viewers }) => ({ channelId, channelName, track, videoId, title, startedAt, viewers })),
        upcoming: yt.upcoming && { channelId: yt.upcoming.channelId, channelName: yt.upcoming.channelName, title: yt.upcoming.title, startsAt: yt.upcoming.startsAt },
        latest: yt.latest,
      };
    }, 30_000);
    res.set("Server-Timing", `tv-status;dur=${Date.now() - started}`);
    res.json(body);
  }),
);

router.get(
  "/playback",
  asyncRoute(async (req, res) => {
    const channel = req.query.channel;
    if (channel !== undefined) {
      if (typeof channel !== "string" || !CHANNEL_ID.test(channel) || !youtubeChannels().includes(channel)) {
        res.status(404).json({ code: "unknown_channel", error: "That channel isn't on STAYBLZ TV." });
        return;
      }
      const now = (await youtubeStatus()).live.find((l) => l.channelId === channel);
      if (!now) {
        res.status(409).json({ code: "off_air", error: "This track isn't live right now." });
        return;
      }
      res.json({
        url: youtubeEmbed(`https://www.youtube.com/watch?v=${now.videoId}`),
        title: now.title,
        kind: "embed",
        embeddable: now.embeddable,
        watchUrl: `https://www.youtube.com/watch?v=${now.videoId}`,
        ...horseOnTitle(now.title, await horsesForTitles([now.title])),
      });
      return;
    }
    const { state, title, streamUrl, kind } = tvSettings();
    // The featured stream is only handed out to people with the STAYBLZ TV Pass (when paywalls are on).
    const access = await featureAccess((req as AuthenticatedRequest).user, "tv.watch");
    if (!access.allowed) {
      res.status(402).json({ code: "subscription_required", plan: "tv_monthly", error: "Live races need the STAYBLZ TV Pass." });
      return;
    }
    if (state !== "live" || !streamUrl) {
      res.status(409).json({ code: "off_air", error: "Nothing is on air right now." });
      return;
    }
    res.json({ url: streamUrl, title, kind, ...horseOnTitle(title, await horsesForTitles([title])) });
  }),
);

router.get("/youtube", async (_req, res) => {
  const { failed, channels, videos } = await youtubeBroadcasts();
  if (failed) {
    res.status(502).json({ error: "YouTube replays couldn't be loaded right now." });
    return;
  }
  const horses = await horsesForTitles(videos.map((video) => video.title));
  res.json({ channels, videos: videos.map((video) => ({ ...video, ...horseOnTitle(video.title, horses) })) });
});

export default router;
