// Race-video matching: per-race titles, wrong-year Gulfstream uploads, multi-track labels, and no-match cases.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseRaceUpload, parseRaceUploads, resolveRaceDate, raceNumberOf } = require("../dist/lib/raceVideoMatch");
const { raceVideoChannels, canonicalTrackKey, trackNamedInText } = require("../dist/lib/raceVideoChannels");

const gulfstream = "UCe3xqxd95jp8W6m_O93L-hg";
const nyra = "UCxRmRUB3kX-X-_9YsNFhq3g";
const tampa = "UC283mFZQdF5R1N3-XErLcNg";

test("Gulfstream Race 6 with a wrong title year uses the upload day", () => {
  const resolved = resolveRaceDate("Gulfstream Park January 1, 2026 Race 6", "", "2027-01-01T21:12:39.000Z");
  assert.equal(resolved.date, "2027-01-01");
  assert.match(resolved.reason, /upload year/);
  const parsed = parseRaceUpload({
    videoId: "k_YhG8gPzZA",
    channelId: gulfstream,
    title: "Gulfstream Park January 1, 2026 Race 6",
    description: "",
    publishedAt: "2027-01-01T21:12:39.000Z",
    durationSec: 121,
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].raceDate, "2027-01-01");
  assert.equal(parsed[0].raceNumber, 6);
  assert.equal(parsed[0].videoId, "k_YhG8gPzZA");
  assert.equal(parsed[0].sourceType, "per_race_replay");
  assert.equal(parsed[0].startSec, null);
  assert.equal(parsed[0].trackKey, "gulfstream");
  assert.equal(parsed[0].confidence, 0.9);
});

test("a nearby Replay Show can correct the same wrong year", () => {
  const parsed = parseRaceUploads([
    {
      videoId: "k3WkQ_mlpLE",
      channelId: gulfstream,
      title: "Gulfstream Park Replay Show | January 1, 2027",
      description: "",
      publishedAt: "2027-01-01T22:00:48.000Z",
    },
    {
      videoId: "k_YhG8gPzZA",
      channelId: gulfstream,
      title: "Gulfstream Park January 1, 2026 Race 6",
      description: "",
      publishedAt: "2027-01-01T21:12:39.000Z",
    },
  ]);
  const race = parsed.find((row) => row.videoId === "k_YhG8gPzZA");
  assert.equal(race.raceDate, "2027-01-01");
  assert.equal(race.raceNumber, 6);
});

test("Tampa Bay Downs per-race titles use the same year correction", () => {
  const parsed = parseRaceUpload({
    videoId: "m2Vi3HbtRz0",
    channelId: tampa,
    title: "January 1, 2026  Race 6",
    description: "Race 6 Replay from January 1, 2026 at Tampa Bay Downs. #racereplays",
    publishedAt: "2027-01-01T21:00:00.000Z",
  });
  assert.equal(parsed[0].raceDate, "2027-01-01");
  assert.equal(parsed[0].raceNumber, 6);
  assert.equal(parsed[0].trackKey, "tampa bay downs");
});

test("NYRA covers Aqueduct, Belmont, and Saratoga and a shared label does not pick a track", () => {
  const channel = raceVideoChannels().find((row) => row.id === nyra);
  assert.equal(channel.track, "Aqueduct · Belmont · Saratoga");
  assert.equal(canonicalTrackKey("Belmont Park"), "belmont");
  assert.equal(trackNamedInText(channel, "Aqueduct · Belmont · Saratoga"), null);
  assert.equal(trackNamedInText(channel, "Belmont Park Race 4"), "Belmont");
  const woodbine = raceVideoChannels().find((row) => row.id === "UC0RagnaQvFUM5BJUCIxWKow");
  assert.equal(trackNamedInText(woodbine, "Mohawk, Sbred, January 1, 2027 Race 1 | Woodbine Horse Race Replay"), "Mohawk");
  const shared = parseRaceUpload({
    videoId: "bMQmkjJZ3Sw",
    channelId: nyra,
    title: "America's Day at the Races - Friday, January 1, 2027",
    description: "No chapters here.",
    publishedAt: "2027-01-01T23:24:19.000Z",
    durationSec: 24001,
  });
  assert.deepEqual(shared, []);
});

test("a full-day broadcast stores a chapter timestamp when the description names the race", () => {
  const parsed = parseRaceUpload({
    videoId: "fulldayvid1",
    channelId: nyra,
    title: "Aqueduct Live November 21, 2026 Full Card",
    description: "0:00 Intro\n12:00 Race 3 Allowance\n16:30 Race 4",
    publishedAt: "2026-11-21T22:00:00.000Z",
    durationSec: 7200,
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].sourceType, "broadcast_timestamp");
  assert.equal(parsed[0].raceNumber, 3);
  assert.equal(parsed[0].startSec, 720);
  assert.equal(parsed[0].endSec, 960);
  assert.equal(parsed[0].trackKey, "aqueduct");
  assert.equal(parsed[0].paradeStartSec, null);
  assert.equal(parsed[0].paradeEndSec, null);
  assert.deepEqual(parsed[0].segments, [{ type: "race", startSec: 720, endSec: 960 }]);
});

