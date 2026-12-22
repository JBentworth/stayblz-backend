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
const { parseLosAlamitosVideos, robotsAllowsWorkouts, laDailyLookbackDays, recentWorkDates } = require("../dist/lib/losAlamitos");
const { chooseMatch, matchWorkoutProfile, namesFromTitle, broadcastHorseName, SUGGESTED_LABEL } = require("../dist/lib/workoutMatch");
const { cleanHorseLabel } = require("../dist/lib/workoutIndex");
const { mp4Args, posterArgs, transcodeWorkout, runCommand, resolveFfmpeg, logFfmpeg } = require("../dist/lib/workoutTranscode");
const { ingestLosAlamitos, syncYoutubeChannels, useWorkoutIngestJob, resetWorkoutIngestJob, whenWorkoutIngestIdle, workoutStorage, shouldNotifyNewWorkout, workoutNoticePeople } = require("../dist/lib/workoutIngest");
const { notifySettled, sendNotice } = require("../dist/lib/notify");
const { byteRange } = require("../dist/lib/byteRange");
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
  assert.match(clips[0].movUrl, /20261010-1\.mov$/);
  assert.doesNotMatch(clips[0].movUrl, /Foosie/, "the file name is a date and set number, not the horse");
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
  assert.ok(mp4Args("in.bin", "out.mp4").includes("threads=2:lookahead-threads=1"));
  assert.ok(posterArgs("in.bin", "poster.jpg").includes("-threads"));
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
  assert.equal(broadcastHorseName("Work of the Day: Flightline"), "Flightline");
  assert.equal(broadcastHorseName("Los Alamitos NIGHTTIME Full Card & Replays - Sunday, November 15"), null);
  assert.equal(one.status, "suggested");
  assert.equal(SUGGESTED_LABEL, "Suggested match · Not verified");
});

