// Public race history, matched Stayblz TV clips, header stats, and verified photos.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { parseRaceChapters, clipWindow, encodeClipMeta } = require("../dist/lib/youtubeRaceChapters");
const { commonsPhotoAccepted } = require("../dist/lib/publicHorsePhoto");
const { backfillYoutubeClips } = require("../dist/lib/workoutIngest");
const { channelIdsForTrack } = require("../dist/lib/tvChannels");

const nyra = "UCxRmRUB3kX-X-_9YsNFhq3g";
let database, db, server, origin;

/** New York calendar day, matching public horse history `nyToday()`. */
function nyDaysFromToday(days) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [year, month, day] = today.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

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

async function call(url, { token } = {}) {
  const response = await fetch(origin + url, { headers: token ? { Authorization: "Bearer " + token } : {} });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("NYRA covers Aqueduct, Belmont, and Saratoga", () => {
  assert.deepEqual(channelIdsForTrack("Aqueduct"), [nyra]);
  assert.equal(channelIdsForTrack("Belmont Park").includes(nyra), true);
  assert.equal(channelIdsForTrack("Belmont Park").includes("UCwfDNxjL1VPZ8iFyAVUQqZA"), false);
  assert.equal(channelIdsForTrack("Saratoga").includes(nyra), true);
});

test("chapter markers give a race clip window and ignore a line with no race number", () => {
  const chapters = parseRaceChapters("0:00 Intro\n4:12 Race 1 Maiden\n8:40 Race 2 Stakes\nRace 3 13:05");
  assert.equal(chapters.length, 3);
  assert.deepEqual(clipWindow(chapters, 2), { startSeconds: 520, endSeconds: 760 });
  assert.equal(clipWindow(chapters, 9), null);
});

test("Commons photos need the exact horse name and racing context", () => {
  const horse = { name: "Flightline", breed: "Thoroughbred", sex: "horse", foalYear: 2018 };
  assert.equal(commonsPhotoAccepted({ title: "File:Flightline at Santa Anita.jpg", description: "Thoroughbred racehorse Flightline", horse }), true);
  assert.equal(commonsPhotoAccepted({ title: "File:Horse.jpg", description: "A horse in a field", horse }), false);
  assert.equal(commonsPhotoAccepted({ title: "File:Flightline.jpg", description: "Getty Images photo of Flightline racehorse", horse }), false);
  assert.equal(commonsPhotoAccepted({ title: "File:Flightline the cat.jpg", description: "A cat named Flightline", horse }), false);
});

test("history returns stored starts, entries, a race replay, a chapter clip, and no full-day URL", async () => {
  process.env.FEATURE_HORSE_PROFILE = "on";
  const horse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|history star', 'gallops', 'History Star', '2026-11-20') returning id")).rows[0];
  const jockey = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('jockey', 'j rider', 'J Rider', '2026-11-20') returning id")).rows[0];
  const trainer = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('trainer', 't trainer', 'T Trainer', '2026-11-20') returning id")).rows[0];
  const replayRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size, purse_amount, claiming_price) values ('2026-11-20', 'gallops', 'aqueduct', 'Aqueduct', 'us', 7, 'Cigar Mile', 'Stakes', '1600m', 8, 500000, null) returning id",
  )).rows[0];
  const clipRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'aqueduct', 'Aqueduct', 'us', 3, 'Allowance', 'Allowance', '1400m', 7) returning id",
  )).rows[0];
  const bareRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size) values ('2026-10-01', 'gallops', 'aqueduct', 'Aqueduct', 'us', 1, 'Claiming', '1200m', 9) returning id",
  )).rows[0];
  const oldRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size) values ('2026-09-01', 'gallops', 'aqueduct', 'Aqueduct', 'us', 2, 'Claiming', '1200m', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position, jockey_id, trainer_id) values ($1, $2, 1, $3, $4), ($5, $2, 2, $3, $4), ($6, $2, 4, $3, $4), ($7, $2, 5, $3, $4)", [
    replayRace.id, horse.id, jockey.id, trainer.id, clipRace.id, bareRace.id, oldRace.id,
  ]);
  const enteredOn = nyDaysFromToday(1);
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, distance, field_size)
     values ('gallops', $1, 'aqueduct', 5, 'Aqueduct', 'Maiden', 'Maiden', '1200m', 8)`,
    [enteredOn],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, jockey_name, trainer_name, scratched)
     values ('gallops', $1, 'aqueduct', 5, 'gallops|history star', 'History Star', 'J Rider', 'T Trainer', false)`,
    [enteredOn],
  );
  await db.query(
    `insert into workout_clips (source, external_id, title, track, category, work_date, credit, source_url, page_url, youtube_id, channel_id, published_at, checked_at, owner_name)
     values
     ('youtube', 'replayvid01', 'Race 7 Cigar Mile at Aqueduct on November 20, 2026', 'NYRA', 'races', '2026-11-20', 'Video: NYRA', 'https://www.youtube.com/watch?v=replayvid01', 'https://www.youtube.com/channel/${nyra}', 'replayvid01', '${nyra}', '2026-11-20T22:00:00Z', now(), ''),
     ('youtube', 'fulldayvid1', 'Aqueduct Live November 21, 2026 Full Card', 'NYRA', 'races', '2026-11-21', 'Video: NYRA', 'https://www.youtube.com/watch?v=fulldayvid1', 'https://www.youtube.com/channel/${nyra}', 'fulldayvid1', '${nyra}', '2026-11-21T22:00:00Z', now(), $1),
     ('youtube', 'barefull001', 'Aqueduct Live October 1, 2026 Full Card', 'NYRA', 'races', '2026-10-01', 'Video: NYRA', 'https://www.youtube.com/watch?v=barefull001', 'https://www.youtube.com/channel/${nyra}', 'barefull001', '${nyra}', '2026-10-01T22:00:00Z', now(), '')`,
    [encodeClipMeta("0:00 Intro\n12:00 Race 3 Allowance\n16:30 Race 4")],
  );

  const signedOut = await call("/api/public/racing-horses/history?code=gallops&name=History%20Star");
  assert.equal(signedOut.status, 200, JSON.stringify(signedOut.data));
  assert.equal(signedOut.data.races.length, 5);
  const byDate = Object.fromEntries(signedOut.data.races.map((race) => [race.date + ":" + race.raceNumber, race]));
  assert.equal(byDate["2026-11-20:7"].status, "finished");
  assert.equal(byDate["2026-11-20:7"].finishPosition, 1);
  assert.equal(byDate["2026-11-20:7"].jockey, "J Rider");
  assert.equal(byDate["2026-11-20:7"].video.videoKind, "race_replay");
  assert.equal(byDate["2026-11-20:7"].video.youtubeId, "replayvid01");
  assert.equal(byDate["2026-11-20:7"].video.embedUrl, "https://www.youtube-nocookie.com/embed/replayvid01");
  assert.equal(byDate["2026-11-21:3"].video.videoKind, "race_clip");
  assert.equal(byDate["2026-11-21:3"].video.startSeconds, 720);
  assert.equal(byDate["2026-11-21:3"].video.endSeconds, 960);
  assert.match(byDate["2026-11-21:3"].video.embedUrl, /start=720&end=960&rel=0/);
  assert.equal(byDate["2026-10-01:1"].video, null);
  assert.equal(byDate[enteredOn + ":5"].status, "entered");
  assert.equal(JSON.stringify(signedOut.data).includes("Full race-day broadcast"), false);
  assert.equal(signedOut.data.careerStats.starts, 4);
  assert.equal(signedOut.data.careerStats.wins, 1);
  assert.equal(signedOut.data.careerStats.places, 1);
  assert.equal(signedOut.data.careerStats.shows, 0);
  assert.equal(signedOut.data.videoCoverageNote, null);
  process.env.FEATURE_HORSE_PROFILE = "";

  const id = formfavShareId({ code: "gallops", name: "History Star" });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.statsWindow, "career");
  assert.equal(share.data.starts, 4);
  assert.equal(share.data.wins, 1);
  assert.equal(share.data.places, 2);

  const blankId = formfavShareId({ code: "gallops", name: "No Record Horse" });
  const blank = await call("/api/public/horses/" + encodeURIComponent(blankId) + "/share");
  assert.equal(blank.status, 200);
  assert.equal(blank.data.statsWindow, "none");
  assert.equal(blank.data.starts, null);
  assert.equal(blank.data.wins, null);
  assert.equal(blank.data.photo, null);

  const missing = await call("/api/public/racing-horses/history?code=gallops");
  assert.equal(missing.status, 400);
});

