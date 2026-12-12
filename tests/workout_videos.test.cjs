const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.WORKOUTS_SOURCE_LOSALAMITOS;
delete process.env.FEATURE_WORKOUT_VIDEOS;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { parseLosAlamitosVideos, robotsAllowsWorkouts } = require("../dist/lib/losAlamitos");
const { chooseMatch, namesFromTitle } = require("../dist/lib/workoutMatch");
const { mp4Args, posterArgs, transcodeWorkout } = require("../dist/lib/workoutTranscode");
const { parsePlaylistItems, embedStillThere } = require("../dist/lib/youtubeWorkouts");
const { sourceLive } = require("../dist/lib/workoutSources");

const ann = "a1111111-1111-4111-8111-111111111111";
const html = fs.readFileSync("tests/fixtures/los-alamitos-workvideos.html", "utf8");
let database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("the Los Alamitos page parser keeps both horses on one clip", () => {
  const clips = parseLosAlamitosVideos(html, "https://www.losalamitos.com/WorkVideos.aspx?wdate=10%2F10%2F2026");
  assert.equal(clips.length, 5);
  assert.equal(clips[0].workDate, "2026-10-10");
  assert.equal(clips[0].setNumber, 1);
  assert.equal(clips[0].movUrl, "https://larc.biz/workouts/20261010-1.mov");
  assert.equal(clips[0].horses[0].name, "Seperate Foosie");
  assert.equal(clips[0].horses[0].gate, "inside");
  assert.equal(clips[0].horses[0].time, ":13.2");
  assert.equal(clips[0].horses[0].trainer, "Jorge Farias");
  assert.equal(clips[0].horses[1].name, "Smashin Diamonds");
  assert.equal(clips[0].horses[1].gate, "outside");
  assert.equal(clips[2].horses.length, 1);
  assert.equal(clips[2].horses[0].name, "Bogarts Lil Jessie");
  assert.equal(robotsAllowsWorkouts(null, 404), true);
  assert.equal(robotsAllowsWorkouts("User-agent: *\nDisallow: /WorkVideos\n", 200), false);
});

test("transcode asks ffmpeg for 720p H.264 faststart and a poster", async () => {
  assert.ok(mp4Args("in.bin", "out.mp4").includes("scale=-2:720"));
  assert.ok(mp4Args("in.bin", "out.mp4").includes("+faststart"));
  assert.ok(mp4Args("in.bin", "out.mp4").includes("libx264"));
  assert.deepEqual(posterArgs("in.bin", "poster.jpg").slice(-2), ["1", "poster.jpg"]);
  let saw = 0;
  const result = await transcodeWorkout(Buffer.from("source"), async (source) => {
    saw = source.length;
    return { mp4: Buffer.from("mp4"), poster: Buffer.from("jpg") };
  });
  assert.equal(saw, 6);
  assert.equal(result.mp4.toString(), "mp4");
});

test("a name match stays suggested until the owner confirms it", () => {
  const horses = [
    { id: "h1", kind: "owner", name: "Flightline", sire: "Tapit", dam: "Feathered", trainer: "Sadler", location: "Santa Anita" },
    { id: "h2", kind: "owner", name: "Flightline", sire: "Other", dam: "Other", trainer: "Other", location: "" },
  ];
  const tied = chooseMatch({ name: "Flightline", sire: "Tapit" }, [
    horses[0],
    { ...horses[0], id: "h3" },
  ]);
  assert.equal(tied.status, "unmatched");
  const one = chooseMatch({ name: "Flightline", sire: "Tapit" }, [horses[0]]);
  assert.equal(one.status, "suggested");
  assert.equal(one.secondKey, "sire");
  assert.notEqual(one.status, "confirmed");
  assert.equal(chooseMatch({ name: "Nobody" }, horses).status, "unmatched");
  assert.deepEqual(namesFromTitle("Santa Anita Work of the Day: Flightline"), ["Flightline"]);
});

test("playlist items keep the video id and a missing embed is dropped", () => {
  const videos = parsePlaylistItems({
    items: [{ snippet: { title: "Work of the Day: Flightline", publishedAt: "2026-12-01T00:00:00Z", channelId: "UCwfDNxjL1VPZ8iFyAVUQqZA", resourceId: { videoId: "abcdefghijk" } } }],
  });
  assert.equal(videos[0].videoId, "abcdefghijk");
  assert.equal(embedStillThere(200), true);
  assert.equal(embedStillThere(404), false);
  assert.equal(sourceLive("losalamitos", true, { WORKOUTS_SOURCE_LOSALAMITOS: "off" }), false);
  assert.equal(sourceLive("losalamitos", false, {}), false);
});

