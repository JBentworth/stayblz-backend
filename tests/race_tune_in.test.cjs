// Tune-in alerts: 10 minutes before a followed horse runs. Flag off sends nothing.
// Audience is decided in SQL. Push is stubbed. No remote database or real user is contacted.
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
const push = require("../dist/lib/push");
const { notifySettled } = require("../dist/lib/notify");
const tune = require("../dist/lib/raceTuneIn");
const { featureFlags } = require("../dist/lib/features");

const follower = "a1111111-1111-4111-8111-111111111111";
const owner = "b2222222-2222-4222-8222-222222222222";
const stranger = "c3333333-3333-4333-8333-333333333333";
const muted = "d4444444-4444-4444-8444-444444444444";
const people = {
  [follower]: ["Fay", "Follow"],
  [owner]: ["Owen", "Owner"],
  [stranger]: ["Sid", "Stranger"],
  [muted]: ["Mo", "Muted"],
};

let db, database, server, origin;
const tokens = new Map();
const notices = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  push.pushSender.send = async () => 1;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_RACE_TUNE_IN;
  for (const token of tokens.values()) auth.destroySession(token);
  push.resetPush();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, url) {
  const response = await fetch(origin + url, { headers: user ? { Authorization: "Bearer " + tokens.get(user) } : {} });
  return { status: response.status, data: await response.json() };
}

const startUtc = "2026-12-21T20:10:00.000Z";
const dueNow = Date.parse(startUtc) - 10 * 60_000;
const start = {
  key: "gallops|lucky star",
  horse: "Lucky Star",
  code: "gallops",
  date: "2026-12-21",
  track: "Aqueduct",
  slug: "aqueduct",
  country: "us",
  timezone: "America/New_York",
  raceNumber: 4,
  startTime: "2026-12-21T15:10:00-05:00",
  startUtc,
  scratched: false,
  abandoned: false,
};

test("the flag is off unless FEATURE_RACE_TUNE_IN is exactly on", () => {
  delete process.env.FEATURE_RACE_TUNE_IN;
  assert.equal(tune.raceTuneInOn(), false);
  assert.equal(featureFlags().raceTuneIn, false);
  process.env.FEATURE_RACE_TUNE_IN = "true";
  assert.equal(tune.raceTuneInOn(), false);
  process.env.FEATURE_RACE_TUNE_IN = "ON";
  assert.equal(tune.raceTuneInOn(), false);
  process.env.FEATURE_RACE_TUNE_IN = "on";
  assert.equal(tune.raceTuneInOn(), true);
  assert.equal(featureFlags().raceTuneIn, true);
});

test("post time must name its offset; a bare clock is unknown", () => {
  const { instantUtc } = require("../dist/lib/raceTime");
  assert.equal(instantUtc("2026-12-21T15:10:00-05:00"), startUtc);
  assert.equal(instantUtc("15:10"), null);
  assert.equal(instantUtc("2026-12-21T15:10:00"), null);
  assert.equal(tune.dueWindow(startUtc, dueNow), true);
  assert.equal(tune.dueWindow(startUtc, Date.parse(startUtc)), false);
  assert.equal(tune.dueWindow(startUtc, dueNow - 1), false);
});

test("SQL audience includes followers, owners, and co-owners, and drops strangers and mutes", async () => {
  const horse = "e5555555-5555-4555-8555-555555555555";
  await db.query(
    `insert into owner_horses (id, owner_id, name, formfav_key, formfav_name, formfav_code, formfav_alerts, formfav_linked_at)
     values ($1, $2, 'Lucky Star', 'gallops|lucky star', 'Lucky Star', 'gallops', true, now())`,
    [horse, owner],
  );
  const virtual = "f6666666-6666-4666-8666-666666666666";
  await db.query(
    `insert into virtual_horses (id, user_id, source, name, formfav_key, formfav_name, formfav_code, formfav_linked_at)
     values ($1, $2, 'formfav', 'Lucky Star', 'gallops|lucky star', 'Lucky Star', 'gallops', now())`,
    [virtual, follower],
  );
  const mutedHorse = "f6666666-6666-4666-8666-666666666667";
  await db.query(
    `insert into virtual_horses (id, user_id, source, name, formfav_key, formfav_name, formfav_code, formfav_linked_at)
     values ($1, $2, 'formfav', 'Lucky Star', 'gallops|lucky star', 'Lucky Star', 'gallops', now())`,
    [mutedHorse, muted],
  );
  await db.query(`insert into virtual_horse_mutes (horse_id, user_id) values ($1, $2)`, [mutedHorse, muted]);

  const { rows } = await db.query(`select public.race_tune_in_audience($1, $2) as ids`, ["gallops|lucky star", "Lucky Star"]);
  const ids = rows[0].ids;
  assert.ok(ids.includes(follower), "Virtual Stayblz follower");
  assert.ok(ids.includes(owner), "owner of the linked horse");
  await db.query(
    `insert into owner_horse_members (horse_id, account_id, status) values ($1, $2, 'accepted')`,
    [horse, stranger],
  );
  const withCo = await db.query(`select public.race_tune_in_audience($1, $2) as ids`, ["gallops|lucky star", "Lucky Star"]);
  assert.ok(withCo.rows[0].ids.includes(stranger), "accepted co-owner");
  await db.query(`delete from owner_horse_members where horse_id = $1 and account_id = $2`, [horse, stranger]);
  assert.equal(ids.includes(stranger), false, "a stranger is not a follower");
  assert.equal(ids.includes(muted), false, "a mute is not notified");

  await db.query(`insert into racing_preferences (user_id, entry_alerts) values ($1, false) on conflict (user_id) do update set entry_alerts = false`, [follower]);
  const again = await db.query(`select public.race_tune_in_audience($1, $2) as ids`, ["gallops|lucky star", "Lucky Star"]);
  assert.equal(again.rows[0].ids.includes(follower), false, "entry alerts off skips the follower");
  await db.query(`update racing_preferences set entry_alerts = true where user_id = $1`, [follower]);
});

