const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { normalizeCatalogText, buildOwnCatalog, completeFromFamily, fillCatalogGaps, pedigreeFrom, rebuildCatalog } = require("../dist/lib/auction/catalogBuild");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { catalogAnyHorseOn: flagOn } = require("../dist/lib/features");

const anonymityText = fs.readFileSync("tests/fixtures/catalog/fasig-digital-659.txt", "utf8");
const pantherText = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.txt", "utf8");
const entry = "https://digital.fasigtipton.com/sales/entry/9147/anonymity";
const fetchedAt = "2026-12-13T23:45:00.000Z";

const sale = {
  sale: "December Digital Sale 2026",
  hip: "659",
  date: "2026-12-09",
  price: "$11,000",
  buyer: "J Bentworth",
  consignor: "Runnymede Farm LLC, Agent",
  inFoalTo: "",
  sourceUrl: entry,
  fetchedAt,
};

test("the page payload carries the sire paragraph and the dam sections", () => {
  const page = buildOwnCatalog(
    "Anonymity\nBy TAPIT (2001). Black type sire. Sire of champions.\n1st dam\nSTORMY SUNDAY, by Sir Cat. 3 wins.\n2nd dam\nTHINKIN'STRAIT, by Highland Park.\n",
    { name: "Anonymity", sourceUrl: "https://digital.fasigtipton.com/sales/entry/9147/anonymity", fetchedAt: "2026-12-14T00:00:00.000Z" },
  );
  const sheet = pedigreeFrom(page);
  assert.match(sheet.sireParagraph, /Black type sire/);
  assert.equal(sheet.dams.length, 2);
  assert.match(sheet.dams[0].paragraphs[0].runs[0].text, /STORMY SUNDAY/);
  assert.match(sheet.dams[1].paragraphs[0].runs[0].text, /THINKIN/);
  assert.equal(sheet.dams[0].sourceUrl, "https://digital.fasigtipton.com/sales/entry/9147/anonymity");
});

