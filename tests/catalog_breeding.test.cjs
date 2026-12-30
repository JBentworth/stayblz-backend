const { test } = require("node:test");
const assert = require("node:assert/strict");
const { breedingFromDigitalBody, addDays } = require("../dist/lib/auction/catalogBreeding");

const truge = `<div data-page="${JSON.stringify({
  props: {
    listing: {
      lot_number: "616",
      title: "Truge",
      end_time: "2026-12-09T20:00:03.000000Z",
      description: "<p>In foal early to promising young sire Rock Your World.</p><p>1st foal, Good To Be Truge, was a winner at 4 and 5.</p><p>Has a Connect yearling that is to come next year.</p>",
      meta: {
        broodmare_produce: {
          covering_sire: "Rock Your World",
          last_service_date: "2026-02-18",
          last_breeding_status: "pregnant",
          produce_y1_sex: null,
          produce_y1_sire: null,
          produce_y1_final_status: null,
          produce_y2_sex: null,
          produce_y2_sire: null,
          produce_y2_final_status: null,
        },
      },
    },
  },
}).replace(/"/g, "&quot;")}"></div>`;

test("Truge breeding facts come from the digital entry and the due date is cover plus 340 days", () => {
  const facts = breedingFromDigitalBody(truge, {
    sale: "December Digital Sale 2026",
    hip: "616",
    officialUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge",
  });
  assert.equal(facts.coveringSire, "Rock Your World");
  assert.equal(facts.lastCoverDate, "2026-02-18");
  assert.equal(facts.pregnancyStatus, "Pregnant");
  assert.equal(facts.estimatedDueDate, "2027-01-24");
  assert.equal(facts.estimatedDueWindowStart, "2027-01-14");
  assert.equal(facts.estimatedDueWindowEnd, "2027-02-03");
  assert.equal(facts.asOf, "2026-12-09");
  assert.equal(facts.source, "Fasig-Tipton, Hip 616");
  assert.deepEqual(facts.produce, []);
  assert.ok(facts.produceNotes.some((line) => /Good To Be Truge/.test(line)));
  assert.equal(addDays("2026-02-18", 340), "2027-01-24");
});

test("missing breeding fields stay missing", () => {
  const html = `<div data-page="${JSON.stringify({
    props: { listing: { lot_number: "1", description: "A yearling.", meta: { broodmare_produce: { covering_sire: null, last_service_date: null, last_breeding_status: null } } } },
  }).replace(/"/g, "&quot;")}"></div>`;
  assert.equal(breedingFromDigitalBody(html, { sale: "Sale", hip: "1", officialUrl: "https://digital.fasigtipton.com/sales/entry/1" }), null);
});
