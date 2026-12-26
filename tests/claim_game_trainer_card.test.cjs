const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const card = require("../dist/lib/claimGameTrainerCard");

const jay = "c3333333-3333-4333-8333-333333333333";
const todd = "d4444444-4444-4444-8444-444444444444";
const rival = "e5555555-5555-4555-8555-555555555555";
let database, db, server, origin, admin, today, soon, past;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  past = game.addDays(today, -10);
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [
    jay, "jay-trainer-card@example.test",
    todd, "todd-trainer-card@example.test",
    rival, "rival-trainer-card@example.test",
  ]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-trainer-card@example.test", "Jay", "Admin"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, racing_role='trainer' where id=$1", [todd, "todd-trainer-card@example.test", "Todd", "Pletcher"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, racing_role='owner' where id=$1", [rival, "rival-trainer-card@example.test", "Jose", "Jimenez"]);
  admin = auth.createSession({ id: jay, username: "jay-trainer-card@example.test", displayName: "Jay Admin", role: "admin", email: "jay-trainer-card@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  card.forgetClaimTrainerCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { who = admin } = {}) {
  const headers = { "User-Agent": "StayblzTest/1" };
  if (who) headers.Authorization = "Bearer " + who;
  const response = await fetch(origin + path, { headers });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data };
}

async function seedFinish({ date, slug, track, race, horse, trainer, position, claim, raceClass }) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, $2, $3, $4, $5, $6, 'us', 'closed')
     on conflict do nothing`,
    [date, slug, race, track, raceClass || "Claiming", claim ? `$${claim}` : null],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched, position, claim)
     values ('gallops', $1, $2, $3, $4, $5, $6, false, $7, $8)`,
    [date, slug, race, "gallops|" + horse.toLowerCase(), horse, trainer, position, claim ?? null],
  );
}

async function seedUpcoming({ date, slug, track, race, horse, trainer, claiming }) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status, start_time, timezone)
     values ('gallops', $1, $2, $3, $4, $5, $6, 'us', 'open', $7, 'America/New_York')`,
    [date, slug, race, track, claiming ? `Claiming ${claiming}` : "Allowance", claiming || null, date + "T20:00:00Z"],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, trainer_name, scratched, sex, age, sire, dam)
     values ('gallops', $1, $2, $3, $4, $5, $6, false, 'filly', 4, 'Sire', 'Dam')`,
    [date, slug, race, "gallops|" + horse.toLowerCase(), horse, trainer],
  );
}

test("trainer name matching keeps middle initials apart and joins a missing middle name", () => {
  assert.equal(card.trainersMatch("Todd Pletcher", "Todd A. Pletcher"), true);
  assert.equal(card.trainersMatch("Todd A Pletcher", "Todd Pletcher"), true);
  assert.equal(card.trainersMatch("Jose L Jimenez", "Jose M Jimenez"), false);
  assert.equal(card.trainersMatch("Saffie A Joseph (Jnr)", "Saffie A Joseph Jr"), true);
  assert.equal(card.tracksMatchTrainer("Parx", "Parx Racing"), true);
  assert.equal(card.tracksMatchTrainer("Laurel Park", "Pimlico"), false);
});

test("signed-out visitors cannot read a trainer card", async () => {
  const signedOut = await call("/api/claim-game/trainer-card?trainer=Todd%20Pletcher&track=Laurel%20Park", { who: "" });
  assert.equal(signedOut.status, 401);
});

test("trainer card requires a trainer and a track", async () => {
  const missingTrainer = await call("/api/claim-game/trainer-card?track=Laurel%20Park");
  assert.equal(missingTrainer.status, 400);
  assert.equal(missingTrainer.data.code, "trainer_required");
  const missingTrack = await call("/api/claim-game/trainer-card?trainer=Todd%20Pletcher");
  assert.equal(missingTrack.status, 400);
  assert.equal(missingTrack.data.code, "track_required");
});

