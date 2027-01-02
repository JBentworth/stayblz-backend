// Full-day broadcast timestamp matching, day/night cards, and site-watch links.
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
const { matchBroadcastUpload, cardSessionOfRace, raceRunSeconds, isFullDayBroadcast } = require("../dist/lib/raceVideoBroadcast");
const { parseRaceUpload } = require("../dist/lib/raceVideoMatch");
const { raceVideoChannel, raceVideoChannels } = require("../dist/lib/raceVideoChannels");
const { siteWatchForTrack } = require("../dist/lib/raceVideoSiteWatch");
const { US_RACE_VIDEO_INVENTORY } = require("../dist/lib/usRaceVideoInventory");
const { findVideo } = require("../dist/lib/raceVideoLookup");

const losAl = "UCzU39Vjjyv2_SXipboFPAsQ";
const channel = () => raceVideoChannel(losAl);

const nightUpload = {
  videoId: "UHPQZOhxzw8",
  channelId: losAl,
  title: "Los Alamitos NIGHTTIME Live Stream - OPENING NIGHT OF THE NEW MEET! Saturday, December 26",
  description: "Our new meet kicks off on Saturday with 9-races on tap. First post is 5:45 PM.",
  publishedAt: "2026-12-27T05:53:53.000Z",
  durationSec: 15840,
  actualStartTime: "2026-12-27T01:20:00.000Z",
};

const nightRaces = [
  { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 1, startTime: "2026-12-27T01:45:00+00:00", distance: "905m" },
  { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 2, startTime: "2026-12-27T02:13:10+00:00", distance: "914m" },
  { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 9, startTime: "2026-12-27T05:13:00+00:00", distance: "320m" },
];

test("Los Alamitos nighttime titles are full-day broadcasts and are not skipped", () => {
  assert.equal(isFullDayBroadcast(nightUpload.title, nightUpload.durationSec), true);
  assert.deepEqual(parseRaceUpload(nightUpload), []);
});

test("computed offsets use the VOD start and stay inside the duration", () => {
  const rows = matchBroadcastUpload(nightUpload, channel(), nightRaces);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].raceNumber, 1);
  assert.equal(rows[0].startSec, 25 * 60 - 45);
  assert.equal(rows[0].session, "night");
  assert.equal(rows[0].confidence, 0.62);
  assert.equal(rows[1].confidence, 0.8);
  assert.ok(rows[0].endSec > rows[0].startSec);
  assert.ok(rows[2].endSec <= nightUpload.durationSec);
});

test("a chapter timestamp beats a computed post-time offset", () => {
  const rows = matchBroadcastUpload(
    {
      ...nightUpload,
      description: "12:00 Race 1\n40:00 Race 2",
    },
    channel(),
    nightRaces,
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].startSec, 720);
  assert.equal(rows[0].confidence, 0.85);
  assert.match(rows[0].matchReason, /chapter/);
});

test("no actual start time means no computed timestamps", () => {
  const rows = matchBroadcastUpload({ ...nightUpload, actualStartTime: null }, channel(), nightRaces);
  assert.deepEqual(rows, []);
});

test("a window outside the VOD or a reversed race order is dropped", () => {
  const outside = matchBroadcastUpload(nightUpload, channel(), [
    { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 1, startTime: "2026-12-27T00:10:00+00:00", distance: "905m" },
  ]);
  assert.deepEqual(outside, []);
  const reversed = matchBroadcastUpload(nightUpload, channel(), [
    { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 1, startTime: "2026-12-27T03:00:00+00:00", distance: "905m" },
    { raceDate: "2026-12-26", track: "Los Alamitos", raceNumber: 2, startTime: "2026-12-27T02:00:00+00:00", distance: "905m" },
  ]);
  assert.deepEqual(reversed, []);
});

test("day and night cards on the same date stay on their own session", () => {
  assert.equal(cardSessionOfRace("Los Alamitos", "2026-12-13T20:30:00+00:00"), "day");
  assert.equal(cardSessionOfRace("Los Alamitos", "2026-12-14T01:40:00+00:00"), "night");
  const dayUpload = {
    videoId: "xNg6ao_fjY8",
    channelId: losAl,
    title: "Live Stream of Winter Meet CLOSING DAY - Sunday, December 13",
    description: "It's Closing Day of the Winter Meet! 11 races",
    publishedAt: "2026-12-14T01:14:59.000Z",
    durationSec: 19283,
    actualStartTime: "2026-12-13T19:50:00.000Z",
  };
  const rows = matchBroadcastUpload(dayUpload, channel(), [
    { raceDate: "2026-12-13", track: "Los Alamitos Race Course", raceNumber: 9, startTime: "2026-12-13T23:35:00+00:00", distance: "1106m" },
    { raceDate: "2026-12-13", track: "Los Alamitos", raceNumber: 1, startTime: "2026-12-14T01:40:00+00:00", distance: "796m" },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].raceNumber, 9);
  assert.equal(rows[0].session, "day");
});

test("NYRA shared broadcasts still need the track in the title", () => {
  const nyra = raceVideoChannel("UCxRmRUB3kX-X-_9YsNFhq3g");
  const rows = matchBroadcastUpload(
    {
      videoId: "bMQmkjJZ3Sw",
      channelId: nyra.id,
      title: "America's Day at the Races - Friday, January 1, 2027",
      description: "",
      publishedAt: "2027-01-01T23:24:19.000Z",
      durationSec: 24001,
      actualStartTime: "2027-01-01T17:00:00.000Z",
    },
    nyra,
    [{ raceDate: "2027-01-01", track: "Aqueduct", raceNumber: 1, startTime: "2027-01-01T18:00:00.000Z", distance: "6f" }],
  );
  assert.deepEqual(rows, []);
});