test("a killed source and a switched-off feature disappear", async () => {
  await database.db.query(
    "insert into workout_clips (source, external_id, title, track, breed, category, work_date, credit, source_url, page_url) values ('losalamitos', '20261010-1', 'Seperate Foosie', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-10-10', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261010-1.mov', 'https://www.losalamitos.com/WorkVideos.aspx?wdate=10%2F10%2F2026')",
  );
  const shown = await call("/api/tv/workouts?track=Los%20Alamitos");
  assert.equal(shown.status, 200, JSON.stringify(shown.data));
  assert.equal(shown.data.workouts.length, 1);
  assert.equal(shown.data.workouts[0].credit, "Video: Los Alamitos Race Course");
  assert.equal(shown.data.workouts[0].horses[0] ? shown.data.workouts[0].match : undefined, undefined);
  process.env.WORKOUTS_SOURCE_LOSALAMITOS = "off";
  const hidden = await call("/api/tv/workouts?track=Los%20Alamitos");
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.data.workouts, []);
  delete process.env.WORKOUTS_SOURCE_LOSALAMITOS;
  const rows = await call("/api/tv/rows");
  assert.equal(rows.status, 200);
  assert.deepEqual(rows.data.rows.map((row) => row.key), ["your-horses", "los-alamitos", "workouts-of-the-day", "sales", "shows"]);
  process.env.FEATURE_WORKOUT_VIDEOS = "off";
  assert.equal((await call("/api/tv/workouts")).status, 404);
  delete process.env.FEATURE_WORKOUT_VIDEOS;
});

test("the share card is public, and only the lead owner confirms a suggestion", async () => {
  const horse = "c3333333-3333-4333-8333-333333333333";
  const clip = "d4444444-4444-4444-8444-444444444444";
  const ben = "b2222222-2222-4222-8222-222222222222";
  await database.db.query("insert into owner_horses (id, owner_id, name) values ($1, $2, 'Harbor Light')", [horse, ann]);
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, track, breed, category, work_date, time_text, trainer, credit, source_url, page_url, youtube_id) values ($1, 'youtube', 'abcdefghijk', 'Work of the Day: Harbor Light', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-12-12', ':12.8', 'Jorge Farias', 'Video: Los Alamitos Race Course', 'https://www.youtube.com/watch?v=abcdefghijk', 'https://www.losalamitos.com/WorkVideos.aspx?wdate=12%2F12%2F2026', 'abcdefghijk')",
    [clip],
  );
  await database.db.query(
    "insert into workout_clip_horses (clip_id, horse_name, gate, sire, dam, owner_horse_id, match_status, confidence, second_key) values ($1, 'Harbor Light', 'inside', 'Tapit', 'Feathered', $2, 'suggested', 0.9, 'sire')",
    [clip, horse],
  );
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ben, "ben@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ben', last_name='Bishop' where id=$1", [ben, "ben@example.test"]);
  const benToken = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });

  const guest = await fetch(origin + `/api/tv/workouts/${clip}`);
  const card = await guest.json();
  assert.equal(guest.status, 200, JSON.stringify(card));
  assert.equal(card.workout.posterUrl, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.match(card.workout.description, /Harbor Light/);
  assert.match(card.workout.description, /:12\.8/);
  assert.equal(card.workout.horseId, horse);
  assert.equal(card.workout.horseName, "Harbor Light");
  assert.equal(card.workout.sourceName, "Los Alamitos Race Course");
  assert.equal(card.workout.sourceUrl, "https://www.losalamitos.com/WorkVideos.aspx?wdate=12%2F12%2F2026");
  assert.equal(card.workout.verified, false);
  assert.equal(card.workout.suggested, false);

  const mine = await fetch(origin + `/api/tv/workouts/${clip}`, { headers: { Authorization: "Bearer " + token } });
  const mineBody = await mine.json();
  assert.equal(mineBody.workout.suggested, true);
  assert.equal(mineBody.workout.ownerId, ann);

  const denied = await fetch(origin + `/api/tv/workouts/${clip}/confirm`, {
    method: "POST",
    headers: { Authorization: "Bearer " + benToken, "Content-Type": "application/json" },
    body: JSON.stringify({ horseId: horse, accept: true }),
  });
  assert.equal(denied.status, 404);
  auth.destroySession(benToken);

  const confirmed = await fetch(origin + `/api/tv/workouts/${clip}/confirm`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ horseId: horse, accept: true }),
  });
  const saved = await confirmed.json();
  assert.equal(confirmed.status, 200, JSON.stringify(saved));
  assert.equal(saved.workout.suggested, false);
  assert.equal(saved.workout.verified, false);
  const row = await database.db.query("select match_status from workout_clip_horses where clip_id=$1", [clip]);
  assert.equal(row.rows[0].match_status, "confirmed");
});
