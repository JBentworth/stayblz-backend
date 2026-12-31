const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const purse = require("../dist/lib/barnPurseLedger");

test("purse split takes the trainer percent, then splits the net by share", () => {
  const split = purse.splitPurse(100000, 1000, 0, [
    { clientId: "a", name: "Ada", shareBps: 6000 },
    { clientId: "b", name: "Bea", shareBps: 4000 },
  ]);
  assert.equal(split.trainerCents, 10000);
  assert.equal(split.netCents, 90000);
  assert.equal(split.partners[0].netCents, 54000);
  assert.equal(split.partners[1].netCents, 36000);
});

test("purse split refuses a trainer cut and barn stake over 100 percent", () => {
  assert.throws(() => purse.splitPurse(10000, 8000, 3000, []), /100%/);
});
