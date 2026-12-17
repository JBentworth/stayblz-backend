const { test } = require("node:test");
const assert = require("node:assert/strict");
const tracks = require("../src/data/nominationHubTracks.json");

const ALLOWED = new Set(["thoroughbred", "quarter_horse", "paint", "appaloosa", "arabian"]);

test("every track has a breed list, and a source only when a breed was read", () => {
  assert.equal(tracks.length, 54);
  let thoroughbred = 0;
  let quarter = 0;
  let both = 0;
  let unknown = 0;
  for (const track of tracks) {
    assert.ok(Array.isArray(track.breeds));
    for (const breed of track.breeds) assert.ok(ALLOWED.has(breed), track.id);
    if (track.breeds.length) assert.equal(String(track.breeds_source).startsWith("https://"), true, track.id);
    else assert.equal(track.breeds_source, undefined);
    const tb = track.breeds.includes("thoroughbred");
    const qh = track.breeds.includes("quarter_horse");
    if (tb && qh) both += 1;
    else if (tb) thoroughbred += 1;
    else if (qh) quarter += 1;
    else unknown += 1;
  }
  assert.equal(thoroughbred, 15);
  assert.equal(quarter, 2);
  assert.equal(both, 6);
  assert.equal(unknown, 31);
  assert.deepEqual(tracks.find((track) => track.id === "keeneland").breeds, ["thoroughbred"]);
  assert.deepEqual(tracks.find((track) => track.id === "ruidoso-downs").breeds, ["quarter_horse"]);
  assert.deepEqual(tracks.find((track) => track.id === "los-alamitos").breeds, ["thoroughbred", "quarter_horse"]);
  assert.deepEqual(tracks.find((track) => track.id === "arapahoe-park").breeds, []);
});
