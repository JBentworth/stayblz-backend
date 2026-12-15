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
  assert.equal(scoreCatalogText("GENTLE GALE, by Storm Cat. Dam of 2 foals.", "GENTLE GALE, by Storm Cat. Dam of 5 foals."), "updated");
  assert.equal(scoreCatalogText("By TAPIT.", "By UNCLE MO."), "wrong");
  assert.equal(scoreCatalogText("By TAPIT. Winner.", ""), "missing");
  assert.equal(scoreCatalogText("By TAPIT. Winner at two.", "By TAPIT. Winner at two."), "exact");

  const own = buildOwnCatalog(
    ["By INTO MISCHIEF (2019). Stakes winner.", "1st dam", "STORMY SUNDAY, by Storm Cat. Dam of 3 foals.", "2nd dam", "SUNDAY SILENCE."].join("\n"),
    { name: "Anonymity", sourceUrl: "https://digital.fasigtipton.com/sales/entry/9147/anonymity", fetchedAt: "2026-12-01" },
  );
  const relative = buildOwnCatalog(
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
    sections: relative.sections,
    bracket: relative.bracket,
  }];
  const composed = composeFromRelatives(own, family, { sire: "Into Mischief", dam: "Stormy Sunday", name: "Anonymity" });
  const scores = compareCatalogPages(own, composed);
  const dam = scores.find((row) => row.id === "dam-1");
  assert.equal(dam.verdict, "exact");
  assert.ok(!composed.sections.some((section) => section.source.sourceUrl.includes("9147")));
});
