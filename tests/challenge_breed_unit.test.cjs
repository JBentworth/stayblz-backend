const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const {
  parseBreedFilter,
  parseBreedInput,
  parseProgramBreed,
  normalizeStoredBreed,
  breedMatches,
  breedColumnMissing,
} = require("../dist/lib/challenge/breed");
const { parseLeaderboardDivision } = require("../dist/lib/challenge/ranking");

test("breed filters default to QH and accept TB or explicit ALL without regard to case", () => {
  assert.equal(parseBreedFilter(undefined), "QH");
  assert.equal(parseBreedFilter(""), "QH");
  assert.equal(parseBreedFilter("all"), "ALL");
  assert.equal(parseBreedFilter("qh"), "QH");
  assert.equal(parseBreedFilter("Tb"), "TB");
  assert.equal(parseBreedFilter("paint"), null);
  assert.equal(parseBreedFilter(1), null);
  assert.equal(parseProgramBreed(undefined), "QH");
  assert.equal(parseProgramBreed("tb"), "TB");
  assert.equal(parseProgramBreed("ALL"), null);
});

test("breed writes default to QH and reject unknown values", () => {
  assert.equal(parseBreedInput(undefined), "QH");
  assert.equal(parseBreedInput(""), "QH");
  assert.equal(parseBreedInput("tb"), "TB");
  assert.equal(parseBreedInput("QH"), "QH");
  assert.equal(parseBreedInput("Arabian"), null);
});

test("stored breed falls back to QH and matches ALL or the requested breed", () => {
  assert.equal(normalizeStoredBreed(null), "QH");
  assert.equal(normalizeStoredBreed("tb"), "TB");
  assert.equal(breedMatches("TB", "ALL"), true);
  assert.equal(breedMatches("TB", "TB"), true);
  assert.equal(breedMatches("TB", "QH"), false);
  assert.equal(breedMatches(undefined, "QH"), true);
});

test("a missing breed column is distinct from a missing Challenge table", () => {
  assert.equal(breedColumnMissing({ code: "42703", message: "column challenge_nominations.breed does not exist" }), true);
  assert.equal(breedColumnMissing({ code: "PGRST204", message: "Could not find the 'breed' column of 'challenge_stallion_slots'" }), true);
  assert.equal(breedColumnMissing({ code: "42P01", message: "relation challenge_nominations does not exist" }), false);
});

test("leaderboard division ALL is accepted and an omitted division stays 2YO_CG", () => {
  assert.equal(parseLeaderboardDivision(undefined), "2YO_CG");
  assert.equal(parseLeaderboardDivision("all"), "ALL");
  assert.equal(parseLeaderboardDivision("2YO_F"), "2YO_F");
});
