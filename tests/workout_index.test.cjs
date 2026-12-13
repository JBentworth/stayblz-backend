const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { planWorkoutIndex, splitHorseNames, indexBreed } = require("../dist/lib/workoutIndexPlan");

test("names collapse and an existing Stayblz horse is only suggested", () => {
  assert.deepEqual(splitHorseNames("Seperate Foosie & Smashin Diamonds"), ["Seperate Foosie", "Smashin Diamonds"]);
  assert.equal(indexBreed("losalamitos", ""), "quarter_horse");
  const plan = planWorkoutIndex({
    names: [
      { name: "Golden  Warfighter!", breed: "quarter_horse" },
      { name: "golden warfighter", breed: "quarter_horse" },
      { name: "Jes Golden", breed: "quarter_horse" },
    ],
    owners: [{ id: "owner-1", name: "Jes Golden", breed: "Quarter Horse" }],
    stubs: [],
  });
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0].name, "Golden Warfighter!");
  assert.equal(plan.collapsed, 1);
  assert.deepEqual(plan.suggest, [{ name: "Jes Golden", breed: "quarter_horse", ownerHorseId: "owner-1" }]);
});

const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_WORKOUT_HORSE_INDEX;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { rememberWorkoutHorse, confirmIndexHorse } = require("../dist/lib/workoutIndex");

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
});
after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, method = "GET", body) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("an unclaimed stub lists its clips, can be followed, and confirm retires it", async () => {
  const clip = "c3333333-3333-4333-8333-333333333333";
  await database.db.query(
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, credit, source_url) values ($1, 'losalamitos', '20261010-9', 'Bogarts Lil Jessie', 'Bogarts Lil Jessie', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-10-10', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261010-9.mov')",
    [clip],
  );
  const link = await database.db.query(
    "insert into workout_clip_horses (clip_id, horse_name, match_status) values ($1, 'Bogarts Lil Jessie', 'unmatched') returning id",
    [clip],
  );
  await rememberWorkoutHorse({ linkId: link.rows[0].id, name: "Bogarts Lil Jessie", source: "losalamitos", clipBreed: "Quarter Horse" });
  const stub = (await database.db.query("select id, status from workout_index_horses where name_key='bogarts lil jessie'")).rows[0];
  assert.equal(stub.status, "unclaimed");
  const page = await call("/api/workout-horses/" + stub.id);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.horse.name, "Bogarts Lil Jessie");
  assert.equal(page.data.horse.breed, "quarter_horse");
  assert.equal(page.data.horse.claimCta, true);
  assert.equal(page.data.horse.clips[0].credit, "Video: Los Alamitos Race Course");
  assert.equal((await call("/api/workout-horses/" + stub.id + "/follow", "POST", {})).status, 200);
  const followed = await call("/api/workout-horses/" + stub.id);
  assert.equal(followed.data.horse.following, true);
  assert.equal(followed.data.horse.followerCount, 1);
  const horse = "d4444444-4444-4444-8444-444444444444";
  await database.db.query("insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Bogarts Lil Jessie', 'Quarter Horse')", [horse, ann]);
  const confirmed = await call("/api/workout-horses/" + stub.id + "/confirm", "POST", { horseId: horse });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.redirect.horseId, horse);
  const after = await call("/api/workout-horses/" + stub.id);
  assert.equal(after.data.redirect.horseId, horse);
  const linkRow = (await database.db.query("select match_status, owner_horse_id from workout_clip_horses where id=$1", [link.rows[0].id])).rows[0];
  assert.equal(linkRow.match_status, "confirmed");
  assert.equal(linkRow.owner_horse_id, horse);
  process.env.FEATURE_WORKOUT_HORSE_INDEX = "off";
  assert.equal((await call("/api/workout-horses/" + stub.id)).status, 404);
  delete process.env.FEATURE_WORKOUT_HORSE_INDEX;
  await confirmIndexHorse(stub.id, horse);
});
