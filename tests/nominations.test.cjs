// Nominations calendar: the flag, horse access, suggestions, and once-only reminders.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_NOMINATIONS_CALENDAR;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { nominationsOn } = require("../dist/lib/features");
const { runNominationReminders } = require("../dist/lib/nominationReminders");
const { notifySettled } = require("../dist/lib/notify");
const { judge } = require("../dist/lib/nominationEligibility");

const owner = "a1111111-1111-4111-8111-111111111111";
const stranger = "b2222222-2222-4222-8222-222222222222";
const coowner = "c3333333-3333-4333-8333-333333333333";
const trainer = "d4444444-4444-4444-8444-444444444444";
const viewer = "e5555555-5555-4555-8555-555555555555";
const vet = "f6666666-6666-4666-8666-666666666666";
const colt = "11111111-1111-4111-8111-111111111111";
const mare = "22222222-2222-4222-8222-222222222222";
const track = "33333333-3333-4333-8333-333333333333";
const ageRace = "44444444-4444-4444-8444-444444444444";
const stateRace = "55555555-5555-4555-8555-555555555555";
const fillyRace = "66666666-6666-4666-8666-666666666666";
const foalRace = "77777777-7777-4777-8777-777777777777";
const ageDeadline = "88888888-8888-4888-8888-888888888888";
const draftDeadline = "99999999-9999-4999-8999-999999999999";
const stateDeadline = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const foalDeadline = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let database;
let db;
let server;
let origin;
let tokens;

function session(id, email, role = "member") {
  return auth.createSession({ id, username: email, displayName: email, role, email });
}

