const { test } = require("node:test");
const assert = require("node:assert/strict");
const { obsCatalogCandidates } = require("../dist/lib/auction/obsUrls");

test("OBS stored links resolve to the file the sale site serves", () => {
  const cases = [
    ["https://obscatalog.com/2026/maroverl/228.pdf", "https://obscatalog.com/2026/149/228.pdf"],
    ["https://obscatalog.com/2026/153/788.pdf", "https://obscatalog.com/2026/151/788.pdf"],
    ["https://obscatalog.com/2026/aproverl/699.pdf", "https://obscatalog.com/2026/150/699.pdf"],
    ["https://obscatalog.com/2026/aproverl/470.pdf", "https://obscatalog.com/2026/150/470.pdf"],
    ["https://obscatalog.com/2026/aproverl/1143.pdf", "https://obscatalog.com/2026/150/1143.pdf"],
    ["https://obscatalog.com/2026/153/460.pdf", "https://obscatalog.com/2026/151/460.pdf"],
    ["https://obscatalog.com/2025/138/377.pdf", "https://obscatalog.com/2025/146/377.pdf"],
    ["https://obscatalog.com/2025/138/34.pdf", "https://obscatalog.com/2025/146/34.pdf"],
    ["https://obscatalog.com/2024/junoverl/76.pdf", "https://obscatalog.com/2024/137/76.pdf"],
    ["https://obscatalog.com/2023/maroverl/85.pdf", "https://obscatalog.com/mar/2023/85.PDF"],
  ];
  for (const [stored, file] of cases) {
    assert.equal(obsCatalogCandidates(stored)[0], file, stored);
  }
});