test("YouTube backfill paginates playlistItems, stores chapter metadata, and skips a second insert", async () => {
  process.env.YOUTUBE_API_KEY = "AIzaSyTestOnlyKeyForBackfill12";
  const pages = [];
  const fetchFn = async (url) => {
    const address = String(url);
    pages.push(address);
    if (address.includes("/oembed")) return new Response("{}", { status: 200 });
    if (address.includes("pageToken=page2")) {
      return new Response(JSON.stringify({
        items: [{ snippet: { title: "Race 4 Replay", description: "Single race", publishedAt: "2026-11-02T00:00:00Z", channelId: nyra, resourceId: { videoId: "backfill002" } } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      nextPageToken: "page2",
      items: [{ snippet: { title: "Aqueduct Live November 3, 2026", description: "0:00 Intro\n5:00 Race 1\n9:10 Race 2", publishedAt: "2026-11-03T00:00:00Z", channelId: nyra, resourceId: { videoId: "backfill001" } } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const first = await backfillYoutubeClips(
      { lookbackDays: 90, maxPages: 2, channelId: nyra },
      { fetch: fetchFn, now: new Date("2026-12-20T00:00:00Z"), sleep: async () => {} },
    );
    assert.equal(first.saved, 2);
    const stored = await db.query("select external_id, owner_name from workout_clips where external_id in ('backfill001', 'backfill002') order by external_id");
    assert.equal(stored.rows.length, 2);
    assert.match(stored.rows[0].owner_name, /Race 1/);
    const second = await backfillYoutubeClips(
      { lookbackDays: 90, maxPages: 2, channelId: nyra },
      { fetch: fetchFn, now: new Date("2026-12-20T00:00:00Z"), sleep: async () => {} },
    );
    assert.equal(second.saved, 0);
    assert.equal(pages.some((url) => url.includes("search")), false);
    assert.equal(pages.some((url) => url.includes("playlistItems") && url.includes("pageToken=page2")), true);
  } finally {
    delete process.env.YOUTUBE_API_KEY;
  }
});

test("a stored race fills distance, and a track condition stays off the surface", async () => {
  await db.query("insert into racing_horses (name, breed, sex, foaled_year) values ('Split Horse', 'thoroughbred', 'filly', 2022)");
  const horse = (await db.query("select id from racing_horses where name = 'Split Horse'")).rows[0];
  await db.query(
    "insert into racing_horse_history (horse_id, source, race_date, track_code, track_name, race_number, race_type, finish_position) values ($1, 'test', '2026-11-18', 'MVR', 'Mahoning Valley', 4, 'Claiming', 4)",
    [horse.id],
  );
  await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-18', 'gallops', 'mahoning-valley', 'Mahoning Valley', 'us', 4, 'Claiming', 'Claiming', '1106m', 8)",
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, distance, condition, field_size)
     values ('gallops', '2026-12-20', 'mahoning-valley', 5, 'Mahoning Valley', 'Claiming', 'CLAIMING', '1207m', 'Slow', 9)`,
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, jockey_name, trainer_name, scratched, position)
     values ('gallops', '2026-12-20', 'mahoning-valley', 5, 'gallops|split horse', 'Split Horse', 'A Rider', 'A Trainer', false, 8)`,
  );
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Split%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const older = history.data.races.find((race) => race.date === "2026-11-18");
  const latest = history.data.races.find((race) => race.date === "2026-12-20");
  assert.equal(older.distance, "1106m");
  assert.equal(latest.distance, "1207m");
  assert.equal(latest.condition, "Slow");
  assert.equal(latest.surface, null);
});

test("a stored racing result fills jockey, trainer, purse, and surface", async () => {
  await db.query("insert into racing_horses (name, breed, sex, foaled_year) values ('Fill Horse', 'thoroughbred', 'filly', 2022)");
  const horse = (await db.query("select id from racing_horses where name = 'Fill Horse'")).rows[0];
  await db.query(
    "insert into racing_horse_history (horse_id, source, race_date, track_code, track_name, race_number, race_type, finish_position) values ($1, 'test', '2026-11-18', 'MVR', 'Mahoning Valley Race Course', 4, 'Claiming', 4)",
    [horse.id],
  );
  const track = (await db.query("insert into racing_tracks (code, name, country) values ('MVR', 'Mahoning Valley', 'US') returning id")).rows[0];
  const day = (await db.query("insert into racing_days (track_id, race_date) values ($1, '2026-11-18') returning id", [track.id])).rows[0];
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, distance_value, distance_unit, surface, purse) values ($1, 4, 'claiming', 5.5, 'furlongs', 'dirt', 17500) returning id",
    [day.id],
  )).rows[0];
  const jockey = (await db.query("insert into racing_people (name, kind) values ('L Negron', 'jockey') returning id")).rows[0];
  const trainer = (await db.query("insert into racing_people (name, kind) values ('J Urieta', 'trainer') returning id")).rows[0];
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, finish_position, jockey_id, trainer_id) values ($1, $2, '3', 4, $3, $4)",
    [race.id, horse.id, jockey.id, trainer.id],
  );
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Fill%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  const start = history.data.races.find((row) => row.date === "2026-11-18");
  assert.equal(start.jockey, "L Negron");
  assert.equal(start.trainer, "J Urieta");
  assert.equal(start.purse, 17500);
  assert.equal(start.surface, "dirt");
});
