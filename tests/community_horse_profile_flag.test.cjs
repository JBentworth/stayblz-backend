// Community horse profile flag behind FEATURE_COMMUNITY_HORSE_PROFILE_1223.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223;
const { app } = require("../dist/app");
const features = require("../dist/lib/features");

let server, origin;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223;
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("communityHorseProfile1223 stays off unless FEATURE_COMMUNITY_HORSE_PROFILE_1223 is exactly on", async () => {
  delete process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223;
  assert.equal(features.communityHorseProfile1223On(), false);
  assert.equal(features.featureFlags().communityHorseProfile1223, "off");
  process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223 = "ON";
  assert.equal(features.communityHorseProfile1223On(), false);
  process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223 = "true";
  assert.equal(features.communityHorseProfile1223On(), false);
  process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223 = "off";
  assert.equal(features.communityHorseProfile1223On(), false);
  const hidden = await (await fetch(origin + "/api/features")).json();
  assert.equal(hidden.communityHorseProfile1223, "off");
  process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223 = "on";
  assert.equal(features.communityHorseProfile1223On(), true);
  assert.equal(features.featureFlags().communityHorseProfile1223, "on");
  const shown = await (await fetch(origin + "/api/features")).json();
  assert.equal(shown.communityHorseProfile1223, "on");
  delete process.env.FEATURE_COMMUNITY_HORSE_PROFILE_1223;
});
