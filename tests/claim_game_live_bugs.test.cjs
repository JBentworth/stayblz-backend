const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const share = require("../dist/lib/horseShare");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon, later;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  later = game.addDays(today, 6);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-live@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-live@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-live@example.test", displayName: "Jay Admin", role: "admin", email: "jay-live@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json() };
}

function names(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []);
  const listed = board.entries || [];
  return [...new Set([...listed, ...valued, ...rest].map((entry) => entry.horseName))];
}

async function card(slug, date, number, fields) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, country, status, start_time, timezone)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, 'us', 'open', $9, $10)`,
    [date, slug, number, fields.track, fields.name || null, fields.raceClass || null, fields.conditions || null, fields.claiming || null, fields.start || null, fields.timezone || null],
  );
}

async function entry(slug, date, number, horse) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, false)`,
    [date, slug, number, "gallops|" + horse.name.toLowerCase(), horse.name, horse.sex || null, horse.age || 4, horse.sire || null, horse.dam || null],
  );
}

test("Claim Game filters, search, post times, dates, and the current profile entry", async () => {
  await card("parx", soon, 3, { track: "Parx", raceClass: "Claiming $10,000", claiming: "$10,000", start: soon + "T18:00:00Z", timezone: "America/New_York" });
  await entry("parx", soon, 3, { name: "Chiringo", sex: "Entire horse", sire: "Sire A", dam: "Dam A" });
  await card("parx", later, 3, { track: "Parx", raceClass: "Maiden Special Weight", claiming: null, start: later + "T18:00:00Z" });
  await entry("parx", later, 3, { name: "Belmont Street", sex: "gelding", sire: "Sire B", dam: "Vanilla Dam" });
  await card("parx", game.addDays(today, 4), 1, { track: "Parx", raceClass: "Claiming $8,000", claiming: "$8,000" });
  await entry("parx", game.addDays(today, 4), 1, { name: "Middle Day", sex: "colt", sire: "Sire C", dam: "Dam C" });

  await card("delta-downs", soon, 5, { track: "Delta Downs", raceClass: "Claiming $5,000", claiming: "$5,000", start: soon + "T20:00:00Z", timezone: "America/New_York" });
  await entry("delta-downs", soon, 5, { name: "Delta Runner", sex: "filly", sire: "Sire D", dam: "Dam D" });

  await card("mahoning-valley", today, 5, { track: "Mahoning Valley", raceClass: "Allowance", claiming: null, start: today + "T17:00:00Z", timezone: "America/New_York" });
  await entry("mahoning-valley", today, 5, { name: "Already Ran", sex: "mare", sire: "Sire E", dam: "Dam E" });
  await card("mahoning-valley", today, 8, { track: "Mahoning Valley", raceClass: "Claiming $7,500", claiming: "$7,500", start: today + "T23:30:00Z" });
  await entry("mahoning-valley", today, 8, { name: "Still To Run", sex: "horse", sire: "Sire F", dam: "Dam F" });
  await card("mahoning-valley", today, 9, { track: "Mahoning Valley", raceClass: "Claiming $6,000", claiming: "$6,000" });
  await entry("mahoning-valley", today, 9, { name: "No Post Yet", sex: "colt", sire: "Sire G", dam: "Dam G" });

  await db.query(
    `insert into racing_horses (name, sex, sire, dam, foaled_year) values
     ('Chiringo', 'horse', 'Sire A', 'Dam A', 2017)`,
  );
  const report = (await db.query("insert into claim_game_value_reports (source_key, title) values ($1, 'Live bug report') returning id", ["c".repeat(64)])).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, own_black_type_confirmed, own_black_type_text, first_dam)
     values ($1, 'chiringo-old', 'Chiringo', '$10k-$24k', 1, 'Parx Racing', $2, 5, 5000, 'Sire A', 'Dam A', true, 'At 3: 1st Test Stakes', $3::jsonb)`,
    [report, game.addDays(today, -1), JSON.stringify({ dam_name: "Dam A", dam_black_type_confirmed: true, dam_black_type_text: "At 2: 1st Test Stakes" })],
  );

  game.setClaimGameNow(new Date(today + "T20:00:00Z"));
  game.clearClaimBoardCache();

  const board = await call("/api/claim-game/board?limit=50");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(names(board.data).includes("Already Ran"), false);
  assert.equal(names(board.data).includes("Still To Run"), true);
  assert.equal(names(board.data).includes("No Post Yet"), true);
  const delta = (board.data.entries || []).find((row) => row.horseName === "Delta Runner")
    || (board.data.tiers || []).flatMap((tier) => tier.entries).find((row) => row.horseName === "Delta Runner");
  assert.equal(delta.postTimeZone, "America/Chicago");

  const entires = await call("/api/claim-game/board?sex=ce&limit=50");
  assert.equal(names(entires.data).includes("Chiringo"), true);
  assert.equal(names(entires.data).includes("Belmont Street"), false);
  const maresOrEntires = await call("/api/claim-game/board?sex=fm,ce&limit=50");
  assert.equal(names(maresOrEntires.data).includes("Chiringo"), true);
  assert.equal(names(maresOrEntires.data).includes("Delta Runner"), true);
  assert.equal(names(maresOrEntires.data).includes("Belmont Street"), false);
  const parsedSex = game.filtersFromQuery({ sex: "fm,ce" });
  assert.equal(parsedSex.sex, "fm,ce");
  const parsedSexList = game.filtersFromQuery({ sex: ["fm", "gelding"] });
  assert.equal(parsedSexList.sex, "fm,gelding");

  const open = await call("/api/claim-game/board?nonClaiming=1&limit=50");
  assert.equal(names(open.data).includes("Belmont Street"), true);
  assert.equal(names(open.data).includes("Chiringo"), false);

  const own = await call("/api/claim-game/board?signal=own&limit=50");
  assert.equal(names(own.data).includes("Chiringo"), true);
  const dam = await call("/api/claim-game/board?signal=dam&track=Parx%20Racing&limit=50");
  assert.equal(names(dam.data).includes("Chiringo"), true);
  const either = await call("/api/claim-game/board?signal=own,dam&limit=50");
  assert.equal(names(either.data).includes("Chiringo"), true);
  const legacy = await call("/api/claim-game/board?signals=ownBlackType&limit=50");
  assert.equal(names(legacy.data).includes("Chiringo"), true);

  const byDam = await call("/api/claim-game/board?q=Vanilla%20Dam&limit=50");
  assert.equal(names(byDam.data).includes("Belmont Street"), true);
  const byBlack = await call("/api/claim-game/board?q=black%20type&limit=50");
  assert.equal(names(byBlack.data).includes("Chiringo"), true);
  const byStakes = await call("/api/claim-game/board?q=stakes&limit=50");
  assert.equal(names(byStakes.data).includes("Chiringo"), true);

  const parx = await call("/api/claim-game/board?track=Parx%20Racing&limit=1");
  assert.equal(parx.data.dates.includes(soon), true);
  assert.equal(parx.data.dates.includes(game.addDays(today, 4)), true);
  assert.equal(parx.data.dates.includes(later), true);
  assert.deepEqual(parx.data.availableSires, [...parx.data.availableSires].sort((a, b) => a.localeCompare(b)));
  for (const sire of ["Sire A", "Sire B", "Sire C", "Sire D", "Sire F", "Sire G"]) {
    assert.equal(board.data.availableSires.includes(sire), true, sire);
  }
  assert.equal(board.data.availableSires.includes("Sire E"), false);

  const id = share.formfavShareId({ code: "gallops", name: "Chiringo" });
  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  assert.equal(profile.data.entries[0].raceDate, soon);
  assert.equal(profile.data.entries[0].raceNumber, 3);
  assert.equal(profile.data.entries[0].claimingPrice, 10000);
});
