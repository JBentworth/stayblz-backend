const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PDFDocument, StandardFonts } = require("pdf-lib");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FEATURE_ENTRIES_AHEAD = "on";

const la = require("../dist/lib/losAlamitosProgram");
const harness = require("../dist/lib/harnessEntries");
const ahead = require("../dist/lib/entriesAhead");

async function pdfFrom(text) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const lines = text.split(/\n/);
  lines.forEach((line, index) => {
    page.drawText(line.slice(0, 90), { x: 36, y: 760 - index * 12, size: 9, font });
  });
  return Buffer.from(await doc.save());
}

test("Los Alamitos free-program text keeps Quarter Horse color, sex, pedigree, Lasix, and morning line", () => {
  const text = fs.readFileSync("tests/fixtures/los-alamitos-20261220.txt", "utf8");
  const races = la.parseLosAlamitosProgram(text);
  assert.equal(races.length, 2);
  assert.equal(races[0].number, 1);
  assert.equal(races[0].distance, "1000 Yards");
  assert.equal(races[0].purse, 12000);
  const stage = races[0].runners[0];
  assert.equal(stage.name, "Stage Run");
  assert.equal(stage.trainer, "Mary Tate");
  assert.equal(stage.owner, "Skylar Hunter");
  assert.equal(stage.jockey, "Pablo Castillo");
  assert.equal(stage.color, "chestnut");
  assert.equal(stage.sex, "gelding");
  assert.equal(stage.age, 4);
  assert.equal(stage.sire, "Clubhouse Ride");
  assert.equal(stage.dam, "Artfully");
  assert.equal(stage.damSire, "A.P. Indy");
  assert.equal(stage.stateBred, "CA");
  assert.equal(stage.medication, "L");
  assert.equal(stage.weight, "126 lb");
  assert.equal(stage.morningLine, "7-5");
  const filly = races[1].runners[0];
  assert.equal(filly.name, "Cuziloveutoomuchbaby");
  assert.equal(filly.sex, "filly");
  assert.equal(filly.sire, "Corona Cartel");
  assert.equal(filly.dam, "Jess Cuz");
  assert.equal(filly.damSire, "Mr Jess Perry");
  assert.equal(filly.stateBred, "OK");
  assert.equal(filly.trainer, "Elena Andrade");
  assert.equal(la.parseLosAlamitosProgram("not a program").length, 0);
  assert.deepEqual(la.parseLosAlamitosIndex('<a href=Admin/pdfs/FreePrograms/20261220.pdf>20</a><a href="Admin/pdfs/FreePrograms/20261226.pdf">26</a>'), [
    "2026-12-20",
    "2026-12-26",
  ]);
});

test("Meadowlands entries HTML and program text, and an empty entries page", () => {
  const html = `<h1>Entries December 19, 2026</h1>
    <div class="accordion-item"><h2>Race 1 Pace 1 mile Purse $10,500 Post 6:20 PM</h2>
    <table><tr><th>PP</th><th>Horse</th><th>Driver</th><th>Trainer</th><th>M/L</th></tr>
    <tr><td>1</td><td>Sleazyandincharge</td><td>Ralph Silvestri III</td><td>Ralph Silvestri III</td><td>12-1</td></tr></table></div>`;
  const parsed = harness.parseMeadowlandsEntries(html);
  assert.equal(parsed.date, "2026-12-19");
  const liveLike = `<h2>December 21, 2026</h2><h3>Racing Entries for Saturday, December 19, 2026</h3>
    <div class="accordion-item"><h2>1 First Race Claiming Handicap</h2>
    <table><tr><th>H</th><th>PP</th><th>Horse</th><th>Driver</th><th>Trainer</th></tr>
    <tr><td>1</td><td>1</td><td>Sleazyandincharge</td><td>Ralph R Silvestri</td><td>Ralph R Silvestri</td></tr></table></div>`;
  const liveParsed = harness.parseMeadowlandsEntries(liveLike);
  assert.equal(liveParsed.date, "2026-12-19");
  assert.equal(liveParsed.races[0].startTime, null);
  assert.equal(parsed.races[0].runners[0].name, "Sleazyandincharge");
  assert.equal(parsed.races[0].runners[0].driver, "Ralph Silvestri III");
  assert.equal(parsed.races[0].runners[0].trainer, "Ralph Silvestri III");
  assert.equal(harness.parseMeadowlandsEntries("<p>Entries haven’t been posted yet for the upcoming Race Day.</p>").races.length, 0);
  const program = harness.parseMeadowlandsProgram(fs.readFileSync("tests/fixtures/meadowlands-20261219.txt", "utf8"));
  assert.equal(program.date, "2026-12-19");
  assert.equal(program.races[0].runners[0].name, "SLEAZYANDINCHARGE");
  assert.equal(program.races[0].runners[0].sire, "Somestarsomewhere");
  assert.equal(program.races[0].runners[0].dam, "Sleazy Babe");
  assert.equal(program.races[0].startTime, "6:20");
  assert.equal(program.races[0].purse, 10500);
  const links = harness.parseMeadowlandsPrograms('<a href="https://playmeadowlands.com/wp-content/uploads/2026/12/dec192026pps.pdf">Dec 19 pps</a>');
  assert.equal(links[0].date, "2026-12-19");
});

