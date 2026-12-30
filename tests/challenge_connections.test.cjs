const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { accountDisplayName, firstConnectionName } = require("../dist/lib/challenge/connections");

let database, db, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const res = await fetch(origin + path, { headers: { authorization: "Bearer " + token } });
  return { status: res.status, body: await res.json() };
}

function connectionFields(row) {
  for (const field of ["ownerName", "breederName", "stallionFarmName", "trainerName", "jockeyName", "earnedPayout"]) {
    assert.ok(field in row, `missing ${field}`);
  }
  assert.equal(typeof row.earnedPayout, "number");
}

test("connection name helpers keep the first stored value and drop blanks", () => {
  assert.equal(firstConnectionName("  ", null, "Riley Hart"), "Riley Hart");
  assert.equal(firstConnectionName("", "   "), null);
  assert.equal(accountDisplayName({ first_name: "Riley", last_name: "Hart" }), "Riley Hart");
  assert.equal(accountDisplayName({ first_name: "", last_name: "" }), null);
});

test("leaderboard and horse profile default missing optional records cleanly", async () => {
  const board = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  assert.equal(board.status, 200);
  assert.ok(board.body.horses.length >= 1);
  const horse = board.body.horses[0];
  connectionFields(horse);
  const owner = (
    await db.query(
      `select a.first_name, a.last_name
       from owner_horses h join accounts a on a.id = h.owner_id
       where h.id = $1`,
      [horse.horseId],
    )
  ).rows[0];
  const ownerName = `${owner.first_name} ${owner.last_name}`.trim();
  assert.equal(horse.ownerName, ownerName);
  assert.equal(horse.breederName, ownerName);
  assert.equal(horse.stallionFarmName, null);
  assert.equal(horse.trainerName, null);
  assert.equal(horse.jockeyName, null);
  assert.equal(horse.earnedPayout, 0);

  const profile = await get(`/api/challenge/horses/${horse.horseId}?quarter=2027-Q1`);
  assert.equal(profile.status, 200);
  connectionFields(profile.body);
  assert.equal(profile.body.ownerName, ownerName);
  assert.equal(profile.body.stallionFarmName, null);
  assert.equal(profile.body.trainerName, null);
  assert.equal(profile.body.jockeyName, null);
  assert.equal(profile.body.earnedPayout, 0);
  assert.equal(typeof profile.body.projectedPayout, "number");
  assert.ok(Array.isArray(profile.body.races));
});

