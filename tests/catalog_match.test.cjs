// Who a catalog page belongs to: Panther Island, Anonymity, Truge, and Swayzee.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pageKind, ownRank, catalogCompany } = require("../dist/lib/auction/catalogMatch");
const { digitalEventsFrom } = require("../dist/lib/auction/fasigDigital");

const panther = { name: "Panther Island", sire: "Speightstown", dam: "Holiday Blues", year: 2019 };
const october = { name: "", sire: "Speightstown", dam: "Holiday Blues", foalingYear: 2019, saleYear: 2020 };
const gulfstream = { name: "", sire: "Speightstown", dam: "Holiday Blues", foalingYear: 2019, saleYear: 2021 };
const otherYear = { name: "", sire: "Speightstown", dam: "Holiday Blues", foalingYear: 2018, saleYear: 2019 };
const otherHorse = { name: "Wine Police", sire: "Speightstown", dam: "Deputy Cures Blues", foalingYear: 2019, saleYear: 2021 };

test("Panther Island's yearling page is Found, and the later Gulfstream sale is not the one to lead with", () => {
  assert.equal(pageKind(panther, october), "found");
  assert.equal(pageKind(panther, gulfstream), "found");
  assert.equal(pageKind(panther, otherYear), "reject");
  assert.equal(pageKind(panther, otherHorse), "reject");
  assert.ok(ownRank(panther, october) < ownRank(panther, gulfstream));
});

test("Anonymity and Truge are Found on the page that names them", () => {
  const anonymity = { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", year: 2014 };
  assert.equal(pageKind(anonymity, { name: "Anonymity", sire: "Tapit", dam: "Stormy Sunday", foalingYear: 2014, saleYear: 2026 }), "found");
  assert.equal(pageKind(anonymity, { name: "Hansen", sire: "Tapit", dam: "Stormy Sunday", foalingYear: 2012, saleYear: 2013 }), "reject");
  const truge = { name: "Truge", sire: "Dialed In", dam: "Reggae Queen", year: 2014 };
  assert.equal(pageKind(truge, { name: "Truge", sire: "Dialed In", dam: "Reggae Queen", foalingYear: 2014, saleYear: 2026 }), "found");
  assert.equal(pageKind(truge, { name: "Truge", sire: "Dialed In", dam: "Reggae Queen", foalingYear: 2015, saleYear: 2026 }), "reject");
});

test("Swayzee is Found when the Quarter Horse page names her, sire, dam, and foal year", () => {
  const swayzee = { name: "Swayzee", sire: "Apollitical Blood", dam: "Santa Monica MV", year: 2021 };
  assert.equal(pageKind(swayzee, { name: "Swayzee", sire: "Apollitical Blood", dam: "Santa Monica MV", foalingYear: 2021, saleYear: 2022 }), "found");
  assert.equal(pageKind(swayzee, { name: "Blood Of A Rogue", sire: "Apollitical Blood", dam: "Miss Jess Rogue", foalingYear: 2021, saleYear: 2022 }), "reject");
  assert.equal(catalogCompany("https://heritageplace.com/sales_2022/QHY/book.pdf", "heritage"), "Heritage Place");
});

test("Fasig Digital's event list is read from the Inertia page, not only a bare JSON list", () => {
  const html = `<html><body><div data-page="${JSON.stringify({ props: { events: [{ id: 67, title: "December Digital Sale 2026" }] } }).replace(/"/g, "&quot;")}"></div></body></html>`;
  const events = digitalEventsFrom(html);
  assert.deepEqual(events, [{ id: "67", title: "December Digital Sale 2026" }]);
  assert.deepEqual(digitalEventsFrom(JSON.stringify({ events: [] })), []);
});