test("Woodbine Mohawk program text keeps the race, driver, trainer, and America/Toronto card fields", () => {
  const parsed = harness.parseMohawkProgram(fs.readFileSync("tests/fixtures/mohawk-20261221.txt", "utf8"));
  assert.equal(parsed.date, "2026-12-21");
  assert.equal(parsed.postTime, "6:30 PM");
  assert.equal(parsed.races[0].number, 1);
  assert.equal(parsed.races[0].purse, 20000);
  assert.equal(parsed.races[0].runners[0].name, "SNAKE OIL");
  assert.equal(parsed.races[0].runners[0].driver, "Bob McClure");
  assert.equal(parsed.races[0].runners[0].trainer, "Garry Merner");
  assert.equal(parsed.races[0].runners[0].sire, "Green Manalishi S");
  assert.equal(parsed.races[0].runners[1].name, "MATTYS HALO");
  assert.equal(parsed.races[0].runners[1].sex, "filly");
  const links = harness.parseMohawkIndex('{"Href":"\\/wp-content\\/uploads\\/pdfs\\/free_programs\\/Free_Program_WOH_2026-12-21.pdf"}');
  assert.equal(links[0].date, "2026-12-21");
  assert.equal(harness.parseMohawkProgram("broken").races.length, 0);
});

test("a missing or malformed extra program does not fail the entries refresh", async () => {
  ahead.setEntriesAheadClock(() => new Date("2026-12-21T18:00:00Z"));
  ahead.setEntriesAheadFetch(async (url) => {
    const text = String(url);
    const date = text.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "2026-12-21";
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      return new Response(`<h2>Tracks</h2><table><tr><td><a href="/entries-results/parx-racing/${date}">Parx Racing</a></td></tr></table>`, { status: 200 });
    }
    return new Response(`<a id="race-1">Parx Racing Race #1</a><div class="race-distance">6F, Dirt, Claiming</div>
      <table><tr><td data-label="Horse / Sire"><a class="horse-link">Parx Runner</a><p>Sire</p></td></tr></table>`, { status: 200 });
  });
  la.setLosAlamitosFetch(async () => new Response("not a pdf", { status: 200 }));
  harness.setHarnessEntriesFetch(async () => {
    throw new Error("harness source timed out");
  });
  const stats = await ahead.refreshEntriesAhead();
  assert.equal(stats.finishedAt != null, true);
  const race = await ahead.aheadRace({ date: "2026-12-21", track: "parx-racing", race: 1, raceCode: "gallops", country: "us" });
  assert.equal(race.form.runners[0].name, "Parx Runner");
  la.setLosAlamitosFetch(null);
  harness.setHarnessEntriesFetch(null);
  ahead.setEntriesAheadFetch(null);
  ahead.setEntriesAheadClock(null);
});

test("Los Alamitos and Mohawk PDFs become entries-ahead cards", async () => {
  const laPdf = await pdfFrom(fs.readFileSync("tests/fixtures/los-alamitos-20261220.txt", "utf8"));
  const mohawkPdf = await pdfFrom(fs.readFileSync("tests/fixtures/mohawk-20261221.txt", "utf8"));
  ahead.setEntriesAheadClock(() => new Date("2026-12-20T18:00:00Z"));
  ahead.setEntriesAheadFetch(async () => new Response("<h2>Tracks</h2><table></table>", { status: 200 }));
  la.setLosAlamitosFetch(async (url) => {
    if (String(url).includes("FreePrograms.aspx")) {
      return new Response('<a href="Admin/pdfs/FreePrograms/20261220.pdf">20</a>', { status: 200 });
    }
    if (String(url).includes("20261220.pdf")) return new Response(laPdf, { status: 200, headers: { "content-type": "application/pdf" } });
    return new Response("missing", { status: 404 });
  });
  harness.setHarnessEntriesFetch(async (url) => {
    const text = String(url);
    if (text.includes("playmeadowlands.com/race-day-information/entries")) {
      return new Response("<p>Entries haven’t been posted yet for the upcoming Race Day.</p>", { status: 200 });
    }
    if (text.includes("download-programs")) return new Response("<p>No programs</p>", { status: 200 });
    if (text.includes("/mohawk/free-programs")) {
      return new Response('Free_Program_WOH_2026-12-21.pdf', { status: 200 });
    }
    if (text.includes("Free_Program_WOH_2026-12-21.pdf")) return new Response(mohawkPdf, { status: 200 });
    return new Response("missing", { status: 404 });
  });
  await ahead.refreshEntriesAhead();
  const alamitos = await ahead.aheadRace({ date: "2026-12-20", track: "los-alamitos", race: 1, raceCode: "gallops", country: "us" });
  assert.equal(alamitos.form.runners[0].name, "Stage Run");
  assert.equal(alamitos.form.runners[0].sex, "gelding");
  assert.equal(alamitos.form.runners[0].dam, "Artfully");
  assert.equal(alamitos.form.timezone, "America/Los_Angeles");
  const mohawk = await ahead.aheadRace({ date: "2026-12-21", track: "woodbine-mohawk", race: 1, raceCode: "harness", country: "ca" });
  assert.equal(mohawk.form.runners[0].name, "SNAKE OIL");
  assert.equal(mohawk.form.timezone, "America/Toronto");
  la.setLosAlamitosFetch(null);
  harness.setHarnessEntriesFetch(null);
  ahead.setEntriesAheadFetch(null);
  ahead.setEntriesAheadClock(null);
});
