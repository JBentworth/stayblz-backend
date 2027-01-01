// Followed Virtual Stable horses appear on My horses with the virtual id.
// That id is not a community profile. The follower can open it, and career-summary
// returns stored race stats instead of 404 Horse not found.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const jason = "fee2bc5f-3d44-4e28-a92f-635c3e97876a";
const other = "a1111111-1111-4111-8111-111111111111";
const tokens = new Map();
let database, db, server, origin, virtualId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, first] of [
    [jason, "jason@example.test", "Jason"],
    [other, "ann@example.test", "Ann"],
  ]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Berry', status='active' where id=$1", [id, email, first]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} Berry`, role: "member", email }));
  }
  virtualId = (
    await db.query(
      `insert into virtual_horses(user_id,added_by,source,name,breed,sex,foaled_year,sire,dam,trainer,formfav_name,formfav_code,formfav_key,formfav_linked_at)
       values ($1,$1,'formfav','Chiringo','Thoroughbred','horse',2020,'Bolt Doro','Street Love','Genaro Garcia','Chiringo','gallops','gallops|chiringo',now())
       returning id`,
      [jason],
    )
  ).rows[0].id;
  await db.query(
    `insert into horse_career_starts(horse_key,horse_name,source,race_date,track_norm,race_number,finish_position)
     values ('gallops|chiringo','Chiringo','sporting_life','2026-12-18','oaklawn park',10,3),
            ('gallops|chiringo','Chiringo','sporting_life','2026-12-27','oaklawn park',5,5)`,
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + tokens.get(user) } });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("My horses lists a followed race-data horse with the virtual id, a Following flag, and a public path", async () => {
  const listed = await call(jason, `/api/community/people/${jason}/horses`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const horse = listed.data.horses.find((row) => row.name === "Chiringo");
  assert.ok(horse, JSON.stringify(listed.data.horses));
  assert.equal(horse.id, virtualId);
  assert.equal(horse.virtual, true);
  assert.equal(horse.following, true);
  assert.equal(horse.mine, false);
  assert.equal(horse.profilePath, "/h/gallops%7CChiringo");
  assert.equal(horse.raceData?.code, "gallops");
  assert.ok((horse.stats?.starts ?? 0) >= 2, JSON.stringify(horse.stats));
});

test("the follower can open the followed virtual id, and another member cannot", async () => {
  const opened = await call(jason, `/api/community/horses/${virtualId}`);
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  assert.equal(opened.data.horse.name, "Chiringo");
  assert.equal(opened.data.horse.following, true);
  assert.equal(opened.data.horse.mine, false);
  assert.match(String(opened.data.horse.profilePath), /^\/h\//);

  const stranger = await call(other, `/api/community/horses/${virtualId}`);
  assert.equal(stranger.status, 404);
});

test("career-summary resolves the followed virtual id instead of 404", async () => {
  const summary = await call(jason, `/api/horses/${virtualId}/career-summary`);
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.ok(summary.data.careerSummary, JSON.stringify(summary.data));
  if (summary.data.careerSummary.starts != null) {
    assert.ok(summary.data.careerSummary.starts >= 1);
  }
});
