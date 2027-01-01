// QA fixes SB-033, SB-035, SB-041, SB-046, SB-070, SB-075, SB-090, SB-091, SB-092, SB-093, SB-094.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { racingAge, utahYear } = require("../dist/lib/appTime");
const { recordFromHistory } = require("../dist/lib/stayblzAiRaceNotes");
const { withFeeFields } = require("../dist/lib/billing/engine");
const { ageFrom } = require("../dist/lib/horseShare");

let database;
let server;
let origin;

before(async () => {
  database = await installDatabase(supabase);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("SB-093: racing age uses the Utah year and rolls on 1 January", () => {
  assert.equal(utahYear(new Date("2027-01-01T07:30:00Z")), 2027);
  assert.equal(racingAge(2014, new Date("2027-01-01T07:30:00Z")), 13);
  assert.equal(racingAge(2014, new Date("2026-12-31T18:00:00Z")), 12);
  assert.equal(ageFrom(2014, new Date("2027-01-01T07:30:00Z")), 13);
});

test("SB-091: a stored 0-start record does not hide finished starts", () => {
  const record = recordFromHistory({
    facts: [{ label: "Record on file", value: "0 sts" }],
    starts: [{ finish: 2, raceDate: "2026-12-18" }],
    sales: [],
    workouts: [],
  });
  assert.match(record, /1 stored start/);
  assert.match(record, /0-1-0/);
});

test("SB-092: payments expose collected invoice cents and the charged card total", () => {
  const payment = withFeeFields({
    fee: 50,
    net: 1030,
    amount: 1080,
    cardFee: 50,
    invoiceAmount: 1030,
  });
  assert.equal(payment.collectedCents, 1030);
  assert.equal(payment.chargedCents, 1080);
  assert.equal(payment.cardFeeCents, 50);
});

test("SB-075: /api/status includes upcoming race-sheet freshness", async () => {
  const response = await fetch(origin + "/api/status");
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(typeof body.raceSheets?.state, "string");
  assert.equal(typeof body.raceSheets?.stale, "boolean");
  assert.ok(body.raceSheets.coverage);
});

test("SB-070: migration files for the QA indexes stay additive and reversible", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const up = fs.readFileSync(path.join(__dirname, "../migrations/202701090007_qa_read_indexes.sql"), "utf8");
  const down = fs.readFileSync(path.join(__dirname, "../migrations/202701090007_qa_read_indexes.down.sql"), "utf8");
  assert.match(up, /create index if not exists racing_horses_name_lower/);
  assert.match(up, /create index if not exists horse_nominations_horse_race/);
  assert.equal(/\bdrop table\b/i.test(up), false);
  assert.match(down, /drop index if exists public.racing_horses_name_lower/);
  assert.match(down, /drop index if exists public.horse_nominations_horse_race/);
  const requestPath = path.join(__dirname, "../db/apply-requests/202701090007_qa_read_indexes.apply");
  if (fs.existsSync(requestPath)) {
    const request = fs.readFileSync(requestPath, "utf8");
    assert.match(request, /^apply\n/);
    assert.match(request, /approved-by: Jason Berry/);
  }
});