test("an unknown trainer returns empty stats, no pool horses, and no Stayblz match", async () => {
  card.forgetClaimTrainerCache();
  const empty = await call("/api/claim-game/trainer-card?trainer=Nobody%20Trainer&track=Laurel%20Park");
  assert.equal(empty.status, 200);
  assert.equal(empty.data.trackStats.starts, 0);
  assert.equal(empty.data.trackStats.winPct, null);
  assert.equal(empty.data.overallStats.starts, 0);
  assert.deepEqual(empty.data.poolHorses, []);
  assert.equal(empty.data.stayblz.matched, false);
  assert.equal(empty.data.stayblz.canMessage, false);
  assert.equal(empty.data.stayblz.userId, null);
  assert.equal("email" in empty.data.stayblz, false);
});

test("trainer card returns track stats, other pool horses, and a Stayblz match without private fields", async () => {
  card.forgetClaimTrainerCache();
  game.clearClaimBoardCache();
  await seedFinish({ date: past, slug: "laurel", track: "Laurel Park", race: 3, horse: "Laurel Winner", trainer: "Todd A. Pletcher", position: 1, claim: 20000, raceClass: "Claiming $20,000" });
  await seedFinish({ date: past, slug: "laurel", track: "Laurel Park", race: 4, horse: "Laurel Place", trainer: "Todd A Pletcher", position: 2, claim: 16000, raceClass: "Claiming $16,000" });
  await seedFinish({ date: past, slug: "laurel", track: "Laurel Park", race: 5, horse: "Laurel Also", trainer: "Todd Pletcher", position: 5, claim: 12000, raceClass: "Claiming $12,000" });
  await seedFinish({ date: past, slug: "pimlico", track: "Pimlico", race: 2, horse: "Pimlico Win", trainer: "Todd A Pletcher", position: 1, claim: null, raceClass: "Allowance" });
  await seedUpcoming({ date: soon, slug: "laurel", track: "Laurel Park", race: 6, horse: "Claim Target", trainer: "Todd Pletcher", claiming: "$25,000" });
  await seedUpcoming({ date: soon, slug: "laurel", track: "Laurel Park", race: 7, horse: "Second Claim", trainer: "Todd A. Pletcher", claiming: "$15,000" });
  await seedUpcoming({ date: soon, slug: "laurel", track: "Laurel Park", race: 8, horse: "Other Barn", trainer: "Jamie Ness", claiming: "$10,000" });

  const found = await call("/api/claim-game/trainer-card?trainer=Todd%20Pletcher&track=Laurel%20Park");
  assert.equal(found.status, 200);
  assert.equal(found.data.requestedTrainer, "Todd Pletcher");
  assert.equal(found.data.matchedTrack, "Laurel Park");
  assert.equal(found.data.trackStats.starts, 3);
  assert.equal(found.data.trackStats.wins, 1);
  assert.equal(found.data.trackStats.places, 2);
  assert.equal(found.data.trackStats.winPct, 33.3);
  assert.equal(found.data.trackStats.itmPct, 66.7);
  assert.equal(found.data.trackStats.claimingStarts, 3);
  assert.equal(found.data.overallStats.starts, 4);
  assert.equal(found.data.overallStats.wins, 2);
  assert.equal(found.data.poolHorses.length, 2);
  assert.deepEqual(found.data.poolHorses.map((row) => row.horseName).sort(), ["Claim Target", "Second Claim"]);
  for (const horse of found.data.poolHorses) {
    assert.equal(horse.track, "Laurel Park");
    assert.equal(typeof horse.raceNumber, "number");
    assert.equal(horse.raceDate, soon);
    assert.equal(horse.claimingPrice > 0, true);
    assert.equal(typeof horse.horseKey, "string");
    assert.match(horse.horseLink, /^https:\/\/stayblz-app.com\/h\//);
    assert.match(horse.profilePath, /^\/h\//);
  }
  assert.equal(found.data.stayblz.matched, true);
  assert.equal(found.data.stayblz.userId, todd);
  assert.equal(found.data.stayblz.profileId, todd);
  assert.equal(found.data.stayblz.displayName, "Todd Pletcher");
  assert.equal(found.data.stayblz.handle, null);
  assert.equal(found.data.stayblz.profilePath, "/community/people/" + todd);
  assert.equal(found.data.stayblz.messagePath, "/community/people/" + todd);
  assert.equal(found.data.stayblz.chatStartPath, "/api/messages/people/" + todd + "/chat");
  assert.equal(found.data.stayblz.canMessage, true);
  assert.equal(found.data.stayblz.email, undefined);
  assert.equal(JSON.stringify(found.data).includes("todd-trainer-card@example.test"), false);
});

test("a trainer with no Stayblz account stays unmatched", async () => {
  card.forgetClaimTrainerCache();
  const missed = await call("/api/claim-game/trainer-card?trainer=Jamie%20Ness&track=Laurel%20Park");
  assert.equal(missed.status, 200);
  assert.equal(missed.data.stayblz.matched, false);
  assert.equal(missed.data.stayblz.canMessage, false);
  assert.equal(missed.data.poolHorses.some((row) => row.horseName === "Other Barn"), true);
});

test("track trainers pin Stayblz-active rows first and rank the rest by track claiming stats", async () => {
  const previous = process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
  process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";
  card.forgetClaimTrainerCache();
  try {
    await seedFinish({ date: past, slug: "laurel", track: "Laurel Park", race: 9, horse: "Ness Win", trainer: "Jamie Ness", position: 1, claim: 10000, raceClass: "Claiming $10,000" });
    await seedFinish({ date: past, slug: "laurel", track: "Laurel Park", race: 10, horse: "Ness Place", trainer: "Jamie Ness", position: 3, claim: 8000, raceClass: "Claiming $8,000" });
    await seedUpcoming({ date: soon, slug: "laurel", track: "Laurel Park", race: 11, horse: "Drawer Horse", trainer: "Quiet Trainer", claiming: "$7,500" });
    const listed = await call("/api/claim-game/track-trainers?track=Laurel%20Park");
    assert.equal(listed.status, 200);
    const names = listed.data.trainers.map((row) => row.name);
    assert.equal(listed.data.trainers[0].stayblzMatched, true);
    assert.equal(listed.data.trainers[0].stayblzActive, true);
    assert.equal(listed.data.trainers[0].messageable, true);
    assert.equal(listed.data.trainers[0].stayblz.userId, todd);
    assert.equal(listed.data.stayblzActiveCount, 1);
    const ness = listed.data.trainers.find((row) => row.name === "Jamie Ness");
    const quiet = listed.data.trainers.find((row) => row.name === "Quiet Trainer");
    assert.equal(ness.stayblzMatched, false);
    assert.equal(ness.trackStats.claimingStarts, 2);
    assert.equal(ness.trackStats.wins, 1);
    assert.equal(quiet.trackStats.starts, 0);
    assert.equal(names.indexOf("Jamie Ness") < names.indexOf("Quiet Trainer"), true);
    for (const row of listed.data.trainers) {
      assert.equal(row.phone, null);
      assert.equal(row.email, null);
      assert.equal(row.website, null);
      assert.equal(row.contactOnFile, false);
      assert.equal(typeof row.trackStats.starts, "number");
    }
  } finally {
    if (previous == null) delete process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS;
    else process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = previous;
  }
});

test("Claim Game picks carry inline trainer track stats and Stayblz match flags", async () => {
  card.forgetClaimTrainerCache();
  game.clearClaimBoardCache();
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200);
  const target = [...(picks.data.picks || []), ...(picks.data.nearMisses || [])].find((row) => row.horseName === "Claim Target");
  assert.ok(target, "Claim Target should be in this week's picks pool");
  assert.equal(target.trainerStayblzMatched, true);
  assert.equal(target.trainerStayblz.userId, todd);
  assert.equal(target.trainerTrackStats.starts, 3);
  assert.equal(target.trainerTrackStats.winPct, 33.3);
  const board = await call("/api/claim-game/board?days=14&limit=50");
  assert.equal(board.status, 200);
  const listed = (board.data.entries || []).find((row) => row.horseName === "Claim Target");
  assert.ok(listed);
  assert.equal(listed.trainerStayblzMatched, true);
  assert.equal(listed.trainerTrackStats.claimingStarts, 3);
});
