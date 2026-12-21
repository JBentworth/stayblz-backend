const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const features = require("../dist/lib/features");
const trainers = require("../dist/lib/claimGameTrackTrainers");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ann, "ann@example.test", "Ann", "Archer"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "admin", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { who = token } = {}) {
  const headers = { "User-Agent": "StayblzTest/1" };
  if (who) headers.Authorization = "Bearer " + who;
  const response = await fetch(origin + path, { headers });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data };
}

test("the track trainer flag is on only when the value is exactly on", () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  try {
    delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    assert.equal(features.claimGameTrackTrainersOn(), false);
    process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "ON";
    assert.equal(features.claimGameTrackTrainersOn(), false);
    process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "true";
    assert.equal(features.claimGameTrackTrainersOn(), false);
    process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
    assert.equal(features.claimGameTrackTrainersOn(), true);
    assert.equal(features.featureFlags().claimGameTrackTrainers, true);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("Mahoning Valley matches the stored hub name, and Belmont keeps its stored official website", () => {
  assert.equal(trainers.tracksMatch("Mahoning Valley", "Hollywood Gaming at Mahoning Valley Race Course"), true);
  assert.equal(trainers.tracksMatch("Belmont Park", "Turfway Park"), false);
});

test("signed-out visitors and a flag that is not on cannot read track trainers", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  try {
    process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
    const signedOut = await call("/api/claim-game/track-trainers?track=Belmont%20Park", { who: "" });
    assert.equal(signedOut.status, 401);
    process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "off";
    const hidden = await call("/api/claim-game/track-trainers?track=Belmont%20Park");
    assert.equal(hidden.status, 404);
    assert.equal((await call("/api/features")).data.claimGameTrackTrainers, false);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("a signed-in Claim Game member sees stored trainers and only a stored official track website", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  try {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, country)
       values ('gallops', '2026-12-20', 'belmont', 9, 'Belmont Park', 'us'),
              ('gallops', '2026-12-20', 'mahoning-valley', 5, 'Mahoning Valley', 'us')`,
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched)
       values ('gallops', '2026-12-20', 'belmont', 9, 'gallops|party in the army', 'Party In The Army', 'Jeremiah C. Englehart', false),
              ('gallops', '2026-12-20', 'mahoning-valley', 5, 'gallops|driven for success', 'Driven for Success', 'Jeffrey A. Radosevich', false)`,
    );
    const belmont = await call("/api/claim-game/track-trainers?track=Belmont%20Park");
    assert.equal(belmont.status, 200);
    assert.equal(belmont.data.website, "https://www.nyra.com/belmont/");
    assert.deepEqual(belmont.data.trainers.map((row) => row.name), ["Jeremiah C. Englehart"]);
    assert.equal(belmont.data.trainers[0].contactOnFile, false);
    assert.equal(belmont.data.trainers[0].phone, null);
    assert.equal(belmont.data.trainers[0].email, null);
    const mahoning = await call("/api/claim-game/track-trainers?track=Mahoning%20Valley");
    assert.equal(mahoning.status, 200);
    assert.equal(mahoning.data.website, "https://www.pennentertainment.com/hollywood-mahoning/");
    assert.deepEqual(mahoning.data.trainers.map((row) => row.name), ["Jeffrey A. Radosevich"]);
    assert.equal((await call("/api/features")).data.claimGameTrackTrainers, true);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("trainers for a track are read from that track, not from the first rows of each table", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  try {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, country)
       values ('gallops', '2026-12-19', 'delta-downs', 1, 'Delta Downs', 'us')`,
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched)
       values ('gallops', '2026-12-19', 'delta-downs', 1, 'gallops|other horse', 'Other Horse', 'Unrelated Trainer', false)`,
    );
    const belmont = await call("/api/claim-game/track-trainers?track=Belmont%20Park");
    assert.equal(belmont.status, 200);
    assert.equal(belmont.data.trainers.some((row) => row.name === "Unrelated Trainer"), false);
    assert.equal(belmont.data.trainers.some((row) => row.name === "Jeremiah C. Englehart"), true);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("the trainer list is the stored race-card entries, not older history or a second spelling", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  try {
    const horse = (await db.query(
      "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|old belmont', 'gallops', 'Old Belmont', '2026-10-26') returning id",
    )).rows[0];
    const trainer = (await db.query(
      "insert into formfav_people (kind, person_key, name, last_date) values ('trainer', 'history only trainer', 'History Only Trainer', '2026-10-26') returning id",
    )).rows[0];
    const race = (await db.query(
      "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size) values ('2026-10-26', 'gallops', 'belmont', 'Belmont Park', 'us', 1, 'Claiming', '1200m', 8) returning id",
    )).rows[0];
    await db.query(
      "insert into formfav_starts (race_id, horse_id, position, trainer_id) values ($1, $2, 1, $3)",
      [race.id, horse.id, trainer.id],
    );
    const report = (await db.query(
      "insert into claim_game_value_reports (source_key, title) values ($1, 'Trainer spelling report') returning id",
      ["b".repeat(64)],
    )).rows[0].id;
    await db.query(
      `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, trainer, sire, dam, dam_sire, why_value)
       values ($1, 'party-in-the-army-2026-12-20-bel-9', 'Party In The Army', '$50k+', 1, 'Belmont Park', '2026-12-20', 9, 55000, 'Jeremiah C. Englehart', 'Army Mule', 'Party Like Grandma', 'Desert Party', 'Stored claiming note.')`,
      [report],
    );
    const belmont = await call("/api/claim-game/track-trainers?track=Belmont%20Park");
    assert.equal(belmont.status, 200);
    assert.deepEqual(belmont.data.trainers.map((row) => row.name), ["Jeremiah C. Englehart"]);
    assert.equal(belmont.data.trainers.some((row) => row.name === "History Only Trainer"), false);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});
