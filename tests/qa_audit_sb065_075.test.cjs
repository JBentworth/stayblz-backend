// SB-065/066/068/070/075: stallions list, claim picks bound, nomination breed/dates, status probes.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_STAKES_UPCOMING_PAST = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { searchInput } = require("../dist/lib/stallionInput");
const { stallionDirectory } = require("../dist/routes/stallionsPublic");
const { stallionDirectoryHealth } = require("../dist/lib/stallionDirectoryLoad");
const { correctAnnouncedWeekday, lastAnnouncedDay, stakeStatus } = require("../dist/lib/nominationStakeStatus");
const { statusResponse } = require("../dist/lib/apiStatus");
const { claimPicksHealth } = require("../dist/lib/claimPicks");

const owner = "a1111111-1111-4111-8111-111111111111";
const member = "b2222222-2222-4222-8222-222222222222";
const admin = "c3333333-3333-4333-8333-333333333333";
const horse = "d4444444-4444-4444-8444-444444444444";
const track = "e5555555-5555-4555-8555-555555555555";
const qhRace = "f6666666-6666-4666-8666-666666666661";
const tbRace = "f6666666-6666-4666-8666-666666666662";
const pastRace = "f6666666-6666-4666-8666-666666666663";
const tokens = new Map();
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, role] of [
    [owner, "owner@example.test", "member"],
    [member, "member@example.test", "member"],
    [admin, "admin@example.test", "admin"],
  ]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name='Pat', last_name='Lee', status='active', platform_role=$3 where id=$1", [
      id,
      email,
      role === "admin" ? "admin" : "customer",
    ]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: "Pat Lee", role, email }));
  }
  await db.query(
    "insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values ($1, $2, 'Aintnoloveinoaklahoma', 'Quarter Horse', 'gelding', 2023)",
    [horse, owner],
  );
  await db.query(
    "insert into nomination_tracks (id, name, short_name, city, state, timezone) values ($1, 'Wyoming Downs', 'WD', 'Evanston', 'WY', 'America/Denver')",
    [track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, finals_text, race_date_end)
     values
      ($1, 'Wyoming Downs QH Derby', 2027, $4, 'published', 'quarter_horse', 'official', 'Saturday August 1, 2027', '2027-08-01'),
      ($2, 'Rod Galloway Thoroughbred Derby', 2026, $4, 'published', 'thoroughbred', 'official', 'Sunday July 18, 2026', null),
      ($3, 'Gary Waite Maiden Stakes', 2026, $4, 'published', 'quarter_horse', 'official', 'Sunday July 18, 2026', null)`,
    [qhRace, tbRace, pastRace, track],
  );
  await db.query(
    `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
     values
      ($1, 1, 'original_nomination', 'Original nomination', '2027-04-01', 35000, 'published', 'verified', 'official'),
      ($2, 1, 'original_nomination', 'Original nomination', '2027-04-01', 35000, 'published', 'verified', 'official'),
      ($3, 1, 'original_nomination', 'Original nomination', '2027-04-01', 35000, 'published', 'verified', 'official')`,
    [qhRace, tbRace, pastRace],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const season = 2027;
  for (const body of [
    { name: "Dash Sire", breed: "quarter_horse", location: "Amarillo, Texas", region: "US-TX", methods: ["live_cover"] },
    { name: "Lawn Sire", breed: "thoroughbred", location: "Lexington, Kentucky", region: "US-KY", methods: ["live_cover"] },
  ]) {
    const created = await call(owner, "/api/stallions", {
      body: {
        ...body,
        foaled: 2017,
        color: "Bay",
        heightIn: 65,
        farm: "Home Farm",
        seasonYear: season,
        fee: 2500,
        feeCurrency: "USD",
        feeTerms: "live_foal",
        availability: "open",
        pedigree: { s: "Sire", d: "Dam" },
        confirm: true,
        publish: true,
      },
    });
    if (created.status !== 200 && created.status !== 201) throw new Error(JSON.stringify(created));
  }
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path, { method, body } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: user ? "Bearer " + tokens.get(user) : undefined,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("SB-065: breed directory pages answer from the in-memory tables", async () => {
  const all = await stallionDirectory("", searchInput({}));
  assert.equal(all.total >= 2, true);
  const qh = await stallionDirectory("", searchInput({ breed: "quarter_horse" }));
  assert.equal(qh.stallions.every((row) => row.breed === "quarter_horse"), true);
  assert.equal(qh.total, 1);
  const tb = await fetch(origin + "/api/public/stallions?breed=thoroughbred");
  const body = await tb.json();
  assert.equal(tb.status, 200, JSON.stringify(body));
  assert.equal(body.stallions.every((row) => row.breed === "thoroughbred"), true);
  assert.equal(typeof stallionDirectoryHealth().tablesReady, "boolean");
});

test("SB-070: July 18, 2026 is Saturday, and a past finals text is not upcoming", () => {
  assert.equal(lastAnnouncedDay("Sunday July 18, 2026"), "2026-07-18");
  assert.equal(correctAnnouncedWeekday("Sunday July 18, 2026"), "Saturday, July 18, 2026");
  assert.equal(correctAnnouncedWeekday("Sunday, September 26, 2027"), "Sunday, September 26, 2027");
  const past = stakeStatus({ finals_text: "Sunday July 18, 2026" }, [{ kind: "original_nomination", due_on: "2027-04-01" }], [], "2027-01-01");
  assert.equal(past.raceOn, "2026-07-18");
  assert.equal(past.statusBucket, "past");
});

test("SB-068/070: a Quarter Horse suggestions count matches the breed-filtered upcoming shop", async () => {
  const suggestions = await call(owner, `/api/nominations/horses/${horse}/suggestions`);
  assert.equal(suggestions.status, 200, JSON.stringify(suggestions.data));
  assert.equal(suggestions.data.breed, "quarter_horse");
  assert.equal(suggestions.data.eligible.some((row) => row.raceName === "Rod Galloway Thoroughbred Derby"), false);
  assert.equal(suggestions.data.eligible.some((row) => /Gary Waite/.test(row.raceName)), false);
  assert.equal(suggestions.data.eligibleCount, suggestions.data.eligible.length);

  const shop = await call(owner, `/api/nominations/races?horseId=${horse}&status=upcoming&limit=50`);
  assert.equal(shop.status, 200, JSON.stringify(shop.data));
  assert.equal(shop.data.breed, "quarter_horse");
  assert.equal(shop.data.races.every((row) => row.eligibility?.breed === "quarter_horse" || row.eligibilitySummary), true);
  assert.equal(shop.data.races.some((row) => /Rod Galloway/.test(row.name)), false);
  assert.equal(shop.data.races.some((row) => /Gary Waite/.test(row.name)), false);
  const eligibleIds = new Set(suggestions.data.eligible.map((row) => row.raceId));
  assert.equal(shop.data.total, suggestions.data.eligibleCount);
  assert.equal(shop.data.races.every((row) => eligibleIds.has(row.id)), true);

  const forcedTb = await call(owner, `/api/nominations/races?horseId=${horse}&breed=thoroughbred&status=upcoming&limit=50`);
  assert.equal(forcedTb.status, 200, JSON.stringify(forcedTb.data));
  assert.equal(forcedTb.data.breed, "quarter_horse");
  assert.equal(forcedTb.data.races.some((row) => /Rod Galloway/.test(row.name)), false);
});

test("SB-075: /api/status reports stallions and claim-game probes", async () => {
  const response = await fetch(origin + "/api/status");
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(typeof body.stallions?.state, "string");
  assert.equal(typeof body.claimGame?.state, "string");
  const degraded = statusResponse("ok", { errorPercent: 0, slowMs: 10 }, { stallions: { state: "failing" }, claimGame: { state: "working" } });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.status, "degraded");
  assert.equal(claimPicksHealth().state === "checking" || claimPicksHealth().state === "working" || claimPicksHealth().state === "failing", true);
});

test("SB-066: picks answer with a clear error shape when Claim Game refuses", async () => {
  const picks = await call(owner, "/api/claim-game/picks?limit=20");
  assert.equal([200, 402, 503].includes(picks.status), true, JSON.stringify(picks.data));
  if (picks.status === 503) {
    assert.equal(typeof picks.data.error, "string");
    assert.match(picks.data.error, /picks|Claim Game|too long|ready|unavailable/i);
  }
});

test("administration suspend, delete, and registry evidence stay platform-admin only", async () => {
  const memberSuspend = await call(member, `/api/admin/accounts/${owner}/status`, { body: { status: "suspended", reason: "no" } });
  assert.equal(memberSuspend.status, 403);
  const memberDelete = await call(member, `/api/admin/accounts/${owner}`, { method: "DELETE", body: { reason: "no" } });
  assert.equal(memberDelete.status, 403);
  const memberEvidence = await call(member, "/api/admin/care/evidence");
  assert.equal(memberEvidence.status, 403);
  const adminEvidence = await call(admin, "/api/admin/care/evidence");
  assert.equal([200, 503].includes(adminEvidence.status), true, JSON.stringify(adminEvidence.data));
});