test("quarter-horse distances get a shorter finish window", () => {
  assert.equal(raceRunSeconds("274m"), 75);
  assert.equal(raceRunSeconds("6f"), 130);
  assert.ok(raceRunSeconds("1609m") > 100);
});

test("site-hosted players stay outbound links", () => {
  const sweetwater = siteWatchForTrack("Sweetwater Downs");
  assert.equal(sweetwater.url, "https://www.horsepalace.win/live-racing");
  assert.equal(sweetwater.embedPermissionCandidate, false);
  const grants = siteWatchForTrack("Grants Pass");
  assert.equal(grants.provider, "Wowza");
  assert.equal(siteWatchForTrack("Gulfstream Park"), null);
});

test("the inventory lists official channels and tracks with no usable YouTube source", () => {
  const losAlRow = US_RACE_VIDEO_INVENTORY.find((row) => row.track === "Los Alamitos");
  assert.equal(losAlRow.channelId, losAl);
  assert.equal(losAlRow.videoClass, "full_day");
  const sweetwater = US_RACE_VIDEO_INVENTORY.find((row) => row.track === "Sweetwater Downs");
  assert.equal(sweetwater.licensingOnly, false);
  assert.equal(sweetwater.channelId, "UCC3hF1F9MUXMaO7aoF_5acA");
  const ids = new Set(raceVideoChannels().map((row) => row.id));
  assert.equal(ids.has("UC6bg5rawedLpHYGMB8SZszg"), true);
  assert.equal(ids.has("UCloGJKtSzBFf1nKsUw6Jhhw"), true);
  assert.equal(ids.has("UCC3hF1F9MUXMaO7aoF_5acA"), true);
  const sweetwaterRow = US_RACE_VIDEO_INVENTORY.find((row) => row.track === "Sweetwater Downs");
  assert.equal(sweetwaterRow.channelId, "UCC3hF1F9MUXMaO7aoF_5acA");
});

test("Wyoming Downs word-number chapters and Grants Pass per-race titles parse", () => {
  const { parseRaceChapters } = require("../dist/lib/youtubeRaceChapters");
  const chapters = parseRaceChapters("0:00 Intro\n12:30 Race one trials\n28:00 Race two");
  assert.equal(chapters[0].raceNumber, 1);
  assert.equal(chapters[1].raceNumber, 2);
  const grants = parseRaceUpload({
    videoId: "grantspass1",
    channelId: "UC6bg5rawedLpHYGMB8SZszg",
    title: "Race 9 - Monday, October 12, 2026 (Grants Pass Distaff Stakes)",
    description: "",
    publishedAt: "2026-10-12T23:00:00.000Z",
    durationSec: 90,
  });
  assert.equal(grants[0].raceNumber, 9);
  assert.equal(grants[0].raceDate, "2026-10-12");
  assert.equal(grants[0].sourceType, "per_race_replay");
  const wyoming = matchBroadcastUpload(
    {
      videoId: "wyomingvod1",
      channelId: "UCloGJKtSzBFf1nKsUw6Jhhw",
      title: "Wyoming Downs, Live Horse Racing, August 9, 2026",
      description: "0:00 Gates\n45:00 Race one trials\n1:10:00 Race two",
      publishedAt: "2026-08-10T00:37:27.000Z",
      durationSec: 14400,
    },
    raceVideoChannel("UCloGJKtSzBFf1nKsUw6Jhhw"),
    [],
  );
  assert.equal(wyoming.length, 2);
  assert.equal(wyoming[0].startSec, 2700);
});

test("embedding-disabled uploads stay out of the library", () => {
  const { libraryRowFromUpload } = require("../dist/lib/raceVideoLibrary");
  assert.equal(
    libraryRowFromUpload({
      videoId: "k_YhG8gPzZA",
      channelId: "UCe3xqxd95jp8W6m_O93L-hg",
      title: "Gulfstream Park January 1, 2027 Race 6",
      description: "",
      publishedAt: "2027-01-01T21:12:39.000Z",
      embeddable: false,
    }),
    null,
  );
});

test("findVideo keeps day and night race 1 apart", () => {
  const rows = [
    { id: "1", track: "Los Alamitos", track_key: "los alamitos", race_date: "2026-12-13", race_number: 1, video_id: "dayvideo001", start_sec: 100, end_sec: 200, parade_start_sec: null, parade_end_sec: null, segments: [], source_type: "broadcast_timestamp", confidence: 0.62, title: "day", match_reason: "day", session: "day" },
    { id: "2", track: "Los Alamitos", track_key: "los alamitos", race_date: "2026-12-13", race_number: 1, video_id: "nightvideo1", start_sec: 300, end_sec: 400, parade_start_sec: null, parade_end_sec: null, segments: [], source_type: "broadcast_timestamp", confidence: 0.62, title: "night", match_reason: "night", session: "night" },
  ];
  assert.equal(findVideo(rows, "Los Alamitos", "2026-12-13", 1, "2026-12-13T20:30:00+00:00").videoId, "dayvideo001");
  assert.equal(findVideo(rows, "Los Alamitos", "2026-12-13", 1, "2026-12-14T01:40:00+00:00").videoId, "nightvideo1");
  assert.equal(findVideo(rows, "Los Alamitos", "2026-12-13", 1), null);
});
