// Stored racing-record match suggestions, career consistency, and the Hard to Politic prize mix.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_HORSE_RACING_MATCH;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const features = require("../dist/lib/features");
const { usdCareerPrize } = require("../dist/lib/horseProfileSources");
const { presentStoredCareer } = require("../dist/lib/storedCareer");
const { groundedFamilySummary } = require("../dist/lib/publicHorseProfile");
const { catalogDocument } = require("../dist/lib/formFavCatalog");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [
    [ann, "Ann Archer"],
    [ben, "Ben Bishop"],
  ]) {
    const email = name.split(" ")[0].toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, ...name.split(" ")]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: name, role: "member", email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
});

after(async () => {
  delete process.env.FEATURE_HORSE_RACING_MATCH;
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("career prize parser keeps one US amount and drops a glued start count", () => {
  assert.equal(usdCareerPrize("$487,357.00"), 487357);
  assert.equal(usdCareerPrize("499876"), 499876);
  assert.equal(usdCareerPrize("5 starts, $499,876"), null);
  assert.equal(usdCareerPrize("A$680,276"), null);
});

test("Hard to Politic 5 starts and $499,876 fail the stored-coverage check", () => {
  const mixed = presentStoredCareer({
    starts: 5,
    wins: 3,
    places: 1,
    shows: 0,
    earnings: 499876,
    storedStarts: 2,
    earningsFromPrize: true,
  });
  assert.equal(mixed.partial, true);
  assert.equal(mixed.starts, 5);
  assert.equal(mixed.earnings, null);
  const broken = presentStoredCareer({
    starts: 5,
    wins: 3,
    places: 4,
    shows: 0,
    earnings: 499876,
    storedStarts: 2,
    earningsFromPrize: true,
  });
  assert.equal(broken, null);
});

test("a partial stored career is labeled partial in the generated summary", () => {
  const summary = groundedFamilySummary({
    name: "Hard to Politic",
    code: "gallops",
    breed: "Quarter Horse",
    sex: "gelding",
    color: null,
    foaled: null,
    foalYear: null,
    age: 4,
    stateBred: null,
    country: null,
    breeder: null,
    owner: null,
    trainer: "Samuel Mendoza",
    jockey: null,
    sire: "Apollitical Jess",
    dam: "Hardtoget",
    damSire: null,
    career: { year: "career", starts: 5, wins: 3, places: 1, shows: 0, earnings: null, bestFigure: null, partial: true },
    yearStats: [],
    surfaceSplits: [],
    distanceSplits: [],
    jockeys: [],
    workouts: [],
    sales: null,
    pedigree: [],
    family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
    sources: ["formfav"],
    fetchedAt: "2026-12-29T00:00:00.000Z",
    refreshing: false,
  });
  assert.match(summary, /Partial stored record: 5 starts, 3-1-0/);
  assert.doesNotMatch(summary, /(?:^|[^\w])Career:/);
  assert.doesNotMatch(summary, /Stored career:/);
});

test("catalog keeps a numeric FormFav career prize", () => {
  const doc = catalogDocument("/form", { race_code: "gallops", date: "2026-12-13", track: "zia-park" }, {
    date: "2026-12-13",
    track: "Zia Park",
    slug: "zia-park",
    country: "us",
    raceNumber: 3,
    runners: [{ name: "Hard to Politic", careerPrizeMoney: 499876, sire: "Apollitical Jess", dam: "Hardtoget" }],
  });
  assert.equal(doc.horses[0].careerPrize, "499876");
});

test("racing-match route stays hidden unless FEATURE_HORSE_RACING_MATCH is exactly on", async () => {
  delete process.env.FEATURE_HORSE_RACING_MATCH;
  assert.equal(features.horseRacingMatchOn(), false);
  assert.equal(features.featureFlags().horseRacingMatch, false);
  const created = await call(ann, "/api/community/horses", {
    body: { name: "Hard to Politic", breed: "Quarter Horse", status: "racing", visibility: "private", sire: "Apollitical Jess", dam: "Hardtoget" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const hidden = await call(ann, `/api/community/horses/${created.data.horse.id}/racing-matches`);
  assert.equal(hidden.status, 404);
  process.env.FEATURE_HORSE_RACING_MATCH = "ON";
  assert.equal(features.horseRacingMatchOn(), false);
  process.env.FEATURE_HORSE_RACING_MATCH = "on";
  assert.equal((await (await fetch(origin + "/api/features")).json()).horseRacingMatch, true);
});

test("match suggestions use stored name and parents, omit Equibase and mixed prize, and do not write owner fields", async () => {
  process.env.FEATURE_HORSE_RACING_MATCH = "on";
  const created = await call(ann, "/api/community/horses", {
    body: {
      name: "Hard to Politic",
      breed: "Quarter Horse",
      status: "racing",
      visibility: "private",
      sire: "Apollitical Jess",
      dam: "Hardtoget",
      trainer: "Owner Trainer",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const horseId = created.data.horse.id;

  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|hard to politic', 'gallops', 'Hard to Politic', '2026-12-13') returning id",
  )).rows[0];
  const raceA = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size, purse_amount) values ('2026-12-13', 'gallops', 'zia-park', 'Zia Park', 'us', 3, 'Championship', '402m', 7, 125000) returning id",
  )).rows[0];
  const raceB = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size, purse_amount) values ('2026-11-21', 'gallops', 'lone-star-park', 'Lone Star Park', 'us', 10, 'Refrigerator', '402m', 10, 100000) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($3, $2, 1)", [raceA.id, horse.id, raceB.id]);
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, runner_id, sex, sire, dam, career_prize, last_date, details)
     values ('gallops|hard to politic', 'gallops', 'Hard to Politic', 349282, 'Gelding', 'Apollitical Jess', 'Hardtoget', '$499,876', '2026-12-13', $1::jsonb)`,
    [JSON.stringify({
      trainer: "Samuel Mendoza",
      formfavCareer: { runnerId: 349282, sex: "gelding", starts: 5, wins: 3, places: 1, shows: 0, sire: "Apollitical Jess", dam: "Hardtoget", at: new Date().toISOString() },
      stayblzProfile: {
        name: "Hard to Politic", code: "gallops", sire: "Apollitical Jess", dam: "Hardtoget",
        career: { year: "career", starts: 5, wins: 3, places: 1, shows: 0, earnings: 499876, bestFigure: null },
        family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: "Stored career: 5 starts, 3-1-0, $499,876." },
        sources: ["formfav"], trainer: "Samuel Mendoza", fetchedAt: new Date().toISOString(), refreshing: false, fillVersion: 5,
      },
    })],
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values ('gallops|hard to politic other', 'gallops', 'Hard to Politic Other', 'Mare', 'Other Sire', 'Other Dam', '$10,000', '{}'::jsonb)`,
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values ('harness|hard to politic', 'harness', 'Hard to Politic', 'Gelding', 'Different Sire', 'Hardtoget', '$1,000', $1::jsonb)`,
    [JSON.stringify({ formfavCareer: { starts: 2, wins: 1, places: 0, shows: 0, at: new Date().toISOString() } })],
  );

  const stranger = await call(ben, `/api/community/horses/${horseId}/racing-matches`);
  assert.equal(stranger.status, 404);

  const matched = await call(ann, `/api/community/horses/${horseId}/racing-matches`);
  assert.equal(matched.status, 200, JSON.stringify(matched.data));
  assert.equal(matched.data.linked, false);
  assert.equal(matched.data.candidates.length, 1);
  const candidate = matched.data.candidates[0];
  assert.equal(candidate.name, "Hard to Politic");
  assert.equal(candidate.code, "gallops");
  assert.equal(candidate.sire, "Apollitical Jess");
  assert.equal(candidate.dam, "Hardtoget");
  assert.equal(candidate.trainer, "Samuel Mendoza");
  assert.equal(candidate.parentMatch, "both");
  assert.equal(candidate.stats.starts, 5);
  assert.equal(candidate.stats.wins, 3);
  assert.equal(candidate.stats.places, 1);
  assert.equal(candidate.stats.partial, true);
  assert.equal(candidate.stats.label, "partial");
  assert.equal(candidate.stats.earnings, null);
  assert.equal(matched.data.link.path, `/api/community/horses/${horseId}/formfav`);

  const unchanged = await call(ann, `/api/community/horses/${horseId}`);
  assert.equal(unchanged.data.horse.trainer, "Owner Trainer");
  assert.equal(unchanged.data.horse.sire, "Apollitical Jess");
  assert.equal(unchanged.data.horse.raceData, null);

  await db.query(
    `update formfav_horse_profiles set details = $1::jsonb where horse_key = 'gallops|hard to politic'`,
    [JSON.stringify({
      trainer: "Samuel Mendoza",
      formfavCareer: { starts: 5, wins: 3, places: 1, shows: 0, at: new Date().toISOString() },
      stayblzProfile: {
        name: "Hard to Politic", code: "gallops", sire: "Apollitical Jess", dam: "Hardtoget",
        career: { year: "career", starts: 5, wins: 3, places: 1, shows: 0, earnings: 499876, bestFigure: null },
        family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
        sources: ["formfav", "equibase"], trainer: "Samuel Mendoza", fetchedAt: new Date().toISOString(), refreshing: false, fillVersion: 5,
      },
    })],
  );
  const noEquibase = await call(ann, `/api/community/horses/${horseId}/racing-matches`);
  assert.equal(noEquibase.data.candidates[0].stats.earnings, null);

  const history = await call(null, "/api/public/racing-horses/history?code=gallops&name=Hard%20to%20Politic");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.careerStats.starts, 5);
  assert.equal(history.data.careerStats.partial, true);
  assert.equal(history.data.careerStats.earnings, null);
  if (history.data.profile?.family?.summary) {
    assert.match(history.data.profile.family.summary, /Partial stored record/);
    assert.doesNotMatch(history.data.profile.family.summary, /(?:^|[^\w])Career:/);
  }
});