test("siblings and the sire's newest book fill a thin digital page, and a paternal half does not supply dams", () => {
  const own = buildOwnCatalog("Anonymity\nBy TAPIT\n1st dam\nSTORMY SUNDAY, by Sir Cat.\n", {
    name: "Anonymity",
    sourceUrl: "https://digital.fasigtipton.com/sales/entry/9147/anonymity",
    fetchedAt: "2026-12-01T00:00:00.000Z",
  });
  const section = (id, label, text, url, date) => ({
    id, label, text, missing: "", asOf: "",
    lines: [{ text, caps: false, kind: "lead", spans: [{ text, bold: true, italic: false }] }],
    source: { sourceUrl: url, fetchedAt: date, from: label, citation: label },
  });
  const names = ["sire", "ss", "sss", "ssd", "sd", "sds", "sdd", "dam", "ds", "dss", "dsd", "dd", "dds", "ddd"];
  const bracket = (sire, dam) => names.map((role) => ({ role, name: role.startsWith("d") || role === "dam" ? dam + role : sire + role, year: "" }));
  const page = completeFromFamily(own, [
    {
      relation: "maternal_half",
      name: "Into Mischief – Stormy Sunday",
      sire: "Into Mischief",
      dam: "Stormy Sunday",
      sourceUrl: "https://obscatalog.com/mar/2023/85.PDF",
      sourceDate: "March 2023",
      sale: "OBS March 2023",
      hip: "85",
      foalingYear: 2021,
      sections: [
        section("dam-1", "1st dam", "1st dam STORMY SUNDAY, by Sir Cat. Dam of 9 registered foals, including HANSEN [G1].", "https://obscatalog.com/mar/2023/85.PDF", "2023-03-01"),
        section("dam-2", "2nd dam", "2nd dam THINKIN'STRAIT, by Highland Park. Winner at 3 and 4.", "https://obscatalog.com/mar/2023/85.PDF", "2023-03-01"),
        section("dam-3", "3rd dam", "3rd dam TESCUDERA, by Temperence Hill. Placed at 3.", "https://obscatalog.com/mar/2023/85.PDF", "2023-03-01"),
      ],
      bracket: bracket("Into Mischief", "Stormy Sunday"),
    },
    {
      relation: "sire_book",
      name: "Tapit – Other Mare",
      sire: "Tapit",
      dam: "Other Mare",
      sourceUrl: "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf",
      sourceDate: "2026-10-19",
      sale: "Kentucky October Yearlings",
      hip: "365",
      foalingYear: 2025,
      sections: [section("sire", "Sire", "By TAPIT (2001). Black-type winner of $557,300. Leading sire.", "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf", "2026-10-19")],
      bracket: bracket("Tapit", "Other Mare"),
    },
    {
      relation: "paternal_half",
      name: "From The Gods",
      sire: "Tapit",
      dam: "Other Mare",
      sourceUrl: "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf",
      sourceDate: "2026-10-19",
      sale: "Kentucky October Yearlings",
      hip: "365",
      foalingYear: 2025,
      sections: [section("dam-2", "2nd dam", "2nd dam SHOULD NOT APPEAR, by Nobody.", "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf", "2026-10-19")],
      bracket: [],
    },
  ]);
  assert.match(page.sections.find((row) => row.id === "sire").text, /Leading sire/);
  assert.match(page.sections.find((row) => row.id === "dam-1").text, /HANSEN/);
  assert.match(page.sections.find((row) => row.id === "dam-2").text, /THINKIN/);
  assert.match(page.sections.find((row) => row.id === "dam-3").text, /TESCUDERA/);
  assert.equal(page.sections.some((row) => /SHOULD NOT APPEAR/.test(row.text)), false);
  assert.equal(page.bracket.length, 14);
  assert.equal(page.bracket.find((row) => row.role === "sire").name, "Tapitsire");
  assert.equal(page.bracket.find((row) => row.role === "dam").name, "Stormy Sundaydam");
  assert.match(page.sections.find((row) => row.id === "sire").source.from, /sire's yearling page/);
  assert.match(page.sections.find((row) => row.id === "dam-2").source.from, /maternal half sibling/);
  assert.match(page.sections.find((row) => row.id === "dam-2").source.from, /OBS March 2023 Hip 85$/);
  assert.match(page.sections.find((row) => row.id === "dam-2").source.fetchedAt, /March 2023/);
  assert.deepEqual(page.sections.map((row) => row.id).filter((id) => ["sire", "dam-1", "dam-2", "dam-3"].includes(id)), ["sire", "dam-1", "dam-2", "dam-3"]);
});

test("a missing 3rd dam comes from the maternal pedigree chart, still in book order", () => {
  const own = buildOwnCatalog("Truge\nBy DIALED IN\n1st dam\nREGGAE QUEEN, by Dynaformer.\n", {
    name: "Truge",
    sourceUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge",
    fetchedAt: "2026-12-14T00:00:00.000Z",
  });
  const section = (id, label, text) => ({
    id, label, text, missing: "", asOf: "",
    lines: [{ text, caps: false, kind: "lead", spans: [{ text, bold: false, italic: false }] }],
    source: { sourceUrl: "https://www.fasigtipton.com/catalogs/2024/1015/159.pdf", fetchedAt: "2024-10-15", from: label, citation: label },
  });
  const names = ["sire", "ss", "sss", "ssd", "sd", "sds", "sdd", "dam", "ds", "dss", "dsd", "dd", "dds", "ddd"];
  const page = completeFromFamily(own, [{
    relation: "maternal_half",
    name: "Sailonsilvergirl",
    sire: "Mizzen Mast",
    dam: "Reggae Queen",
    sourceUrl: "https://www.fasigtipton.com/catalogs/2024/1015/159.pdf",
    sourceDate: "2024-10-15",
    sale: "The Saratoga Fall Sale",
    hip: "159",
    foalingYear: 2017,
    sections: [
      section("dam-1", "1st dam", "1st dam REGGAE QUEEN, by Dynaformer. Dam of 6 other foals, including CELTIC NEW YEAR [G2]."),
      section("dam-2", "2nd dam", "2nd dam VALID VICTRESS, by Valid Appeal. Dam of 8 winners, including PERFECT STING [G1]."),
    ],
    bracket: names.map((role) => ({ role, name: role === "ddd" ? "Grecian Victory" : role === "dd" ? "Valid Victress" : "Reggae Queen", year: "" })),
  }]);
  assert.equal(page.sections.find((row) => row.id === "dam-3").text, "Grecian Victory");
  assert.doesNotMatch(page.sections.find((row) => row.id === "dam-3").text, /^(?:1st|2nd|3rd|4th) dam/i);
  assert.equal(page.sections.find((row) => row.id === "dam-3").label, "3rd dam");
  assert.match(page.sections.find((row) => row.id === "dam-1").source.from, /Sailonsilvergirl \(Mizzen Mast – Reggae Queen\), 2017/);
  assert.match(page.sections.find((row) => row.id === "dam-1").source.from, /maternal half sibling/);
  assert.match(page.sections.find((row) => row.id === "dam-1").source.from, /The Saratoga Fall Sale Hip 159/);
  assert.doesNotMatch(page.sections.find((row) => row.id === "dam-1").source.from, /2024-10-15/);
  assert.match(page.sections.find((row) => row.id === "dam-1").source.fetchedAt, /2024-10-15/);
  assert.match(page.sections.find((row) => row.id === "dam-3").source.from, /pedigree chart/);
  assert.deepEqual(page.sections.map((row) => row.id).filter((id) => id === "sire" || id.startsWith("dam-")), ["sire", "dam-1", "dam-2", "dam-3"]);
});

test("black type follows the font, and the sire paragraph stays bold", () => {
  const { applyBlackType, buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
  const page = buildOwnCatalog(
    "By TAPIT (2001). Leading sire.\n1st dam\nSTORMY SUNDAY, by Sir Cat. Dam of 9 foals. HANSEN(c. by Tapit). Anonymity(f. by Tapit). Tapanna (g. by Tapit).\n",
    { name: "Anonymity", sourceUrl: "https://example.com/anonymity", fetchedAt: "2026-12-14T00:00:00.000Z" },
  );
  const painted = applyBlackType(page, [
    { text: "HANSEN", bold: true },
    { text: "Anonymity", bold: true },
    { text: "Tapanna", bold: false },
    { text: "By TAPIT", bold: true },
  ]);
  const sire = painted.sections.find((row) => row.id === "sire");
  assert.ok(sire.lines.every((line) => line.spans.every((span) => span.bold)));
  const dam = painted.sections.find((row) => row.id === "dam-1");
  const spans = dam.lines.flatMap((line) => line.spans);
  assert.equal(spans.find((span) => span.text === "HANSEN").bold, true);
  assert.equal(spans.find((span) => span.text === "Anonymity").bold, true);
  assert.equal(spans.find((span) => /Tapanna/.test(span.text)).bold, false);
  const sheet = require("../dist/lib/auction/catalogBuild").pedigreeFrom(painted);
  assert.equal(sheet.dams[0].paragraphs[0].runs.find((run) => run.text === "HANSEN").bold, true);
});

test("the OBS and Saratoga PDFs mark Hansen, Perfect Sting, and Celtic New Year bold", async () => {
  const { catalogFontSpans } = require("../dist/lib/auction/pdfEmphasis");
  const obs = await catalogFontSpans(fs.readFileSync("tests/fixtures/catalog/obs-2023-85.pdf"));
  const saratoga = await catalogFontSpans(fs.readFileSync("tests/fixtures/catalog/fasig-2024-1015-159.pdf"));
  assert.equal(obs.find((item) => item.text === "HANSEN").bold, true);
  assert.equal(obs.find((item) => item.text === "Anonymity").bold, true);
  assert.equal(obs.find((item) => item.text.startsWith("Tapanna")).bold, false);
  assert.equal(saratoga.find((item) => item.text === "CELTIC NEW YEAR").bold, true);
  assert.equal(saratoga.find((item) => item.text === "PERFECT STING").bold, true);
});

test("an own page is labeled as the horse's catalog, and the dam text leaves the label off", () => {
  const { ownCatalogFrom, stripCatalogLead } = require("../dist/lib/auction/catalogBuild");
  assert.equal(
    ownCatalogFrom("Panther Island", { sale_name: "Kentucky October Yearlings", hip: "98", catalog_url: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf" }),
    "Panther Island · own catalog page · Kentucky October Yearlings Hip 98",
  );
  assert.equal(stripCatalogLead("3rd dam", "3rd dam GRECIAN VICTORY."), "GRECIAN VICTORY.");
  assert.equal(stripCatalogLead("1st dam", "1st dam REGGAE QUEEN, by Dynaformer."), "REGGAE QUEEN, by Dynaformer.");
});

test("catalog dates come from the sale, not a fetch day", () => {
  const { catalogDate } = require("../dist/lib/auction/catalogBuild");
  assert.equal(catalogDate({ sale_date: null, sale_name: "OBS 2023 mar", catalog_url: "https://obscatalog.com/2023/maroverl/85.pdf" }), "March 2023");
  assert.equal(catalogDate({ sale_date: null, sale_name: "Kentucky October Yearlings", catalog_url: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf" }), "2020-10-26");
  assert.equal(catalogDate({ sale_date: null, sale_name: "Keeneland k223", catalog_url: "https://secure.keeneland.com/sales/k223/pdfs/905.pdf" }), "September 2023");
  assert.equal(catalogDate({ sale_date: "2024-10-15", sale_name: "The Saratoga Fall Sale", catalog_url: "https://www.fasigtipton.com/catalogs/2024/1015/159.pdf" }), "2024-10-15");
  assert.equal(catalogDate({ sale_date: null, sale_name: "December Digital Sale 2026", catalog_url: "https://digital.fasigtipton.com/sales/entry/9147/anonymity" }), "December 2026");
});

test("a gap from a paternal half sibling cannot become a dam section", () => {
  const own = buildOwnCatalog("Anonymity\nBy TAPIT (2001). Sire of winners.\n1st dam\nSTORMY SUNDAY, by Sir Cat.\n", {
    name: "Anonymity",
    sourceUrl: "https://digital.fasigtipton.com/sales/entry/9147/anonymity",
    fetchedAt: "2026-12-14T00:00:00.000Z",
  });
  const filled = fillCatalogGaps(own, [{
    name: "From The Gods",
    sire: "Tapit",
    dam: "Other Mare",
    year: 2024,
    namedOnPage: true,
    relation: "paternal_half",
    text: "By TAPIT (2001).\n1st dam\nOTHER MARE, by Storm Cat.\n2nd dam\nDESERT RUN, by Private Account.\n",
    sourceUrl: "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf",
    fetchedAt: "2026-12-14T00:00:00.000Z",
  }]);
  assert.equal(filled.sections.some((section) => section.id === "dam-2"), false);
  assert.equal(filled.sections.find((section) => section.id === "dam-1").source.sourceUrl, "https://digital.fasigtipton.com/sales/entry/9147/anonymity");
});

test("a paternal half sibling supplies the sire section only", () => {
  const page = rebuildCatalog(
    { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 },
    [{
      name: "From The Gods",
      sire: "Tapit",
      dam: "Other Mare",
      year: 2024,
      namedOnPage: true,
      relation: "paternal_half",
      text: "By TAPIT (2001). Sire of winners.\n1st dam\nOTHER MARE, by Storm Cat.\n",
      sourceUrl: "https://www.fasigtipton.com/catalogs/2026/1019/365.pdf",
      fetchedAt: "2026-12-14T00:00:00.000Z",
    }],
  );
  assert.equal(page.identity, "suggested");
  assert.equal(page.sections.some((section) => section.id.startsWith("dam")), false);
  assert.equal(page.sections.some((section) => section.id === "sire"), true);
  assert.equal(page.sales.length, 0);
});

test("Anonymity's Stayblz page uses her own catalog words, and the sale stays off the pedigree", () => {
  const page = buildOwnCatalog(anonymityText, { name: "Anonymity", sourceUrl: entry, fetchedAt, sale, citation: "Fasig-Tipton December Digital 2026 · Hip 659" });
  const source = normalizeCatalogText(anonymityText);
  assert.equal(page.identity, "exact");
  assert.equal(page.note, "");
  assert.equal(page.sales[0].price, "$11,000");
  assert.equal(page.sales[0].buyer, "J Bentworth");
  const sire = page.sections.find((section) => section.id === "sire");
  const first = page.sections.find((section) => section.id === "dam-1");
  const second = page.sections.find((section) => section.id === "dam-2");
  const race = page.sections.find((section) => section.id === "race");
  const produce = page.sections.find((section) => section.id === "produce");
  for (const section of [sire, first, second, race, produce]) {
    assert.ok(section, "missing section");
    assert.ok(source.includes(section.text), section.id);
    assert.equal(section.text.includes("$11,000"), false);
    assert.equal(section.source.sourceUrl, entry);
    assert.equal(section.source.fetchedAt, fetchedAt);
  }
  assert.match(sire.text, /^By TAPIT \(2001\), \[G1\], \$557,300, leading sire\./);
  assert.match(first.text, /^1st dam STORMY SUNDAY, by Sir Cat\./);
  assert.match(first.text, /HANSEN \(c\. by Tapit\)/);
  assert.match(second.text, /^2nd dam THINKIN'STRAIT, by Highland Park\./);
  assert.match(race.text, /earned \$324,200\./);
  assert.match(produce.text, /2021 Notoriety, g\. by Quality Road\./);
  assert.equal(page.sections.some((section) => section.id === "dam-3"), false);
  assert.equal(page.bracket.some((row) => row.role === "sire" && row.name === "Tapit"), true);
  assert.equal(page.bracket.some((row) => row.role === "dam" && row.name === "Stormy Sunday"), true);
  assert.equal(page.bracket.find((row) => row.role === "sss").name, "A.P. Indy");
  assert.equal(page.bracket.find((row) => row.role === "ssd").name, "Preach");
  assert.equal(page.bracket.find((row) => row.role === "sds").name, "Unbridled");
  assert.equal(page.bracket.find((row) => row.role === "sdd").name, "Ruby Slippers");
  assert.equal(page.bracket.find((row) => row.role === "dss").name, "Storm Cat");
  assert.equal(page.bracket.find((row) => row.role === "dsd").name, "Desert Run");
  assert.equal(page.bracket.find((row) => row.role === "dds").name, "Highland Park");
  assert.equal(page.bracket.find((row) => row.role === "ddd").name, "Tescudera");
  assert.equal(page.sections[0].source.citation, "Fasig-Tipton December Digital 2026 · Hip 659");
  for (const section of page.sections) {
    const body = section.text.replace(/^(?:1st dam|2nd dam|3rd dam|4th dam)\s+/i, "");
    const joined = section.lines.map((line) => line.text).join(" ").replace(/\s+/g, " ").trim();
    assert.equal(joined, body.replace(/\s+/g, " ").trim(), section.id);
    assert.equal(section.lines.some((line) => line.text.startsWith(section.label)), false);
  }
  assert.equal(first.lines.some((line) => line.caps && line.text.startsWith("HANSEN")), true);
  assert.equal(first.lines.some((line) => line.text.startsWith("Korea.")), false);
  assert.match(first.lines.find((line) => line.text.startsWith("HANSEN")).text, /Republic of Korea\.$/);
  assert.equal(second.lines.some((line) => line.text.startsWith("Isabella Monique")), true);
  assert.equal(second.lines.some((line) => line.text.startsWith("Tbtwelve")), true);
  const produceLines = page.sections.find((section) => section.id === "produce");
  assert.match(produceLines.lines[0].text, /^Produce Record: 2024 /);
  assert.equal(produceLines.lines[0].spans[0].bold, true);
  assert.deepEqual(produceLines.lines.slice(1).map((line) => line.text.slice(0, 4)), ["2021", "2022", "2023", "2025", "Not "]);
  assert.match(produceLines.lines[2].text, /Winner at 4, 2026, \$79,563\./);
  assert.equal(produceLines.lines.at(-1).text, "Not mated.");
  assert.match(sire.text, /^By TAPIT \(2001\), \[G1\], \$557,300, leading sire\./);
  assert.equal(race.lines.length, 1);
  assert.match(race.lines[0].text, /^Race Record:/);
  assert.equal(race.lines[0].spans[0].bold, true);
  assert.equal((race.lines[0].text.match(/at 4,/g) || []).length, 2);
  assert.equal(
    race.text,
    "Race Record: At 2, unraced; at 3, one win, once 2nd in 2 starts; at 4, unraced; at 5, twice 2nd (Great Lady M S. [G2], LRC, $40,000, Rancho Bernardo H. [G3], DMR, $20,000), once 3rd (L.A. Woman S. [G3], SA, $12,000); at 4, two wins, twice 2nd (L.A. Woman S. [G3], SA, $20,000, Rancho Bernardo H. [G3], DMR, $20,000), once 3rd (Breeders' Cup Filly and Mare Sprint [G1], CD, $90,000). Totals: 3 wins, 5 times 2nd, twice 3rd, earned $324,200.",
  );
  assert.match(first.text, /Set ncr at Horseshoe Indianapolis/);
  assert.match(first.text, /champion at 2/);
  assert.equal(first.text.includes("Horse shoe"), false);
  assert.equal(first.text.includes("cham pion"), false);
  assert.equal(race.text.includes("un raced"), false);
  assert.equal(race.text.includes("Ber nardo"), false);
  const named = (line, name) => line.kind === "entry" && line.text.startsWith(name);
  assert.equal(first.lines[0].kind, "lead");
  assert.match(first.lines[0].text, /^STORMY SUNDAY, by Sir Cat\./);
  assert.deepEqual(first.lines.slice(1).map((line) => line.kind), ["entry", "entry", "entry", "entry", "entry"]);
  for (const name of ["HANSEN", "Anonymity", "Tapanna", "Gunderson", "Morning Haze"]) {
    assert.ok(first.lines.some((line) => named(line, name)), name);
  }
  assert.equal(second.lines[0].kind, "lead");
  assert.match(second.lines[0].text, /^THINKIN'STRAIT, by Highland Park\./);
  for (const name of ["Isabella Monique", "Fast and Strait", "A. P. Indy Lover", "Tbtwelve", "Mr Dewey", "Queen Field", "Too Tall to Call"]) {
    assert.ok(second.lines.some((line) => named(line, name)), name);
  }
  assert.ok(second.lines.slice(1).every((line) => line.kind === "entry"));
  assert.ok(race.lines.every((line) => line.kind === "lead"));
  assert.ok(produce.lines.every((line) => line.kind === "lead"));
  assert.equal(sire.lines[0].kind, "lead");
  assert.equal(first.lines.find((line) => line.text.startsWith("Tapanna")).text.startsWith("Tapanna (g. by Tapit)."), true);
  assert.equal(first.lines.find((line) => line.text.startsWith("Anonymity")).text.startsWith("Anonymity (f. by Tapit)."), true);
  assert.equal(first.text.includes("(c, by"), false);
});

test("hiding Anonymity's page rebuilds her from Hansen's public pedigree, and a dam page shifts generations", async () => {
  const hansen = await extractPdfText(fs.readFileSync("tests/fixtures/catalog/hansen-2011-tdn.pdf"));
  const hansenUrl = "https://www.thoroughbreddailynews.com/pdf/pedigrees/Hansen.pdf";
  const rebuilt = rebuildCatalog(
    { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014, sex: "mare", color: "Chestnut" },
    [{ name: "Hansen", sire: "Tapit", dam: "Stormy Sunday", year: 2009, namedOnPage: true, relation: "full_sibling", text: hansen, sourceUrl: hansenUrl, fetchedAt: "2011-11-05T00:00:00.000Z", citation: "Thoroughbred Daily News · Hansen pedigree" }],
  );
  assert.equal(rebuilt.identity, "suggested");
  assert.equal(rebuilt.header.color, "Chestnut");
  assert.equal(rebuilt.header.sex, "mare");
  assert.match(rebuilt.sections.find((section) => section.id === "sire").text, /By TAPIT \(2001\), Black type winner, \$557,300/);
  assert.match(rebuilt.sections.find((section) => section.id === "dam-1").text, /STORMY SUNDAY, by Sir Cat/);
  assert.match(rebuilt.sections.find((section) => section.id === "dam-1").text, /HANSEN/);
  assert.match(rebuilt.sections.find((section) => section.id === "dam-1").text, /Anonymity \(by Tapit\)/);
  const hansenDam = rebuilt.sections.find((section) => section.id === "dam-1");
  const hansenSecond = rebuilt.sections.find((section) => section.id === "dam-2");
  const tapanna = hansenDam.lines.find((line) => line.text.startsWith("Tapanna"));
  const added = hansenDam.lines.find((line) => line.text.startsWith("Anonymity"));
  assert.equal(tapanna.kind, "entry");
  assert.equal(tapanna.text.includes("Anonymity"), false);
  assert.equal(tapanna.text.startsWith("Tapanna (c, by Tapit)."), true);
  assert.equal(added.kind, "entry");
  assert.equal(added.text, "Anonymity (by Tapit).");
  const isabella = hansenSecond.lines.find((line) => line.text.startsWith("Isabella Monique"));
  const fast = hansenSecond.lines.find((line) => line.text.startsWith("Fast And Strait"));
  assert.equal(isabella.kind, "entry");
  assert.equal(isabella.text.includes("Fast And Strait"), false);
  assert.equal(isabella.text.startsWith("Isabella Monique (f, by Sir Cat)."), true);
  assert.equal(fast.kind, "entry");
  assert.equal(fast.text.startsWith("Fast And Strait (c, by Fastness (IRE))."), true);
  assert.match(rebuilt.sections.find((section) => section.id === "dam-3").text, /TESCUDERA/);
  assert.match(rebuilt.sections.find((section) => section.id === "race").missing, /Not available from relatives/);
  assert.equal(rebuilt.bracket.find((row) => row.role === "sss").name, "A.P. Indy");
  assert.equal(rebuilt.bracket.find((row) => row.role === "sire").name, "Tapit");
  const labels = rebuilt.sectionSources.map((row) => row.section);
  assert.equal(new Set(labels).size, labels.length);
  assert.ok(rebuilt.sectionSources.some((row) => row.section === "Sire" && /Hansen/.test(row.relative)));
  assert.equal(rebuilt.sections[0].source.sourceUrl, hansenUrl);
  assert.equal(rebuilt.sections.find((section) => section.id === "dam-1").asOf, "2011 source");
  const later = rebuildCatalog(
    { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014, sex: "mare", color: "Chestnut" },
    [
      { name: "Hansen", sire: "Tapit", dam: "Stormy Sunday", year: 2009, namedOnPage: true, relation: "full_sibling", text: hansen, sourceUrl: hansenUrl, fetchedAt: "2011-11-05T00:00:00.000Z" },
      { name: "Later sibling", sire: "Tapit", dam: "Stormy Sunday", year: 2014, namedOnPage: true, relation: "full_sibling", text: anonymityText, sourceUrl: entry, fetchedAt, citation: "Fasig-Tipton December Digital 2026 · Hip 659" },
    ],
  );
  assert.equal(later.status, "blocked");
  assert.equal(later.sections.length, 0);
  assert.equal(later.chargeable, false);
  assert.equal(JSON.stringify(later.sections).includes("Tapanna"), false);
  assert.equal(later.official.some((link) => link.url === entry), true);
  assert.equal(later.official.some((link) => link.url === hansenUrl), true);

  const stormy = `
Stormy Sunday
By SIR CAT (1993). Winner.
1st dam
THINKIN'STRAIT, by Highland Park. Winner at 3 and 4, $14,042.
2nd dam
TESCUDERA, by Somebody. Winner.
`;
  const shifted = rebuildCatalog(
    { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 },
    [{ name: "Stormy Sunday", sire: "Sir Cat", dam: "Thinkin'strait", year: 2002, namedOnPage: true, relation: "dam", text: stormy, sourceUrl: "https://example.com/stormy", fetchedAt }],
  );
  assert.equal(shifted.identity, "suggested");
  assert.match(shifted.sections.find((section) => section.id === "dam-1").text, /^1st dam Stormy Sunday, by Sir Cat\./);
  assert.match(shifted.sections.find((section) => section.id === "dam-2").text, /^2nd dam THINKIN'STRAIT, by Highland Park\./);
  assert.match(shifted.sections.find((section) => section.id === "dam-3").text, /^3rd dam TESCUDERA/);
  assert.equal(shifted.sections.some((section) => section.id === "sire" && /SIR CAT/.test(section.text)), false);
});

test("Truge keeps the digital sale off the pedigree, and Panther Island is a found unnamed yearling", () => {
  const truge = buildOwnCatalog("Truge\nDark Bay mare; foaled 2014\n", {
    name: "Truge",
    sourceUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge",
    fetchedAt,
    sale: { ...sale, sale: "December Digital Sale 2026", hip: "616", price: "$4,000", buyer: "J Bentworth", consignor: "Greenfield Farms, Agent III", inFoalTo: "Rock Your World", sourceUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge" },
  });
  assert.equal(truge.identity, "exact");
  assert.equal(truge.sales[0].hip, "616");
  assert.equal(truge.sales[0].inFoalTo, "Rock Your World");
  assert.equal(truge.sections.some((section) => section.text.includes("Rock Your World")), false);
  assert.equal(truge.sections.some((section) => section.text.includes("$4,000")), false);

  const panther = buildOwnCatalog(pantherText, {
    name: "Panther Island",
    sourceUrl: "https://www.fasigtipton.com/catalogs/2020/1026/web.pdf",
    fetchedAt,
    unnamed: true,
  });
  const source = normalizeCatalogText(pantherText);
  assert.equal(panther.identity, "exact");
  assert.equal(panther.note, "Sold as an unnamed yearling");
  assert.equal(panther.header.name, "Panther Island");
  const first = panther.sections.find((section) => section.id === "dam-1");
  assert.match(first.text, /HOLIDAY BLUES, by Ghostzapper/);
  assert.match(first.text, /This is her first foal\./);
  for (const section of panther.sections) {
    assert.ok(source.includes(section.text), section.id);
    assert.equal(/panther island/i.test(section.text), false);
  }
});

test("catalog bold follows each PDF font run, and every printed dam and footer is kept", async () => {
  const boldNames = (line) => (line.spans || []).filter((span) => span.bold && /[A-Za-z]{3,}/.test(span.text)).map((span) => span.text.trim());
  const plain = (line) => (line.spans || []).every((span) => !span.bold || !/[A-Za-z]{3,}/.test(span.text));
  const pantherPdf = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.pdf");
  const panther = buildOwnCatalog(pantherText, {
    name: "Panther Island",
    sourceUrl: "https://www.fasigtipton.com/catalogs/2020/1026/web.pdf",
    fetchedAt,
    unnamed: true,
    citation: "Fasig-Tipton Kentucky October Yearlings 2020 · Hip 98",
  }, pantherPdf);
  assert.deepEqual(panther.header.printed, ["Dark Bay/Br. Colt.", "March 13, 2019"]);
  assert.equal(panther.bracket.find((row) => row.role === "dam").year, "2013");
  const sire = panther.sections.find((section) => section.id === "sire").lines[0];
  assert.equal(sire.spans.every((span) => span.bold || !/[A-Za-z]/.test(span.text)), true);
  assert.match(sire.text, /^By SPEIGHTSTOWN \(1998\), \$1,258,256/);
  const holiday = panther.sections.find((section) => section.id === "dam-1").lines[0];
  assert.equal(plain(holiday), true);
  assert.match(holiday.text, /^HOLIDAY BLUES, by Ghostzapper\./);
  const deputy = panther.sections.find((section) => section.id === "dam-2").lines[0];
  assert.equal(boldNames(deputy).some((name) => name.startsWith("DEPUTY CURES BLUES")), true);
  assert.equal(/by War Deputy/.test(boldNames(deputy).join(" ")), false);
  const third = panther.sections.find((section) => section.id === "dam-3");
  assert.equal(plain(third.lines[0]), true);
  const seeAbove = third.lines.find((line) => line.text.startsWith("DEPUTY CURES BLUES."));
  assert.equal(seeAbove.kind, "entry");
  assert.match(seeAbove.text, /^DEPUTY CURES BLUES\. Black type winner, see above\./);
  assert.equal(boldNames(seeAbove).some((name) => name.startsWith("DEPUTY CURES BLUES")), true);
  assert.equal(/Black type/.test(boldNames(seeAbove).join(" ")), false);
  for (const name of ["NYUK NYUK NYUK", "BUCEPHALUS", "Sun Hawk", "Ida Bambina", "WINE POLICE", "Moon Traveler"]) {
    const line = panther.sections.flatMap((section) => section.lines).find((row) => row.text.startsWith(name) || row.text.includes(name));
    assert.ok(line, name);
    assert.equal(boldNames(line).some((bit) => bit.startsWith(name)), true, name);
  }
  const fourth = panther.sections.find((section) => section.id === "dam-4");
  assert.match(fourth.lines[0].text, /^SHARMOON \(IRE\), by General Assembly\./);
  assert.equal(fourth.lines.some((line) => line.kind === "entry" && line.text.startsWith("Mooncoin")), true);
  const footer = panther.sections.find((section) => section.id === "footer");
  assert.deepEqual(footer.lines.map((line) => line.text), ["Breeders' Cup nominated.", "KTDF."]);

  const anonymityPdf = fs.readFileSync("tests/fixtures/catalog/fasig-digital-659.pdf");
  const anonymity = buildOwnCatalog(anonymityText, { name: "Anonymity", sourceUrl: entry, fetchedAt, sale, citation: "Fasig-Tipton December Digital 2026 · Hip 659" }, anonymityPdf);
  const stormy = anonymity.sections.find((section) => section.id === "dam-1");
  assert.equal(plain(stormy.lines[0]), true);
  const hansen = stormy.lines.find((line) => line.text.startsWith("HANSEN"));
  assert.equal(hansen.kind, "entry");
  assert.equal(boldNames(hansen)[0].startsWith("HANSEN"), true);
  assert.equal(hansen.text.includes("[ G1]"), false);
  assert.match(hansen.text, /\[G1\]/);
  assert.match(stormy.text, /Horseshoe Indianapolis/);
  const anon = stormy.lines.find((line) => line.text.startsWith("Anonymity"));
  assert.equal(boldNames(anon)[0].startsWith("Anonymity"), true);
  assert.equal(plain(stormy.lines.find((line) => line.text.startsWith("Tapanna"))), true);
  const race = anonymity.sections.find((section) => section.id === "race");
  assert.equal(race.lines.length, 1);
  assert.match(race.lines[0].text, /^Race Record:/);
  assert.equal((race.text.match(/at 4,/g) || []).length, 2);
  assert.match(race.text, /Rancho Bernardo H\./);
  const produce = anonymity.sections.find((section) => section.id === "produce");
  assert.match(produce.lines[0].text, /^Produce Record: 2024 bred to Olympiad\./);
  assert.equal(produce.lines[0].spans[0].bold, true);
  assert.equal(produce.lines.some((line) => line.text === "Not mated."), true);

  const gunText = await extractPdfText(fs.readFileSync("tests/fixtures/catalog/heritage-2024-qhy-609.pdf"));
  const gun = buildOwnCatalog(gunText, {
    name: "Gunsumoke",
    sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf",
    fetchedAt,
    citation: "Heritage Place Quarter Horse Yearling Sale 2024 · Hip 609",
  }, fs.readFileSync("tests/fixtures/catalog/heritage-2024-qhy-609.pdf"));
  assert.match(gun.sections.find((section) => section.id === "sire").text, /JESS GOOD CANDY SI 96/);
  const sumokin = gun.sections.find((section) => section.id === "dam-1").lines[0];
  assert.equal(boldNames(sumokin).some((name) => name.startsWith("SUMOKIN")), true);
  assert.equal(/by Country Chicks Man/.test(boldNames(sumokin).join(" ")), false);
  const chicks = gun.sections.flatMap((section) => section.lines).find((line) => line.text.startsWith("CHICKS GRAY BLURR"));
  assert.equal(chicks.kind, "entry");
  const dash = gun.sections.flatMap((section) => section.lines).find((line) => line.text.startsWith("DASH ON LINE"));
  assert.equal(dash.kind, "entry");
  assert.match(dash.text, /\[G1\]/);
  const placed = gun.sections.flatMap((section) => section.lines).find((line) => line.text.startsWith("Jess Sumokin Hot"));
  assert.equal(plain(placed), true);
  const flags = gun.sections.find((section) => section.id === "footer");
  assert.equal(flags.lines.some((line) => line.text.startsWith("ENGAGEMENTS:")), true);
  assert.equal(flags.lines.some((line) => line.text === "Embryo transfer."), true);
  const finalist = sumokin.spans.find((span) => /finalist/.test(span.text));
  assert.equal(finalist.italic, true);
  assert.equal(finalist.bold, false);
  assert.equal(gun.header.registration, "6298955");
  assert.equal(gun.header.breed, "QH");
  assert.equal(gun.bracket.find((row) => row.role === "sss").name, "Favorite Trick");
  assert.equal(gun.bracket.find((row) => row.role === "sdd").name, "Send Me The Candy SI 97");
  assert.equal(gun.bracket.find((row) => row.role === "ss").name, "Good Reason Sa SI 102");
  const pistol = gun.sections.flatMap((section) => section.lines).find((line) => line.text.includes("Pistol Petey"));
  assert.match(pistol.text, /fnl \[R\] \[G2\]\)\./);
  assert.equal(/\[RG2\]/.test(pistol.text), false);
  const sunday = gun.sections.flatMap((section) => section.lines).find((line) => line.text.includes("THE SUNDAY ASSASSIN"));
  assert.match(sunday.text, /Remington Champ\. Challenge \[G2\], Will Rogers Juvenile Challenge S\., 3rd Will Rogers Derby Challenge, finalist in Remington Champ\. \[G1\]\./);
  const hock = gun.sections.flatMap((section) => section.lines).find((line) => line.text.includes("Doc Hockaday"));
  assert.match(hock.text, /\[R\] \[G3\]/);
  const gradePeriod = gun.sections.flatMap((section) => section.lines).flatMap((line) => line.spans).find((span) => span.text === "[G1]");
  assert.equal(gradePeriod.bold, true);
  const period = gun.sections.flatMap((section) => section.lines).flatMap((line) => line.spans).find((span) => span.text === ".");
  if (period) assert.equal(period.bold, false);
  for (const span of gun.sections.flatMap((section) => section.lines).flatMap((line) => line.spans)) {
    if (span.bold && span.text.length < 24) assert.equal(/\[(?:G[123]|R|L)\]\./.test(span.text), false, span.text);
  }
  assert.equal(panther.header.bookTitle, "Dark Bay or Brown Colt");
  assert.equal(panther.header.breed, "TB");
});

test("catalog lines do not glue a grade into a word or leave a space before punctuation", async () => {
  const pages = [
    buildOwnCatalog(pantherText, { name: "Panther Island", sourceUrl: "https://www.fasigtipton.com/catalogs/2020/1026/web.pdf", fetchedAt }, fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.pdf")),
    buildOwnCatalog(anonymityText, { name: "Anonymity", sourceUrl: entry, fetchedAt }, fs.readFileSync("tests/fixtures/catalog/fasig-digital-659.pdf")),
    buildOwnCatalog(await extractPdfText(fs.readFileSync("tests/fixtures/catalog/heritage-2024-qhy-609.pdf")), { name: "Gunsumoke", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf", fetchedAt }, fs.readFileSync("tests/fixtures/catalog/heritage-2024-qhy-609.pdf")),
    rebuildCatalog(
      { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 },
      [{ name: "Hansen", sire: "Tapit", dam: "Stormy Sunday", year: 2009, namedOnPage: true, relation: "full_sibling", text: await extractPdfText(fs.readFileSync("tests/fixtures/catalog/hansen-2011-tdn.pdf")), sourceUrl: "https://www.thoroughbreddailynews.com/pdf/pedigrees/Hansen.pdf", fetchedAt }],
    ),
  ];
  const bad = /\[RG[123]\]|[A-Za-z]\[(?:G[123]|R|L)\]|\[(?:G[123]|R|L)\][A-Za-z]| +[,.;]/;
  for (const page of pages) {
    for (const line of page.sections.flatMap((section) => section.lines)) {
      assert.equal(bad.test(line.text), false, line.text.slice(0, 180));
    }
  }
});

test("the Stayblz catalog flag is off until it is turned on", () => {
  const previous = process.env.FEATURE_CATALOG_ANY_HORSE;
  delete process.env.FEATURE_CATALOG_ANY_HORSE;
  assert.equal(flagOn(), false);
  process.env.FEATURE_CATALOG_ANY_HORSE = "on";
  assert.equal(flagOn(), true);
  if (previous == null) delete process.env.FEATURE_CATALOG_ANY_HORSE;
  else process.env.FEATURE_CATALOG_ANY_HORSE = previous;
});
