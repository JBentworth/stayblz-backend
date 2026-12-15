const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
process.env.NODE_ENV = "test";

const panther = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.txt", "utf8");
const anonymity = fs.readFileSync("tests/fixtures/catalog/fasig-digital-659.txt", "utf8");

function texts(page) {
  return Object.fromEntries(page.sections.filter((section) => section.text.trim()).map((section) => [section.id, section.text]));
}

test("the sire and dam block flag is off unless it is exactly on", () => {
  const { catalogSireDamBlocksOn } = require("../dist/lib/features");
  const previous = process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  delete process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  assert.equal(catalogSireDamBlocksOn(), false);
  process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = "ON";
  assert.equal(catalogSireDamBlocksOn(), false);
  process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = "on";
  assert.equal(catalogSireDamBlocksOn(), true);
  if (previous === undefined) delete process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS;
  else process.env.FEATURE_CATALOG_SIRE_DAM_BLOCKS = previous;
});

test("Panther Island and Anonymity round-trip through sire and dam blocks", () => {
  const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
  const { blocksFromCatalog, composeFromBlocks } = require("../dist/lib/auction/catalogBlocks");
  const gunsumoke = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-609-gunsumoke.txt", "utf8");
  const cases = [
    [panther, "Panther Island", "Speightstown", "Holiday Blues", "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf"],
    [anonymity, "Anonymity", "Tapit", "Stormy Sunday", "https://digital.fasigtipton.com/sales/entry/9147/anonymity"],
    [gunsumoke, "Gunsumoke", "Apollitical Blood", "Santa Monica MV", "https://example.com/qh"],
  ];
  for (const [text, name, sire, dam, url] of cases) {
    const built = buildOwnCatalog(text, { name, sourceUrl: url, fetchedAt: "2020-10-26T00:00:00.000Z" });
    const blocks = blocksFromCatalog(built, { sire, dam });
    const composed = composeFromBlocks({ sire, dam, name, own: null, sireBlock: blocks.sire, damBlocks: blocks.dams });
    assert.equal(composed.identity, "suggested");
    assert.equal(composed.note, "Suggested match · Not verified");
    const original = texts(built);
    const again = texts(composed);
    for (const id of ["sire", "dam-1", "dam-2", "dam-3", "dam-4"]) {
      if (!original[id]) continue;
      assert.equal(again[id], original[id], `${name} ${id}`);
      const section = composed.sections.find((row) => row.id === id);
      assert.ok(section.source.fetchedAt, `${name} ${id} has a source date`);
      assert.ok(section.source.sourceUrl.startsWith("https://"), `${name} ${id} keeps the official link`);
    }
  }
});

