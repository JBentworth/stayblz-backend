const { test } = require("node:test");
const assert = require("node:assert/strict");
require("./support/env.cjs");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only-placeholder";

const { maskSensitiveText } = require("../dist/lib/secretMask");
const { horseDisplayName } = require("../dist/lib/horseDisplayName");
const { barnTrainingStatus, barnStatusCounts } = require("../dist/lib/barnStatus");
const { cleanRaceName, trackKey, raceDedupeKey } = require("../dist/lib/nominationLabels");
const { storedDecision } = require("../dist/lib/formFav");
const { auctionBreed } = require("../dist/lib/auction/facts");

test("notification previews mask secret-like tokens and leave ordinary chat readable", () => {
  assert.equal(maskSensitiveText("See you at the barn"), "See you at the barn");
  const pasted = ["sb", "secret", "abc123XYZ9876543210"].join("_");
  assert.match(maskSensitiveText("key " + pasted), /\[hidden\]/);
  assert.match(maskSensitiveText("Authorization: Bearer " + "abcdefghijklmnop" + "qrstuvwxyz"), /\[hidden\]/);
  assert.match(maskSensitiveText(["postgres", "://user:examplepass@db.example/stayblz"].join("")), /\[hidden\]/);
  assert.equal(maskSensitiveText("Won by a neck"), "Won by a neck");
});

test("placeholder foal names include the parents", () => {
  assert.equal(horseDisplayName({ name: "Kiss N Rose" }), "Kiss N Rose");
  assert.equal(horseDisplayName({ name: "Pending", sire: "Open Me a Corona", dam: "Monica", foaled_year: 2026 }), "Pending (Open Me a Corona × Monica, 2026)");
});

test("barn status prefers trainer details over a default Resting tracker row", () => {
  assert.equal(barnTrainingStatus({ trainer: { status: "In training" } }, { status: "Resting" }), "In training");
  assert.equal(barnTrainingStatus({ trainer: { status: "Racing" } }, { status: "Resting" }), "Race ready");
  const counts = barnStatusCounts([
    { inventory: { trainer: { status: "In training" } }, tracking: { status: "Resting" } },
    { inventory: { trainer: { status: "In training" } }, tracking: { status: "Resting" } },
    { inventory: {}, tracking: { status: "Resting" } },
  ]);
  assert.equal(counts.inTraining, 2);
  assert.equal(counts.resting, 1);
});

test("race and track keys collapse year-flipped titles and alias track names", () => {
  assert.equal(trackKey("Los Alamitos Race Course", "CA"), trackKey("Los Alamitos", "CA"));
  assert.equal(trackKey("Remington Park (Heritage Place)", "OK"), trackKey("Remington Park", "OK"));
  assert.equal(trackKey("Grants Pass Downs", "OR"), trackKey("Grants Pass", "OR"));
  assert.equal(
    raceDedupeKey("ruidoso-downs", "2027 New Mexican Spring Futurity", 2027),
    raceDedupeKey("ruidoso-downs", "New Mexican Spring Futurity", 2027),
  );
  assert.equal(cleanRaceName("2027 Rainbow Futurity", 2027, "Ruidoso Downs"), "2027 Rainbow Futurity");
});

test("today's stored meetings refresh after the short window, and a past day stays stored", () => {
  process.env.FORMFAV_API_KEY = process.env.FORMFAV_API_KEY || "fk_test_only_decision";
  const now = Date.parse("2026-12-21T18:00:00.000Z");
  const aged = storedDecision("https://api.formfav.com/v1/form/meetings?date=2026-12-21&race_code=gallops", { savedAt: "2026-12-16T17:47:00.000Z", body: {} }, now);
  assert.equal(aged.use, false);
  assert.equal(aged.stale, false);
  const past = storedDecision("https://api.formfav.com/v1/form/meetings?date=2026-12-10&race_code=gallops", { savedAt: "2026-12-16T17:47:00.000Z", body: {} }, now);
  assert.equal(past.use, true);
  assert.equal(past.stale, false);
  const aging = storedDecision("https://api.formfav.com/v1/form/meetings?date=2026-12-21&race_code=gallops", { savedAt: "2026-12-21T17:50:00.000Z", body: {} }, now);
  assert.equal(aging.use, true);
  assert.equal(aging.stale, false);
  const tenMinutes = storedDecision("https://api.formfav.com/v1/form/meetings?date=2026-12-21&race_code=gallops", { savedAt: "2026-12-21T17:49:00.000Z", body: {} }, now);
  assert.equal(tenMinutes.use, true);
  assert.equal(tenMinutes.stale, false);
});

test("auction breed labels stay TB or QH", () => {
  assert.equal(auctionBreed("Quarter Horse"), "QH");
  assert.equal(auctionBreed("Thoroughbred"), "TB");
});