test("the job sends once per follower per race, and skips scratch, unknown time, and a started race", async () => {
  process.env.FEATURE_RACE_TUNE_IN = "on";
  notices.length = 0;
  const send = (notice) => notices.push(notice);
  const audience = async () => [follower, owner];
  const followed = [{ key: start.key, name: start.horse, code: "gallops" }];

  const off = await tune.runRaceTuneIn({ now: dueNow, starts: [start], followed, audience, live: [], send });
  assert.equal(off.sent, 1);
  assert.deepEqual(notices[0].to, [follower, owner]);
  assert.equal(notices[0].kind, "race_tune_in");
  assert.match(notices[0].link, /^\/my-racing\/tune-in\?/);
  assert.match(notices[0].ref, /^tunein:2026-12-21:gallops:aqueduct:4:/);

  notices.length = 0;
  await tune.runRaceTuneIn({
    now: dueNow,
    starts: [{ ...start, scratched: true }],
    followed,
    audience,
    live: [],
    send,
  });
  assert.equal(notices.length, 0, "scratched");

  await tune.runRaceTuneIn({
    now: dueNow,
    starts: [{ ...start, startUtc: "" }],
    followed,
    audience,
    live: [],
    send,
  });
  assert.equal(notices.length, 0, "unknown post time");

  await tune.runRaceTuneIn({
    now: Date.parse(startUtc),
    starts: [start],
    followed,
    audience,
    live: [],
    send,
  });
  assert.equal(notices.length, 0, "after the race has started");

  await tune.runRaceTuneIn({
    now: dueNow,
    starts: [start],
    followed: [],
    audience,
    live: [],
    send,
  });
  assert.equal(notices.length, 0, "nobody follows the horse");
});

test("flag off sends nothing and the member list stays empty", async () => {
  delete process.env.FEATURE_RACE_TUNE_IN;
  const send = (notice) => notices.push(notice);
  notices.length = 0;
  const result = await tune.runRaceTuneIn({
    now: dueNow,
    starts: [start],
    followed: [{ key: start.key, name: start.horse, code: "gallops" }],
    audience: async () => [follower],
    live: [],
    send,
  });
  assert.equal(result.skipped, "off");
  assert.equal(notices.length, 0);
  const listed = await call(follower, "/api/my-racing/tune-in");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.enabled, false);
  assert.deepEqual(listed.data.items, []);
});

test("a signed-in follower sees only their own upcoming tune-in card", async () => {
  process.env.FEATURE_RACE_TUNE_IN = "on";
  const listed = await tune.tuneInForUser(follower, {
    now: dueNow - 60_000,
    starts: [start],
    live: [],
    audience: async (_key, _name) => [follower],
  });
  assert.equal(listed.enabled, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].horse, "Lucky Star");
  assert.equal(listed.items[0].watch, false);

  const other = await tune.tuneInForUser(stranger, {
    now: dueNow - 60_000,
    starts: [start],
    live: [],
    audience: async () => [follower],
  });
  assert.equal(other.items.length, 0);

  const watching = await tune.tuneInForUser(follower, {
    now: dueNow - 60_000,
    starts: [start],
    live: [{ id: "UCaqueduct", track: "Aqueduct", name: "Aqueduct" }],
    audience: async () => [follower],
  });
  assert.equal(watching.items[0].watch, true);
});

test("notify saves one race_tune_in alert per person and never a second copy", async () => {
  process.env.FEATURE_RACE_TUNE_IN = "on";
  const { notify } = require("../dist/lib/notify");
  notify({
    kind: "race_tune_in",
    to: [follower],
    title: "Lucky Star runs in 10 minutes",
    body: "Aqueduct Race 4 · post 3:10 PM. Tap for the entries.",
    link: tune.tuneInHref(start),
    ref: "tunein:test:once",
  });
  await notifySettled();
  notify({
    kind: "race_tune_in",
    to: [follower],
    title: "Lucky Star runs in 10 minutes",
    body: "Aqueduct Race 4 · post 3:10 PM. Tap for the entries.",
    link: tune.tuneInHref(start),
    ref: "tunein:test:once",
  });
  await notifySettled();
  const saved = await db.query(`select user_id from chat_alerts where kind = 'race_tune_in' and ref = 'tunein:test:once' order by user_id`);
  assert.deepEqual(
    saved.rows.map((row) => row.user_id),
    [follower],
  );
});
