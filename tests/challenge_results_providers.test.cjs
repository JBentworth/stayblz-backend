const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
delete process.env.EQUIBASE_API_KEY;
delete process.env.EQUIBASE_API_URL;
delete process.env.RACING_FEED_LICENSED;
delete process.env.RACING_API_USERNAME;
delete process.env.RACING_API_PASSWORD;
delete process.env.CHALLENGE_RESULT_SOURCES;

const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { mergeChallengeStarts, challengeStartKey } = require("../dist/lib/challenge/mergeResults");
const {
  configuredChallengeSources,
  boundedExternalRange,
} = require("../dist/lib/challenge/resultsProvider");
const { startsFromNorthAmericaMeet, startsFromRacingApiResults, setChallengeRacingApiGet } = require("../dist/lib/challenge/providers/racingApiResults");
const { StayblzResultsProvider } = require("../dist/lib/challenge/providers/stayblzResults");
const { EquibaseResultsProvider } = require("../dist/lib/challenge/providers/equibaseResults");
const { RacingApiResultsProvider } = require("../dist/lib/challenge/providers/racingApiResults");
const { setEquibaseClient, FixtureEquibaseClient } = require("../dist/lib/challenge/equibase");
const { setChallengeResultsProviders } = require("../dist/lib/challenge/gatherResults");
const { loadNominatedHorses } = require("../dist/lib/challenge/nominated");
const {
  syncChallengeSources,
  syncChallengeNight,
  challengeNightlyDue,
} = require("../dist/lib/challenge/sync");

let database, db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
});

after(() => {
  setChallengeRacingApiGet(null);
  setEquibaseClient(null);
  setChallengeResultsProviders(null);
});

async function nominatedHorse(whereSql, params = []) {
  return (
    await db.query(
      `select n.horse_id, n.equibase_horse_id, n.status, n.qtr_sustaining_paid, h.name, h.sire, h.foaled_year
       from challenge_nominations n join owner_horses h on h.id = n.horse_id
       where ${whereSql} limit 1`,
      params,
    )
  ).rows[0];
}

async function insertOfficialStart({ horse, raceDate, trackCode, trackName, raceNumber, raceType, finish, field }) {
  const track = (
    await db.query(
      "insert into racing_tracks(code,name,country,breed) values($1,$2,'US','quarter_horse') on conflict (code) do update set name=excluded.name returning id",
      [trackCode, trackName],
    )
  ).rows[0];
  const day = (
    await db.query(
      `insert into racing_days(track_id,race_date,status,published_at)
       values($1,$2,'published',now())
       on conflict (track_id, race_date) do update set status='published', published_at=now()
       returning id`,
      [track.id, raceDate],
    )
  ).rows[0];
  const race = (
    await db.query(
      `insert into racing_races(day_id,race_number,race_type,distance_value,surface,status,breed)
       values($1,$2,$3,6.0,'dirt','official','quarter_horse')
       on conflict (day_id, race_number) do update set status='official', race_type=excluded.race_type
       returning id`,
      [day.id, raceNumber, raceType],
    )
  ).rows[0];
  const racingHorse = (
    await db.query(
      `insert into racing_horses(name,sire,foaled_year,breed,country)
       values($1,$2,$3,'quarter_horse','US')
       on conflict do nothing
       returning id`,
      [horse.name, horse.sire, horse.foaled_year],
    )
  ).rows[0] ?? (await db.query("select id from racing_horses where lower(name)=lower($1) limit 1", [horse.name])).rows[0];
  for (let n = 1; n <= field; n += 1) {
    const runnerHorse =
      n === finish
        ? racingHorse
        : (
            await db.query(
              `insert into racing_horses(name,sire,foaled_year,breed,country)
               values($1,'Filler Sire',2025,'quarter_horse','US') returning id`,
              [`Filler ${trackCode} ${raceDate} ${raceNumber} ${n}`],
            )
          ).rows[0];
    await db.query(
      `insert into racing_runners(race_id,horse_id,program_number,finish_position,earnings,comment)
       values($1,$2,$3,$4,$5,'')
       on conflict (race_id, horse_id) do update set finish_position=excluded.finish_position`,
      [race.id, runnerHorse.id, String(n), n, n === 1 ? 12000 : 800],
    );
  }
}

test("configured sources always keep Stayblz and skip fixture", () => {
  assert.deepEqual(configuredChallengeSources(""), ["stayblz", "racing_api", "equibase"]);
  assert.deepEqual(configuredChallengeSources("racing_api,equibase"), ["stayblz", "racing_api", "equibase"]);
  assert.deepEqual(configuredChallengeSources("stayblz"), ["stayblz"]);
});

