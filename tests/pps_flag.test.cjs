const { test } = require("node:test");
const assert = require("node:assert/strict");

test("Past Performances stays off unless FEATURE_PPS is exactly on", () => {
  const features = require("../dist/lib/features");
  const previous = process.env.FEATURE_PPS;
  delete process.env.FEATURE_PPS;
  assert.equal(features.ppsOn(), false);
  assert.equal(features.featureFlags().pps, false);
  assert.equal(features.stakesPageOn(), false);
  assert.equal(features.featureFlags().stakesPage, false);
  process.env.FEATURE_PPS = "on";
  assert.equal(features.ppsOn(), true);
  assert.equal(features.featureFlags().pps, true);
  process.env.FEATURE_PPS = "ON";
  assert.equal(features.ppsOn(), false);
  if (previous === undefined) delete process.env.FEATURE_PPS;
  else process.env.FEATURE_PPS = previous;
});

test("assistant knowledge leaves out /pps while Past Performances is off", () => {
  const previous = process.env.FEATURE_PPS;
  delete process.env.FEATURE_PPS;
  const knowledge = require("../dist/lib/globalAssistantKnowledge");
  const map = knowledge.knowledgeMapIndex();
  const paths = map.flatMap((row) => row.screens.map((screen) => screen.path));
  assert.equal(paths.includes("/pps"), false);
  const selected = knowledge.selectKnowledgeForPrompt("/dashboard", "Where are past performances?");
  assert.equal(selected.articles.some((row) => row.path === "/pps"), false);
  assert.equal(JSON.stringify(selected).includes("/pps"), false);
  if (previous === undefined) delete process.env.FEATURE_PPS;
  else process.env.FEATURE_PPS = previous;
});
