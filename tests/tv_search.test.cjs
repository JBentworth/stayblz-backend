const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.TV_YOUTUBE_DEFAULTS = "off";
delete process.env.FEATURE_TV_SEARCH;
delete process.env.YOUTUBE_API_KEY;
delete process.env.TV_ON_AIR;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { searchKey } = require("../dist/lib/tvSearchRank");
const { clearLiveCache } = require("../dist/lib/youtubeLive");
const { clearYouTubeCache } = require("../dist/lib/youtubeFeed");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  await database.db.query(
    "insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Golden Warfighter', 'Quarter Horse')",
    ["11111111-1111-4111-8111-111111111111", ann],
  );
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', '20261201-1', 'Golden Warfighter', 'Golden Warfighter', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-12-01', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261201-1.mov')",
    ["c1111111-1111-4111-8111-111111111111"],
  );
  await database.db.query(
    "insert into workout_clip_horses (clip_id, horse_name, owner_horse_id, match_status) values ($1, 'Golden Warfighter', $2, 'confirmed')",
    ["c1111111-1111-4111-8111-111111111111", "11111111-1111-4111-8111-111111111111"],
  );
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', '20261107-2', 'Leaving London & Hendry (middle) & Golden War Fighter', 'Leaving London & Hendry (middle) & Golden War Fighter', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-11-07', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261107-2.mov')",
    ["c4444444-4444-4444-8444-444444444444"],
  );
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', '20261201-r', 'Los Alamitos night card', '', 'Los Alamitos', 'Quarter Horse', 'races', '2026-12-01', 'Video: Los Alamitos Race Course', 'https://larc.biz/replays/20261201.mov')",
    ["c2222222-2222-4222-8222-222222222222"],
  );
});
after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, session = token) {
  const response = await fetch(origin + path, { headers: session ? { Authorization: "Bearer " + session } : {} });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function filled(data) {
  for (const [key, value] of Object.entries(data)) {
    assert.ok(Array.isArray(value) && value.length > 0, key);
  }
}

test("a spaced query finds the horse and does not invent empty groups", async () => {
  assert.equal(searchKey("Golden War Fighter"), searchKey("golden warfighter"));
  const found = await call("/api/tv/search?q=" + encodeURIComponent("golden war fighter"));
  assert.equal(found.status, 200, JSON.stringify(found.data));
  filled(found.data);
  assert.equal(found.data.horses.length, 1);
  assert.equal(found.data.horses[0].name, "Golden Warfighter");
  assert.equal(found.data.horses[0].breed, "Quarter Horse");
  assert.equal(found.data.horses[0].claimed, true);
  assert.equal(found.data.horses[0].clipCount, 2);
  assert.equal(found.data.horses[0].showCount, false);
  assert.equal(found.data.workouts[0].workDate, "2026-12-01");
  assert.equal(found.data.workouts[0].horseName, "Golden Warfighter");
  assert.deepEqual(found.data.workouts[1].horseNames, ["Leaving London", "Hendry", "Golden War Fighter"]);
  assert.equal(found.data.workouts[1].horseName, "Golden Warfighter");
  const packed = await call("/api/tv/search?q=goldenwarfighter");
  assert.equal(packed.data.horses.length, 1);
  assert.equal(packed.data.horses[0].name, "Golden Warfighter");
  assert.equal(packed.data.horses[0].clipCount, 2);
  assert.equal(packed.data.workouts.length, 2);
  assert.equal(Object.hasOwn(found.data, "live"), false);
  assert.equal(Object.hasOwn(found.data, "sales"), false);
  const track = await call("/api/tv/search?q=" + encodeURIComponent("los alamitos"));
  assert.equal(track.status, 200, JSON.stringify(track.data));
  filled(track.data);
  assert.ok(track.data.workouts.some((row) => row.track === "Los Alamitos"));
  assert.ok(track.data.replays.some((row) => row.title === "Los Alamitos night card"));
  assert.equal((await call("/api/tv/search?q=g")).status, 400);
  assert.equal((await call("/api/tv/search?q=golden", "")).status, 401);
});

test("suggest lists trending horses and tracks, and recent is not stored", async () => {
  const open = await call("/api/tv/search/suggest");
  assert.equal(open.status, 200, JSON.stringify(open.data));
  filled(open.data);
  const trend = open.data.trending.find((row) => row.name === "Golden Warfighter");
  assert.ok(trend);
  assert.equal(trend.breed, "Quarter Horse");
  assert.equal(trend.clipCount >= 1, true);
  assert.equal(trend.showCount, trend.clipCount >= 3);
  const trackRow = open.data.tracks.find((row) => row.track === "Los Alamitos");
  assert.ok(trackRow);
  assert.equal(trackRow.showCount, trackRow.clipCount >= 3);
  assert.equal(Object.hasOwn(open.data, "recent"), false);
  const again = await call("/api/tv/search/suggest?recent=" + encodeURIComponent("Golden War Fighter,Not A Horse"));
  assert.equal(again.status, 200, JSON.stringify(again.data));
  filled(again.data);
  assert.equal(again.data.recent.length, 1);
  assert.equal(again.data.recent[0].name, "Golden War Fighter");
  assert.equal(again.data.recent[0].claimed, true);
  const stored = await database.db.query("select count(*)::int as n from information_schema.tables where table_name = 'tv_searches'");
  assert.equal(stored.rows[0].n, 0);
});

test("live leads the groups and the stream address stays off the result", async () => {
  process.env.TV_ON_AIR = "true";
  process.env.TV_STREAM_URL = "https://example.com/live.m3u8";
  process.env.TV_TITLE = "Los Alamitos night";
  try {
    const found = await call("/api/tv/search?q=" + encodeURIComponent("los alamitos"));
    assert.equal(found.status, 200, JSON.stringify(found.data));
    assert.equal(Object.keys(found.data)[0], "live");
    assert.equal(JSON.stringify(found.data).includes("example.com"), false);
  } finally {
    delete process.env.TV_ON_AIR;
    delete process.env.TV_STREAM_URL;
    delete process.env.TV_TITLE;
  }
});

test("a mocked YouTube stream keeps live and upcoming ahead of the clips", async () => {
  const channel = "UCzU39Vjjyv2_SXipboFPAsQ";
  const key = "test-key-aaaaaaaaaaaaaaaaaaaa";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const u = String(url);
    if (u.startsWith("https://www.youtube.com/feeds/videos.xml")) {
      const xml = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><yt:channelId>${channel.slice(2)}</yt:channelId><author><name>Los Alamitos</name></author>
        <entry><yt:videoId>LIVEvideo01</yt:videoId><title>Los Alamitos NIGHTTIME Full Card Stream</title><published>2026-12-13T02:00:00+00:00</published></entry>
        <entry><yt:videoId>NEXTvideo01</yt:videoId><title>Los Alamitos Saturday card</title><published>2026-12-12T02:00:00+00:00</published></entry>
      </feed>`;
      return Promise.resolve(new Response(xml, { status: 200 }));
    }
    if (u.startsWith("https://www.googleapis.com/youtube/v3/videos")) {
      return Promise.resolve(Response.json({
        items: [
          { id: "LIVEvideo01", snippet: { channelId: channel, title: "Los Alamitos NIGHTTIME Full Card Stream", liveBroadcastContent: "live" }, contentDetails: { duration: "P0D" }, status: { embeddable: true }, liveStreamingDetails: { actualStartTime: "2026-12-13T02:00:00Z", concurrentViewers: "40" } },
          { id: "NEXTvideo01", snippet: { channelId: channel, title: "Los Alamitos Saturday card", liveBroadcastContent: "upcoming" }, contentDetails: { duration: "P0D" }, status: { embeddable: true }, liveStreamingDetails: { scheduledStartTime: "2099-12-20T02:00:00Z" } },
        ],
      }));
    }
    return realFetch(url, init);
  };
  process.env.TV_YOUTUBE_CHANNELS = channel;
  process.env.YOUTUBE_API_KEY = key;
  clearYouTubeCache();
  clearLiveCache();
  try {
    const found = await call("/api/tv/search?q=" + encodeURIComponent("los alamitos"));
    assert.equal(found.status, 200, JSON.stringify(found.data));
    assert.deepEqual(Object.keys(found.data).slice(0, 2), ["live", "upcoming"]);
    assert.equal(found.data.live[0].videoId, "LIVEvideo01");
    assert.equal(found.data.upcoming[0].videoId, "NEXTvideo01");
    assert.equal(found.data.workouts[0].workDate >= found.data.workouts[1].workDate, true);
    assert.equal(JSON.stringify(found.data).includes(key), false);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.TV_YOUTUBE_CHANNELS;
    delete process.env.YOUTUBE_API_KEY;
    clearYouTubeCache();
    clearLiveCache();
  }
});

test("a workout stub is included when that table exists, and an auction sale when that table exists", async () => {
  const before = await call("/api/tv/search?q=" + encodeURIComponent("cheap lil"));
  assert.equal(before.status, 200, JSON.stringify(before.data));
  assert.equal(Object.hasOwn(before.data, "horses"), false);
  const present = await database.db.query("select to_regclass('public.workout_index_horses') as name");
  if (!present.rows[0].name) {
    await database.db.query(
      "create table workout_index_horses (id uuid primary key default gen_random_uuid(), name text not null, breed text not null, status text not null)",
    );
    await database.db.query("insert into workout_index_horses (name, breed, status) values ('Cheap Lil PYC', 'paint', 'unclaimed')");
  } else {
    await database.db.query(
      "insert into workout_index_horses (name, name_key, breed, status) values ('Cheap Lil PYC', 'cheaplilpyc', 'paint', 'unclaimed')",
    );
  }
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', '20261202-1', 'Cheap Lil PYC', 'Cheap Lil PYC', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-12-02', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261202-1.mov')",
    ["c3333333-3333-4333-8333-333333333333"],
  );
  await database.db.query(
    "insert into workout_clip_horses (clip_id, horse_name, match_status) values ($1, 'Cheap Lil PYC', 'unmatched')",
    ["c3333333-3333-4333-8333-333333333333"],
  );
  const stub = await call("/api/tv/search?q=" + encodeURIComponent("cheap lil pyc"));
  assert.equal(stub.status, 200, JSON.stringify(stub.data));
  assert.equal(stub.data.horses[0].name, "Cheap Lil PYC");
  assert.equal(stub.data.horses[0].breed, "paint");
  assert.equal(stub.data.horses[0].claimed, false);
  assert.equal(stub.data.horses[0].source, "stub");
  assert.ok(stub.data.horses[0].clipCount >= 1);
  await database.db.query("create table auction_sales (id uuid primary key default gen_random_uuid(), name text not null)");
  await database.db.query("insert into auction_sales (name) values ('Keeneland November')");
  const sale = await call("/api/tv/search?q=keeneland");
  assert.equal(sale.status, 200, JSON.stringify(sale.data));
  assert.equal(sale.data.sales[0].name, "Keeneland November");
  assert.equal(sale.data.sales[0].source, "auction");
});

test("the search flag hides both routes", async () => {
  process.env.FEATURE_TV_SEARCH = "off";
  try {
    assert.equal((await call("/api/tv/search?q=golden")).status, 404);
    assert.equal((await call("/api/tv/search/suggest")).status, 404);
  } finally {
    delete process.env.FEATURE_TV_SEARCH;
  }
});
