const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { hipsFromQhBook, parseQhPage, salesFromQhResults, qhNameKey, loginOnlyCatalog } = require("../dist/lib/auction/qhParse");
const { buildQhOwn, pageMatchesSource, resolveQh, qhConflict, qhBracket } = require("../dist/lib/auction/qhPage");
const { readQhPdfPage, applyQhPdfPage } = require("../dist/lib/auction/qhPdf");
const { qhCatalogsOn } = require("../dist/lib/features");
const { blockedCatalogHost } = require("../dist/lib/auction/facts");
const { QH_SUGGESTED } = require("../dist/lib/auction/qhHouses");

const fetchedAt = "2026-12-14T01:10:00.000Z";
const heritageUrl = "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf";
const losUrl = "https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf";
const gun = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-609-gunsumoke.txt", "utf8");
const tarz = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-610-tarzans-tarzi-lo.txt", "utf8");
const ill = fs.readFileSync("tests/fixtures/catalog/qh-losalamitos-2026-1-ill-be-valiant.txt", "utf8");
const fires = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-72-fires-corona-z.txt", "utf8");
const relentless = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-64-relentless-bit.txt", "utf8");

function entry(text, extra) {
  const parsed = parseQhPage(text);
  assert.ok(parsed, "page did not parse");
  return {
    breed: "QH",
    house: extra.house,
    saleCode: extra.saleCode,
    saleName: extra.saleName,
    saleYear: extra.saleYear,
    saleDate: extra.saleDate,
    sourceUrl: extra.sourceUrl,
    fetchedAt: extra.fetchedAt || fetchedAt,
    ...parsed,
  };
}

const heritage = {
  house: "heritage",
  saleCode: "2024-qhy",
  saleName: "Heritage Place Quarter Horse Yearling Sale",
  saleYear: 2024,
  saleDate: "2024-09-19",
  sourceUrl: heritageUrl,
};

test("Gunsumoke, Tarzans Tarzi Lo, and Ill Be Valiant keep the printed page, including SI and ROM", () => {
  const horses = [
    { text: gun, extra: heritage, name: "Gunsumoke", sire: /JESS GOOD CANDY SI 96/, dam: /SUMOKIN SI 103/, rom: /218 ROM/, black: "JM COUNTRY MAN" },
    { text: tarz, extra: heritage, name: "Tarzans Tarzi Lo", sire: /TARZANITO SI 102/, dam: /Fashioneesta/, rom: /34 ROM/, black: "AB WHAT A RUNNER" },
    { text: ill, extra: { house: "losalamitos", saleCode: "2026", saleName: "Los Alamitos Equine Sale", saleYear: 2026, saleDate: "2026-10-03", sourceUrl: losUrl }, name: "Ill Be Valiant", sire: /WALK THRU FIRE SI 92/, dam: /Valiant Freda/, rom: /887 ROM/, black: "KISS THRU FIRE" },
  ];
  for (const horse of horses) {
    const row = entry(horse.text, horse.extra);
    const sale = {
      sale: row.saleName,
      hip: row.hip,
      date: "2024-09-21",
      price: "$150,000",
      buyer: "Holloway, Mandy",
      consignor: row.consignor,
      inFoalTo: "",
      sourceUrl: "https://heritageplace.com/wp-content/uploads/2024/04/2024-HP-QHY-1-911.pdf",
      fetchedAt,
    };
    const page = buildQhOwn(row, horse.name === "Gunsumoke" ? sale : null);
    assert.equal(page.identity, "exact", horse.name);
    assert.equal(page.note, "");
    assert.equal(pageMatchesSource(page, horse.text), "", horse.name);
    const sire = page.sections.find((section) => section.id === "sire");
    const first = page.sections.find((section) => section.id === "dam-1");
    assert.match(sire.text, horse.sire);
    assert.match(sire.text, horse.rom);
    assert.match(first.text, horse.dam);
    const black = page.sections.filter((section) => section.id.startsWith("dam")).some((section) => section.lines.some((line) => line.caps && line.text.startsWith(horse.black)));
    assert.equal(black, true, horse.name);
    assert.equal(page.sections.some((section) => section.text.includes("$150,000") || section.text.includes("Holloway")), false);
    assert.equal(page.bracket.find((item) => item.role === "sire").name.includes("SI"), true);
    if (horse.name === "Gunsumoke") {
      assert.equal(page.sales[0].price, "$150,000");
      assert.equal(page.sales[0].buyer, "Holloway, Mandy");
      assert.match(first.text, /SI 103/);
      assert.match(page.sections.find((section) => section.id === "dam-3").text, /11 ROM/);
    }
    if (horse.name === "Tarzans Tarzi Lo") {
      assert.match(page.sections.find((section) => section.id === "dam-4").text, /4th dam/);
      assert.match(page.sections.find((section) => section.id === "dam-4").text, /BE SO MERRY SI 103/);
      assert.equal(page.bracket.find((item) => item.role === "ss").name, "Favorite Cartel SI 104");
      assert.equal(page.bracket.find((item) => item.role === "ddd").name, "Shes The Fashion SI 93");
      assert.equal(page.sections.filter((section) => section.id === "dam-4").length, 1);
    }
    if (horse.name === "Ill Be Valiant") {
      assert.equal(page.bracket.find((item) => item.role === "ss").name, "First Down Dash SI 105");
      assert.equal(page.bracket.find((item) => item.role === "sds").name, "Beduino TB");
      assert.equal(page.bracket.find((item) => item.role === "ddd").name, "Fearless Freda SI 113");
    }
  }
});