async function call(path, token, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [owner, "owner@example.test"],
    [stranger, "stranger@example.test"],
    [coowner, "coowner@example.test"],
    [trainer, "trainer@example.test"],
    [viewer, "viewer@example.test"],
    [vet, "vet@example.test"],
  ];
  for (const [id, email] of people) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("select public.ensure_account($1)", [id]);
  }
  await db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values
      ($1, $2, 'Fast Colt', 'Quarter Horse', 'colt', 2024),
      ($3, $2, 'Royal Mare', 'Quarter Horse', 'mare', 2018)`,
    [colt, owner, mare],
  );
  await db.query("update owner_horses set require_approval = true where id = $1", [mare]);
  await db.query(
    "insert into owner_horse_members (horse_id, account_id, status, accepted_at, invited_by) values ($1, $2, 'accepted', now(), $3)",
    [mare, coowner, owner],
  );
  for (const [id, type, access, horse] of [
    [trainer, "trainer", "edit_records", colt],
    [viewer, "trainer", "view", colt],
    [vet, "vet", "edit_records", colt],
  ]) {
    await db.query(
      `insert into care_providers (horse_id, provider_type, account_id, access, status, created_by, accepted_at)
       values ($1, $2, $3, $4, 'active', $5, now())`,
      [horse, type, id, access, owner],
    );
  }
  await db.query(
    "insert into nomination_reminder_prefs (account_id, enabled, days_before, remind_trainers) values ($1, false, '{14,5,1}', false), ($2, false, '{14,5,1}', false)",
    [trainer, viewer],
  );
  await db.query(
    "insert into nomination_tracks (id, name, short_name, city, state, timezone) values ($1, 'Los Alamitos', 'LA', 'Cypress', 'CA', 'America/Los_Angeles')",
    [track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label)
     values ($1, 'Two Year Old', 2026, $2, 'published', 'quarter_horse', 2, 2, 'official', '2026-12-01', 'Los Alamitos')`,
    [ageRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, state_bred, source_kind)
     values ($1, 'California Futurity', 2026, $2, 'published', 'quarter_horse', 2, 2, 'CA', 'official')`,
    [stateRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, eligibility_sexes, source_kind)
     values ($1, 'Filly Futurity', 2026, $2, 'published', 'quarter_horse', 2, 2, '{filly}', 'official')`,
    [fillyRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, foal_year_min, foal_year_max, nominates_unborn, source_kind)
     values ($1, '2027 Futurity', 2027, $2, 'published', 'quarter_horse', 2027, 2027, true, 'official')`,
    [foalRace, track],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values
      ($1, $2, 1, 'sustaining', 'Sustaining payment', '2026-12-29', 25000, 'published', 'verified', 'official', 'https://example.com/age', '2026-12-01'),
      ($3, $2, 2, 'late_payment', 'Not checked yet', '2026-12-30', 10000, 'draft', 'unverified', 'calendar_lead', '', null),
      ($4, $5, 1, 'original_nomination', 'Original nomination', '2026-12-22', 50000, 'published', 'verified', 'official', 'https://example.com/state', '2026-12-01'),
      ($6, $7, 1, 'original_nomination', 'Foal nomination', '2026-12-18', 75000, 'published', 'verified', 'official', 'https://example.com/foal', '2026-12-01')`,
    [ageDeadline, ageRace, draftDeadline, stateDeadline, stateRace, foalDeadline, foalRace],
  );
  await db.query("update nomination_deadlines set applies_to = 'foal_crop', foal_crop_year = 2027 where id = $1", [foalDeadline]);
  await db.query(
    `insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3)`,
    [colt, ageRace, owner],
  );
  const house = await db.query(
    "insert into auction_houses (name, slug, breed) values ('Test House', 'test-house', 'QH') returning id",
  );
  const sale = await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'QH', 't1', 'Test Sale', 2026, 'test') returning id",
    [house.rows[0].id],
  );
  const hip = await db.query(
    `insert into auction_hips (sale_id, breed, hip, in_foal_to, cover_date) values ($1, 'QH', '1', 'Dash', '2026-03-01') returning id`,
    [sale.rows[0].id],
  );
  await db.query(
    "insert into hip_matches (hip_id, owner_horse_id, score, method, confirmed) values ($1, $2, 1, 'name_year', true)",
    [hip.rows[0].id, mare],
  );
  tokens = {
    owner: session(owner, "owner@example.test"),
    stranger: session(stranger, "stranger@example.test"),
    coowner: session(coowner, "coowner@example.test"),
    trainer: session(trainer, "trainer@example.test"),
    viewer: session(viewer, "viewer@example.test"),
    vet: session(vet, "vet@example.test"),
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  const hidden = await call("/api/nominations/regions", tokens.owner);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.data.code, "route_not_found");
  const flagsOff = await call("/api/features");
  assert.equal(flagsOff.data.nominationsCalendar, false);
  process.env.FEATURE_NOMINATIONS_CALENDAR = "ON";
  assert.equal(nominationsOn(), false);
  assert.equal((await call("/api/nominations/regions", tokens.owner)).status, 404);
  process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
  assert.equal(nominationsOn(), true);
  assert.equal((await call("/api/nominations/regions")).status, 401);
  assert.equal((await call("/api/features")).data.nominationsCalendar, true);
});

