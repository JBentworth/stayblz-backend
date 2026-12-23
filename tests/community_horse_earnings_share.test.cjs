// Community horse earnings must not double when stored races overlap racing-data rows.
// Signed-in members open a visible community horse; signed-out shares stay on /h/.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { communityStatRows } = require("../dist/lib/communityHorses");
const { statsFromRaces } = require("../dist/lib/earningsRecord");
const { aboutFromStored, horseEarningsFromStored, ratesFromRecord } = require("../dist/lib/publicHorseFacts");
const index = require("../dist/lib/formFavIndex");

const owner = "a1111111-1111-4111-8111-111111111111";
const member = "b2222222-2222-4222-8222-222222222222";
const stranger = "c3333333-3333-4333-8333-333333333333";
const NOW = () => new Date("2026-12-23T17:00:00Z");
const RACES = [
  { date: "2026-12-01", track: "Churchill Downs", finish: 1, earnings: 50000 },
  { date: "2026-12-03", track: "Churchill Downs", finish: 2, earnings: 40000 },
  { date: "2026-12-05", track: "Keeneland", finish: 3, earnings: 35000 },
  { date: "2026-12-07", track: "Keeneland", finish: 4, earnings: 30000 },
  { date: "2026-12-09", track: "Oaklawn Park", finish: 1, earnings: 25000 },
  { date: "2026-12-11", track: "Oaklawn Park", finish: 5, earnings: 24200 },
  { date: "2026-12-13", track: "Fair Grounds", finish: 2, earnings: 30000 },
  { date: "2026-12-15", track: "Fair Grounds", finish: 6, earnings: 40000 },
  { date: "2026-12-17", track: "Aqueduct", finish: 3, earnings: 25000 },
  { date: "2026-12-19", track: "Aqueduct", finish: 7, earnings: 25000 },
];

let database, db, server, origin;
const tokens = new Map();

