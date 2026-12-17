const { test } = require("node:test");
const assert = require("node:assert/strict");
const math = require("../dist/lib/inventoryTrainer");

test("trainer details keep real fields and refuse a verified-owner label", () => {
  const saved = math.mergeTrainer({}, {
    stall: " 12 ",
    status: "Layup",
    foalYear: 2022,
    cogginsExpires: "2027-03-01",
    trainerNotes: "Private. Do not send.",
    email: "ada@example.test",
  });
  assert.equal(saved.stall, "12");
  assert.equal(saved.status, "Layup");
  assert.equal(saved.foalYear, 2022);
  assert.equal(math.presentTrainer(saved).trainerNotes, "Private. Do not send.");
  assert.equal(math.papersLabel("registry_documented"), "Registry papers on file");
  assert.equal(math.papersLabel("verified"), null);
  assert.throws(() => math.trainerInput({ status: "Verified owner" }), /invalid_input/);
  assert.throws(() => math.trainerInput({ markings: "Verified owner" }), /invalid_input/);
  assert.throws(() => math.trainerInput({ status: "Winner" }), /invalid_input/);
  assert.throws(() => math.trainerInput({ cogginsOn: "March 1" }), /invalid_input/);
  const cleared = math.mergeTrainer(saved, { stall: "" });
  assert.equal(math.presentTrainer(cleared).stall, undefined);
  assert.equal(math.presentTrainer(cleared).status, "Layup");
});
