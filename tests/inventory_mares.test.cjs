const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isMareSex, isPlaceholderHorseName, toInventoryMare, uniqueById, uniqueByIdAndName } = require("../dist/lib/inventoryMares");

test("only mares and fillies are inventory mares", () => {
  assert.equal(isMareSex("mare"), true);
  assert.equal(isMareSex("Filly"), true);
  assert.equal(isMareSex("stallion"), false);
  assert.equal(isMareSex(""), false);
});

test("a horse becomes a mating-check mare without writing anything back", () => {
  const mare = toInventoryMare({
    id: "11111111-1111-4111-8111-111111111111",
    name: "April",
    breed: "Quarter Horse",
    sex: "mare",
    foaled_year: 2018,
    sire: "Khozan",
    dam: "",
    cover_image_id: "abc",
  });
  assert.equal(mare.name, "April");
  assert.equal(mare.foaled, 2018);
  assert.equal(mare.sire, "Khozan");
  assert.equal(mare.dam, "");
  assert.equal(mare.damSire, "");
  assert.deepEqual(mare.pedigree, { s: "Khozan" });
  assert.equal(mare.tests, null);
  assert.equal(mare.photo, "/api/community/media/horse/abc");
});

test("the same horse id is listed once", () => {
  const rows = uniqueById([
    { id: "same", name: "Perfect Practice" },
    { id: "same", name: "Perfect Practice" },
    { id: "other", name: "April" },
    { id: "", name: "Blank" },
  ]);
  assert.deepEqual(rows.map((row) => row.id), ["same", "other"]);
});

test("placeholder mare names stay out of the picker", () => {
  assert.equal(isPlaceholderHorseName("Pending"), true);
  assert.equal(isPlaceholderHorseName("April"), false);
  const rows = uniqueByIdAndName([
    { id: "same", name: "April" },
    { id: "again", name: "April" },
    { id: "pending", name: "Pending" },
  ]);
  assert.deepEqual(rows.map((row) => row.id), ["same"]);
});

test("a stored broodmare sire is returned on the mating-check mare", () => {
  const mare = toInventoryMare({
    id: "11111111-1111-4111-8111-111111111111",
    name: "April",
    breed: "Quarter Horse",
    sex: "mare",
    foaled_year: 2018,
    sire: "Khozan",
    dam: "April Dam",
    dam_sire: "Mr Jess Perry",
    cover_image_id: null,
  });
  assert.equal(mare.damSire, "Mr Jess Perry");
  assert.deepEqual(mare.pedigree, { s: "Khozan", d: "April Dam", ds: "Mr Jess Perry" });
});
