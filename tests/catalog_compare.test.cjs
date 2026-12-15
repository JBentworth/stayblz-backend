const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
const { compareCatalogPages, composeFromRelatives, scoreCatalogText } = require("../dist/lib/auction/catalogCompare");

test("a hidden own page is scored against a relative, and a longer produce record is an update", () => {
  assert.equal(scoreCatalogText("Dam of 4 foals, 1 to race.", "Dam of 6 foals, 2 to race."), "updated");
  assert.equal(scoreCatalogText("By BERNARDINI (2003). Sire of 9 crops.", "By BERNARDINI (2003). Sire of 11 crops."), "updated");
  assert.equal(scoreCatalogText("By CLASSIC EMPIRE (2014), $2,520,220, champion.", "By CLASSIC EMPIRE(2014). Champion 2-year-old."), "updated");
  assert.equal(scoreCatalogText("3rd dam WATER LILY (FR), by Riverman. Winner at 2.", "WATER LILY (FR), by Riverman. Winner at 2 in France."), "updated");
  assert.equal(scoreCatalogText("1st dam MRS. COOPER, by Unified. Dam of 2 other registered foals.", "MRS. COOPER, by Unified. Dam of 3 foals of racing age."), "updated");
  assert.equal(scoreCatalogText("1st dam Bartiromo SI 87, by Walk Thru Fire. Winner at 2, $8,292.", "Bartiromo SI 87, by Walk Thru Fire. Winner to 3, $8,292."), "updated");

  const own = buildOwnCatalog(
    ["By SIRE (2010). Stakes winner.", "1st dam", "DAM, by Storm Cat. Dam of 3 foals.", "2nd dam", "SECOND, by A.P. Indy.", "3rd dam", "THIRD, by Danzig.", "4th dam", "FOURTH, by Mr. Prospector. Winner at 3."].join("\n"),
    { name: "Subject", sourceUrl: "https://example.com/own.pdf", fetchedAt: "2024-01-01" },
  );
  const relative = buildOwnCatalog(
    ["By SIRE (2010). Stakes winner.", "1st dam", "DAM, by Storm Cat. Dam of 4 foals.", "2nd dam", "SECOND, by A.P. Indy.", "3rd dam", "THIRD, by Danzig.", "4th dam", "FOURTH, by Mr. Prospector. Winner at 3, $20,000."].join("\n"),
    { name: "Half", sourceUrl: "https://example.com/half.pdf", fetchedAt: "2025-01-01" },
  );
  const composed = composeFromRelatives(own, [{
    relation: "maternal_half", name: "Half", sire: "Other", dam: "Dam",
    sourceUrl: "https://example.com/half.pdf", sourceDate: "2025", sortDate: "2025-01",
    sale: "Test", hip: "2", foalingYear: 2024, sections: relative.sections, bracket: relative.bracket,
  }], { sire: "Sire", dam: "Dam", name: "Subject" });
  const fourth = composed.sections.find((section) => section.id === "dam-4");
  assert.ok(fourth && /FOURTH/i.test(fourth.text), "a relative's 4th dam is copied");
  assert.equal(scoreCatalogText("GENTLE GALE, by Storm Cat. Dam of 2 foals.", "GENTLE GALE, by Storm Cat. Dam of 5 foals."), "updated");
  assert.equal(scoreCatalogText("By TAPIT.", "By UNCLE MO."), "wrong");
  assert.equal(scoreCatalogText("By TAPIT. Winner.", ""), "missing");
  assert.equal(scoreCatalogText("By TAPIT. Winner at two.", "By TAPIT. Winner at two."), "exact");

  const anonymity = buildOwnCatalog(
    ["By INTO MISCHIEF (2019). Stakes winner.", "1st dam", "STORMY SUNDAY, by Storm Cat. Dam of 3 foals.", "2nd dam", "SUNDAY SILENCE."].join("\n"),
    { name: "Anonymity", sourceUrl: "https://digital.fasigtipton.com/sales/entry/9147/anonymity", fetchedAt: "2026-12-01" },
  );
  const half = buildOwnCatalog(
    ["By INTO MISCHIEF (2019). Stakes winner.", "1st dam", "STORMY SUNDAY, by Storm Cat. Dam of 3 foals.", "2nd dam", "SUNDAY SILENCE."].join("\n"),
    { name: "Half", sourceUrl: "https://obscatalog.com/2023/85.pdf", fetchedAt: "2023-03-01" },
  );
  const family = [{
    relation: "maternal_half",
    name: "Half",
    sire: "Uncle Mo",
    dam: "Stormy Sunday",
    sourceUrl: "https://obscatalog.com/2023/85.pdf",
    sourceDate: "March 2023",
    sortDate: "2023-03",
    sale: "OBS March 2023",
    hip: "85",
    foalingYear: 2021,
    sections: half.sections,
    bracket: half.bracket,
  }];
  const again = composeFromRelatives(anonymity, family, { sire: "Into Mischief", dam: "Stormy Sunday", name: "Anonymity" });
  const scores = compareCatalogPages(anonymity, again);
  const dam = scores.find((row) => row.id === "dam-1");
  assert.equal(dam.verdict, "exact");
  assert.ok(!again.sections.some((section) => section.source.sourceUrl.includes("9147")));
});
