// Deterministic paper-ticket math: odds, takeout overlays, Kelly, Harville, scratches.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const math = require("../dist/lib/paperTicketMath");

test("fractional and decimal odds parse, and unreadable prices stay missing", () => {
  assert.equal(math.parseOdds("5-2").decimal, 3.5);
  assert.equal(math.parseOdds("5/2").label, "5-2");
  assert.equal(math.parseOdds("3.50").decimal, 3.5);
  assert.equal(math.parseOdds(""), null);
  assert.equal(math.parseOdds("even"), null);
  assert.equal(math.parseOdds(null), null);
});

test("overlays use model win probability against takeout-normalized market prices", () => {
  const field = math.analyzeField([
    { program: "1", name: "Favorite", scratched: false, winProb: 0.4, placeProb: 0.6, morningLine: "1-1", toteOdds: "1-1" },
    { program: "2", name: "Overlay", scratched: false, winProb: 0.35, placeProb: 0.55, morningLine: "5-1", toteOdds: "5-1" },
    { program: "3", name: "Long", scratched: false, winProb: 0.25, placeProb: 0.4, morningLine: "8-1", toteOdds: "8-1" },
  ]);
  assert.equal(field.oddsSource, "tote");
  assert.equal(field.probabilitiesMissing, false);
  assert.equal(field.oddsMissing, false);
  const overlay = field.runners.find((row) => row.program === "2");
  assert.equal(overlay.overlay, true);
  assert.ok(overlay.winEv > 0);
  const favorite = field.runners.find((row) => row.program === "1");
  assert.equal(favorite.underlay, true);
});

test("missing probabilities or odds are reported and never invented", () => {
  const field = math.analyzeField([
    { program: "1", name: "Known", scratched: false, winProb: 0.5, placeProb: null, morningLine: "2-1", toteOdds: null },
    { program: "2", name: "Unknown", scratched: false, winProb: null, placeProb: null, morningLine: null, toteOdds: null },
  ]);
  assert.equal(field.probabilitiesMissing, true);
  assert.equal(field.oddsMissing, true);
  const unknown = field.runners.find((row) => row.program === "2");
  assert.equal(unknown.winProb, null);
  assert.equal(unknown.decimalOdds, null);
  assert.equal(unknown.overlay, null);
  assert.equal(unknown.winEv, null);
  assert.ok(unknown.missing.includes("win probability"));
  assert.ok(unknown.missing.includes("odds"));
});

test("Kelly stays blank without a probability or a price, and fractional Kelly caps the paper stake", () => {
  const blank = math.kellyPlan({ probability: null, decimalOdds: 3.5, bankrollCents: 100000 });
  assert.equal(blank.stakeCents, null);
  const plan = math.kellyPlan({ probability: 0.4, decimalOdds: 3.5, bankrollCents: 100000, kellyFraction: 0.25 });
  assert.ok(plan.fullKelly > 0);
  assert.ok(plan.stakeCents > 0);
  assert.ok(plan.stakeCents <= 5000);
});

test("Harville exacta and trifecta need every live win probability", () => {
  const missing = math.normalizeWinProbs([
    { program: "1", winProb: 0.5, scratched: false },
    { program: "2", winProb: null, scratched: false },
  ]);
  assert.equal(missing, null);
  const probs = math.normalizeWinProbs([
    { program: "1", winProb: 0.5, scratched: false },
    { program: "2", winProb: 0.3, scratched: false },
    { program: "3", winProb: 0.2, scratched: false },
  ]);
  assert.ok(math.exactaProbability(probs, "1", "2") > 0);
  assert.ok(math.trifectaProbability(probs, "1", "2", "3") > 0);
  assert.equal(math.exactaProbability(probs, "1", "1"), null);
});

test("scratched selections refund, place needs five starters, and a hit without a price leaves ROI blank", () => {
  const finish = [
    { programNumber: "1", horseName: "A", finish: 1 },
    { programNumber: "2", horseName: "B", finish: 2 },
    { programNumber: "3", horseName: "C", finish: 3 },
  ];
  const refund = math.gradeTicket({
    betType: "win",
    selections: ["4"],
    stakeCents: 2000,
    decimalOdds: 3.5,
    finish,
    scratchedPrograms: ["4"],
    starters: 6,
  });
  assert.equal(refund.status, "refund");
  assert.equal(refund.payoutCents, 2000);
  const placeVoid = math.gradeTicket({
    betType: "place",
    selections: ["1"],
    stakeCents: 2000,
    decimalOdds: 2,
    finish,
    scratchedPrograms: [],
    starters: 4,
  });
  assert.equal(placeVoid.status, "void");
  const hit = math.gradeTicket({
    betType: "win",
    selections: ["1"],
    stakeCents: 2000,
    decimalOdds: 3.5,
    finish,
    scratchedPrograms: [],
    starters: 6,
  });
  assert.equal(hit.status, "hit");
  assert.equal(hit.payoutCents, 7000);
  const noPrice = math.gradeTicket({
    betType: "exacta",
    selections: ["1", "2"],
    stakeCents: 2000,
    decimalOdds: null,
    finish,
    scratchedPrograms: [],
    starters: 6,
  });
  assert.equal(noPrice.status, "hit");
  assert.equal(noPrice.roi, null);
});
