const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { hipsFromQhBook, parseQhPage, salesFromQhResults, qhNameKey, loginOnlyCatalog } = require("../dist/lib/auction/qhParse");
const { buildQhOwn, pageMatchesSource, resolveQh, qhConflict } = require("../dist/lib/auction/qhPage");
const { qhCatalogsOn } = require("../dist/lib/features");
const { blockedCatalogHost } = require("../dist/lib/auction/facts");
const { QH_SUGGESTED } = require("../dist/lib/auction/qhHouses");

const fetchedAt = "2026-12-14T01:10:00.000Z";
const heritageUrl = "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf";
const losUrl = "https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf";
const gun = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-609-gunsumoke.txt", "utf8");
const tarz = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-610-tarzans-tarzi-lo.txt", "utf8");
const ill = fs.readFileSync("tests/fixtures/catalog/qh-losalamitos-2026-1-ill-be-valiant.txt", "utf8");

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
    session: extra.session || "",
    ...parsed,
    session: extra.session || "",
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
    }
  }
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

test("the same Heritage hip number in two sessions is two horses", async () => {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
  process.env.NODE_ENV = "test";
  const { installDatabase } = require("./support/pgrest.cjs");
  const { supabase } = require("../dist/lib/supabase");
  const { saveQhEntries } = require("../dist/lib/auction/qhIndex");
  const previous = { feature: process.env.FEATURE_QH_CATALOGS, online: process.env.CATALOG_RESOLVE_ONLINE };
  process.env.FEATURE_QH_CATALOGS = "on";
  process.env.CATALOG_RESOLVE_ONLINE = "on";
  const database = await installDatabase(supabase);
  try {
    const first = entry(gun, { ...heritage, session: "1", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf" });
    const second = entry(tarz, { ...heritage, session: "2", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionTwo-Hips305-608-090624.pdf" });
    first.hip = "7";
    second.hip = "7";
    const saved = await saveQhEntries([first, second], []);
    assert.equal(saved, 2);
    const rows = await supabase.from("auction_hip_index").select("hip,session,registered_name").eq("house", "heritage").eq("sale_code", "2024-qhy").eq("hip", "7");
    assert.equal(rows.data.length, 2);
    assert.deepEqual(rows.data.map((row) => row.session).sort(), ["1", "2"]);
  } finally {
    await database.close();
    if (previous.feature === undefined) delete process.env.FEATURE_QH_CATALOGS;
    else process.env.FEATURE_QH_CATALOGS = previous.feature;
    if (previous.online === undefined) delete process.env.CATALOG_RESOLVE_ONLINE;
    else process.env.CATALOG_RESOLVE_ONLINE = previous.online;
  }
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
