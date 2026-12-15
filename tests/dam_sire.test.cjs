const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { damSireFromRacing } = require("../dist/lib/communityHorses");

const racing = [
  { name: "TRUGE", sire: "Dialed In", dam: "Reggae Queen", dam_sire: "Dynaformer" },
  { name: "Holiday", sire: "Other", dam: "Other Dam", dam_sire: "Wrong" },
  { name: "Holiday", sire: "Dialed In", dam: "True Dam", dam_sire: "Right" },
  { name: "Solo", sire: "A", dam: "B", dam_sire: "Only" },
];

test("dam sire matches the name, and the parents when several horses share it", () => {
  assert.equal(damSireFromRacing({ name: "Truge", sire: "Dialed In", dam: "Reggae Queen" }, racing), "Dynaformer");
  assert.equal(damSireFromRacing({ name: "Holiday", sire: "Dialed In", dam: "True Dam" }, racing), "Right");
  assert.equal(damSireFromRacing({ name: "Holiday", sire: "Dialed In", dam: "Someone Else" }, racing), "");
  assert.equal(damSireFromRacing({ name: "Solo", sire: "Different", dam: "Different" }, racing), "Only");
  assert.equal(damSireFromRacing({ name: "Missing", sire: "", dam: "" }, racing), "");
});
