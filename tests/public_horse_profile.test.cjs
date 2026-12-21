// Comprehensive public horse profile. Hidden unless FEATURE_HORSE_PROFILE is exactly "on".
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_HORSE_PROFILE = "";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");

let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("the comprehensive profile stays hidden unless FEATURE_HORSE_PROFILE is exactly on", async () => {
  const id = formfavShareId({ code: "gallops", name: "Profile Horse" });
  process.env.FEATURE_HORSE_PROFILE = "true";
  const loose = await call("/api/public/horses/" + encodeURIComponent(id) + "/profile");
  assert.equal(loose.status, 404);
  process.env.FEATURE_HORSE_PROFILE = "on";
  const features = await call("/api/features");
  assert.equal(features.data.horseProfile, true);
  process.env.FEATURE_HORSE_PROFILE = "";
  const off = await call("/api/features");
  assert.equal(off.data.horseProfile, false);
});

test("the profile merges the same start stored under two track names", async () => {
  process.env.FEATURE_HORSE_PROFILE = "on";
  const horse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|profile horse', 'gallops', 'Profile Horse', '2026-11-18') returning id")).rows[0];
  const shortRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-18', 'gallops', 'mahoning-valley', 'Mahoning Valley', 'us', 4, 'Claiming', 'Claiming', '1106m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 4)", [shortRace.id, horse.id]);
  await db.query(
    `insert into racing_horses (name, breed, sex, foaled_year, sire, dam) values ('Profile Horse', 'thoroughbred', 'filly', 2022, 'Sire', 'Dam')`,
  ).catch(() => undefined);

  const id = formfavShareId({ code: "gallops", name: "Profile Horse" });
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Profile%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const sameDay = (history.data.races || []).filter((race) => race.date === "2026-11-18" && race.raceNumber === 4);
  assert.equal(sameDay.length, 1);

  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/profile");
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  assert.equal(profile.data.name, "Profile Horse");
  assert.equal(profile.data.races.length, 1);
  assert.equal(profile.data.career.starts, 1);
  assert.equal("careAccess" in profile.data, false);
  assert.equal("documents" in profile.data, false);
  process.env.FEATURE_HORSE_PROFILE = "";
});

test("a Belterra single-race upload matches by program date and race number", async () => {
  process.env.FEATURE_HORSE_PROFILE = "on";
  const horse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|replay horse', 'gallops', 'Replay Horse', '2026-10-12') returning id")).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-10-12', 'gallops', 'belterra-park', 'Belterra Park', 'us', 8, 'Claiming', 'Claiming', '1200m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [race.id, horse.id]);
  await db.query(
    `insert into workout_clips (source, external_id, title, track, category, work_date, credit, source_url, page_url, youtube_id, channel_id, published_at, checked_at, owner_name)
     values ('youtube', 'belterra01x', 'RACE 8 PROGRAM 10 12 2026', 'Belterra Park', 'races', '2026-10-12', 'Video: Belterra Park', 'https://www.youtube.com/watch?v=belterra01x', 'https://www.youtube.com/channel/UCTfeLVhKhulmCkbseRLggoQ', 'belterra01x', 'UCTfeLVhKhulmCkbseRLggoQ', '2026-10-12T20:18:47Z', now(), '')`,
  );
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Replay%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const row = (history.data.races || []).find((item) => item.raceNumber === 8);
  assert.equal(row.video.videoKind, "race_replay");
  assert.equal(row.video.youtubeId, "belterra01x");
  assert.equal(String(row.video.embedUrl).includes("belterra01x"), true);
  await db.query("update workout_clips set checked_at = now() where external_id = 'belterra01x'");
  await db.query(
    `insert into workout_clips (source, external_id, title, track, category, work_date, credit, source_url, page_url, youtube_id, channel_id, published_at, checked_at, owner_name)
     values
     ('youtube', '9p6UURnGDU4', 'RACE 1 PROGRAM 7 23 2026', 'Belterra Park', 'races', '2026-07-23', 'Video: Belterra Park', 'https://www.youtube.com/watch?v=9p6UURnGDU4', 'https://www.youtube.com/channel/UCTfeLVhKhulmCkbseRLggoQ', '9p6UURnGDU4', 'UCTfeLVhKhulmCkbseRLggoQ', '2026-07-23T20:00:00Z', now(), ''),
     ('youtube', 'pfLfjOMIqLA', 'RACE 1 PROGRAM 7 23 2026', 'Belterra Park', 'races', '2026-07-23', 'Video: Belterra Park', 'https://www.youtube.com/watch?v=pfLfjOMIqLA', 'https://www.youtube.com/channel/UCTfeLVhKhulmCkbseRLggoQ', 'pfLfjOMIqLA', 'UCTfeLVhKhulmCkbseRLggoQ', '2025-07-23T20:00:00Z', now(), '')`,
  );
  const tieHorse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|tie horse', 'gallops', 'Tie Horse', '2026-07-23') returning id")).rows[0];
  const tieRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-07-23', 'gallops', 'belterra-park', 'Belterra Park', 'us', 1, 'Claiming', 'Claiming', '1200m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 5)", [tieRace.id, tieHorse.id]);
  const tied = await call("/api/public/racing-horses/history?code=gallops&name=Tie%20Horse");
  assert.equal(tied.data.races[0].video.youtubeId, "9p6UURnGDU4");
  process.env.FEATURE_HORSE_PROFILE = "";
});

test("Rose Bowl pedigree requires the Casselman trainer and a Los Alamitos race", () => {
  const { verifiedRoseBowl } = require("../dist/lib/verifiedPedigree");
  const matched = verifiedRoseBowl({ name: "Rose Bowl", trainer: "Mike Casselman", track: "Los Alamitos", sex: "Filly" });
  assert.equal(matched.sire, "Favorite Cartel");
  assert.equal(matched.dam, "Remember Me Rose");
  assert.equal(matched.damSire, "Corona Cartel");
  assert.equal(verifiedRoseBowl({ name: "Rose Bowl", trainer: "Other Trainer", track: "Los Alamitos", sex: "Filly" }), null);
  assert.equal(verifiedRoseBowl({ name: "Rose Bowl", trainer: "Mike Casselman", track: "Santa Anita", sex: "Filly" }), null);
});

test("the profile shows stored sex and foaling year", async () => {
  process.env.FEATURE_HORSE_PROFILE = "on";
  await db.query("insert into racing_horses (name, breed, sex, foaled_year) values ('Profile Filly', 'thoroughbred', 'filly', 2022)");
  const id = formfavShareId({ code: "gallops", name: "Profile Filly" });
  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/profile");
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  assert.equal(profile.data.sex, "filly");
  assert.equal(profile.data.foalYear, 2022);
  process.env.FEATURE_HORSE_PROFILE = "";
});
