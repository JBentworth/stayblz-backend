const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { catalogHorseNameKey, prepareCatalogHorses } = require("../dist/lib/challenge/catalog");
const { frontendWaveId } = require("../dist/lib/challenge/slots");
const { isPlaceholderHorseName } = require("../dist/lib/inventoryMares");

test("placeholder horse names stay out of the nomination catalog", () => {
  assert.equal(isPlaceholderHorseName("Pending"), true);
  assert.equal(isPlaceholderHorseName("  "), true);
  assert.equal(isPlaceholderHorseName("unnamed"), true);
  assert.equal(isPlaceholderHorseName("SB Hoonagain"), false);
  const horses = prepareCatalogHorses([
    { horseId: "1", horseName: "Pending" },
    { horseId: "2", horseName: "" },
    { horseId: "3", horseName: "Name Pending" },
    { horseId: "4", horseName: "TBD" },
    { horseId: "5", horseName: "Dash To Fame" },
  ]);
  assert.deepEqual(
    horses.map((row) => row.horseName),
    ["Dash To Fame"],
  );
});

test("catalog horses dedupe case-insensitively and sort alphabetically", () => {
  assert.equal(catalogHorseNameKey("  SB   Hoonagain "), "sb hoonagain");
  const horses = prepareCatalogHorses([
    { horseId: "b", horseName: "Sb Hoonagain", alreadyNominated: false },
    { horseId: "a", horseName: "SB Hoonagain", alreadyNominated: true },
    { horseId: "c", horseName: "First Moonflash", alreadyNominated: false },
    { horseId: "d", horseName: "apollitical Jess", alreadyNominated: false },
  ]);
  assert.deepEqual(
    horses.map((row) => row.horseName),
    ["apollitical Jess", "First Moonflash", "SB Hoonagain"],
  );
  assert.equal(horses.find((row) => catalogHorseNameKey(row.horseName) === "sb hoonagain").horseId, "a");
});

test("stallion slot wave ids match the frontend payouts parser", () => {
  assert.equal(frontendWaveId("founding_1"), "early_founding");
  assert.equal(frontendWaveId("founding_2"), "founding_tier2");
  assert.equal(frontendWaveId("founding_3"), "founding_tier3");
  assert.equal(frontendWaveId("growth"), "growth");
  assert.equal(frontendWaveId("open"), "open");
});