after(async () => {
  delete process.env.FEATURE_NOMINATIONS_CALENDAR;
  for (const token of Object.values(tokens ?? {})) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("a stranger, a vet, and a view-only trainer follow horse access", async () => {
  assert.equal((await call(`/api/nominations/horses/${colt}`, tokens.stranger)).status, 404);
  const vetRead = await call(`/api/nominations/horses/${colt}`, tokens.vet);
  assert.equal(vetRead.status, 403);
  assert.equal(vetRead.data.code, "nomination_access");
  const look = await call(`/api/nominations/horses/${colt}`, tokens.viewer);
  assert.equal(look.status, 200);
  assert.equal(look.data.horse.name, "Fast Colt");
  const denied = await call(`/api/nominations/horses/${colt}/races/${stateRace}`, tokens.viewer, {
    method: "PUT",
    body: { status: "nominated" },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.code, "nomination_access");
});

test("a trainer with edit access can mark a horse nominated", async () => {
  const saved = await call(`/api/nominations/horses/${colt}/nominations/${stateRace}`, tokens.trainer, {
    method: "PUT",
    body: { status: "considering" },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.nomination.status, "considering");
});

test("a co-owner waits when the horse requires approval", async () => {
  const pending = await call(`/api/nominations/horses/${mare}/races/${foalRace}`, tokens.coowner, {
    method: "PUT",
    body: { status: "nominated", subject: "horse" },
  });
  assert.equal(pending.status, 202);
  assert.equal(pending.data.pending, true);
  const before = await db.query("select count(*)::int as n from horse_nominations where horse_id = $1 and race_id = $2", [mare, foalRace]);
  assert.equal(before.rows[0].n, 0);
  const accepted = await call(`/api/nominations/horses/${mare}/changes/${pending.data.change.id}/accept`, tokens.owner, { method: "POST" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.nomination.status, "nominated");
});

test("members see verified deadlines only", async () => {
  const detail = await call(`/api/nominations/races/${ageRace}`, tokens.owner);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.deadlines.length, 1);
  assert.equal(detail.data.deadlines[0].label, "Sustaining payment");
  assert.equal(detail.data.race.disclaimer, "As published, verify with the track.");
  assert.match(detail.data.race.provenance.line, /Source/);
  assert.equal(detail.data.deadlines[0].paySupported, false);
});

test("suggestions use foaling year and leave a missing state unknown", async () => {
  const body = await call(`/api/nominations/horses/${colt}/suggestions`, tokens.owner);
  assert.equal(body.status, 200);
  const eligible = body.data.eligible.find((row) => row.race.name === "Two Year Old");
  assert.ok(eligible);
  assert.equal(eligible.reasons.includes("Foaled 2024 -> 2-year-old race"), true);
  assert.equal(eligible.alreadyNominated, true);
  const unclear = body.data.unclear.find((row) => row.raceName === "California Futurity");
  assert.ok(unclear);
  assert.equal(unclear.fixes.some((fix) => fix.horseId === colt && fix.field === "stateBred" && fix.label === "Add foaling state to check eligibility"), true);
  assert.equal(body.data.eligible.some((row) => row.raceName === "Filly Futurity"), false);
  assert.equal(body.data.unclear.some((row) => row.raceName === "Filly Futurity"), false);
});

test("an in-foal mare's expected foal is labeled from the cover date", async () => {
  const body = await call(`/api/nominations/horses/${mare}/suggestions`, tokens.owner);
  assert.equal(body.status, 200);
  assert.equal(body.data.expectedFoal.label, "Royal Mare 2027 foal");
  assert.equal(body.data.expectedFoal.foalYear, 2027);
  assert.equal(body.data.expectedFoal.coveringStallion, "Dash");
  assert.equal(body.data.expectedFoal.eligible.some((row) => row.race.name === "2027 Futurity"), true);
  const schedule = await call(`/api/nominations/horses/${mare}/schedule`, tokens.owner);
  assert.equal(schedule.status, 200);
  assert.equal(schedule.data.schedule.some((row) => row.expectedFoal === true && row.damName === "Royal Mare" && row.foalYear === 2027), true);
});

test("a rule that fails is not called eligible", () => {
  const facts = {
    id: colt, name: "Fast Colt", breed: "quarter_horse", sex: "colt", foaledYear: 2024, sire: "Dash", dam: "Queen",
    stateBred: null, stateConflict: false, inFoalTo: null, coverDate: null, inFoalConflict: false, coverConflict: false,
  };
  const ruled = judge(facts, {
    year: 2026, eligibilityBreed: "thoroughbred", eligibilitySexes: [], foalYearMin: null, foalYearMax: null,
    ageMin: null, ageMax: null, stateBred: null, requiredSire: "", requiresSireNomination: false, nominatesUnborn: false,
  }, "/community/horses/" + colt, false);
  assert.equal(ruled.bucket, "ineligible");
});

test("a reminder is sent once, and not before 8 AM Denver", async () => {
  const early = await runNominationReminders(Date.parse("2026-12-15T14:00:00Z"));
  assert.equal(early, 0);
  const first = await runNominationReminders(Date.parse("2026-12-15T15:00:00Z"));
  await notifySettled();
  assert.equal(first, 1);
  const again = await runNominationReminders(Date.parse("2026-12-15T15:30:00Z"));
  await notifySettled();
  assert.equal(again, 0);
  const alerts = await db.query("select count(*)::int as n from chat_alerts where kind = 'nomination' and ref like 'nomdue:%'");
  assert.equal(alerts.rows[0].n, 1);
});

test("a member cannot open the admin list", async () => {
  const denied = await call("/api/admin/nominations/races", tokens.owner);
  assert.equal(denied.status, 403);
});

test("saving a foaling state clears the unclear state-bred reason", async () => {
  const made = await call("/api/community/horses", tokens.owner, {
    method: "POST",
    body: { name: "State Colt", breed: "Quarter Horse", sex: "colt", foaledYear: 2024, sire: "Dash", dam: "Queen" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const id = made.data.horse.id;
  assert.equal(made.data.horse.stateBred, null);
  const before = await call(`/api/nominations/horses/${id}/suggestions`, tokens.owner);
  assert.equal(before.data.unclear.some((row) => row.raceName === "California Futurity" && row.fixes.some((fix) => fix.field === "stateBred")), true);
  const saved = await call(`/api/community/horses/${id}`, tokens.owner, {
    method: "PATCH",
    body: { name: "State Colt", breed: "Quarter Horse", sex: "colt", foaledYear: 2024, stateBred: "CA" },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.horse.stateBred, "CA");
  const after = await call(`/api/nominations/horses/${id}/suggestions`, tokens.owner);
  assert.equal(after.data.eligible.some((row) => row.raceName === "California Futurity"), true);
  assert.equal(after.data.unclear.some((row) => row.raceName === "California Futurity"), false);
  assert.equal(after.data.fixes.some((fix) => fix.field === "stateBred"), false);
});

test("an expected foal comes from the horse, and a missing cover date is a fix", async () => {
  const ready = await call("/api/community/horses", tokens.owner, {
    method: "POST",
    body: { name: "Inventory Mare", breed: "Quarter Horse", sex: "mare", foaledYear: 2018, inFoalTo: "Dash", coverDate: "2026-03-01" },
  });
  assert.equal(ready.status, 201, JSON.stringify(ready.data));
  assert.equal(ready.data.horse.inFoalTo, "Dash");
  assert.equal(ready.data.horse.coverDate, "2026-03-01");
  const suggestions = await call(`/api/nominations/horses/${ready.data.horse.id}/suggestions`, tokens.owner);
  assert.equal(suggestions.data.expectedFoal.label, "Inventory Mare 2027 foal");
  assert.equal(suggestions.data.expectedFoal.damName, "Inventory Mare");
  assert.equal(suggestions.data.expectedFoal.foalYear, 2027);

  const waiting = await call("/api/community/horses", tokens.owner, {
    method: "POST",
    body: { name: "Open Mare", breed: "Quarter Horse", sex: "mare", foaledYear: 2018, inFoalTo: "Dash" },
  });
  const open = await call(`/api/nominations/horses/${waiting.data.horse.id}/suggestions`, tokens.owner);
  assert.equal(open.data.expectedFoal, null);
  assert.equal(open.data.fixes.some((fix) => fix.field === "coverDate" && fix.horseId === waiting.data.horse.id), true);
});

test("verifying a staging row with publish also publishes the race", async () => {
  const admin = "a7777777-7777-4777-8777-777777777777";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [admin, "nom-admin@example.test"]);
  const adminToken = session(admin, "nom-admin@example.test", "admin");
  const staged = await db.query(
    `insert into nomination_import_staging (batch_id, sheet_tab, row_number, raw, normalized, state)
     values (gen_random_uuid(), 'Calendar Deadlines', 2, '{}'::jsonb, $1::jsonb, 'new') returning id`,
    [JSON.stringify({ race_name: "Verified Futurity", year: "2027", kind: "original_nomination", label: "Original nomination", due_on: "2027-01-15" })],
  );
  const verified = await call(`/api/admin/nominations/staging/${staged.rows[0].id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/verified", lastVerifiedOn: "2026-12-01", sourceLabel: "Track", publish: true },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.published, true);
  const race = await db.query("select status from nomination_races where id = $1", [verified.data.raceId]);
  assert.equal(race.rows[0].status, "published");
  const seen = await call(`/api/nominations/races/${verified.data.raceId}`, tokens.owner);
  assert.equal(seen.status, 200);
  assert.equal(seen.data.race.name, "Verified Futurity");
  auth.destroySession(adminToken);
});
