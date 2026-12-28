const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { configFromRow } = require("../dist/lib/challenge/config");
const {
  waveTierForSlot,
  stallionAnnualFee,
  bookSizeFor,
  parseMaresBred,
  quoteStallionPrice,
  waveLadderFromConfig,
  isFoundingWave,
  poolDeltaCents,
} = require("../dist/lib/challenge/waves");

const config = configFromRow({});

test("five-step wave ladder maps slot numbers onto founding, growth, and open tiers", () => {
  assert.equal(waveTierForSlot(1, config), "founding_1");
  assert.equal(waveTierForSlot(10, config), "founding_1");
  assert.equal(waveTierForSlot(11, config), "founding_2");
  assert.equal(waveTierForSlot(25, config), "founding_2");
  assert.equal(waveTierForSlot(26, config), "founding_3");
  assert.equal(waveTierForSlot(50, config), "founding_3");
  assert.equal(waveTierForSlot(51, config), "growth");
  assert.equal(waveTierForSlot(100, config), "growth");
  assert.equal(waveTierForSlot(101, config), "open");
  assert.equal(isFoundingWave("founding_1"), true);
  assert.equal(isFoundingWave("growth"), false);
});

test("mares-bred book-size scaling multiplies the wave base fee", () => {
  assert.equal(bookSizeFor(1), "small");
  assert.equal(bookSizeFor(24), "small");
  assert.equal(bookSizeFor(25), "mid");
  assert.equal(bookSizeFor(59), "mid");
  assert.equal(bookSizeFor(60), "commercial");
  assert.equal(stallionAnnualFee(1, 12, config), 300);
  assert.equal(stallionAnnualFee(1, 25, config), 500);
  assert.equal(stallionAnnualFee(1, 80, config), 700);
  assert.equal(stallionAnnualFee(11, 25, config), 1500);
  assert.equal(stallionAnnualFee(26, 25, config), 2500);
  assert.equal(stallionAnnualFee(51, 25, config), 4000);
  assert.equal(stallionAnnualFee(101, 25, config), 5000);
  assert.equal(stallionAnnualFee(51, 10, config), 2400);
  assert.equal(stallionAnnualFee(101, 60, config), 7000);
});

test("pricing quote locks founding renewal and exposes the five-step ladder", () => {
  const quote = quoteStallionPrice({ nextSlotNumber: 8, claimedFoundingSlots: 7, maresBred: 30, config });
  assert.equal(quote.waveTier, "founding_1");
  assert.equal(quote.isFoundingSlot, true);
  assert.equal(quote.annualFee, 500);
  assert.equal(quote.lockedRenewalFee, 500);
  assert.equal(quote.foundingSlotsRemaining, 43);
  assert.equal(quote.waveLadder.length, 5);
  assert.deepEqual(
    waveLadderFromConfig(config).map((step) => [step.tier, step.baseFee]),
    [
      ["founding_1", 500],
      ["founding_2", 1500],
      ["founding_3", 2500],
      ["growth", 4000],
      ["open", 5000],
    ],
  );
  const growth = quoteStallionPrice({ nextSlotNumber: 51, claimedFoundingSlots: 50, maresBred: 30, config });
  assert.equal(growth.waveTier, "growth");
  assert.equal(growth.lockedRenewalFee, null);
  assert.equal(growth.annualFee, 4000);
});

test("maresBred parsing and bonus-pool delta stay whole and configurable", () => {
  assert.equal(parseMaresBred(undefined), 25);
  assert.equal(parseMaresBred("30"), 30);
  assert.equal(parseMaresBred(0), null);
  assert.equal(poolDeltaCents(500, 80), 40000);
  assert.equal(configFromRow({}).pursePoolSplit, 80);
  assert.equal(configFromRow({}).adminReserveSplit, 20);
});