test("Heritage Place Hip 72 fills the sire side of the chart and does not repeat the 4th dam", () => {
  const row = entry(fires, heritage);
  const page = buildQhOwn(row, null);
  const named = Object.fromEntries(page.bracket.map((item) => [item.role, item.name]));
  assert.equal(named.sire, "KVN Corona SI 95");
  assert.equal(named.dam, "Fires Relentless SI 102");
  assert.equal(page.bracket.find((item) => item.role === "dam").year, "2018");
  assert.equal(named.ss, "Corona Cartel SI 97");
  assert.equal(named.sd, "Executive Looks SI 113");
  assert.equal(named.ds, "Hes Relentless SI 107");
  assert.equal(named.dd, "Separate Fire SI 96");
  assert.equal(named.sss, "Holland Ease SI 109");
  assert.equal(named.ssd, "Corona Chick SI 113");
  assert.equal(named.sds, "Executive Menace SI 105");
  assert.equal(named.sdd, "Sticky N Picky SI 108");
  assert.equal(named.dss, "One Famous Eagle SI 101");
  assert.equal(named.dsd, "This Dreams Flying SI 91");
  assert.equal(named.dds, "Walk Thru Fire SI 92");
  assert.equal(named.ddd, "Septacular SI 93");
  assert.equal(page.header.bookTitle, "February 3, 2023 Gray Filly");
  assert.equal(page.header.bookTitle.includes("{"), false);
  assert.equal(page.header.bookTitle.includes("Corona Chick"), false);
  assert.equal(page.sections.filter((section) => section.id === "dam-4").length, 1);
  assert.equal(page.sections.filter((section) => section.label === "4th dam").length, 1);
  assert.match(page.sections.find((section) => section.id === "dam-4").text, /Easy Secret SI 80/);
  assert.equal(page.sections.some((section) => section.source.from === "Fires Corona Z"), false);
  assert.equal(page.sections.some((section) => (section.source.citation || "").includes("Hip 72")), false);
  assert.equal(page.sections.some((section) => section.text.includes("Heritage Place Quarter Horse Yearling Sale")), false);
  assert.equal(pageMatchesSource(page, fires), "");

  // A foaling line that swallowed the top of the chart must not stay in the subtitle.
  const leaked = fires
    .replace("February 3, 2023 Gray Filly", "February 3, 2023 Gray Filly {Corona Chick SI 113 Holland Ease SI 109")
    .replace(/^\s*Holland Ease SI 109\s*$/m, "")
    .replace(/^\s*\{Corona Chick SI 113\s*$/m, "");
  const recovered = buildQhOwn(entry(leaked, heritage), null);
  assert.equal(recovered.header.bookTitle, "February 3, 2023 Gray Filly");
  const recoveredNames = recovered.bracket.map((item) => item.name);
  assert.equal(recoveredNames.includes("Corona Chick SI 113"), true);
  assert.equal(recoveredNames.includes("Holland Ease SI 109"), true);
  assert.equal(recovered.sections.filter((section) => section.id === "dam-4").length, 1);

  // Two great-grandparents on one line must stay in their own slots.
  const joined = fires
    .replace("{One  Famous Eagle SI 101", "{One Famous Eagle SI 101 This Dreams Flying SI 91")
    .replace(/This Dreams Flying SI 91\s*$/m, "");
  const split = buildQhOwn(entry(joined, heritage), null);
  const splitNames = Object.fromEntries(split.bracket.map((item) => [item.role, item.name]));
  assert.equal(splitNames.dss, "One Famous Eagle SI 101");
  assert.equal(splitNames.dsd, "This Dreams Flying SI 91");
  assert.equal(splitNames.dds, "Walk Thru Fire SI 92");
  assert.equal(splitNames.ddd, "Septacular SI 93");

  // The same chart with the braces dropped still keeps the sire above the dam.
  const bare = buildQhOwn(entry(fires.replace(/\{/g, ""), heritage), null);
  const bareNames = Object.fromEntries(bare.bracket.map((item) => [item.role, item.name]));
  assert.equal(bareNames.ss, "Corona Cartel SI 97");
  assert.equal(bareNames.sd, "Executive Looks SI 113");
  assert.equal(bareNames.sss, "Holland Ease SI 109");
  assert.equal(bareNames.sds, "Executive Menace SI 105");
});

test("a sire printed beside his own sire keeps the sire above the dam", () => {
  const row = entry(relentless, { ...heritage, sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf" });
  const page = buildQhOwn(row, null);
  const named = Object.fromEntries(page.bracket.map((item) => [item.role, item.name]));
  assert.equal(named.sire, "Hes Relentless SI 107");
  assert.equal(named.dam, "Lil Bit Valiant");
  assert.equal(named.ss, "One Famous Eagle SI 101");
  assert.equal(named.sd, "This Dreams Flying SI 91");
  assert.equal(named.ds, "Valiant Hero SI 105");
  assert.equal(named.dd, "Rustys Lil Lady");
  assert.equal(named.sss, "Mr Jess Perry SI 113");
  assert.equal(named.ssd, "One Famous Lady SI 104");
  assert.equal(named.sds, "Strawfly Special SI 97");
  assert.equal(named.sdd, "Dashing Phoebe SI 104");
  assert.equal(named.dss, "First Down Dash SI 105");
  assert.equal(named.dsd, "Corona Chick SI 113");
  assert.equal(named.dds, "Fredricksburg SI 109");
  assert.equal(named.ddd, "Lil Bit Rusty SI 103");
});

test("Hip 72 keeps every sire above his dam, and the PDF font marks black type", async () => {
  const row = entry(fires, heritage);
  const page = buildQhOwn(row, null);
  const swapped = page.bracket.map((item) => {
    const flip = { ds: "dd", dd: "ds", sss: "ssd", ssd: "sss", sds: "sdd", sdd: "sds" };
    return flip[item.role] ? { ...item, role: flip[item.role] } : item;
  });
  const pdf = await readQhPdfPage(fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-72.pdf"), 1);
  assert.ok(pdf, "Hip 72 PDF page");
  const fixed = applyQhPdfPage({ ...page, bracket: swapped }, pdf);
  const named = Object.fromEntries(fixed.bracket.map((item) => [item.role, item.name]));
  assert.equal(named.ss, "Corona Cartel SI 97");
  assert.equal(named.sd, "Executive Looks SI 113");
  assert.equal(named.ds, "Hes Relentless SI 107");
  assert.equal(named.dd, "Separate Fire SI 96");
  assert.equal(named.sss, "Holland Ease SI 109");
  assert.equal(named.ssd, "Corona Chick SI 113");
  assert.equal(named.sds, "Executive Menace SI 105");
  assert.equal(named.sdd, "Sticky N Picky SI 108");
  assert.equal(named.dss, "One Famous Eagle SI 101");
  assert.equal(named.dsd, "This Dreams Flying SI 91");
  assert.equal(named.dds, "Walk Thru Fire SI 92");
  assert.equal(named.ddd, "Septacular SI 93");

  const spans = fixed.sections.flatMap((section) => section.lines.flatMap((line) => line.spans));
  const boldText = spans.filter((span) => span.bold).map((span) => span.text).join(" ");
  const plainText = spans.filter((span) => !span.bold).map((span) => span.text).join(" ");
  assert.match(boldText, /SEPARATE FIRE/);
  assert.match(boldText, /POLITICAL RIVALRY/);
  assert.match(boldText, /My Fancy Corona/);
  assert.match(boldText, /Consigliere/);
  assert.match(boldText, /Bedinette/);
  assert.equal(plainText.includes("Fires Relentless"), true);
  assert.equal(plainText.includes("Spectacular Corona"), true);
  assert.equal(/\bSEPARATE FIRE\b/.test(plainText), false);

  // The dam paragraph still names the dam's sire when the chart pair was read backwards.
  const reversed = fires.replace("Hes Relentless SI 107", "TEMP DAM SIRE").replace("{ Separate Fire SI 96", "{ Hes Relentless SI 107").replace("TEMP DAM SIRE", "Separate Fire SI 96");
  const proseFixed = Object.fromEntries(qhBracket(reversed).map((item) => [item.role, item.name]));
  assert.equal(proseFixed.ds, "Hes Relentless SI 107");
  assert.equal(proseFixed.dd, "Separate Fire SI 96");
});

test("a results sheet stays off the pedigree", () => {
  const text = [
    "609   GUNSUMOKE              150000    Holloway, Mandy                          2/21/23   C   Jess Good Candy / Sumokin ()            Corner K Quarter Horses, Llc",
    "      1   THE RIGHT SPIN                 0   Withdrawn                          AR       4/1/23   F     Apollitical Jess / Carey Corona ()    Cavenaugh Quarter Horses, Llc",
  ].join("\n");
  const sales = salesFromQhResults(text, { sale: "Heritage Place Quarter Horse Yearling Sale", sourceUrl: "https://heritageplace.com/wp-content/uploads/2024/04/2024-HP-QHY-1-911.pdf", fetchedAt });
  const sold = sales.find((row) => row.hip === "609");
  assert.equal(sold.price, "$150,000");
  assert.equal(sold.buyer, "Holloway, Mandy");
  assert.equal(sales.find((row) => row.hip === "1").price, "");
  assert.equal(sales.find((row) => row.hip === "1").buyer, "");
});

test("sibling rebuild is only a suggestion, and a full sibling supplies the page", () => {
  const gunsumoke = entry(gun, heritage);
  const asked = { name: "Another Candy", sire: "Jess Good Candy", dam: "Sumokin", year: 2024, sex: "colt", color: "Gray" };
  const rebuilt = resolveQh(asked, [gunsumoke]);
  assert.equal(rebuilt.status, "suggested");
  assert.equal(rebuilt.page.identity, "suggested");
  assert.equal(rebuilt.page.note, QH_SUGGESTED);
  assert.match(rebuilt.page.sections.find((section) => section.id === "sire").text, /JESS GOOD CANDY SI 96/);
  assert.match(rebuilt.page.sections.find((section) => section.id === "dam-1").text, /SUMOKIN SI 103/);
  assert.match(rebuilt.page.sections.find((section) => section.id === "dam-3").text, /Oh Dusty Bunny/);

  const maternal = resolveQh(
    { name: "Fashion Blood", sire: "Apollitical Blood", dam: "Fashioneesta", year: 2022 },
    [entry(tarz, heritage)],
  );
  assert.equal(maternal.status, "suggested");
  assert.match(maternal.page.sections.find((section) => section.id === "dam-1").text, /Fashioneesta/);
  assert.equal(maternal.page.sections.some((section) => section.id === "sire" && /TARZANITO/.test(section.text)), false);

  const withSire = resolveQh(
    { name: "Fashion Blood", sire: "Jess Good Candy", dam: "Fashioneesta", year: 2022 },
    [entry(tarz, heritage), gunsumoke],
  );
  assert.match(withSire.page.sections.find((section) => section.id === "sire").text, /JESS GOOD CANDY/);
  assert.match(withSire.page.sections.find((section) => section.id === "dam-1").text, /Fashioneesta/);
  assert.equal(withSire.page.sections.some((section) => /SUMOKIN/.test(section.text)), false);

  const paternal = resolveQh(
    { name: "Blue Eyed Jane", sire: "Jess Good Candy", dam: "Some Other Mare", year: 2022 },
    [gunsumoke],
  );
  assert.match(paternal.page.sections.find((section) => section.id === "sire").text, /218 ROM/);
  assert.equal(paternal.page.sections.some((section) => section.id === "dam-1"), false);

  const shifted = resolveQh(
    { name: "Next Tarzan", sire: "Some Sire", dam: "Tarzans Tarzi Lo", year: 2026 },
    [entry(tarz, heritage)],
  );
  assert.match(shifted.page.sections.find((section) => section.id === "dam-1").text, /^1st dam Tarzans Tarzi Lo, by TARZANITO SI 102/);
  assert.match(shifted.page.sections.find((section) => section.id === "dam-2").text, /^2nd dam/);
  assert.equal(shifted.page.sections.some((section) => section.id === "sire" && /TARZANITO SI 102 \(2014\)/.test(section.text)), false);
});

test("the newest catalog refreshes the 1st dam produce record", () => {
  const older = entry(gun, { ...heritage, fetchedAt: "2024-08-01T00:00:00.000Z" });
  const newerText = gun.replace("\n2nd dam\n", "\nLater Foal SI 90 (c. by Jess Good Candy). Winner at 2.\n2nd dam\n");
  const newer = entry(newerText, { ...heritage, fetchedAt: "2026-09-01T00:00:00.000Z", sourceUrl: "https://heritageplace.com/sales_2026/QHY/SessionThree.pdf" });
  newer.hip = "12";
  newer.name = "Later Foal";
  const rebuilt = resolveQh({ name: "Another Candy", sire: "Jess Good Candy", dam: "Sumokin", year: 2024 }, [older, newer]);
  assert.match(rebuilt.page.sections.find((section) => section.id === "dam-1").text, /Later Foal SI 90/);
  assert.equal(rebuilt.page.sections.find((section) => section.id === "dam-1").source.fetchedAt, "2026-09-01T00:00:00.000Z");
});

test("two sources that disagree block Found and show the conflict", () => {
  const left = entry(gun, heritage);
  const right = entry(gun, { ...heritage, house: "ruidoso", saleCode: "2026-select", saleName: "Ruidoso Select Yearling Sale", saleYear: 2026, sourceUrl: "https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf" });
  right.sire = "Apollitical Jess SI 107";
  right.text = right.text.replace("By JESS GOOD CANDY SI 96 (2013).", "By APOLLITICAL JESS SI 107 (2007).");
  const conflict = qhConflict("Gunsumoke", [left, right]);
  assert.equal(conflict.sources.length, 2);
  assert.deepEqual(Object.keys(conflict.sources[0]).sort(), ["hip", "sale", "url"]);
  assert.equal(conflict.sources[0].url, heritageUrl);
  assert.equal(conflict.sources[0].sale, heritage.saleName);
  assert.equal(conflict.sources[1].url, right.sourceUrl);
  assert.equal(resolveQh({ name: "Gunsumoke", sire: "Jess Good Candy", dam: "Sumokin", year: 2023 }, [left, right]).status, "conflict");
  assert.equal(qhNameKey("Sumokin SI 103"), qhNameKey("Sumokin"));
});

test("login pages and Equibase are not catalog sources, and the flag is exact", () => {
  assert.equal(loginOnlyCatalog("https://catalogs.robinglenn.com/Account/Login", 200, "sign in"), true);
  assert.equal(loginOnlyCatalog("https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf", 200, "%PDF"), false);
  assert.equal(blockedCatalogHost("www.equibase.com"), true);
  assert.equal(blockedCatalogHost("www.equineline.com"), true);
  const feature = process.env.FEATURE_QH_CATALOGS;
  const online = process.env.CATALOG_RESOLVE_ONLINE;
  delete process.env.FEATURE_QH_CATALOGS;
  delete process.env.CATALOG_RESOLVE_ONLINE;
  assert.equal(qhCatalogsOn(), false);
  process.env.FEATURE_QH_CATALOGS = "ON";
  process.env.CATALOG_RESOLVE_ONLINE = "on";
  assert.equal(qhCatalogsOn(), false);
  process.env.FEATURE_QH_CATALOGS = "on";
  process.env.CATALOG_RESOLVE_ONLINE = "off";
  assert.equal(qhCatalogsOn(), false);
  process.env.FEATURE_QH_CATALOGS = "on";
  process.env.CATALOG_RESOLVE_ONLINE = "on";
  assert.equal(qhCatalogsOn(), true);
  if (feature === undefined) delete process.env.FEATURE_QH_CATALOGS;
  else process.env.FEATURE_QH_CATALOGS = feature;
  if (online === undefined) delete process.env.CATALOG_RESOLVE_ONLINE;
  else process.env.CATALOG_RESOLVE_ONLINE = online;
});

test("search keeps Quarter Horses and Thoroughbreds on separate filters", async () => {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
  process.env.NODE_ENV = "test";
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const { saveQhEntries } = require("../dist/lib/auction/qhIndex");
  const { searchCatalog } = require("../dist/lib/auction/catalogSearch");
  const previous = { feature: process.env.FEATURE_QH_CATALOGS, online: process.env.CATALOG_RESOLVE_ONLINE, lookup: process.env.FEATURE_CATALOG_LOOKUP };
  process.env.FEATURE_QH_CATALOGS = "on";
  process.env.CATALOG_RESOLVE_ONLINE = "on";
  process.env.FEATURE_CATALOG_LOOKUP = "on";
  const database = await installDatabase(supabase);
  try {
    const saved = await saveQhEntries([entry(gun, heritage)], []);
    assert.equal(saved, 1);
    await database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, catalog_url, source_url, registered_name, name_key, breed)
       values ('fasig', '1020', 'Kentucky October Yearlings', '155', 'Tapit', 'Stormy Sunday', 'tapit', 'stormy sunday', 'https://www.fasigtipton.com/catalogs/2020/1026/155.pdf', 'https://www.fasigtipton.com/catalogs/2020/1026/155.pdf', 'Anonymity', 'anonymity', 'TB')`,
    );
    const qh = await searchCatalog({ name: "Gunsumoke", breed: "QH" });
    assert.equal(qh.results.length, 1);
    assert.equal(qh.results[0].breed, "QH");
    assert.equal(qh.results[0].identity, "exact");
    assert.equal(qh.results[0].hip, "609");
    assert.equal(qh.conflict, undefined);
    const tb = await searchCatalog({ name: "Gunsumoke", breed: "TB" });
    assert.equal(tb.results.length, 0);
    const anonymity = await searchCatalog({ name: "Anonymity", breed: "QH" });
    assert.equal(anonymity.results.length, 0);
    const thoroughbred = await searchCatalog({ name: "Anonymity", breed: "TB" });
    assert.equal(thoroughbred.results.some((row) => row.breed === "QH"), false);
  } finally {
    await database.close();
    for (const [key, value] of [["FEATURE_QH_CATALOGS", previous.feature], ["CATALOG_RESOLVE_ONLINE", previous.online], ["FEATURE_CATALOG_LOOKUP", previous.lookup]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a book splits into hips and skips a thoroughbred page", () => {
  const book = `${gun}\f${tarz}\fHip No.\n1\nBrown Colt TB\nBy TAPIT (2001).\n1st dam STORMY SUNDAY, by Sir Cat.\n`;
  const hips = hipsFromQhBook(book + "\fHip No.\n14 Skids TB 14\nMarch 1, 2025 Bay Colt\nBy MARKING (2012).\n1st dam SOME MARE, by Tapit.\n", { ...heritage, fetchedAt });
  assert.deepEqual(hips.map((hip) => hip.hip), ["609", "610"]);
  assert.equal(parseQhPage("Hip No.\n14 Skids TB 14\nMarch 1, 2025 Bay Colt\nBy MARKING (2012).\n1st dam SOME MARE, by Tapit.\n"), null);
  assert.equal(hips[0].breed, "QH");
  assert.equal(hips[0].page, 732);
});

test("the name comes from the page's title line, not from the line nearest the date", () => {
  const page = (title, dateLine, left) => `Hip No.   Consigned by Lazy E Ranch LLC, Agent 12     Hip No.\n\n86        ${title}        86\n\n${dateLine}\n${left}\n\n6458475\n\nBy BOGART SI 98 (2013). Winner.\n1st dam\nBig Dream Baby SI 98, by Apollitical Jess SI 107. Winner.\n2nd dam\nKates Dynasty SI 99, by FDD Dynasty SI 102. Winner.\n`;
  const walkers = parseQhPage(page("Walkers Dream", "   Bogart SI 98  March 13, 2025 Red Roan Colt   {Corona Chick SI 113", "Walkers Dream"));
  assert.deepEqual([walkers.hip, walkers.name, walkers.sire, walkers.foalingYear, walkers.color, walkers.sex], ["86", "Walkers Dream", "BOGART SI 98", 2025, "Red Roan", "colt"]);
  const design = parseQhPage(page("BP CK By Design", "   April 19, 2025 Colt", "BP CK By Design"));
  assert.deepEqual([design.name, design.foalingYear, design.sex, design.color], ["BP CK By Design", 2025, "colt", ""]);
  const mare = parseQhPage(page("W R Cactus Candy SI      97", "   2022 Sorrel Mare      Favorite Trick", "W R Cactus Candy SI 97"));
  assert.deepEqual([mare.name, mare.foalingYear, mare.sex, mare.color], ["W R Cactus Candy", 2022, "mare", "Sorrel"]);
  const pending = parseQhPage(page("Name Pending", "   April 16, 2025 Bay Colt", "Name Pending"));
  assert.equal(pending.namedOnPage, false);
});

test("a Quarter Horse result opens its own page, and 'Name Pending' is never a name", async () => {
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const { saveQhEntries, qhBookLoaded } = require("../dist/lib/auction/qhIndex");
  const { searchCatalog } = require("../dist/lib/auction/catalogSearch");
  const { openIndexedHip, catalogHipRecord } = require("../dist/lib/auction/catalogLookup");
  const { useAuctionHttp } = require("../dist/lib/auction/http");
  const keys = ["FEATURE_QH_CATALOGS", "CATALOG_RESOLVE_ONLINE", "FEATURE_CATALOG_LOOKUP"];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = "on";
  const database = await installDatabase(supabase);
  const asked = [];
  useAuctionHttp(async (url) => {
    asked.push(String(url));
    throw new Error("offline");
  });
  try {
    assert.equal(await qhBookLoaded(heritage), false);
    const unnamed = { ...entry(tarz, heritage), name: "Name Pending", namedOnPage: false };
    assert.equal(await saveQhEntries([entry(gun, heritage), unnamed], []), 2);
    assert.equal(await qhBookLoaded(heritage), true);
    const stored = await database.db.query("select hip, registered_name, name_key from auction_hip_index where breed = 'QH' order by hip");
    assert.deepEqual(stored.rows, [{ hip: "609", registered_name: "Gunsumoke", name_key: "gunsumoke" }, { hip: "610", registered_name: "", name_key: "" }]);
    const found = await searchCatalog({ name: "Gunsumoke", breed: "" });
    const hit = found.results.find((row) => row.hip === "609");
    assert.ok(hit?.hipIndexId, JSON.stringify(found.results));
    const opened = await openIndexedHip({ hipIndexId: hit.hipIndexId, buyerId: null, idempotencyKey: null, unlock: false });
    assert.equal(opened.state, "page");
    assert.match(JSON.stringify(opened.page.sections), /SUMOKIN SI 103/);
    delete process.env.FEATURE_QH_CATALOGS;
    delete process.env.CATALOG_RESOLVE_ONLINE;
    const direct = await openIndexedHip({ hipIndexId: hit.hipIndexId, buyerId: null, idempotencyKey: null, unlock: false });
    assert.equal(direct.state, "page");
    assert.match(JSON.stringify(direct.page.sections), /SUMOKIN SI 103/);
    const hidden = await searchCatalog({ name: "Gunsumoke", breed: "QH" });
    assert.equal(hidden.results.length, 0);
    process.env.FEATURE_QH_CATALOGS = "on";
    process.env.CATALOG_RESOLVE_ONLINE = "on";
    const record = await catalogHipRecord(hit.hipIndexId);
    assert.equal(record.title, "Gunsumoke");
    assert.equal((await searchCatalog({ name: "Name Pending", breed: "QH" })).results.length, 0);
    // The link is the whole sale book. Opening one horse never downloads it.
    assert.equal(asked.some((url) => url.endsWith(".pdf")), false, asked.join(" "));
  } finally {
    useAuctionHttp(null);
    await database.close();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});

test("a name used in both breeds shows both horses, and a hip number shared with other sales still finds its page", async () => {
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const { saveQhEntries } = require("../dist/lib/auction/qhIndex");
  const { searchCatalog } = require("../dist/lib/auction/catalogSearch");
  const { useAuctionHttp } = require("../dist/lib/auction/http");
  // "async" is how the live site answers: the index first, without waiting for a sale company's website.
  const keys = ["FEATURE_QH_CATALOGS", "CATALOG_RESOLVE_ONLINE", "FEATURE_CATALOG_LOOKUP", "CATALOG_RESOLVE_ASYNC"];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = "on";
  const database = await installDatabase(supabase);
  useAuctionHttp(async () => {
    throw new Error("offline");
  });
  try {
    await database.db.query(
      `insert into catalog_qh_pages (house, sale_code, hip, page_text, source_url)
       select 'heritage', 'other-' || n, '609', 'A page from another sale.', 'https://heritageplace.com/other.pdf' from generate_series(1, 60) n`,
    );
    assert.equal(await saveQhEntries([entry(gun, heritage)], []), 1);
    const page = (await searchCatalog({ name: "Gunsumoke", breed: "QH" })).results;
    assert.equal(page.length, 1);
    assert.ok(page[0].built, "the page of the right sale was not found");
    await database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, registered_name, name_key, breed)
       values ('keeneland', 'k325', 'Keeneland k325', '1270', 'Olympiad', 'Kitzys Rocket', 'olympiad', 'kitzys rocket', 'Gunsumoke', 'gunsumoke', 'TB')`,
    );
    const breeds = async (ask) => (await searchCatalog(ask)).results.map((row) => [row.breed, row.hip, row.identity]);
    assert.deepEqual(await breeds("Gunsumoke"), [["TB", "1270", "exact"], ["QH", "609", "exact"]]);
    assert.deepEqual(await breeds({ name: "Gunsumoke", breed: "TB" }), [["TB", "1270", "exact"]]);
    assert.deepEqual(await breeds({ name: "Gunsumoke", breed: "QH" }), [["QH", "609", "exact"]]);
    // The single box also takes a sire or a dam, with or without the rest of the name.
    assert.deepEqual(await breeds("Jess Good Candy"), [["QH", "609", "suggested"]]);
    assert.deepEqual(await breeds({ q: "Jess Good", breed: "QH" }), [["QH", "609", "suggested"]]);
    assert.deepEqual(await breeds({ q: "Jess Good Candy", breed: "TB" }), []);
    // Both parents typed: only the horse they belong to.
    assert.deepEqual(await breeds({ name: "Gunsumoke", sire: "Olympiad", dam: "Kitzys Rocket" }), [["TB", "1270", "exact"]]);
  } finally {
    useAuctionHttp(null);
    await database.close();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});

test("a search by sire and dam stops waiting for the sale company's website and shows what is on file", async () => {
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const { searchCatalog } = require("../dist/lib/auction/catalogSearch");
  const { useAuctionHttp } = require("../dist/lib/auction/http");
  const keys = ["CATALOG_RESOLVE_ONLINE", "FEATURE_CATALOG_LOOKUP", "CATALOG_RESOLVE_ASYNC"];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = "on";
  const clock = Date.now;
  const database = await installDatabase(supabase);
  let asked = 0;
  useAuctionHttp(async () => {
    asked += 1;
    throw new Error("offline");
  });
  const settled = async (ask) => {
    for (let i = 0; i < 100; i++) {
      const found = await searchCatalog(ask);
      if (found.resolveStatus !== "pending") return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("still pending");
  };
  try {
    await database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, breed)
       values ('keeneland', 'k322', 'Keeneland k322', '1000', 'Vekoma', 'Zeyna', 'vekoma', 'zeyna', 'TB')`,
    );
    const ask = { sire: "Vekoma", dam: "Zeyna" };
    assert.equal((await searchCatalog(ask)).resolveStatus, "pending");
    const found = await settled(ask);
    assert.equal(found.resolveStatus, "ready");
    assert.deepEqual(found.results.map((row) => row.hip), ["1000"]);
    // Nothing was there, so the website is left alone for a while.
    const before = asked;
    assert.ok(before > 0);
    assert.equal((await searchCatalog(ask)).resolveStatus, "ready");
    assert.equal(asked, before);
    assert.equal((await settled({ sire: "No Such Sire", dam: "No Such Dam" })).resolveStatus, "miss");
    // A website that never answers does not hold the search either.
    let release = () => undefined;
    const held = new Promise((resolve, reject) => {
      release = () => reject(new Error("offline"));
    });
    held.catch(() => undefined);
    useAuctionHttp(() => held);
    const slow = { sire: "Vekoma", dam: "Zeyna", name: "Not Printed" };
    assert.equal((await searchCatalog(slow)).resolveStatus, "pending");
    Date.now = () => clock() + 13_000;
    const late = await searchCatalog(slow);
    assert.equal(late.resolveStatus, "ready");
    assert.deepEqual(late.results.map((row) => row.hip), ["1000"]);
    release();
  } finally {
    Date.now = clock;
    useAuctionHttp(null);
    await database.close();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});