test("quarterly and YTD responses fill stakeholder names and locked or disbursed payouts", async () => {
  const board = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  const horse = board.body.horses[0];
  const nomination = (
    await db.query(
      `select n.horse_id, n.sire_slot_id, s.stallion_name, h.owner_id, h.name
       from challenge_nominations n
       join challenge_stallion_slots s on s.id = n.sire_slot_id
       join owner_horses h on h.id = n.horse_id
       where n.horse_id = $1`,
      [horse.horseId],
    )
  ).rows[0];

  await db.query("update owner_horses set trainer=$2 where id=$1", [horse.horseId, "Barn Trainer"]);
  const farm = (
    await db.query(
      "insert into stallion_farms(name,name_key,origin,location,region) values ('Lazy E Ranch','lazy e ranch','platform','Guthrie','US-OK') returning id",
    )
  ).rows[0];
  await db.query(
    `insert into stallions(owner_id,owner_name,owner_confirmed_at,claimed,status,name,breed,farm,farm_id,location,region,season_year,published_at)
     values ($1,'Riley Hart',now(),true,'published',$2,'quarter_horse','Lazy E Ranch',$3,'Guthrie, OK','US-OK',2027,now())`,
    [nomination.owner_id, nomination.stallion_name, farm.id],
  );
  await db.query(
    `insert into challenge_ownership_verifications
      (claimant_user_id,horse_id,role,proof_document_type,document_reference,legal_entity_name,verification_status)
     values ($1,$2,'owner','aqha_registration','QH-TEST-1','Hart Racing LLC','verified')`,
    [nomination.owner_id, horse.horseId],
  );

  const jockey = (await db.query("insert into racing_people(name,kind,country) values ('Luis Saez','jockey','US') returning id")).rows[0];
  const trainer = (await db.query("insert into racing_people(name,kind,country) values ('Todd Fincher','trainer','US') returning id")).rows[0];
  const racingHorse = (
    await db.query(
      "insert into racing_horses(name,country,sire,breeder,breed) values ($1,'US',$2,'Hart Farm','quarter_horse') returning id",
      [nomination.name, nomination.stallion_name],
    )
  ).rows[0];
  const track = (
    await db.query(
      "insert into racing_tracks(code,name,country,breed) values('LA','Los Alamitos','US','quarter_horse') on conflict (code) do update set name=excluded.name returning id",
    )
  ).rows[0];
  const lastRace = horse.lastRace?.date ?? "2027-03-20";
  const day = (
    await db.query(
      `insert into racing_days(track_id,race_date,status,published_at)
       values($1,$2,'published',now())
       on conflict (track_id, race_date) do update set status='published', published_at=now()
       returning id`,
      [track.id, lastRace],
    )
  ).rows[0];
  const race = (
    await db.query(
      `insert into racing_races(day_id,race_number,race_type,distance_value,surface,status,breed)
       values($1,1,'allowance',6.0,'dirt','official','quarter_horse')
       on conflict (day_id, race_number) do update set status='official'
       returning id`,
      [day.id],
    )
  ).rows[0];
  await db.query(
    `insert into racing_runners(race_id,horse_id,program_number,jockey_id,trainer_id,finish_position)
     values ($1,$2,'1',$3,$4,1)
     on conflict (race_id, horse_id) do update set jockey_id=excluded.jockey_id, trainer_id=excluded.trainer_id, finish_position=1`,
    [race.id, racingHorse.id, jockey.id, trainer.id],
  );

  await db.query(
    "update challenge_quarterly_payouts set payout_status='locked', total_award=1250.50 where horse_id=$1 and quarter_id='2027-Q1'",
    [horse.horseId],
  );
  const q1Payout = (
    await db.query("select division, rank from challenge_quarterly_payouts where horse_id=$1 and quarter_id='2027-Q1'", [horse.horseId])
  ).rows[0];
  if (q1Payout) {
    await db.query(
      `insert into challenge_quarterly_payouts
        (quarter_id,division,horse_id,rank,purse_weight_pct,total_award,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status)
       values ('2027-Q2',$1,$2,1,35,400,320,40,40,0,0,'disbursed')
       on conflict (quarter_id, division, horse_id) do update set payout_status='disbursed', total_award=400`,
      [q1Payout.division, horse.horseId],
    );
  }

  const quarterly = await get("/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG");
  const quarterlyHorse = quarterly.body.horses.find((row) => row.horseId === horse.horseId);
  assert.ok(quarterlyHorse);
  assert.equal(quarterlyHorse.ownerName, "Hart Racing LLC");
  const breeder = (
    await db.query(
      `select a.first_name, a.last_name
       from challenge_nominations n join accounts a on a.id = n.breeder_user_id
       where n.horse_id = $1`,
      [horse.horseId],
    )
  ).rows[0];
  assert.equal(quarterlyHorse.breederName, `${breeder.first_name} ${breeder.last_name}`.trim());
  assert.equal(quarterlyHorse.stallionFarmName, "Lazy E Ranch");
  assert.equal(quarterlyHorse.trainerName, "Todd Fincher");
  assert.equal(quarterlyHorse.jockeyName, "Luis Saez");
  assert.equal(quarterlyHorse.earnedPayout, 1250.5);
  assert.equal(quarterlyHorse.rank, horse.rank);
  assert.equal(typeof quarterlyHorse.projectedPayout, "number");

  const profile = await get(`/api/challenge/horses/${horse.horseId}?quarter=2027-Q1`);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.ownerName, "Hart Racing LLC");
  assert.equal(profile.body.breederName, `${breeder.first_name} ${breeder.last_name}`.trim());
  assert.equal(profile.body.stallionFarmName, "Lazy E Ranch");
  assert.equal(profile.body.trainerName, "Todd Fincher");
  assert.equal(profile.body.jockeyName, "Luis Saez");
  assert.equal(profile.body.earnedPayout, 1250.5);

  const ytd = await get("/api/challenge/leaderboard?period=ytd&division=2YO_CG");
  assert.equal(ytd.status, 200);
  assert.equal(ytd.body.period, "ytd");
  const ytdHorse = ytd.body.horses.find((row) => row.horseId === horse.horseId);
  assert.ok(ytdHorse);
  assert.equal(ytdHorse.ownerName, "Hart Racing LLC");
  assert.equal(ytdHorse.stallionFarmName, "Lazy E Ranch");
  assert.equal(ytdHorse.trainerName, "Todd Fincher");
  assert.equal(ytdHorse.jockeyName, "Luis Saez");
  assert.equal(ytdHorse.earnedPayout, q1Payout ? 1650.5 : 1250.5);

  const ytdProfile = await get(`/api/challenge/horses/${horse.horseId}?quarter=2027-YTD`);
  assert.equal(ytdProfile.status, 200);
  assert.equal(ytdProfile.body.earnedPayout, q1Payout ? 1650.5 : 1250.5);
  assert.equal(ytdProfile.body.ownerName, "Hart Racing LLC");
});