test("a finished page keeps its own sections when blocks are merged", () => {
  const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
  const { blocksFromCatalog, composeFromBlocks } = require("../dist/lib/auction/catalogBlocks");
  const built = buildOwnCatalog(panther, { name: "Panther Island", sourceUrl: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf", fetchedAt: "2020-10-26T00:00:00.000Z" });
  const blocks = blocksFromCatalog(built, { sire: "Speightstown", dam: "Holiday Blues" });
  const merged = composeFromBlocks({ sire: "Speightstown", dam: "Holiday Blues", name: "Panther Island", own: built, sireBlock: blocks.sire, damBlocks: blocks.dams });
  assert.equal(merged.identity, "exact");
  assert.equal(texts(merged).sire, texts(built).sire);
  assert.equal(texts(merged)["dam-1"], texts(built)["dam-1"]);
});

test("an exact page keeps a short dam line when blocks are merged", () => {
  const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
  const { blocksFromCatalog, composeFromBlocks } = require("../dist/lib/auction/catalogBlocks");
  const built = buildOwnCatalog(panther, { name: "Panther Island", sourceUrl: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf", fetchedAt: "2020-10-26T00:00:00.000Z" });
  built.identity = "exact";
  const third = built.sections.find((section) => section.id === "dam-3");
  assert.ok(third);
  third.text = "Grecian Victory";
  const blocks = blocksFromCatalog(built, { sire: "Speightstown", dam: "Holiday Blues" });
  const longer = blocks.dams.find((row) => row.generation === 3);
  assert.ok(longer);
  longer.body = "Grecian Victory. A later book invented a paragraph.";
  const merged = composeFromBlocks({ sire: "Speightstown", dam: "Holiday Blues", name: "Panther Island", own: built, sireBlock: blocks.sire, damBlocks: blocks.dams });
  const again = merged.sections.find((section) => section.id === "dam-3");
  assert.equal(again.text, "Grecian Victory");
  assert.equal(merged.identity, "exact");
});

test("a sale note is a produce update and does not replace the dam paragraph", () => {
  const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
  const { blocksFromCatalog, composeFromBlocks } = require("../dist/lib/auction/catalogBlocks");
  const note = "1st dam has a '25 TACITUS, '24 MANDALOUN sold for $150k as yearling 2nd dam has a '26 FLIGHTLINE bought for $500k";
  const digital = buildOwnCatalog(note, { name: "Santa Luzia", sourceUrl: "https://digital.fasigtipton.com/sales/entry/8629/santa-luzia", fetchedAt: "2026-12-01T00:00:00.000Z" });
  assert.equal(digital.sections.some((section) => section.id === "dam-1" || section.id === "dam-2"), false);
  const update = digital.sections.find((section) => section.id === "produce");
  assert.match(update.text, /Update · 2026-12-01/);
  assert.match(update.text, /TACITUS/);
  const stored = blocksFromCatalog(digital, { sire: "Silver State", dam: "Send Me On My Way" });
  assert.equal(stored.dams.length, 0);
  const catalog = buildOwnCatalog("1st dam SEND ME ON MY WAY, by Silver Deputy. Dam of 4 foals.", { name: "Half", sourceUrl: "https://www.fasigtipton.com/catalogs/2024/1021/827.pdf", fetchedAt: "2024-10-21T00:00:00.000Z" });
  const blocks = blocksFromCatalog(catalog, { sire: "Silver State", dam: "Send Me On My Way" });
  const merged = composeFromBlocks({
    sire: "Silver State",
    dam: "Send Me On My Way",
    own: null,
    sireBlock: null,
    damBlocks: [...blocks.dams, { ...blocks.dams[0], generation: 0, body: note, sort_date: "2026-12-01", source_date: "2026-12-01", source_url: digital.sections[0] ? "https://digital.fasigtipton.com/sales/entry/8629/santa-luzia" : "https://digital.fasigtipton.com/sales/entry/8629/santa-luzia" }],
  });
  const dam = merged.sections.find((section) => section.id === "dam-1");
  assert.match(dam.text, /SEND ME ON MY WAY/);
  assert.match(dam.text, /TACITUS/);
  const older = composeFromBlocks({
    sire: "Silver State",
    dam: "Send Me On My Way",
    own: null,
    sireBlock: null,
    damBlocks: [...blocks.dams, { ...blocks.dams[0], generation: 0, body: note, sort_date: "2020-01-01", source_date: "2020-01-01", source_url: "https://digital.fasigtipton.com/sales/entry/8629/santa-luzia" }],
  });
  assert.equal(older.sections.find((section) => section.id === "dam-1").text.includes("TACITUS"), false);
});

test("catalog block health lists each sale site", async () => {
  const { catalogBlockHealth, recordBlockRun } = require("../dist/lib/auction/catalogBlocks");
  await recordBlockRun("fasig", "failed", "parser returned no text", 0);
  const health = await catalogBlockHealth();
  assert.equal(health.schedule, "weekly");
  assert.equal(health.flag, "off");
  const fasig = health.sites.find((site) => site.house === "fasig");
  assert.equal(fasig.parser, "failed");
  assert.match(fasig.lastErrorText, /no text/);
  assert.ok(health.sites.some((site) => site.house === "obs" && site.parser === "idle"));
});
