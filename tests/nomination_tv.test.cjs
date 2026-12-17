const { test } = require("node:test");
const assert = require("node:assert/strict");
const { trackTv, officialStreamUrl } = require("../dist/lib/nominationTv");
const tracks = require("../src/data/nominationHubTracks.json");

test("hub tracks join to a STAYBLZ TV channel only when that channel is on the TV list", () => {
  assert.deepEqual(trackTv("keeneland"), { channelId: "UC5OHLkjF6EHBqEwgwG7ip2Q", name: "Keeneland" });
  assert.equal(trackTv("belmont")?.name, "NYRA");
  assert.equal(trackTv("saratoga")?.channelId, trackTv("belmont")?.channelId);
  assert.equal(trackTv("laurel-park-race-track")?.name, "Maryland Racing");
  assert.equal(trackTv("pimlico")?.channelId, trackTv("laurel-park-race-track")?.channelId);
  assert.equal(trackTv("sweetwater-downs"), null);
  assert.equal(trackTv("ruidoso-downs"), null);
  assert.equal(trackTv("not-a-track"), null);
});

test("an official stream url has to be plain https", () => {
  assert.equal(officialStreamUrl("https://www.dmtc.com/racing/live-video"), "https://www.dmtc.com/racing/live-video");
  assert.equal(officialStreamUrl("http://www.dmtc.com/racing/live-video"), null);
  assert.equal(officialStreamUrl("https://user:pass@www.dmtc.com/racing/live-video"), null);
  assert.equal(officialStreamUrl(""), null);
  assert.equal(officialStreamUrl(null), null);
});

test("the seed stores an official stream page only where one was read from the track site", () => {
  const withStream = tracks.filter((track) => track.official_stream_url);
  const ids = withStream.map((track) => track.id).sort();
  assert.deepEqual(ids, [
    "belmont",
    "colonial-downs",
    "del-mar",
    "finger-lakes-gaming-and-race-track",
    "lone-star",
    "los-alamitos",
    "monmouth-park-racetrack",
    "remington",
    "ruidoso-downs",
    "saratoga",
  ]);
  for (const track of withStream) assert.equal(officialStreamUrl(track.official_stream_url), track.official_stream_url);
  const mapped = tracks.filter((track) => trackTv(track.id));
  assert.equal(mapped.length, 19);
  assert.equal(tracks.filter((track) => !trackTv(track.id) && !track.official_stream_url).length, 32);
});
