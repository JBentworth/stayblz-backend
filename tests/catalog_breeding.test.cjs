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
  assert.ok(facts.produceNotes.every((line) => !/[<>]/.test(line)));
  assert.equal(addDays("2026-02-18", 340), "2027-01-24");
});

test("Truge entity-encoded paragraphs become clean produce notes", () => {
  const encoded = "&lt;p&gt;In foal early to promising young sire Rock Your World.&lt;/p&gt;&lt;p&gt;1st foal, Good To Be Truge, was a winner at 4 and 5, her 2nd foal a 3yo called Thistooshallpass was placed at 2 &amp; 3.&lt;/p&gt;&lt;p&gt;Has a Connect yearling that is to come next year.&lt;/p&gt;&lt;p&gt;1/2 sister to the dam of G3 winner Shakhimat and G2 winner Whatmakessamyrun. From the incredibly deep family of Perfect Sting and Potente&lt;/p&gt;&lt;p&gt;Mare due early from the family of Perfect Sting.&lt;/p&gt;";
  const html = `<div data-page="${JSON.stringify({
    props: {
      listing: {
        lot_number: "616",
        title: "Truge",
        end_time: "2026-12-09T20:00:03.000000Z",
        description: encoded,
        meta: {
          broodmare_produce: {
            covering_sire: "Rock Your World",
            last_service_date: "2026-02-18",
            last_breeding_status: "pregnant",
          },
        },
      },
    },
  }).replace(/"/g, "&quot;")}"></div>`;
  const facts = breedingFromDigitalBody(html, {
    sale: "December Digital Sale 2026",
    hip: "616",
    officialUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge",
  });
  assert.equal(facts.coveringSire, "Rock Your World");
  assert.equal(facts.lastCoverDate, "2026-02-18");
  assert.equal(facts.pregnancyStatus, "Pregnant");
  assert.equal(facts.estimatedDueDate, "2027-01-24");
  assert.deepEqual(facts.produceNotes, [
    "1st foal, Good To Be Truge, was a winner at 4 and 5, her 2nd foal a 3yo called Thistooshallpass was placed at 2 & 3.",
    "Has a Connect yearling that is to come next year.",
  ]);
  assert.ok(facts.produceNotes.every((line) => !/[<>]|<\/?p>/i.test(line)));
});

test("nested tags left after one strip do not survive in produce notes", () => {
  const html = `<div data-page="${JSON.stringify({
    props: {
      listing: {
        lot_number: "616",
        description: "<p>1st foal, Good To Be <scr<script>ipt>Truge, was a winner.</p>",
        meta: { broodmare_produce: { covering_sire: "Rock Your World", last_service_date: "2026-02-18", last_breeding_status: "pregnant" } },
      },
    },
  }).replace(/"/g, "&quot;")}"></div>`;
  const facts = breedingFromDigitalBody(html, {
    sale: "December Digital Sale 2026",
    hip: "616",
    officialUrl: "https://digital.fasigtipton.com/sales/entry/8566/truge",
  });
  assert.equal(facts.produceNotes.length, 1);
  assert.match(facts.produceNotes[0], /1st foal, Good To Be/);
  assert.match(facts.produceNotes[0], /Truge, was a winner\./);
  assert.ok(facts.produceNotes.every((line) => !/[<>]/.test(line) && !/script/i.test(line)));
});

test("missing breeding fields stay missing", () => {
  const html = `<div data-page="${JSON.stringify({
    props: { listing: { lot_number: "1", description: "A yearling.", meta: { broodmare_produce: { covering_sire: null, last_service_date: null, last_breeding_status: null } } } },
  }).replace(/"/g, "&quot;")}"></div>`;
  assert.equal(breedingFromDigitalBody(html, { sale: "Sale", hip: "1", officialUrl: "https://digital.fasigtipton.com/sales/entry/1" }), null);
});