test("Stayblz provider reads official nominated starts", async () => {
  const horse = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true");
  await insertOfficialStart({
    horse,
    raceDate: "2027-05-01",
    trackCode: "LA",
    trackName: "Los Alamitos",
    raceNumber: 4,
    raceType: "allowance",
    finish: 1,
    field: 8,
  });
  const nominated = await loadNominatedHorses();
  const starts = await new StayblzResultsProvider().fetchStarts({ from: "2027-05-01", to: "2027-05-01", nominated });
  const mine = starts.find((row) => row.horseId === horse.horse_id);
  assert.ok(mine);
  assert.equal(mine.source, "stayblz");
  assert.equal(mine.finishPosition, 1);
  assert.equal(mine.trackCode, "LA");
  assert.equal(mine.raceClass, "Allowance");
});

test("Racing API fixtures normalize North America and world results", () => {
  const na = startsFromNorthAmericaMeet({
    date: "2027-05-02",
    track_id: "RP",
    track_name: "Remington Park",
    races: [
      {
        race_key: { race_number: "6" },
        race_class: "Stakes",
        race_type: "stakes",
        breed: "QH",
        runners: [
          { horse_name: "First Zoomer 2", sire_name: "First Down Dash", finish_position: 2, win_payoff: 7000 },
          { horse_name: "Other Horse", finish_position: 1 },
        ],
      },
    ],
  });
  assert.equal(na.length, 2);
  assert.equal(na[0].source, "racing_api");
  assert.equal(na[0].trackCode, "RP");
  assert.equal(na[0].raceNumber, 6);
  assert.equal(na[0].breed, "QH");
  assert.equal(na[0].finishPosition, 2);

  const world = startsFromRacingApiResults([
    {
      date: "2027-05-02",
      course: "Kempton",
      race_name: "Allowance",
      class: "Class 4",
      runners: [{ horse: "World Horse", sire: "World Sire", position: "1", prize: "1000" }],
    },
  ]);
  assert.equal(world[0].finishPosition, 1);
  assert.equal(world[0].horseName, "World Horse");
});

test("Racing API provider uses injected North America fixtures and never needs Equibase", async () => {
  setChallengeRacingApiGet(async (path) => {
    if (path === "/v1/north-america/meets") {
      return { meets: [{ meet_id: "meet-1", date: "2027-05-03", track_id: "LS", track_name: "Lone Star Park" }] };
    }
    if (path === "/v1/north-america/meets/meet-1/results") {
      return {
        date: "2027-05-03",
        track_id: "LS",
        track_name: "Lone Star Park",
        races: [
          {
            race_key: { race_number: "2" },
            race_class: "Allowance",
            breed: "QH",
            runners: [{ horse_name: "Fixture Horse", finish_position: 1, sire_name: "Fixture Sire" }],
          },
        ],
      };
    }
    throw new Error("unexpected " + path);
  });
  const starts = await new RacingApiResultsProvider().fetchStarts({
    from: "2027-05-03",
    to: "2027-05-03",
    nominated: [],
  });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].horseName, "Fixture Horse");
  setChallengeRacingApiGet(null);
});

test("Equibase stays skipped without a key and licence, and a fixture client can still score", async () => {
  const provider = new EquibaseResultsProvider();
  assert.equal(provider.status().enabled, false);
  const skipped = await syncChallengeNight({ raceDate: "2027-05-04", source: "equibase" });
  assert.equal(skipped.source, "equibase");
  assert.equal(skipped.sources[0].status, "skipped");
  assert.equal(skipped.upserted, 0);

  const horse = await nominatedHorse("n.equibase_horse_id='QH-HORSE-001'");
  setEquibaseClient(
    new FixtureEquibaseClient([
      {
        equibaseHorseId: "QH-HORSE-001",
        horseName: horse.name,
        sireId: "QH-SIRE-001",
        foalYear: horse.foaled_year,
        trackCode: "LA",
        trackName: "Los Alamitos",
        raceDate: "2027-05-04",
        raceNumber: 3,
        raceClass: "Allowance",
        finishPosition: 1,
        fieldSize: 8,
        officialEarnings: 12000,
        speedIndex: 90,
        chartPdfUrl: null,
        isDisqualified: false,
      },
    ]),
  );
  process.env.EQUIBASE_API_KEY = "test-equibase-key";
  process.env.RACING_FEED_LICENSED = "equibase";
  assert.equal(provider.status().enabled, true);
  const scored = await syncChallengeSources({ sources: ["equibase"], raceDate: "2027-05-04", label: "equibase" });
  assert.equal(scored.upserted, 1);
  const row = await db.query(
    "select result_source, points_awarded::float as pts from challenge_race_results where horse_id=$1 and race_date='2027-05-04'",
    [horse.horse_id],
  );
  assert.equal(row.rows[0].result_source, "equibase");
  delete process.env.EQUIBASE_API_KEY;
  delete process.env.RACING_FEED_LICENSED;
  setEquibaseClient(null);
});

