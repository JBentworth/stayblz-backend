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

test("Turf Paradise uses the live official site, not the domain-for-sale page", () => {
  const hub = require("../src/data/nominationHubTracks.json").find((row) => row.id === "turf-paradise-race-course");
  assert.equal(hub.website, "https://turfparadise.org/");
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

test("variant trainer spellings at one track count as one trainer and keep empty contacts", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  try {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, country)
       values ('gallops', '2026-12-18', 'gulfstream', 3, 'Gulfstream Park', 'us'),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'Gulfstream Park', 'us')`,
    );
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched)
       values ('gallops', '2026-12-18', 'gulfstream', 3, 'gallops|gulf one', 'Gulf One', 'Todd Pletcher', false),
              ('gallops', '2026-12-18', 'gulfstream', 3, 'gallops|gulf two', 'Gulf Two', 'Todd A Pletcher', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf three', 'Gulf Three', 'La Cruz Fernando De', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf four', 'Gulf Four', 'Fernando De La Cruz', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf five', 'Gulf Five', 'Saffie A Joseph (Jnr)', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf six', 'Gulf Six', 'Saffie A Joseph Jr', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf seven', 'Gulf Seven', 'Jose L Jimenez', false),
              ('gallops', '2026-12-18', 'gulfstream', 4, 'gallops|gulf eight', 'Gulf Eight', 'Jose M Jimenez', false)`,
    );
    const gulfstream = await call("/api/claim-game/track-trainers?track=Gulfstream%20Park");
    assert.equal(gulfstream.status, 200);
    assert.deepEqual(gulfstream.data.trainers.map((row) => row.name), [
      "Fernando De La Cruz",
      "Jose L Jimenez",
      "Jose M Jimenez",
      "Saffie A Joseph Jr",
      "Todd A Pletcher",
    ]);
    assert.equal(gulfstream.data.trainers.length, 5);
    assert.equal(typeof gulfstream.data.updatedAt, "string");
    assert.equal(Number.isNaN(Date.parse(gulfstream.data.updatedAt)), false);
    for (const row of gulfstream.data.trainers) {
      assert.equal(row.phone, null);
      assert.equal(row.email, null);
      assert.equal(row.website, null);
      assert.equal(row.contactOnFile, false);
    }
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

async function addTrackCard(track, slug, race, horse, trainer) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, country)
     values ('gallops', '2026-12-15', $1, $2, $3, 'us')`,
    [slug, race, track],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched)
     values ('gallops', '2026-12-15', $1, $2, $3, $4, $5, false)`,
    [slug, race, "gallops|" + horse.toLowerCase(), horse, trainer],
  );
}

