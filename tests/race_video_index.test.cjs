// Race-video index skips safely and loudly when the tables are missing, and still matches RSS uploads with no API key.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.YOUTUBE_API_KEY;
const { supabase } = require("../dist/lib/supabase");
const { runRaceVideoIndex, setRaceVideoSource } = require("../dist/lib/raceVideoIndex");

const gulfstream = "UCe3xqxd95jp8W6m_O93L-hg";
let database, db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
});

after(async () => {
  setRaceVideoSource(null);
  if (database) await database.close();
});

test("index matches the latest Gulfstream upload with no YouTube API key", async () => {
  setRaceVideoSource(async (channel) => {
    if (channel.id !== gulfstream) return [];
    return [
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
  assert.equal(indexed.quotaUnits, 0);
  assert.equal(indexed.matchesStored >= 1, true);
  const stored = await db.query("select video_id, race_number, race_date::text as race_date from race_videos where video_id = 'k_YhG8gPzZA'");
  assert.equal(stored.rows[0].race_number, 6);
  assert.equal(String(stored.rows[0].race_date).slice(0, 10), "2027-01-01");
});

test("index logs and skips when the race video tables are missing", async () => {
  await db.query("drop table if exists race_video_runners");
  await db.query("drop table if exists race_videos");
  await db.query("drop table if exists race_video_index_state");
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const indexed = await runRaceVideoIndex({ lookbackDays: 2 });
    assert.equal(indexed.skipped, "schema_pending");
    assert.equal(indexed.matchesStored, 0);
    assert.equal(errors.some((line) => /tables are missing/.test(line) && /202701090023_race_videos/.test(line)), true);
  } finally {
    console.error = original;
  }
});
