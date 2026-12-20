const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { planWorkoutIndex, planClipLinks, splitHorseNames, indexBreed, cleanHorseLabel } = require("../dist/lib/workoutIndexPlan");
const { namesFromTitle } = require("../dist/lib/workoutMatch");

test("names collapse and an existing Stayblz horse is only suggested", () => {
  assert.deepEqual(splitHorseNames("Seperate Foosie & Smashin Diamonds"), ["Seperate Foosie", "Smashin Diamonds"]);
  assert.equal(indexBreed("losalamitos", ""), "quarter_horse");
  assert.deepEqual(cleanHorseLabel("Cheap Lil PYC (outside) :12.6 (PAINT)"), { name: "Cheap Lil PYC", breed: "paint" });
  assert.deepEqual(cleanHorseLabel("Hendry (middle)"), { name: "Hendry", breed: null });
  assert.deepEqual(cleanHorseLabel("Hendry (middle) :18.6"), { name: "Hendry", breed: null });
  assert.deepEqual(cleanHorseLabel("Intelligence :18.1 (hand timed)"), { name: "Intelligence", breed: null });
  assert.deepEqual(cleanHorseLabel("Locked In :13.3 (NO VIDEO AVAILABLE)"), { name: "Locked In", breed: null });
  assert.deepEqual(cleanHorseLabel("Kiss N Rose :12.4 (NOT AVAILABLE)"), { name: "Kiss N Rose", breed: null });
  assert.deepEqual(cleanHorseLabel("Cowgirl Nellie (inside) :12.7 (2-year-old)*"), { name: "Cowgirl Nellie", breed: null });
  assert.deepEqual(cleanHorseLabel("Coronas Invador:12.5"), { name: "Coronas Invador", breed: null });
  assert.deepEqual(namesFromTitle("Drone Footage at Santa Anita Park"), []);
  const plan = planWorkoutIndex({
    names: [
      { name: "Golden Warfighter", source: "losalamitos", clipBreed: "" },
      { name: "Golden War Fighter", source: "losalamitos", clipBreed: "" },
      { name: "Jes Golden", source: "losalamitos", clipBreed: "" },
      { name: "CM NO TELL MO TELL", source: "losalamitos", clipBreed: "" },
      { name: "CM NO TELL ME TELL", source: "losalamitos", clipBreed: "" },
      { name: "RaceView Network", source: "youtube", clipBreed: "" },
      { name: "Cheap Lil PYC (outside) :12.6 (PAINT)", source: "losalamitos", clipBreed: "" },
    ],
    owners: [{ id: "owner-1", name: "Jes Golden", breed: "Quarter Horse" }],
    stubs: [],
  });
  assert.deepEqual(plan.create.map((row) => `${row.breed}:${row.name}`).sort(), ["paint:Cheap Lil PYC", "quarter_horse:CM No Tell Me Tell", "quarter_horse:Golden Warfighter"]);
  assert.deepEqual(plan.collapsed, [{ display: "Golden Warfighter", alias: "Golden War Fighter" }]);
  assert.deepEqual(plan.review, [{ name: "CM No Tell Mo Tell", breed: "quarter_horse", near: "CM No Tell Me Tell" }]);
  assert.deepEqual(plan.suggest, [{ name: "Jes Golden", breed: "quarter_horse", ownerHorseId: "owner-1" }]);
});

test("stored Los Alamitos clips link by compact name, and a near spelling or a YouTube title does not", () => {
  const stubs = [
    { id: "stub-gold", name: "Golden Warfighter", nameKey: "goldenwarfighter", breed: "quarter_horse" },
    { id: "stub-tell", name: "CM No Tell Me Tell", nameKey: "cmnotellmetell", breed: "quarter_horse" },
  ];
  const links = [
    { id: "link-1", clipId: "clip-1", name: "Golden War Fighter", source: "losalamitos", clipBreed: "", linkedStubId: "" },
    { id: "link-2", clipId: "clip-1", name: "Golden Warfighter", source: "losalamitos", clipBreed: "", linkedStubId: "stub-gold" },
    { id: "link-3", clipId: "clip-2", name: "CM No Tell Mo Tell", source: "losalamitos", clipBreed: "", linkedStubId: "" },
    { id: "link-4", clipId: "clip-3", name: "Golden Warfighter", source: "youtube", clipBreed: "", linkedStubId: "" },
  ];
  const plan = planClipLinks({ links, stubs });
  assert.deepEqual(plan.link.map((row) => [row.linkId, row.stubId, row.already]), [
    ["link-1", "stub-gold", false],
    ["link-2", "stub-gold", true],
  ]);
  assert.deepEqual(plan.review, [{ linkId: "link-3", name: "CM No Tell Mo Tell", near: "CM No Tell Me Tell" }]);
  assert.equal(plan.skipped, 1);
  const again = planClipLinks({
    links: links.map((row) => (row.id === "link-1" ? { ...row, linkedStubId: "stub-gold" } : row)),
    stubs,
  });
  assert.equal(again.link.filter((row) => !row.already).length, 0);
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
    "insert into workout_clips (id, source, external_id, title, horse_name, track, breed, category, work_date, time_text, credit, source_url, storage_path, poster_path) values ($1, 'losalamitos', '20261010-9', 'Bogarts Lil Jessie', 'Bogarts Lil Jessie', 'Los Alamitos', 'Quarter Horse', 'workouts', '2026-10-10', ':13.2', 'Video: Los Alamitos Race Course', 'https://larc.biz/workouts/20261010-9.mov', 'losalamitos/20261010-9.mp4', 'losalamitos/20261010-9.jpg')",
    [clip],
  );
  const link = await database.db.query(
    "insert into workout_clip_horses (clip_id, horse_name, match_status) values ($1, 'Bogarts Lil Jessie', 'unmatched') returning id",
    [clip],
  );
  await rememberWorkoutHorse({ linkId: link.rows[0].id, name: "Bogarts Lil Jessie", source: "losalamitos", clipBreed: "Quarter Horse" });
  const stub = (await database.db.query("select id, status from workout_index_horses where name_key='bogartsliljessie'")).rows[0];
  assert.equal(stub.status, "unclaimed");
  const page = await call("/api/workout-horses/" + stub.id);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.horse.name, "Bogarts Lil Jessie");
  assert.equal(page.data.horse.breed, "quarter_horse");
  assert.equal(page.data.horse.claimCta, true);
  assert.equal(page.data.horse.clips[0].credit, "Video: Los Alamitos Race Course");
  assert.equal(page.data.horse.clips[0].time, ":13.2");
  assert.equal(page.data.horse.clips[0].horseName, "Bogarts Lil Jessie");
  assert.equal(page.data.horse.clips[0].posterUrl, "/api/tv/workouts/" + clip + "/poster");
  assert.deepEqual(page.data.horse.clips[0].playback, {
    kind: "file",
    mediaPath: "/api/tv/workouts/" + clip + "/media",
    posterPath: "/api/tv/workouts/" + clip + "/poster",
  });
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