test("a track trainer snapshot is reused in the same Denver month and rebuilt in the next month", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  trainers.setTrackTrainersClock(new Date("2026-12-21T18:00:00Z"));
  try {
    await addTrackCard("Tampa Bay Downs", "tampa-bay", 1, "Tampa One", "Linda Rice");
    const first = await call("/api/claim-game/track-trainers?track=Tampa%20Bay%20Downs");
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.trainers.map((row) => row.name), ["Linda Rice"]);
    const firstUpdated = first.data.updatedAt;
    await addTrackCard("Tampa Bay Downs", "tampa-bay", 2, "Tampa Two", "Mark Shuman");
    const sameMonth = await call("/api/claim-game/track-trainers?track=Tampa%20Bay%20Downs");
    assert.deepEqual(sameMonth.data.trainers.map((row) => row.name), ["Linda Rice"]);
    assert.equal(sameMonth.data.updatedAt, firstUpdated);
    trainers.setTrackTrainersClock(new Date("2027-01-02T18:00:00Z"));
    const nextMonth = await call("/api/claim-game/track-trainers?track=Tampa%20Bay%20Downs");
    assert.deepEqual(nextMonth.data.trainers.map((row) => row.name), ["Linda Rice"]);
    assert.equal(nextMonth.data.stale, true);
    let rebuilt = nextMonth;
    for (let i = 0; i < 40 && !rebuilt.data.trainers.some((row) => row.name === "Mark Shuman"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      rebuilt = await call("/api/claim-game/track-trainers?track=Tampa%20Bay%20Downs");
    }
    assert.deepEqual(rebuilt.data.trainers.map((row) => row.name), ["Linda Rice", "Mark Shuman"]);
    assert.notEqual(rebuilt.data.updatedAt, firstUpdated);
  } finally {
    trainers.setTrackTrainersClock(null);
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("a failed or empty monthly refresh keeps the last good trainer snapshot", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  trainers.setTrackTrainersClock(new Date("2026-12-21T18:00:00Z"));
  try {
    await addTrackCard("Laurel Park", "laurel", 1, "Laurel One", "Jamie Ness");
    const first = await call("/api/claim-game/track-trainers?track=Laurel%20Park");
    assert.deepEqual(first.data.trainers.map((row) => row.name), ["Jamie Ness"]);
    await db.query("delete from formfav_entries where slug = 'laurel'");
    trainers.setTrackTrainersClock(new Date("2027-01-03T18:00:00Z"));
    const empty = await call("/api/claim-game/track-trainers?track=Laurel%20Park");
    assert.deepEqual(empty.data.trainers.map((row) => row.name), ["Jamie Ness"]);
    assert.equal(empty.data.updatedAt, first.data.updatedAt);
    await db.query("alter table formfav_entries rename to formfav_entries_hidden");
    trainers.setTrackTrainersClock(new Date("2027-02-03T18:00:00Z"));
    const failed = await call("/api/claim-game/track-trainers?track=Laurel%20Park");
    assert.deepEqual(failed.data.trainers.map((row) => row.name), ["Jamie Ness"]);
    assert.equal(failed.data.updatedAt, first.data.updatedAt);
  } finally {
    await db.query("alter table if exists formfav_entries_hidden rename to formfav_entries").catch(() => {});
    trainers.setTrackTrainersClock(null);
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("canonical Claim Game track names find trainers stored under FormFav aliases", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  try {
    await addTrackCard("Parx", "parx", 7, "Parx Horse", "Parx Trainer");
    await addTrackCard("Santa Anita", "santa-anita", 8, "Anita Horse", "Anita Trainer");
    await addTrackCard("Sam Houston", "sam-houston", 9, "Houston Horse", "Houston Trainer");
    await addTrackCard("Turfway", "turfway", 10, "Turfway Horse", "Turfway Trainer");
    await addTrackCard("Oaklawn Park", "oaklawn", 11, "Oaklawn Horse", "Oaklawn Trainer");
    const names = (payload) => payload.trainers.map((row) => row.name);
    const parx = await call("/api/claim-game/track-trainers?track=Parx%20Racing");
    assert.equal(parx.status, 200);
    assert.equal(names(parx.data).includes("Parx Trainer"), true);
    assert.equal(names(parx.data).includes("Oaklawn Trainer"), false);
    const parxAlias = await call("/api/claim-game/track-trainers?track=Parx");
    assert.equal(names(parxAlias.data).includes("Parx Trainer"), true);
    const prx = await call("/api/claim-game/track-trainers?track=PRX");
    assert.equal(names(prx.data).includes("Parx Trainer"), true);
    const anita = await call("/api/claim-game/track-trainers?track=Santa%20Anita%20Park");
    assert.equal(names(anita.data).includes("Anita Trainer"), true);
    const houston = await call("/api/claim-game/track-trainers?track=Sam%20Houston%20Race%20Park");
    assert.equal(names(houston.data).includes("Houston Trainer"), true);
    const turfway = await call("/api/claim-game/track-trainers?track=Turfway%20Park");
    assert.equal(names(turfway.data).includes("Turfway Trainer"), true);
    const oaklawn = await call("/api/claim-game/track-trainers?track=Oaklawn%20Park");
    assert.equal(names(oaklawn.data).includes("Oaklawn Trainer"), true);
    assert.equal(names(oaklawn.data).includes("Parx Trainer"), false);
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});
