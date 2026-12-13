// Catalog pages rebuilt from public catalog text. The auction house's page image is not stored.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { parseCatalogPage } = require("../dist/lib/auction/catalogPage");
const { catalogParagraphsFromPdf, catalogSheet, withPdfEmphasis } = require("../dist/lib/auction/pdfEmphasis");

const fasig = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.txt", "utf8");
const keeneland = fs.readFileSync("tests/fixtures/catalog/keeneland-k223-802.txt", "utf8");
const obs = fs.readFileSync("tests/fixtures/catalog/obs-2026-147-83.txt", "utf8");
const heritage = `HIP 4
Barn 3
Consigned by Ruidoso Ranch
Sorrel Mare
Foaled March 1, 2022
Sire: Fast Dash
Dam: Queen Bee
Dam's Sire: Royal Dash
AQHA 5987601
`;
const los = `Hip No. 18
Barn 1
Consigned by Los Alamitos Equine Sale, Agent
Bay Colt
Foaled April 2, 2024
Sire: First Prize
Dam: Dash Queen
Dam's Sire: Fast Dash
`;

let database, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("a Fasig-Tipton page becomes a catalog, including updates and the pedigree", () => {
  const page = parseCatalogPage(fasig, "fasig", "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  assert.equal(page.hip, "155");
  assert.equal(page.barn, "2");
  assert.equal(page.consignor, "Indian Creek, Agent");
  assert.equal(page.title, "Dark Bay or Brown Filly");
  assert.equal(page.foalingDate, "2022-04-26");
  assert.equal(page.pedigree.sire.name, "Omaha Beach");
  assert.equal(page.pedigree.sire.year, 2016);
  assert.equal(page.pedigree.dam.name, "Blenheim Palace");
  assert.equal(page.pedigree.dam.year, 2013);
  assert.equal(page.pedigree.grandparents[2].name, "Medaglia d'Oro");
  assert.equal(page.pedigree.greatGrandparents.some((horse) => horse.name === "El Prado" && horse.country === "IRE"), true);
  assert.match(page.sireParagraph, /Arkansas Derby \[G1\]/);
  assert.equal(page.dams[0].generation, 1);
  assert.equal(page.dams[0].name, "Blenheim Palace");
  assert.equal(page.dams[0].by, "Medaglia d'Oro");
  const beatbox = page.dams[1].entries.find((entry) => entry.name === "BEATBOX");
  assert.equal(beatbox.blackType, false);
  assert.equal(page.paragraphs.every((paragraph) => paragraph.emphasis === "unknown" && paragraph.runs.every((run) => run.bold === null)), true);
  assert.equal(beatbox.sexSire, "(c. by Pioneerof the Nile)");
  assert.equal(beatbox.indent, 1);
  assert.equal(beatbox.earnings, 254248);
  assert.deepEqual(beatbox.updates, [{ previous: "244536", current: "254248" }]);
  const orb = page.dams[1].entries.find((entry) => entry.name === "Pleasant Orb");
  assert.equal(orb.blackType, false);
  assert.equal(orb.indent, 0);
  assert.ok(orb.grades.includes("G1"));
  assert.ok(page.flags.includes("Breeders' Cup nominated"));
  assert.ok(page.flags.includes("KTDF"));
  assert.equal(page.pageCode, "7-23");
  assert.equal(JSON.stringify(page).includes("private_storage_path"), false);
});

test("Fasig-Tipton hip 155 keeps black type from the PDF fonts", () => {
  const pdf = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.pdf");
  const parsed = catalogParagraphsFromPdf(pdf);
  assert.equal(parsed.known, true);
  const runs = parsed.paragraphs.flatMap((paragraph) => paragraph.runs);
  const exact = (text) => runs.find((run) => run.text === text);
  const home = exact("PLEASANT HOME");
  assert.equal(home.bold, true);
  assert.equal(home.caps, true);
  assert.equal(home.emphasis, "winner");
  const hereditary = exact("Hereditary");
  assert.equal(hereditary.bold, true);
  assert.equal(hereditary.caps, false);
  assert.equal(hereditary.emphasis, "placed");
  const orb = runs.find((run) => run.text.startsWith("Pleasant Orb"));
  assert.equal(orb.bold, true);
  assert.equal(orb.caps, false);
  assert.equal(orb.emphasis, "placed");
  const magical = runs.find((run) => run.text.startsWith("Magical World"));
  assert.equal(magical.bold, false);
  assert.equal(magical.emphasis, "none");
  const blenheim = exact("BLENHEIM PALACE");
  assert.equal(blenheim.bold, false);
  assert.equal(blenheim.caps, true);
  assert.equal(blenheim.emphasis, "none");
  const forty = exact("Fortyfiveseventy");
  assert.equal(forty.bold, true);
  assert.equal(forty.caps, false);
  assert.equal(forty.emphasis, "placed");
  for (const winner of ["HURRICANE CAT", "GROWL", "QUASAR", "BOCA GRANDE", "VACATION"]) {
    const named = exact(winner);
    assert.ok(named, winner);
    assert.equal(named.bold, true, winner);
    assert.equal(named.caps, true, winner);
    assert.equal(named.emphasis, "winner", winner);
  }
  const beat = parsed.paragraphs.find((paragraph) => paragraph.runs.some((run) => run.text === "BEATBOX"));
  assert.equal(beat.kind, "produce");
  assert.equal(beat.updatedMarker, true);
  assert.equal(beat.runs.find((run) => run.text === "BEATBOX").bold, true);
  assert.equal(beat.runs.find((run) => run.text === "BEATBOX").caps, true);
  assert.equal(beat.runs.find((run) => run.text === "$244,536").strike, true);
  assert.equal(beat.runs.find((run) => run.text === "$254,248").updated, true);
  assert.equal(beat.runs.find((run) => run.text === "$254,248").strike, false);
  assert.equal(runs.find((run) => run.grade === "G1").bold, true);
  assert.equal(runs.find((run) => run.grade === "L").bold, false);
  const unlabeled = catalogParagraphsFromPdf(Buffer.from("%PDF-1.4\n"));
  assert.equal(unlabeled.known, false);
  assert.equal(unlabeled.paragraphs.some((paragraph) => paragraph.runs.some((run) => run.bold === true)), false);
  const page = parseCatalogPage(fasig, "fasig", "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  withPdfEmphasis(page, pdf);
  const sheet = catalogSheet(page.paragraphs);
  const sheetRuns = sheet.dams.flatMap((dam) => dam.paragraphs.flatMap((block) => block.runs));
  assert.equal(sheetRuns.find((run) => run.text === "HURRICANE CAT").bold, true);
  assert.equal(sheetRuns.find((run) => run.text === "Fortyfiveseventy").bold, true);
  assert.equal(sheetRuns.find((run) => run.text === "Fortyfiveseventy").caps, false);
  assert.equal(sheet.sireParagraph.runs.some((run) => run.text.includes("Omaha Beach") || run.text.includes("OMAHA BEACH")), true);
  assert.equal(page.dams[1].entries.find((entry) => entry.name === "BEATBOX").blackType, true);
  assert.equal(page.dams[1].entries.find((entry) => entry.name === "Pleasant Orb").blackType, true);
  assert.equal(page.dams[1].entries.find((entry) => entry.name === "Magical World").blackType, false);
  assert.equal(page.paragraphs.some((paragraph) => paragraph.emphasis === "unknown"), false);
});

test("Keeneland and OBS catalog pages use the same family list", () => {
  const kee = parseCatalogPage(keeneland, "keeneland", "https://secure.keeneland.com/sales/k223/pdfs/802.pdf");
  assert.equal(kee.hip, "802");
  assert.equal(kee.barn, "45");
  assert.equal(kee.consignor, "Indian Creek, Agent");
  assert.equal(kee.foalingDate, "2022-04-26");
  assert.equal(kee.pedigree.sire.name, "Omaha Beach");
  assert.equal(kee.pedigree.dam.name, "Blenheim Palace");
  assert.ok(kee.flags.includes("Breeders' Cup nominated"));
  assert.ok(kee.flags.includes("KTDF"));
  assert.ok(kee.flags.some((flag) => flag.startsWith("Foaled in Kentucky")));
  const obsPage = parseCatalogPage(obs, "obs", "https://obscatalog.com/2026/147/83.pdf");
  assert.equal(obsPage.hip, "83");
  assert.equal(obsPage.barn, "7");
  assert.match(obsPage.consignor, /Kaizen Sales/);
  assert.equal(obsPage.pedigree.sire.name, "Pappacap");
  const flash = obsPage.dams[0].entries.find((entry) => entry.name === "DISTORTED FLASH");
  assert.equal(flash.blackType, false);
  assert.equal(obsPage.paragraphs.every((paragraph) => paragraph.emphasis === "unknown"), true);
  assert.ok(obsPage.flags.some((flag) => /Louisiana/i.test(flag)));
});

test("Heritage Place and Los Alamitos keep sire, dam, and consignor", () => {
  const place = parseCatalogPage(heritage, "heritage", "https://heritageplace.com/example/4.pdf");
  assert.equal(place.hip, "4");
  assert.equal(place.barn, "3");
  assert.equal(place.consignor, "Ruidoso Ranch");
  assert.equal(place.pedigree.sire.name, "Fast Dash");
  assert.equal(place.pedigree.dam.name, "Queen Bee");
  assert.equal(place.foalingDate, "2022-03-01");
  const alamitos = parseCatalogPage(los, "losalamitos", "https://www.losalamitosequinesale.com/example/18.pdf");
  assert.equal(alamitos.hip, "18");
  assert.equal(alamitos.consignor, "Los Alamitos Equine Sale, Agent");
  assert.equal(alamitos.pedigree.sire.name, "First Prize");
  assert.equal(alamitos.pedigree.dam.name, "Dash Queen");
});

test("a horse gets every catalog page, the sale result, and only a Stayblz race record", async () => {
  const db = database.db;
  const house = (await db.query(
    "insert into auction_houses (name, slug, breed, website) values ('Fasig-Tipton', 'fasig-tipton', 'TB', 'https://www.fasigtipton.com') returning id",
  )).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source, catalog_url) values ($1, 'TB', '1023', 'Kentucky October Yearlings', 2023, 'fasig', 'https://www.fasigtipton.com/catalogs/2023/1023') returning id",
    [house],
  )).rows[0].id;
  const page = parseCatalogPage(fasig, "fasig", "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  const hip = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, sire, dam, foaling_date, foaling_year, sire_key, dam_key, source_pdf_url)
     values ($1, 'TB', '155', 155, 'Omaha Beach', 'Blenheim Palace', '2022-04-26', 2022, 'omaha beach', 'blenheim palace', $2) returning id`,
    [sale, page.officialUrl],
  )).rows[0].id;
  await db.query("insert into auction_catalog_pages (hip_id, source, document) values ($1, 'fasig', $2::jsonb)", [hip, JSON.stringify(page)]);
  await db.query(
    "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, consignor, source, source_url) values ($1, $2, '155', 'sold', 240000, 'Kindred Stables Inc', 'Indian Creek, Agent', 'fasig', $3)",
    [hip, sale, page.officialUrl],
  );
  const horse = (await db.query(
    `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
     values ('Sota Summers', 'US', 2022, 'filly', 'Omaha Beach', 'Blenheim Palace', 'thoroughbred') returning id`,
  )).rows[0].id;
  await db.query(
    "insert into hip_matches (hip_id, horse_id, score, method, confirmed) values ($1, $2, 0.960, 'sire_dam_year', true)",
    [hip, horse],
  );
  await db.query("update sales_history set horse_id = $2 where hip_id = $1", [hip, horse]);

  const open = await fetch(origin + `/api/horses/${horse}/catalog-pages`);
  assert.equal(open.status, 200);
  const body = await open.json();
  assert.equal(body.raceRecord, null);
  assert.equal(body.pages.length, 1);
  assert.equal(body.pages[0].hip, "155");
  assert.equal(body.pages[0].consignor, "Indian Creek, Agent");
  assert.equal(body.pages[0].result.status, "sold");
  assert.equal(body.pages[0].result.price, 240000);
  assert.equal(body.pages[0].result.buyer, "Kindred Stables Inc");
  assert.equal(body.pages[0].sale.name, "Kentucky October Yearlings");
  assert.equal(body.pages[0].officialUrl, page.officialUrl);
  assert.equal(body.pages[0].officialCatalogUrl, page.officialUrl);
  assert.ok(body.pages[0].id);
  assert.deepEqual(body.pages[0].footerFlags, page.flags);
  assert.equal(body.pages[0].saleName, "Kentucky October Yearlings");
  assert.equal(JSON.stringify(body).includes("extracted_text"), false);
  const pub = await fetch(origin + `/api/public/racing/horses/${horse}/catalog-pages`);
  assert.equal(pub.status, 200);

  const track = (await db.query("insert into racing_tracks (code, name, breed) values ('SAR', 'Saratoga', 'thoroughbred') returning id")).rows[0].id;
  const day = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at) values ($1, '2025-08-01', 'published', now()) returning id",
    [track],
  )).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, status, distance_value) values ($1, 1, 'official', 6) returning id",
    [day],
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, finish_position, earnings) values ($1, $2, '1', 1, 30400)",
    [race, horse],
  );
  const again = await (await fetch(origin + `/api/horses/${horse}/catalog-pages`)).json();
  assert.equal(again.raceRecord.starts, 1);
  assert.equal(again.raceRecord.wins, 1);
  assert.equal(again.raceRecord.earnings, 30400);

  process.env.FEATURE_AUCTION_ARCHIVE = "off";
  assert.equal((await fetch(origin + `/api/horses/${horse}/catalog-pages`)).status, 404);
  process.env.FEATURE_AUCTION_ARCHIVE = "on";
});
