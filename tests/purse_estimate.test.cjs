const { test } = require("node:test");
const assert = require("node:assert/strict");
const { estimatePurse, roundPurseCents } = require("../dist/lib/purseEstimate");
const history = require("../src/data/nominationPurseHistory.json");

function row(year, dollars, name = "Rainbow Futurity") {
  return { name, trackSlug: "ruidoso-downs", year, amountCents: dollars * 100, sourceUrl: "https://www.raceruidoso.com/results" };
}

test("purse amounts round to two significant figures", () => {
  assert.equal(roundPurseCents(44800000), 45000000);
  assert.equal(roundPurseCents(2500000), 2500000);
  assert.equal(roundPurseCents(123456700), 120000000);
});

test("a published purse is kept and is not replaced by an estimate", () => {
  const estimate = estimatePurse([row(2026, 400000)], { name: "Rainbow Futurity", year: 2027, trackSlug: "ruidoso-downs" }, 50000000);
  assert.equal(estimate, null);
});

test("stable purses average and a spread uses the latest year", () => {
  const stable = estimatePurse(
    [row(2024, 440000), row(2025, 450000), row(2026, 460000), row(2023, 100000)],
    { name: "2027 Rainbow Futurity", year: 2027, trackSlug: "ruidoso-downs" },
    null,
  );
  assert.deepEqual(stable, { estimated: true, amount_cents: 45000000, basis_years: [2024, 2025, 2026] });
  const spread = estimatePurse(
    [row(2024, 200000), row(2025, 450000), row(2026, 800000)],
    { name: "Rainbow Futurity", year: 2027, trackSlug: "ruidoso-downs" },
    null,
  );
  assert.deepEqual(spread, { estimated: true, amount_cents: 80000000, basis_years: [2026] });
});

test("no official history leaves the purse hidden", () => {
  assert.equal(estimatePurse([], { name: "Rainbow Futurity", year: 2027 }, null), null);
  assert.equal(estimatePurse([row(2026, 450000, "Other Stakes")], { name: "Rainbow Futurity", year: 2027 }, null), null);
  for (const row of history) {
    assert.equal(row.sourceUrl.startsWith("https://"), true);
    assert.equal(row.amountCents > 0, true);
  }
});
