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
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { syncStayblzResults, refreshChallengeFromStayblz } = require("../dist/lib/challenge/sync");

let database, db, server, origin, admin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  const adminId = "c0a1ad00-1111-4111-8111-111111111111";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin' where id=$1", [adminId]);
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  admin = auth.createSession({
    id: adminId,
    username: "challenge.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.admin@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function nominatedHorse(whereSql, params = []) {
  return (
    await db.query(
      `select n.horse_id, n.status, n.qtr_sustaining_paid, h.name, h.sire, h.foaled_year
       from challenge_nominations n join owner_horses h on h.id = n.horse_id
       where ${whereSql} limit 1`,
      params,
    )
  ).rows[0];
}

async function insertOfficialStart({ horse, raceDate, trackCode, trackName, raceNumber, raceType, finish, field, comment }) {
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
       values($1,$2,$3,$4,$5,$6)
       on conflict (race_id, horse_id) do update set finish_position=excluded.finish_position, comment=excluded.comment`,
      [race.id, runnerHorse.id, String(n), n, n === 1 ? 12000 : 800, n === finish ? comment ?? "" : ""],
    );
  }
}

test("Stayblz official results score nominated horses and re-runs stay idempotent", async () => {
  const horse = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true");
  await insertOfficialStart({
    horse,
    raceDate: "2027-03-28",
    trackCode: "LA",
    trackName: "Los Alamitos",
    raceNumber: 4,
    raceType: "allowance",
    finish: 1,
    field: 8,
  });

  const first = await syncStayblzResults({ raceDate: "2027-03-28" });
  const second = await syncStayblzResults({ raceDate: "2027-03-28" });
  assert.equal(first.source, "stayblz");
  assert.ok(first.matched >= 1);
  assert.equal(second.upserted, first.upserted);

  const rows = await db.query(
    "select count(*)::int as n, max(points_awarded)::float as pts from challenge_race_results where horse_id=$1 and race_date='2027-03-28' and track_code='LA' and race_number=4",
    [horse.horse_id],
  );
  assert.equal(rows.rows[0].n, 1);
  assert.ok(rows.rows[0].pts > 0);

  const run = await db.query("select source from challenge_sync_runs where source='stayblz' order by created_at desc limit 1");
  assert.equal(run.rows[0].source, "stayblz");
});

test("unpaid sustaining and disqualification store 0 points from Stayblz results", async () => {
  const unpaid = await nominatedHorse("n.qtr_sustaining_paid=false and n.status='eligible'");
  await insertOfficialStart({
    horse: unpaid,
    raceDate: "2027-03-29",
    trackCode: "RP",
    trackName: "Remington Park",
    raceNumber: 5,
    raceType: "stakes",
    finish: 1,
    field: 9,
  });
  await syncStayblzResults({ raceDate: "2027-03-29" });
  const unpaidRow = await db.query(
    "select points_awarded::float as pts from challenge_race_results where horse_id=$1 and race_date='2027-03-29'",
    [unpaid.horse_id],
  );
  assert.equal(unpaidRow.rows[0].pts, 0);

  const eligible = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true and h.name <> $1", [unpaid.name]);
  await insertOfficialStart({
    horse: eligible,
    raceDate: "2027-03-30",
    trackCode: "LS",
    trackName: "Lone Star Park",
    raceNumber: 2,
    raceType: "allowance",
    finish: 1,
    field: 7,
    comment: "Disqualified and placed last",
  });
  await syncStayblzResults({ raceDate: "2027-03-30" });
  const dq = await db.query(
    "select points_awarded::float as pts, is_disqualified from challenge_race_results where horse_id=$1 and race_date='2027-03-30'",
    [eligible.horse_id],
  );
  assert.equal(dq.rows[0].pts, 0);
  assert.equal(dq.rows[0].is_disqualified, true);
});

test("YTD leaderboard and pool summary roll up across quarters", async () => {
  const horse = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true");
  await insertOfficialStart({
    horse,
    raceDate: "2027-04-12",
    trackCode: "DED",
    trackName: "Delta Downs",
    raceNumber: 3,
    raceType: "trial",
    finish: 2,
    field: 8,
  });
  await db.query(
    "insert into challenge_fee_ledger(quarter_id,kind,amount,paid_on) values ('2027-Q2','quarterly_sustaining',500,'2027-04-01')",
  );
  await syncStayblzResults({ from: "2027-01-01", to: "2027-12-31" });

  const q1 = await fetch(origin + "/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  const ytd = await fetch(origin + "/api/challenge/leaderboard?period=ytd&quarter=2027-Q1&division=2YO_CG");
  const named = await fetch(origin + "/api/challenge/leaderboard?quarter=2027-YTD&division=2YO_CG");
  const pool = await fetch(origin + "/api/challenge/pool-summary?period=ytd&quarter=2027-Q2");
  assert.equal(q1.status, 200);
  assert.equal(ytd.status, 200);
  assert.equal(named.status, 200);
  assert.equal(pool.status, 200);
  const q1Body = await q1.json();
  const ytdBody = await ytd.json();
  const namedBody = await named.json();
  const poolBody = await pool.json();
  const q1Horse = q1Body.horses.find((row) => row.horseId === horse.horse_id);
  const ytdHorse = ytdBody.horses.find((row) => row.horseId === horse.horse_id);
  assert.equal(ytdBody.quarter, "2027-YTD");
  assert.equal(namedBody.period, "ytd");
  assert.ok(ytdHorse.totalPoints >= (q1Horse?.totalPoints ?? 0));
  assert.equal(poolBody.quarter, "2027-YTD");
  assert.ok(poolBody.grossInflows > 0);
  assert.ok(poolBody.quartersIncluded.includes("2027-Q1"));
  assert.ok(poolBody.quartersIncluded.includes("2027-Q2"));
});

test("admin cron defaults to Stayblz source and missing schema stays safe", async () => {
  const sync = await fetch(origin + "/api/challenge/cron/equibase-sync", {
    method: "POST",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ raceDate: "2027-03-28" }),
  });
  const body = await sync.json();
  assert.equal(sync.status, 200);
  assert.equal(body.source, "merged");
  assert.ok(Array.isArray(body.sources));
  assert.ok(body.sources.some((row) => row.source === "stayblz" && row.status === "ok"));
  assert.ok(body.sources.some((row) => row.source === "equibase" && row.status === "skipped"));

  const skipped = await refreshChallengeFromStayblz({ raceDate: "2027-03-28" });
  assert.ok(skipped === null || skipped.source === "stayblz");
});

test("admin cron period=ytd syncs the full year instead of yesterday", async () => {
  const horse = await nominatedHorse("n.status='eligible' and n.qtr_sustaining_paid=true");
  await insertOfficialStart({
    horse,
    raceDate: "2027-04-18",
    trackCode: "EVD",
    trackName: "Evangeline Downs",
    raceNumber: 6,
    raceType: "allowance",
    finish: 1,
    field: 8,
  });

  const sync = await fetch(origin + "/api/challenge/cron/equibase-sync", {
    method: "POST",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ source: "stayblz", period: "ytd", quarter: "2027-YTD" }),
  });
  const body = await sync.json();
  assert.equal(sync.status, 200);
  assert.equal(body.source, "stayblz");
  assert.equal(body.from, "2027-01-01");
  assert.equal(body.to, "2027-12-31");
  assert.ok(body.matched >= 1);

  const rows = await db.query(
    "select count(*)::int as n, max(points_awarded)::float as pts from challenge_race_results where horse_id=$1 and race_date='2027-04-18' and track_code='EVD' and race_number=6",
    [horse.horse_id],
  );
  assert.equal(rows.rows[0].n, 1);
  assert.ok(rows.rows[0].pts > 0);
});
