// Horse past races, searchable results, and the Sneak Preview Gulfstream fixture.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { runRaceVideoIndex, setRaceVideoSource } = require("../dist/lib/raceVideoIndex");
const { formfavShareId } = require("../dist/lib/horseShare");

const gulfstream = "UCe3xqxd95jp8W6m_O93L-hg";
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  setRaceVideoSource(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("Sneak Preview's Gulfstream Race 6 gets the official per-race video after the index run", async () => {
  const horse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|sneak preview', 'gallops', 'Sneak Preview', '2027-01-01') returning id")).rows[0];
  const jockey = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('jockey', 'leonel reyes', 'Leonel Reyes', '2027-01-01') returning id")).rows[0];
  const trainer = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('trainer', 'mark passley', 'Mark Passley', '2027-01-01') returning id")).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size, purse_amount) values ('2027-01-01', 'gallops', 'gulfstream-park', 'Gulfstream Park', 'us', 6, 'Starter Optional Claiming', 'Starter Optional Claiming', '1m', 9, 30000) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position, jockey_id, trainer_id) values ($1, $2, 4, $3, $4)", [race.id, horse.id, jockey.id, trainer.id]);
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, distance, condition, prize_money, start_time, field_size, details)
     values ('gallops', '2027-01-01', 'gulfstream-park', 6, 'Gulfstream Park', 'Starter Optional Claiming', 'Starter Optional Claiming', '1m', 'Dirt', '30000', '2027-01-01T19:47:00Z', 9, '{"surface":"Dirt"}')`,
  );
  const field = [
    ["gallops|dune road", "Dune Road", 4, 4, false, 1, "5-2"],
    ["gallops|to the eastside", "To the Eastside", 6, 6, false, 2, "3-1"],
    ["gallops|saltwater cowboy", "Saltwater Cowboy", 8, 8, false, 3, "4-1"],
    ["gallops|sneak preview", "Sneak Preview", 9, 9, false, 4, "6-1"],
    ["gallops|grim reaper", "Grim Reaper", 3, 3, false, 5, "8-1"],
    ["gallops|pioneer prince", "Pioneer Prince", 2, 2, true, null, "10-1"],
  ];
  for (const [key, name, program, barrier, scratched, position, ml] of field) {
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, program, barrier, jockey_name, trainer_name, scratched, position, details)
       values ('gallops', '2027-01-01', 'gulfstream-park', 6, $1, $2, $3, $4, 'Leonel Reyes', 'Mark Passley', $5, $6, $7::jsonb)`,
      [key, name, program, barrier, scratched, position, JSON.stringify({ mlOdds: ml })],
    );
  }

  setRaceVideoSource(async (channel) => {
    if (channel.id !== gulfstream) return [];
    return [
      {
        videoId: "k3WkQ_mlpLE",
        channelId: gulfstream,
        title: "Gulfstream Park Replay Show | January 1, 2027",
        description: "",
        publishedAt: "2027-01-01T22:00:48.000Z",
      },
      {
        videoId: "k_YhG8gPzZA",
        channelId: gulfstream,
        title: "Gulfstream Park January 1, 2026 Race 6",
        description: "",
        publishedAt: "2027-01-01T21:12:39.000Z",
        durationSec: 121,
      },
    ];
  });

  const indexed = await runRaceVideoIndex({ lookbackDays: 14 });
  assert.equal(indexed.skipped, null, JSON.stringify(indexed));
  assert.equal(indexed.matchesStored >= 1, true);

  const past = await call("/api/public/racing-horses/past-races?code=gallops&name=Sneak%20Preview");
  assert.equal(past.status, 200, JSON.stringify(past.data));
  const start = past.data.races.find((row) => row.date === "2027-01-01" && row.raceNumber === 6);
  assert.ok(start, JSON.stringify(past.data));
  assert.equal(start.track, "Gulfstream Park");
  assert.equal(start.finish, 4);
  assert.equal(start.jockey, "Leonel Reyes");
  assert.equal(start.trainer, "Mark Passley");
  assert.equal(start.video.videoId, "k_YhG8gPzZA");
  assert.equal(start.video.sourceType, "per_race_replay");
  assert.equal(start.video.startSec, null);
  assert.equal(start.video.paradeStartSec, null);
  assert.equal(start.video.paradeEndSec, null);
  assert.equal(start.video.embedUrl, "https://www.youtube-nocookie.com/embed/k_YhG8gPzZA");
  assert.equal(start.raceId, "gallops:2027-01-01:gulfstream:6");
  assert.equal(start.racePath, "/api/public/racing-horses/races/gallops%3A2027-01-01%3Agulfstream%3A6");
  assert.equal(start.hasVideo, true);
  assert.equal(start.hasDetail, true);

  const byId = await call("/api/public/racing-horses/past-races?id=" + encodeURIComponent(formfavShareId({ code: "gallops", name: "Sneak Preview" })));
  assert.equal(byId.status, 200, JSON.stringify(byId.data));
  assert.equal(byId.data.races[0].video.videoId, "k_YhG8gPzZA");

  const search = await call("/api/search/past-races?q=Sneak%20Preview&track=Gulfstream%20Park&date=2027-01-01&race=6");
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.equal(search.data.horses[0].name, "Sneak Preview");
  assert.equal(search.data.results[0].finish, 4);
  assert.equal(search.data.results[0].video.videoId, "k_YhG8gPzZA");

  const history = await call("/api/public/racing-horses/history?code=gallops&name=Sneak%20Preview");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const profileRace = history.data.races.find((row) => row.date === "2027-01-01" && row.raceNumber === 6);
  assert.equal(profileRace.video.youtubeId, "k_YhG8gPzZA");
  assert.equal(profileRace.video.videoKind, "race_replay");

  const view = await call("/api/public/racing-horses/race?track=Gulfstream%20Park&date=2027-01-01&race=6");
  assert.equal(view.status, 200, JSON.stringify(view.data));
  assert.equal(view.data.raceId, "gallops:2027-01-01:gulfstream:6");
  assert.equal(view.data.track, "Gulfstream Park");
  assert.equal(view.data.raceNumber, 6);
  assert.equal(view.data.raceType, "Starter Optional Claiming");
  assert.equal(view.data.distance, "1m");
  assert.equal(view.data.surface, "Dirt");
  assert.equal(view.data.purse, 30000);
  assert.equal(view.data.video.videoId, "k_YhG8gPzZA");
  assert.equal(view.data.video.startSec, null);
  assert.equal(view.data.video.paradeStartSec, null);
  assert.equal(view.data.video.confidence, 0.9);
  const sneak = view.data.runners.find((row) => row.horseName === "Sneak Preview");
  assert.equal(sneak.postPosition, 9);
  assert.equal(sneak.program, "9");
  assert.equal(sneak.horseId, "gallops|sneak preview");
  assert.equal(sneak.finish, 4);
  assert.equal(sneak.scratched, false);
  assert.equal(sneak.morningLine, "6-1");
  const scratched = view.data.runners.find((row) => row.horseName === "Pioneer Prince");
  assert.equal(scratched.scratched, true);
  assert.equal(scratched.finish, null);
  assert.equal(view.data.runners.filter((row) => !row.scratched).length, 5);
  assert.equal(view.data.hasField, true);
  assert.equal(view.data.hasDetail, true);
  assert.equal(view.data.hasVideo, true);
  assert.equal(view.data.field.length, view.data.runners.length);

  const byRaceId = await call("/api/public/racing-horses/races/" + encodeURIComponent(start.raceId));
  assert.equal(byRaceId.status, 200, JSON.stringify(byRaceId.data));
  assert.equal(byRaceId.data.runners.length, view.data.runners.length);
  assert.equal(byRaceId.data.video.videoId, "k_YhG8gPzZA");
});

