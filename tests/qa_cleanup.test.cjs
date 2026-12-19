const { test } = require("node:test");
const assert = require("node:assert/strict");
require("./support/env.cjs");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only-placeholder";

const { breedFor, breedLabelFromRacing } = require("../dist/lib/formFavLink");
const { cleanRaceName, trackKey } = require("../dist/lib/nominationLabels");
const { publicNote, stripWorkoutNotes } = require("../dist/lib/publicNotes");

test("gallops does not invent a Thoroughbred breed, and Quarter Horse stays Quarter Horse", () => {
  assert.equal(breedFor("gallops"), "");
  assert.equal(breedFor("harness"), "Standardbred");
  assert.equal(breedLabelFromRacing("quarter_horse"), "Quarter Horse");
  assert.equal(breedLabelFromRacing("QH"), "Quarter Horse");
});

test("nomination labels drop a repeated year and a track name already shown beside the race", () => {
  assert.equal(cleanRaceName("2026 Rainbow Futurity 2026", 2026, "Los Alamitos"), "Rainbow Futurity");
  assert.equal(cleanRaceName("Canterbury Park Canterbury Park QH Derby", 2026, "Canterbury Park"), "Canterbury Park QH Derby");
  assert.equal(cleanRaceName("2027 Rainbow Futurity", 2027, "Ruidoso Downs"), "2027 Rainbow Futurity");
  assert.equal(trackKey("Los Alamitos (night)", "CA"), trackKey("Los Alamitos", "CA"));
});

test("Keeneland January indexes keep hip, pedigree, barn, and session", () => {
  const { mergeJanuaryHips, parseHipPage, saleNameKey } = require("../dist/lib/auction/keenelandJanuary");
  const hips = mergeJanuaryHips({
    barnText: "Barn Order List\n2 JAN 11 Gainesway 1 MBernardini\n",
    consignorText: "Barn 2Consigned by Gainesway, Agent XI\nBroodmares\n1b. m.Haafilah, 2016BernardiniFawaarek\n",
  });
  assert.equal(hips.length, 1);
  assert.equal(hips[0].horseName, "Haafilah");
  assert.equal(hips[0].sire, "Bernardini");
  assert.equal(hips[0].dam, "Fawaarek");
  assert.equal(hips[0].barn, "2");
  assert.equal(hips[0].session, "Session 1");
  const page = parseHipPage("Consigned by Stone Farm, Agent\nREEF POINT\nChestnut Mare; foaled 2013\nGiant's Causeway\nDixie City\n(2008)\n1st dam\nDIXIE CITY, by Dixie Union.\nMated to Cody's Wish (Curlin), last service April 21, 2026. (Believed to be PREGNANT).\n", "164");
  assert.equal(page.damsire, "Dixie Union");
  assert.equal(page.inFoalTo, "Cody's Wish");
  assert.equal(saleNameKey("In Person January Horses of All Ages Sale"), saleNameKey("January Horses of All Ages Sale"));
  const { parseHipIndex, parseCoveringIndex } = require("../dist/lib/auction/keenelandJanuary");
  const damsires = parseHipIndex("Index to Sires of Broodmares\nSire Hip No.\nBernardini...................1, 43, 50, 690,\n704, 717.\nf. Into Oblivion..........................24.\n");
  assert.equal(damsires.get("1"), "Bernardini");
  assert.equal(damsires.get("704"), "Bernardini");
  assert.equal(damsires.get("24"), "Into Oblivion");
  const covering = parseCoveringIndex("Index to Covering Stallions\nY.  Yaupon\nHaafilah......................................1.\nCody's Wish\nReef Point..............................164.\n");
  assert.equal(covering.get("1"), "Yaupon");
  assert.equal(covering.get("164"), "Cody's Wish");
  const filled = mergeJanuaryHips({
    barnText: "Barn Order List\n2 JAN 11 Gainesway 1 MBernardini\n",
    consignorText: "Barn 2Consigned by Gainesway, Agent XI\nBroodmares\n1b. m.Haafilah, 2016BernardiniFawaarek\n",
    damsireText: "Bernardini...................1.\n",
    coveringText: "Yaupon\nHaafilah......................................1.\n",
  });
  assert.equal(filled[0].damsire, "");
  assert.equal(filled[0].sire, "Bernardini");
  assert.equal(filled[0].inFoalTo, "Yaupon");
});

test("a stored sale result is kept when a later read has no price", () => {
  const { keptResult, keptText } = require("../dist/lib/auction/catalogKeep");
  assert.equal(keptText("Tapit", ""), "Tapit");
  assert.deepEqual(keptResult({ status: "sold", price: 1000, buyer: "A Buyer" }, { status: "rna", price: null, buyer: "" }), {
    status: "sold",
    price: 1000,
    buyer: "A Buyer",
  });
});

test("internal scrape and chart notes are left off user-facing workout notes", () => {
  assert.equal(publicNote("Scraped from the Equibase chart"), "");
  assert.equal(publicNote("Worked 4 furlongs"), "Worked 4 furlongs");
  assert.deepEqual(stripWorkoutNotes({ note: "Apify chart note", time: "48.2" }), { time: "48.2" });
});