async function call(path, { who, method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(who ? { Authorization: "Bearer " + tokens.get(who) } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function savedDay(date, track, slug, raceNumber, finish) {
  return JSON.stringify({
    v: 1,
    date,
    code: "gallops",
    complete: true,
    money: true,
    meetings: [{
      track,
      slug,
      country: "us",
      races: [{
        number: raceNumber,
        name: "Allowance",
        status: "final",
        abandoned: false,
        runners: [{ name: "Anonymity", jockey: "J Rider", trainer: "T Trainer", number: 1, position: finish, scratched: false }],
      }],
    }],
  });
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, first] of [
    [owner, "owner@example.test", "Owner"],
    [member, "member@example.test", "Member"],
    [stranger, "stranger@example.test", "Stranger"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("select public.ensure_account($1)", [id]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Lane' where id=$1", [id, email, first]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: first + " Lane", role: "member", email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  index.setIndexStore(undefined);
  index.resetIndex();
  delete process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223;
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("stored races plus overlapping racing-data rows do not double earnings or the record", () => {
  const stored = RACES.map((race) => ({
    race_name: "Allowance",
    finish: race.finish,
    earnings_cents: race.earnings * 100,
    race_date: race.date + "T00:00:00.000Z",
    track: race.track,
  }));
  const racingData = [
    ...RACES.map((race) => ({
      race_name: "Allowance",
      finish: race.finish,
      earnings_cents: null,
      race_date: race.date,
      track: race.track.toUpperCase(),
    })),
    { race_name: "Allowance", finish: 4, earnings_cents: null, race_date: "2026-11-25", track: "Churchill Downs" },
  ];
  const doubled = statsFromRaces([...stored, ...stored]);
  assert.equal(doubled.earnings_cents, 64840000);
  const stats = statsFromRaces(communityStatRows(stored, [...stored, ...racingData]));
  assert.equal(stats.earnings_cents, 32420000);
  assert.notEqual(stats.earnings_cents, 64840000);
  assert.equal(stats.starts, 11);
  assert.equal(stats.wins, 2);
  assert.equal(stats.places, 2);
  assert.equal(stats.shows, 2);
});

test("community horse page keeps $324,200 when racing-data rows overlap the stored log", async () => {
  const created = await call("/api/community/horses", {
    who: owner,
    method: "POST",
    body: { name: "Anonymity", breed: "Thoroughbred", status: "racing", visibility: "members" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.horse.id;
  await db.query(
    "update owner_horses set formfav_name='Anonymity', formfav_code='gallops', formfav_key='gallops|anonymity', formfav_linked_at=now() where id=$1",
    [id],
  );
  for (const race of RACES) {
    const saved = await call(`/api/community/horses/${id}/records`, {
      who: owner,
      method: "POST",
      body: { raceDate: race.date, track: race.track, raceName: "Allowance", finish: race.finish, earnings: String(race.earnings), share: false },
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
  }

  const savedDays = new Map();
  RACES.forEach((race, i) => {
    const slug = race.track.toLowerCase().replace(/\s+/g, "-");
    savedDays.set(`gallops/${race.date}`, savedDay(race.date, race.track, slug, i + 1, race.finish));
  });
  savedDays.set(
    "gallops/2026-11-25",
    savedDay("2026-11-25", "Churchill Downs", "churchill-downs", 8, 4),
  );
  index.setIndexStore({
    get: async (key) => savedDays.get(key) ?? null,
    put: async () => {},
  });
  index.resetIndex(NOW);
  await index.refreshIndex();
  const linked = index.getHorse("Anonymity", "gallops");
  assert.ok(linked?.history?.length >= 10, "racing-data index should hold the overlapping starts");

  const page = await call(`/api/community/horses/${id}`, { who: owner });
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.horse.stats.earningsCents, 32420000);
  assert.notEqual(page.data.horse.stats.earningsCents, 64840000);
  assert.equal(page.data.horse.stats.starts, 11);
  assert.equal(page.data.horse.stats.wins, 2);
  assert.equal(page.data.horse.stats.places, 2);
  assert.equal(page.data.horse.stats.shows, 2);
  const extra = page.data.horse.records.find((row) => row.raceDate === "2026-11-25" || String(row.raceDate).slice(0, 10) === "2026-11-25");
  assert.ok(extra, "the extra racing-data start stays on the page");
  assert.equal(extra.earningsCents == null || extra.earningsCents === 0, true);

  const ff = formfavShareId({ code: "gallops", name: "Anonymity" });
  const signedOut = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`);
  assert.equal(signedOut.status, 200, JSON.stringify(signedOut.data));
  assert.match(signedOut.data.profilePath, /^\/h\//);
  assert.equal(JSON.stringify(signedOut.data).includes(id), false);

  const signedIn = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`, { who: member });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.data));
  assert.equal(signedIn.data.profilePath, `/community/horses/${id}?promptFollow=1`);

  await db.query("update owner_horses set visibility='private' where id=$1", [id]);
  const hidden = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`, { who: member });
  assert.equal(hidden.status, 200);
  assert.match(hidden.data.profilePath, /^\/h\//);
  assert.equal(JSON.stringify(hidden.data).includes(id), false);

  const ownerShare = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`, { who: owner });
  assert.equal(ownerShare.data.profilePath, `/community/horses/${id}?promptFollow=1`);

  await db.query("update owner_horses set visibility='followers' where id=$1", [id]);
  const blocked = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`, { who: stranger });
  assert.match(blocked.data.profilePath, /^\/h\//);
  await db.query("insert into community_follows (follower_id, followee_id) values ($1, $2)", [stranger, owner]);
  const followed = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`, { who: stranger });
  assert.equal(followed.data.profilePath, `/community/horses/${id}?promptFollow=1`);

  await db.query("update owner_horses set visibility='members' where id=$1", [id]);
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ('2026-12-26', 'gallops', 'churchill-downs', 'us', 'Churchill Downs',
      '[{"number":4,"runners":[{"number":1,"name":"Anonymity","trainer":"T Trainer","barrier":1}]}]'::jsonb)`,
  );
  const searchOut = await call("/api/search/upcoming-entries?q=Anonymity");
  if (searchOut.status === 200 && searchOut.data.results?.length) {
    assert.match(searchOut.data.results[0].profilePath, /^\/h\//);
    const searchIn = await call("/api/search/upcoming-entries?q=Anonymity", { who: member });
    assert.equal(searchIn.status, 200, JSON.stringify(searchIn.data));
    const hit = searchIn.data.results.find((row) => /anonymity/i.test(row.horseName));
    assert.ok(hit, JSON.stringify(searchIn.data));
    assert.equal(hit.profilePath, `/community/horses/${id}`);
  }
});

test("non-owner history exposes stored public facts and never copies a purse into horse earnings", async () => {
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize, details)
     values ('gallops|classic legacy', 'gallops', 'Classic Legacy', 'colt', 'Into Mischief', 'Distorted Legacy', '$12,000',
       '{"color":"Bay","damSire":"Distorted Humor","foaledYear":2020,"trainer":"Cipriano Contreras","about":"Classic Legacy is a Kentucky-bred colt who has raced at Oaklawn Park."}'::jsonb)`,
  );
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|classic legacy', 'gallops', 'Classic Legacy', '2026-05-24') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, distance, field_size, purse_amount) values ('2026-05-24', 'gallops', 'churchill-downs', 'Churchill Downs', 'us', 8, 'Allowance', '1600m', 8, 100000) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 3)", [race.id, horse.id]);

  const history = await call("/api/public/racing-horses/history?code=gallops&name=Classic%20Legacy");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.color, "Bay");
  assert.equal(history.data.sire, "Into Mischief");
  assert.equal(history.data.dam, "Distorted Legacy");
  assert.equal(history.data.damSire, "Distorted Humor");
  assert.equal(history.data.foalYear, 2020);
  assert.equal(history.data.trainer, "Cipriano Contreras");
  assert.match(history.data.about, /Kentucky-bred colt/);
  assert.equal(history.data.careerStats.starts, 1);
  assert.equal(history.data.careerStats.wins, 0);
  assert.equal(history.data.careerStats.places, 0);
  assert.equal(history.data.careerStats.shows, 1);
  assert.equal(history.data.winRate, 0);
  assert.equal(history.data.inTheMoneyPct, 100);
  const row = history.data.races.find((item) => item.date === "2026-05-24");
  assert.equal(row.race, "Allowance");
  assert.equal(row.raceNumber, 8);
  assert.equal(row.track, "Churchill Downs");
  assert.equal(row.finish, 3);
  assert.equal(row.purse, 100000);
  assert.equal(row.earnings, null);

  const ff = formfavShareId({ code: "gallops", name: "Classic Legacy" });
  const share = await call(`/api/public/horses/${encodeURIComponent(ff)}/share`);
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.sire, "Into Mischief");
  assert.equal(share.data.about, "Classic Legacy is a Kentucky-bred colt who has raced at Oaklawn Park.");
  assert.match(share.data.profilePath, /^\/h\//);

  assert.equal(aboutFromStored({ purse: 100000 }), null);
  assert.equal(horseEarningsFromStored({ details: { prizeMoney: null }, earnings: null }), null);
  assert.deepEqual(ratesFromRecord(10, 2, 2, 2), { winRate: 0.2, inTheMoneyPct: 60 });
});