test("ingest matching confirms one exact horse and only suggests a close or ambiguous name", () => {
  assert.deepEqual(cleanHorseLabel("Cheap Lil PYC (outside) :12.6 (PAINT)"), { name: "Cheap Lil PYC", breed: "paint" });
  assert.deepEqual(cleanHorseLabel("Hendry (middle) :18.6"), { name: "Hendry", breed: null });
  const horses = [
    { id: "owner-1", kind: "owner", name: "Fedra" },
    { id: "race-1", kind: "racing", name: "Golden Warfighter" },
    { id: "owner-2", kind: "owner", name: "Jess Tell" },
    { id: "race-2", kind: "racing", name: "Jess Tell" },
  ];
  const stubs = [
    { id: "stub-gold", name: "Golden Warfighter", nameKey: "goldenwarfighter", aliases: ["GW Fighter"] },
  ];
  const exact = matchWorkoutProfile("Fedra", horses, stubs);
  assert.equal(exact.status, "confirmed");
  assert.equal(exact.horse.id, "owner-1");
  assert.equal(exact.confidence, 1);
  const alias = matchWorkoutProfile("GW Fighter", horses, stubs);
  assert.equal(alias.status, "confirmed");
  assert.equal(alias.horse.id, "race-1");
  assert.equal(alias.secondKey, "alias");
  const punct = matchWorkoutProfile("golden warfighter", horses, stubs);
  assert.equal(punct.status, "confirmed");
  const near = matchWorkoutProfile("Fedre", horses, stubs);
  assert.equal(near.status, "suggested");
  assert.equal(near.horse.id, "owner-1");
  assert.ok(near.confidence < 1);
  const ambiguous = matchWorkoutProfile("Jess Tell", horses, stubs);
  assert.equal(ambiguous.status, "suggested");
  assert.equal(ambiguous.horse, null);
  assert.equal(ambiguous.secondKey, "ambiguous");
  assert.equal(matchWorkoutProfile("Nobody Special", horses, stubs).status, "unmatched");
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
  assert.deepEqual(rows.data.rows.map((row) => row.key), ["your-horses", "los-alamitos", "recent-workouts", "races", "sales", "shows"]);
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

test("a hung command is killed, and a missing ffmpeg does not download", async () => {
  const start = Date.now();
  await assert.rejects(() => runCommand("sleep", ["30"], 200), /timed out/);
  assert.ok(Date.now() - start < 5000);
  await assert.rejects(() => runCommand("stayblz-ffmpeg-missing", ["-version"], 1000), (error) => error.code === "ENOENT");

  let called = false;
  const lines = [];
  const orig = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const result = await ingestLosAlamitos({
      fetch: async () => {
        called = true;
        throw new Error("should not fetch");
      },
      sleep: async () => {},
      transcode: async () => ({ mp4: Buffer.from("a"), poster: Buffer.from("b") }),
      upload: async () => {},
      now: new Date("2026-12-13T00:00:00.000Z"),
      ffmpegOk: async () => false,
    }, ["2026-11-28"]);
    assert.equal(result.skipped, "no_ffmpeg");
    assert.equal(result.saved, 0);
    assert.equal(called, false);
    const state = await database.db.query("select last_error, last_run_at, backfill_done from workout_ingest_state where source='losalamitos'");
    assert.match(state.rows[0].last_error, /ffmpeg is not available/);
    assert.ok(state.rows[0].last_run_at);
    assert.equal(state.rows[0].backfill_done, false);
    assert.match(lines.join("\n"), /\[workout-ingest\] losalamitos: ffmpeg is not available/);
    delete process.env.YOUTUBE_API_KEY;
    const youtube = await syncYoutubeChannels({
      fetch: async () => { throw new Error("should not fetch"); },
      now: new Date("2026-12-13T00:00:00.000Z"),
    });
    assert.equal(youtube.skipped, "no_key");
    const yt = await database.db.query("select last_error from workout_ingest_state where source='youtube'");
    assert.match(yt.rows[0].last_error, /YOUTUBE_API_KEY is not set/);
    assert.doesNotMatch(yt.rows[0].last_error, /AIza|key=/);
  } finally {
    console.error = orig;
    await database.db.query("delete from workout_ingest_state");
  }
});

test("one timed-out download is recorded and the next clip is stored", async () => {
  await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
  await database.db.query("delete from workout_clips where source='losalamitos'");
  const lines = [];
  const orig = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  const deps = {
    fetch: async (url, init) => {
      const address = String(url);
      if (address.includes("robots.txt")) return new Response("", { status: 404 });
      if (address.includes("WorkVideos")) return new Response(html, { status: 200 });
      if (address.endsWith("20261010-1.mov")) {
        return new Promise((resolve, reject) => {
          const abort = () => reject(init.signal.reason instanceof Error ? init.signal.reason : Object.assign(new Error("aborted"), { name: "TimeoutError" }));
          if (init.signal?.aborted) abort();
          else init.signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (address.includes(".mov")) return new Response("rawvideo");
      throw new Error("unexpected " + address);
    },
    sleep: async () => {},
    transcode: async () => ({ mp4: Buffer.from("mp4"), poster: Buffer.from("jpg") }),
    upload: async () => {},
    now: new Date("2026-12-13T00:00:00.000Z"),
    ffmpegOk: async () => true,
    fileTimeoutMs: 30,
    pageTimeoutMs: 1000,
  };
  try {
    const result = await ingestLosAlamitos(deps, ["2026-10-10"]);
    assert.equal(result.saved, 4, JSON.stringify(result));
    const state = await database.db.query("select last_error, last_run_at, backfill_done from workout_ingest_state where source='losalamitos'");
    assert.match(state.rows[0].last_error, /20261010-1\.mov/);
    assert.match(state.rows[0].last_error, /download timed out/);
    assert.equal(state.rows[0].backfill_done, false);
    assert.ok(state.rows[0].last_run_at);
    assert.match(lines.join("\n"), /https:\/\/larc\.biz\/workouts\/20261010-1\.mov/);
    const stored = await database.db.query("select external_id from workout_clips where source='losalamitos' order by external_id");
    assert.deepEqual(stored.rows.map((row) => row.external_id), ["20261010-2", "20261010-3", "20261010-4", "20261010-5"]);
    const named = await database.db.query("select horse_name from workout_clips where external_id='20261010-2'");
    assert.equal(named.rows[0].horse_name, "Moon Burn & Solve It");
    const linked = await database.db.query(
      "select horse_name, match_status from workout_clip_horses where clip_id = (select id from workout_clips where external_id='20261010-2') order by horse_name",
    );
    assert.deepEqual(linked.rows.map((row) => row.horse_name), ["Moon Burn", "Solve It"]);
    assert.equal(linked.rows.every((row) => row.match_status === "unmatched"), true);
  } finally {
    console.error = orig;
    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await database.db.query("delete from workout_ingest_state where source='losalamitos'");
  }
});

test("staff can start one ingest, and a second start waits", async () => {
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  useWorkoutIngestJob(() => gate);
  const admin = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "admin", email: "ann@example.test" });
  const post = (bearer) => fetch(origin + "/api/admin/workouts/ingest", {
    method: "POST",
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
    body: "{}",
  });
  try {
    assert.equal((await fetch(origin + "/api/admin/workouts/ingest", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await post(token)).status, 403);
    const started = await post(admin);
    assert.equal(started.status, 202, await started.text());
    const again = await post(admin);
    const againBody = await again.json();
    assert.equal(again.status, 409, JSON.stringify(againBody));
    assert.match(againBody.error, /already running/);
    release();
    await whenWorkoutIngestIdle();
    const other = "e5555555-5555-4555-8555-555555555555";
    const otherAdmin = auth.createSession({ id: other, username: "other@example.test", displayName: "Other Admin", role: "admin", email: "other@example.test" });
    useWorkoutIngestJob(async () => {});
    for (let i = 0; i < 8; i += 1) {
      const res = await post(otherAdmin);
      assert.equal(res.status, 202, await res.clone().text());
      await whenWorkoutIngestIdle();
    }
    const limited = await post(otherAdmin);
    assert.equal(limited.status, 429);
    auth.destroySession(otherAdmin);
  } finally {
    release();
    await whenWorkoutIngestIdle();
    resetWorkoutIngestJob();
    auth.destroySession(admin);
  }
});

test("recent workouts cover the last 14 days and races get their own row", async () => {
  const recentId = "11111111-1111-4111-8111-111111111111";
  const edgeId = "22222222-2222-4222-8222-222222222222";
  const oldId = "33333333-3333-4333-8333-333333333333";
  const raceId = "44444444-4444-4444-8444-444444444444";
  const day = (delta) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + delta);
    return date.toISOString().slice(0, 10);
  };
  const insert = (id, externalId, title, category, workDate) =>
    database.db.query(
      "insert into workout_clips (id, source, external_id, title, track, breed, category, work_date, credit, source_url, page_url, youtube_id) values ($1, 'youtube', $2, $3, 'Santa Anita', '', $4, $5, 'Video: Santa Anita', $6, 'https://www.youtube.com/channel/UCwfDNxjL1VPZ8iFyAVUQqZA', $2)",
      [id, externalId, title, category, workDate, `https://www.youtube.com/watch?v=${externalId}`],
    );
  try {
    await insert(recentId, "recentclip1", "Recent work", "workouts", day(0));
    await insert(edgeId, "edgeclip111", "Edge work", "workouts", day(-14));
    await insert(oldId, "oldclip1111", "Old work", "workouts", day(-40));
    await insert(raceId, "raceclip111", "A race", "races", day(-1));
    const rows = await call("/api/tv/rows");
    assert.equal(rows.status, 200, JSON.stringify(rows.data));
    const byKey = Object.fromEntries(rows.data.rows.map((row) => [row.key, row]));
    assert.equal(byKey["recent-workouts"].title, "Recent workouts");
    assert.equal(byKey.races.title, "Races");
    const recentIds = byKey["recent-workouts"].workouts.map((clip) => clip.id);
    assert.equal(recentIds.includes(recentId), true);
    assert.equal(recentIds.includes(edgeId), true);
    assert.ok(recentIds.indexOf(recentId) < recentIds.indexOf(edgeId));
    assert.equal(recentIds.includes(oldId), false);
    assert.equal(recentIds.includes(raceId), false);
    assert.equal(byKey.races.workouts.some((clip) => clip.id === raceId), true);
    assert.equal(byKey.races.workouts.some((clip) => clip.id === recentId), false);
    await database.db.query("delete from workout_clips where category = 'workouts' and work_date >= $1::date", [day(-14)]);
    const fallback = await call("/api/tv/rows");
    const shelf = fallback.data.rows.find((row) => row.key === "recent-workouts");
    assert.equal(shelf.workouts.some((clip) => clip.id === oldId), true);
    assert.equal(shelf.workouts.some((clip) => clip.id === recentId), false);
  } finally {
    await database.db.query("delete from workout_clips where id = any($1::uuid[])", [[recentId, edgeId, oldId, raceId]]);
  }
});

test("daily lookback defaults to 45 days and a missing file does not keep the backfill open", async () => {
  assert.equal(laDailyLookbackDays(undefined), 45);
  assert.equal(laDailyLookbackDays(""), 45);
  assert.equal(laDailyLookbackDays("nope"), 45);
  assert.equal(laDailyLookbackDays("7"), 7);
  assert.equal(laDailyLookbackDays("120"), 90);
  assert.equal(recentWorkDates(45, new Date("2026-12-20T00:00:00.000Z")).length, 45);

  const dirty = `<tr bgcolor="#E17546"></tr><tr><td><a href="https://larc.biz/workouts/20261107-3.mov">play</a></td><td> 3 </td><td style="font-family: Arial; font-size: .85em"> Hendry (middle) :18.6 </td><td style="font-family: Arial; font-size: .85em">  </td><td style="font-family: Arial; font-size: .85em">  </td></tr>`;
  const parsed = parseLosAlamitosVideos(dirty, "https://www.losalamitos.com/WorkVideos.aspx?wdate=11%2F7%2F2026");
  assert.equal(parsed[0].horses[0].name, "Hendry");
  assert.equal(parsed[0].horses[0].time, ":18.6");

  await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
  await database.db.query("delete from workout_clips where source='losalamitos'");
  await database.db.query("delete from workout_ingest_state where source='losalamitos'");
  const quiet = [];
  const errors = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => quiet.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  const deps = {
    fetch: async (url) => {
      const address = String(url);
      if (address.includes("robots.txt")) return new Response("", { status: 404 });
      if (address.includes("WorkVideos")) return new Response(html, { status: 200 });
      if (address.endsWith("20261010-1.mov")) return new Response("missing", { status: 404 });
      if (address.includes(".mov")) return new Response("rawvideo");
      throw new Error("unexpected " + address);
    },
    sleep: async () => {},
    transcode: async () => ({ mp4: Buffer.from("mp4"), poster: Buffer.from("jpg") }),
    upload: async () => {},
    now: new Date("2026-12-13T00:00:00.000Z"),
    ffmpegOk: async () => true,
  };
  try {
    const result = await ingestLosAlamitos(deps, ["2026-10-10"]);
    assert.equal(result.saved, 4, JSON.stringify(result));
    const state = await database.db.query("select last_error, backfill_done from workout_ingest_state where source='losalamitos'");
    assert.equal(state.rows[0].last_error, null);
    assert.equal(state.rows[0].backfill_done, true);
    assert.match(quiet.join("\n"), /20261010-1\.mov: 404, skipped/);
    assert.equal(errors.join("\n").includes("20261010-1.mov"), false);
    const stored = await database.db.query("select external_id, horse_name from workout_clips where source='losalamitos' order by external_id");
    assert.deepEqual(stored.rows.map((row) => row.external_id), ["20261010-2", "20261010-3", "20261010-4", "20261010-5"]);
    assert.equal(stored.rows[0].horse_name, "Moon Burn & Solve It");

    await database.db.query("update workout_ingest_state set backfill_done=true where source='losalamitos'");
    const seen = [];
    const lookback = await ingestLosAlamitos({
      ...deps,
      fetch: async (url) => {
        const address = String(url);
        if (address.includes("robots.txt")) return new Response("", { status: 404 });
        if (address.includes("WorkVideos")) {
          seen.push(address);
          return new Response("<html></html>", { status: 200 });
        }
        throw new Error("unexpected " + address);
      },
    });
    assert.equal(lookback.saved, 0);
    assert.equal(seen.length, 45);
  } finally {
    console.log = origLog;
    console.error = origErr;
    delete process.env.WORKOUTS_LOSALAMITOS_LOOKBACK_DAYS;
    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await database.db.query("delete from workout_ingest_state where source='losalamitos'");
  }
});

test("ingest confirms one Stayblz horse and never overwrites a confirmed link", async () => {
  const ownerHorse = "abababab-abab-4aba-8aba-abababababab";
  const clip = "bcbcbcbc-bcbc-4bcb-8bcb-bcbcbcbcbcbc";
  const other = "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd";
  await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
  await database.db.query("delete from workout_clips where source='losalamitos'");
  await database.db.query("insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Seperate Foosie', 'Quarter Horse')", [ownerHorse, ann]);
  const deps = {
    fetch: async (url) => {
      const address = String(url);
      if (address.includes("robots.txt")) return new Response("", { status: 404 });
      if (address.includes("WorkVideos")) return new Response(html, { status: 200 });
      if (address.includes(".mov")) return new Response("rawvideo");
      throw new Error("unexpected " + address);
    },
    sleep: async () => {},
    transcode: async () => ({ mp4: Buffer.from("mp4"), poster: Buffer.from("jpg") }),
    upload: async () => {},
    now: new Date("2026-12-13T00:00:00.000Z"),
    ffmpegOk: async () => true,
  };
  try {
    const result = await ingestLosAlamitos(deps, ["2026-10-10"]);
    assert.equal(result.saved, 5, JSON.stringify(result));
    const linked = await database.db.query(
      "select horse_name, owner_horse_id, match_status, confidence from workout_clip_horses where horse_name='Seperate Foosie'",
    );
    assert.equal(linked.rows[0].owner_horse_id, ownerHorse);
    assert.equal(linked.rows[0].match_status, "confirmed");
    assert.equal(Number(linked.rows[0].confidence), 1);
    const stub = await database.db.query("select redirect_horse_id from workout_index_horses where name_key='seperatefoosie'");
    assert.equal(stub.rows[0].redirect_horse_id, ownerHorse);

    await database.db.query(
      "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', 'fedre-1', 'Fedre', 'Fedre', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-11-21', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261121-1.mov')",
      [clip],
    );
    await database.db.query(
      "insert into workout_clip_horses (clip_id, horse_name, owner_horse_id, match_status, confidence, second_key) values ($1, 'Fedre', $2, 'confirmed', 1, 'owner')",
      [clip, ownerHorse],
    );
    await database.db.query("insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Fedra', 'Quarter Horse')", [other, ann]);
    await ingestLosAlamitos(deps, ["2026-10-10"]);
    const kept = await database.db.query("select owner_horse_id, match_status from workout_clip_horses where clip_id=$1", [clip]);
    assert.equal(kept.rows[0].owner_horse_id, ownerHorse);
    assert.equal(kept.rows[0].match_status, "confirmed");
  } finally {
    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await database.db.query("delete from workout_ingest_state where source='losalamitos'");
    await database.db.query("delete from workout_index_horses where name_key in ('seperatefoosie','fedre','fedra')");
    await database.db.query("delete from owner_horses where id = any($1::uuid[])", [[ownerHorse, other]]);
  }
});

test("new confirmed workouts notify owners and followers, skip mutes and backfill, and send once", async () => {
  const ben = "b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2";
  const cat = "c3c3c3c3-c3c3-43c3-83c3-c3c3c3c3c3c3";
  const muted = "d4d4d4d4-d4d4-44d4-84d4-d4d4d4d4d4d4";
  const ownerHorse = "aeaeaeae-aeae-4aea-8aea-aeaeaeaeaeae";
  const virtualId = "afafafaf-afaf-4afa-8afa-afafafafafaf";
  await database.db.query("insert into auth.users(id, email) values ($1, 'ben-workout@example.test'), ($2, 'cat-workout@example.test'), ($3, 'mute-workout@example.test')", [ben, cat, muted]);
  await database.db.query("update accounts set email='ben-workout@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await database.db.query("update accounts set email='cat-workout@example.test', first_name='Cat', last_name='Carter' where id=$1", [cat]);
  await database.db.query("update accounts set email='mute-workout@example.test', first_name='Mute', last_name='Horse' where id=$1", [muted]);
  await database.db.query("insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Seperate Foosie', 'Quarter Horse')", [ownerHorse, ann]);
  await database.db.query(
    "insert into virtual_horses (id, user_id, source, community_horse_id, name) values ($1, $2, 'community', $3, 'Seperate Foosie')",
    [virtualId, cat, ownerHorse],
  );
  await database.db.query(
    "insert into virtual_horses (user_id, source, community_horse_id, name) values ($1, 'community', $2, 'Seperate Foosie')",
    [muted, ownerHorse],
  );
  const mutedVirtual = (await database.db.query("select id from virtual_horses where user_id=$1", [muted])).rows[0].id;
  await database.db.query("insert into virtual_horse_mutes (horse_id, user_id) values ($1, $2)", [mutedVirtual, muted]);
  await database.db.query("insert into owner_horse_members (horse_id, account_id, status, accepted_at) values ($1, $2, 'accepted', now())", [ownerHorse, ben]);
  await database.db.query("insert into notification_settings (user_id, enabled, categories) values ($1, true, '{\"racing\":\"off\"}'::jsonb)", [ben]);

  assert.equal(shouldNotifyNewWorkout({ isBackfill: true, matchStatus: "confirmed", workDate: "2026-10-10", now: new Date("2026-10-12T00:00:00.000Z") }), false);
  assert.equal(shouldNotifyNewWorkout({ isBackfill: false, matchStatus: "suggested", workDate: "2026-10-10", now: new Date("2026-10-12T00:00:00.000Z") }), false);
  assert.equal(shouldNotifyNewWorkout({ isBackfill: false, matchStatus: "confirmed", workDate: "2026-10-10", now: new Date("2026-10-12T00:00:00.000Z") }), true);

  const people = await workoutNoticePeople({ horse: { id: ownerHorse, kind: "owner", name: "Seperate Foosie" }, horseName: "Seperate Foosie", stubId: null });
  assert.equal(people.includes(ann), true);
  assert.equal(people.includes(ben), true);
  assert.equal(people.includes(cat), true);
  assert.equal(people.includes(muted), false);

  const deps = {
    fetch: async (url) => {
      const address = String(url);
      if (address.includes("robots.txt")) return new Response("", { status: 404 });
      if (address.includes("WorkVideos")) return new Response(html, { status: 200 });
      if (address.includes(".mov")) return new Response("rawvideo");
      throw new Error("unexpected " + address);
    },
    sleep: async () => {},
    transcode: async () => ({ mp4: Buffer.from("mp4"), poster: Buffer.from("jpg") }),
    upload: async () => {},
    now: new Date("2026-10-12T00:00:00.000Z"),
    ffmpegOk: async () => true,
  };
  const alertsFor = async (id) => (await database.db.query("select chat_title, body, link, ref from chat_alerts where user_id=$1 and kind='workout' order by created_at", [id])).rows;
  try {
    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await ingestLosAlamitos(deps, ["2026-10-10"], { isBackfill: true });
    await notifySettled();
    assert.equal((await alertsFor(ann)).length, 0);
    assert.equal((await alertsFor(cat)).length, 0);

    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await ingestLosAlamitos(deps, ["2026-10-10"], { isBackfill: false });
    await notifySettled();
    const ownerAlerts = await alertsFor(ann);
    const followerAlerts = await alertsFor(cat);
    assert.equal(ownerAlerts.length, 1);
    assert.equal(followerAlerts.length, 1);
    assert.equal(ownerAlerts[0].chat_title, "New workout video for Seperate Foosie at Los Alamitos");
    assert.match(ownerAlerts[0].link, /^\/community\/horses\//);
    assert.equal((await alertsFor(muted)).length, 0);
    assert.equal((await alertsFor(ben)).length, 0);

    const clipId = ownerAlerts[0].ref.replace("workout:", "");
    await sendNotice({
      kind: "workout",
      to: [ann],
      title: "New workout video for Seperate Foosie at Los Alamitos",
      body: "New workout video for Seperate Foosie at Los Alamitos.",
      link: `/tv/workouts/${clipId}`,
      ref: `workout:${clipId}`,
    });
    assert.equal((await alertsFor(ann)).length, 1);

    await ingestLosAlamitos(deps, ["2026-10-10"], { isBackfill: false });
    await notifySettled();
    assert.equal((await alertsFor(ann)).length, 1);
  } finally {
    await database.db.query("delete from chat_alerts where user_id = any($1::uuid[])", [[ann, ben, cat, muted]]);
    await database.db.query("delete from workout_clip_horses where clip_id in (select id from workout_clips where source='losalamitos')");
    await database.db.query("delete from workout_clips where source='losalamitos'");
    await database.db.query("delete from workout_ingest_state where source='losalamitos'");
    await database.db.query("delete from workout_index_horses where name_key='seperatefoosie'");
    await database.db.query("delete from virtual_horse_mutes where user_id=$1", [muted]);
    await database.db.query("delete from virtual_horses where community_horse_id=$1", [ownerHorse]);
    await database.db.query("delete from owner_horse_members where horse_id=$1", [ownerHorse]);
    await database.db.query("delete from owner_horses where id=$1", [ownerHorse]);
    await database.db.query("delete from notification_settings where user_id=$1", [ben]);
  }
});

test("a video row with a blank Horse cell has no horse name", () => {
  const html = `<tr><td><a href="https://larc.biz/workouts/20261010-9.mov">play</a></td><td> 9 </td><td style="font-family: Arial; font-size: .85em">  </td><td style="font-family: Arial; font-size: .85em">  </td><td style="font-family: Arial; font-size: .85em">  </td></tr>`;
  assert.deepEqual(parseLosAlamitosVideos(html, "https://www.losalamitos.com/WorkVideos.aspx?wdate=10%2F10%2F2026"), []);
});

test("members can list the horses that have clips", async () => {
  const ownerHorse = "55555555-5555-4555-8555-555555555555";
  const newer = "66666666-6666-4666-8666-666666666666";
  const older = "77777777-7777-4777-8777-777777777777";
  const other = "88888888-8888-4888-8888-888888888888";
  await database.db.query("insert into owner_horses (id, owner_id, name, sire) values ($1, $2, 'Seperate Foosie', 'Golden Boi')", [ownerHorse, ann]);
  const insert = (id, externalId, title, date, youtube) =>
    database.db.query(
      "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url, page_url, youtube_id) values ($1,'youtube',$2,$3,$3,'Santa Anita','','workouts',$4,'Video: Santa Anita',$5,'https://www.youtube.com/channel/UCwfDNxjL1VPZ8iFyAVUQqZA',$6)",
      [id, externalId, title, date, `https://www.youtube.com/watch?v=${youtube}`, youtube],
    );
  try {
    await insert(newer, "foosienew1", "Seperate Foosie", "2026-12-08", "foosienew11");
    await insert(older, "foosieold11", "Seperate Foosie", "2026-11-01", "foosieold11");
    await insert(other, "nobodyclip1", "Nobody Special", "2026-12-09", "nobodyclip1");
    await database.db.query(
      "insert into workout_clip_horses (clip_id, horse_name, owner_horse_id, match_status, confidence, second_key) values ($1, 'Seperate Foosie', $2, 'suggested', 0.95, 'sire'), ($3, 'Seperate Foosie', $2, 'suggested', 0.95, 'sire'), ($4, 'Nobody Special', null, 'unmatched', 0, '')",
      [newer, ownerHorse, older, other],
    );
    const list = await call("/api/tv/horses");
    assert.equal(list.status, 200, JSON.stringify(list.data));
    const foosie = list.data.horses.find((horse) => horse.name === "Seperate Foosie");
    const nobody = list.data.horses.find((horse) => horse.name === "Nobody Special");
    assert.equal(foosie.horseId, ownerHorse);
    assert.equal(foosie.horseSlug, "seperate-foosie");
    assert.equal(foosie.matchLabel, "Suggested match · Not verified");
    assert.equal(foosie.clipCount, 2);
    assert.equal(foosie.latestClipDate, "2026-12-08");
    assert.equal(foosie.posterUrl, "https://i.ytimg.com/vi/foosienew11/hqdefault.jpg");
    assert.equal(nobody.horseId, null);
    assert.equal(nobody.horseSlug, null);
    assert.ok(list.data.horses.findIndex((horse) => horse.name === "Nobody Special") < list.data.horses.findIndex((horse) => horse.name === "Seperate Foosie"));
    const search = await call("/api/tv/horses?q=foos");
    assert.deepEqual(search.data.horses.map((horse) => horse.name), ["Seperate Foosie"]);
    assert.equal((await fetch(origin + "/api/tv/horses")).status, 401);
    process.env.FEATURE_WORKOUT_VIDEOS = "off";
    assert.equal((await call("/api/tv/horses")).status, 404);
    delete process.env.FEATURE_WORKOUT_VIDEOS;
    const rows = await call("/api/tv/rows");
    const shown = rows.data.rows.flatMap((row) => row.workouts).find((clip) => clip.id === newer);
    assert.equal(shown.horse_name, "Seperate Foosie");
    assert.equal(shown.horseId, ownerHorse);
    assert.equal(shown.horseSlug, "seperate-foosie");
    assert.equal(shown.matchLabel, "Suggested match · Not verified");
  } finally {
    delete process.env.FEATURE_WORKOUT_VIDEOS;
    await database.db.query("delete from workout_clips where id = any($1::uuid[])", [[newer, older, other]]);
    await database.db.query("delete from owner_horses where id=$1", [ownerHorse]);
  }
});

test("ffmpeg is FFMPEG_PATH, then PATH, then the bundled binary", () => {
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayblz-ff-"));
  const custom = path.join(dir, "custom-ffmpeg");
  const packed = path.join(dir, "packed-ffmpeg");
  fs.writeFileSync(custom, "");
  fs.chmodSync(custom, 0o755);
  fs.writeFileSync(packed, "");
  fs.chmodSync(packed, 0o644);
  try {
    const chosen = resolveFfmpeg({ env: { FFMPEG_PATH: custom }, which: () => "/usr/bin/ffmpeg", staticPath: packed });
    assert.equal(chosen.source, "FFMPEG_PATH");
    assert.equal(chosen.path, custom);
    const blank = resolveFfmpeg({ env: { FFMPEG_PATH: "  " }, which: () => "/usr/bin/ffmpeg", staticPath: packed });
    assert.equal(blank.source, "PATH");
    assert.equal(blank.path, "/usr/bin/ffmpeg");
    const missing = resolveFfmpeg({ env: { FFMPEG_PATH: path.join(dir, "missing") }, which: () => "/usr/bin/ffmpeg", staticPath: packed });
    assert.equal(missing.source, "PATH");
    const bundled = resolveFfmpeg({ env: {}, which: () => null, staticPath: packed });
    assert.equal(bundled.source, "ffmpeg-static");
    assert.equal(bundled.path, packed);
    // Windows has no Unix execute bits in stat().mode, so these two checks only run elsewhere.
    if (process.platform !== "win32") assert.ok(fs.statSync(packed).mode & 0o111);
    const real = resolveFfmpeg({ env: { PATH: "" }, which: () => null });
    assert.equal(real.source, "ffmpeg-static");
    assert.match(real.path, /ffmpeg-static/);
    if (process.platform !== "win32") assert.ok(fs.statSync(real.path).mode & 0o111);
    const lines = [];
    const orig = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
      logFfmpeg({ env: { FFMPEG_PATH: custom }, which: () => null, staticPath: packed });
    } finally {
      console.log = orig;
    }
    assert.equal(lines[0], `ffmpeg: FFMPEG_PATH (${custom})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a stored workout answers byte ranges so the scrubber can seek", async () => {
  assert.deepEqual(byteRange(undefined, 10), "full");
  assert.deepEqual(byteRange("bytes=0-3", 10), { start: 0, end: 3 });
  assert.deepEqual(byteRange("bytes=8-", 10), { start: 8, end: 9 });
  assert.deepEqual(byteRange("bytes=-4", 10), { start: 6, end: 9 });
  assert.equal(byteRange("bytes=20-30", 10), "unsatisfiable");
  assert.equal(byteRange("bytes=0-1,2-3", 10), "full");

  const clip = "e5555555-5555-4555-8555-555555555555";
  const body = Buffer.from("0123456789");
  const original = workoutStorage.download;
  workoutStorage.download = async () => body;
  try {
    await database.db.query(
      "insert into workout_clips (id, source, external_id, title, track, breed, category, credit, storage_path) values ($1, 'losalamitos', 'range-1', 'Range', 'Los Alamitos', 'Quarter Horse', 'workouts', 'Video: Los Alamitos Race Course', 'losalamitos/range-1.mp4')",
      [clip],
    );
    const full = await fetch(origin + "/api/tv/workouts/" + clip + "/media", { headers: { Authorization: "Bearer " + token } });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(full.headers.get("content-length"), "10");
    assert.equal(Buffer.from(await full.arrayBuffer()).toString(), "0123456789");

    const partial = await fetch(origin + "/api/tv/workouts/" + clip + "/media", {
      headers: { Authorization: "Bearer " + token, Range: "bytes=0-3" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-type"), "video/mp4");
    assert.equal(partial.headers.get("content-range"), "bytes 0-3/10");
    assert.equal(partial.headers.get("content-length"), "4");
    assert.equal(Buffer.from(await partial.arrayBuffer()).toString(), "0123");

    const tail = await fetch(origin + "/api/tv/workouts/" + clip + "/media", {
      headers: { Authorization: "Bearer " + token, Range: "bytes=8-" },
    });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get("content-range"), "bytes 8-9/10");
    assert.equal(Buffer.from(await tail.arrayBuffer()).toString(), "89");

    const miss = await fetch(origin + "/api/tv/workouts/" + clip + "/media", {
      headers: { Authorization: "Bearer " + token, Range: "bytes=50-60" },
    });
    assert.equal(miss.status, 416);
    assert.equal(miss.headers.get("content-range"), "bytes */10");
    assert.equal(miss.headers.get("content-type"), "video/mp4");
  } finally {
    workoutStorage.download = original;
  }
});