test("dedupe keeps Equibase over Racing API over Stayblz and re-runs stay idempotent", async () => {
  const horse = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true and n.equibase_horse_id <> 'QH-HORSE-001'");
  await insertOfficialStart({
    horse,
    raceDate: "2027-05-05",
    trackCode: "DED",
    trackName: "Delta Downs",
    raceNumber: 5,
    raceType: "claiming",
    finish: 3,
    field: 8,
  });
  setChallengeRacingApiGet(async (path) => {
    if (path === "/v1/north-america/meets") {
      return { meets: [{ meet_id: "meet-dedupe", date: "2027-05-05", track_id: "DED", track_name: "Delta Downs" }] };
    }
    return {
      date: "2027-05-05",
      track_id: "DED",
      track_name: "Delta Downs",
      races: [
        {
          race_key: { race_number: "5" },
          race_class: "Allowance",
          breed: "QH",
          runners: [{ horse_name: horse.name, sire_name: horse.sire, finish_position: 2 }],
        },
      ],
    };
  });
  setEquibaseClient(
    new FixtureEquibaseClient([
      {
        equibaseHorseId: horse.equibase_horse_id,
        horseName: horse.name,
        sireId: null,
        foalYear: horse.foaled_year,
        trackCode: "DED",
        trackName: "Delta Downs",
        raceDate: "2027-05-05",
        raceNumber: 5,
        raceClass: "Stakes",
        finishPosition: 1,
        fieldSize: 8,
        officialEarnings: 18000,
        speedIndex: null,
        chartPdfUrl: null,
        isDisqualified: false,
      },
    ]),
  );
  process.env.EQUIBASE_API_KEY = "test-equibase-key";
  process.env.RACING_FEED_LICENSED = "equibase";

  const first = await syncChallengeSources({
    sources: ["stayblz", "racing_api", "equibase"],
    raceDate: "2027-05-05",
    label: "merged",
  });
  const second = await syncChallengeSources({
    sources: ["stayblz", "racing_api", "equibase"],
    raceDate: "2027-05-05",
    label: "merged",
  });
  assert.equal(first.upserted, second.upserted);
  const rows = await db.query(
    "select count(*)::int as n, max(finish_position)::int as finish, max(result_source) as source, max(race_class) as race_class from challenge_race_results where horse_id=$1 and race_date='2027-05-05' and track_code='DED' and race_number=5",
    [horse.horse_id],
  );
  assert.equal(rows.rows[0].n, 1);
  assert.equal(rows.rows[0].finish, 1);
  assert.equal(rows.rows[0].source, "equibase");
  assert.equal(rows.rows[0].race_class, "Stakes");

  const runs = await db.query(
    "select source, status from challenge_sync_runs where race_date='2027-05-05' order by created_at desc limit 6",
  );
  assert.ok(runs.rows.some((row) => row.source === "stayblz" && row.status === "ok"));
  assert.ok(runs.rows.some((row) => row.source === "racing_api" && row.status === "ok"));
  assert.ok(runs.rows.some((row) => row.source === "equibase" && row.status === "ok"));

  delete process.env.EQUIBASE_API_KEY;
  delete process.env.RACING_FEED_LICENSED;
  setChallengeRacingApiGet(null);
  setEquibaseClient(null);
});

test("merge helper prefers the higher-precedence source for the same race+horse key", () => {
  const base = {
    horseId: "horse-1",
    horseName: "Same Horse",
    sireName: null,
    sireId: null,
    foalYear: 2025,
    equibaseHorseId: null,
    registrationNumber: null,
    trackCode: "LA",
    trackName: "Los Alamitos",
    raceDate: "2027-05-06",
    raceNumber: 1,
    fieldSize: 8,
    officialEarnings: 0,
    speedIndex: null,
    chartPdfUrl: null,
    isDisqualified: false,
    breed: "QH",
  };
  const merged = mergeChallengeStarts([
    { ...base, source: "stayblz", raceClass: "Claiming", finishPosition: 4 },
    { ...base, source: "racing_api", raceClass: "Allowance", finishPosition: 2 },
    { ...base, source: "equibase", raceClass: "Stakes", finishPosition: 1 },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, "equibase");
  assert.equal(challengeStartKey(merged[0]), "2027-05-06|LA|1|horse-1");
});

test("nightly window opens at 2:00 AM America/Denver and external ranges stay bounded", () => {
  assert.equal(challengeNightlyDue(new Date("2027-05-07T07:30:00Z"), null), null);
  assert.equal(challengeNightlyDue(new Date("2027-05-07T08:05:00Z"), null), "2027-05-07");
  assert.equal(challengeNightlyDue(new Date("2027-05-07T08:05:00Z"), "2027-05-07"), null);
  assert.deepEqual(boundedExternalRange("2027-01-01", "2027-12-31"), { from: "2027-12-01", to: "2027-12-31" });
});