test("race view uses the results archive when FormFav has not stored today's card", async () => {
  await db.query(
    `insert into results_archive_races
      (race_date, track_slug, track_name, country, code, race_number, distance, surface, race_class, purse, starters, finishing_order, scratches, source, search_text)
     values
      ('2027-01-01', 'gulfstream-park', 'Gulfstream Park', 'us', 'gallops', 7, '1m', 'dirt', 'Starter Optional Claiming', '$25,850', 2,
       '[{"finish":1,"name":"Dune Road","post":4,"program":"4","jockey":"Jose Morelos","trainer":"Mark Passley"},{"finish":2,"name":"Sneak Preview","post":9,"program":"9","jockey":"Leonel Reyes","trainer":"Mark Passley"}]'::jsonb,
       '["Pioneer Prince"]'::jsonb, 'turfarchive', 'gulfstream park race 7')`,
  );
  const view = await call("/api/public/racing-horses/races/" + encodeURIComponent("gallops:2027-01-01:gulfstream:7"));
  assert.equal(view.status, 200, JSON.stringify(view.data));
  assert.equal(view.data.track, "Gulfstream Park");
  assert.equal(view.data.raceNumber, 7);
  assert.equal(view.data.hasDetail, true);
  assert.equal(view.data.hasField, true);
  assert.equal(view.data.field.length, 3);
  const sneak = view.data.field.find((row) => row.horseName === "Sneak Preview");
  assert.equal(sneak.finish, 2);
  assert.equal(sneak.postPosition, 9);
  const scratched = view.data.field.find((row) => row.horseName === "Pioneer Prince");
  assert.equal(scratched.scratched, true);
});

test("race view returns the header when only a career start is on file", async () => {
  await db.query(
    `insert into horse_career_starts
      (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, distance, surface, finish_position, field_size, jockey, trainer, post_position)
     values
      ('gallops|sneak preview', 'Sneak Preview', 'sporting_life', '2026-10-11', 'Gulfstream', 'gulfstream', 4, 'Starter Optional Claiming', '1m', 'dirt', 1, 5, 'Leonel Reyes', 'Mark Passley', 3)`,
  );
  const view = await call("/api/public/racing-horses/races/" + encodeURIComponent("gallops:2026-10-11:gulfstream:4"));
  assert.equal(view.status, 200, JSON.stringify(view.data));
  assert.equal(view.data.raceType, "Starter Optional Claiming");
  assert.equal(view.data.hasDetail, true);
  assert.equal(view.data.hasField, true);
  assert.equal(view.data.field[0].horseName, "Sneak Preview");
  const missing = await call("/api/public/racing-horses/races/" + encodeURIComponent("gallops:2026-10-11:gulfstream:9"));
  assert.equal(missing.status, 404);
});

test("race video index admin route stays admin-only", async () => {
  const denied = await fetch(origin + "/api/admin/race-videos/index", { method: "POST" });
  assert.equal(denied.status, 401);
});

test("past-race search paginates and rejects an empty query", async () => {
  const empty = await call("/api/search/past-races");
  assert.equal(empty.status, 400);
  const page = await call("/api/search/past-races?track=Gulfstream%20Park&date=2027-01-01&limit=1&offset=0");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.limit, 1);
  assert.equal(page.data.results.length, 1);
  const missing = await call("/api/public/racing-horses/past-races");
  assert.equal(missing.status, 400);
});