test("a post-parade chapter is stored only when the description names it", () => {
  const parsed = parseRaceUpload({
    videoId: "fulldayvid2",
    channelId: nyra,
    title: "Aqueduct Live November 21, 2026 Full Card",
    description: "0:00 Intro\n10:00 Race 3 Post Parade\n12:00 Race 3 Allowance\n16:30 Race 4",
    publishedAt: "2026-11-21T22:00:00.000Z",
    durationSec: 7200,
  });
  const race = parsed.find((row) => row.raceNumber === 3);
  assert.equal(race.startSec, 720);
  assert.equal(race.paradeStartSec, 600);
  assert.equal(race.paradeEndSec, 720);
  assert.deepEqual(race.segments, [
    { type: "parade", startSec: 600, endSec: 720 },
    { type: "race", startSec: 720, endSec: 960 },
  ]);
});

test("Gulfstream per-race replays leave the parade segment empty", () => {
  const parsed = parseRaceUpload({
    videoId: "k_YhG8gPzZA",
    channelId: gulfstream,
    title: "Gulfstream Park January 1, 2026 Race 6",
    description: "",
    publishedAt: "2027-01-01T21:12:39.000Z",
    durationSec: 121,
  });
  assert.equal(parsed[0].paradeStartSec, null);
  assert.equal(parsed[0].paradeEndSec, null);
  assert.deepEqual(parsed[0].segments, [{ type: "race", startSec: null, endSec: null }]);
});

test("previews, replay shows, workouts, and titles with no race stay unmatched", () => {
  assert.equal(raceNumberOf("Gulfstream Park Replay Show | January 1, 2027"), null);
  assert.deepEqual(
    parseRaceUpload({
      videoId: "k3WkQ_mlpLE",
      channelId: gulfstream,
      title: "Gulfstream Park Replay Show | January 1, 2027",
      description: "",
      publishedAt: "2027-01-01T22:00:48.000Z",
    }),
    [],
  );
  assert.deepEqual(
    parseRaceUpload({
      videoId: "DaYHCJjOIMk",
      channelId: "UCwfDNxjL1VPZ8iFyAVUQqZA",
      title: "Santa Anita Late Pick 5 Preview- January 2nd",
      description: "",
      publishedAt: "2027-01-01T09:00:24.000Z",
    }),
    [],
  );
  assert.deepEqual(
    parseRaceUpload({
      videoId: "zGrUI3BVuws",
      channelId: "UCwfDNxjL1VPZ8iFyAVUQqZA",
      title: "Work of the Day at Santa Anita Park: Zedan worked 3 Furlongs in 36.00 on December 28th, 2026",
      description: "",
      publishedAt: "2027-01-01T00:36:42.000Z",
    }),
    [],
  );
  assert.deepEqual(
    parseRaceUpload({
      videoId: "aaaaaaaaaaa",
      channelId: "UC3bM6RsgOCI6IKlkzOglUPA",
      title: "Sale highlight Race 1",
      description: "",
      publishedAt: "2027-01-01T00:00:00.000Z",
    }),
    [],
  );
  assert.deepEqual(
    parseRaceUpload({
      videoId: "TZNKoa-8MHk",
      channelId: "UCRM026djgG4bvetWOWsR1Og",
      title: "Brad Thomas Monmouth at the Meadowlands for Friday, Oct. 16. Race 6",
      description: "",
      publishedAt: "2026-10-15T20:00:00.000Z",
    }),
    [],
  );
  const mohawk = parseRaceUpload({
    videoId: "UxUnXurnMQ4",
    channelId: "UC0RagnaQvFUM5BJUCIxWKow",
    title: "Mohawk, Sbred, January 1, 2027 Race 1 | Woodbine Horse Race Replay",
    description: "",
    publishedAt: "2027-01-02T00:08:29.000Z",
  });
  assert.equal(mohawk[0].trackKey, "mohawk");
  assert.equal(mohawk[0].raceNumber, 1);
  assert.equal(mohawk[0].raceDate, "2027-01-01");
});

test("Turfway program titles and Maryland multi-track labels name the race", () => {
  const turfway = parseRaceUpload({
    videoId: "1_tIaxGgUqA",
    channelId: "UCXjr9zieU89FXoNK5Q3jeHw",
    title: "RACE 2 PROGRAM 1 1 2027",
    description: "",
    publishedAt: "2027-01-01T22:00:00.000Z",
  });
  assert.equal(turfway[0].raceNumber, 2);
  assert.equal(turfway[0].raceDate, "2027-01-01");
  const maryland = parseRaceUpload({
    videoId: "8OL4pzIcHZc",
    channelId: "UCZPwm5nBXbeRLYA5QB1OZaQ",
    title: "LAUREL PARK 2026-12-27 PL#06_RACE 6",
    description: "",
    publishedAt: "2026-12-27T22:00:00.000Z",
  });
  assert.equal(maryland[0].raceNumber, 6);
  assert.equal(maryland[0].trackKey, "laurel");
});
