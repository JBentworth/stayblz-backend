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
const { setNominationDocStore, setNominationDocHttp, memoryDocStore } = require("../dist/lib/nominationDocuments");
const { notifySettled } = require("../dist/lib/notify");
const { judge } = require("../dist/lib/nominationEligibility");
const { paidFeature } = require("../dist/lib/paidFeatures");
const { utahToday } = require("../dist/lib/appTime");

function daysFromToday(days) {
  const [year, month, day] = utahToday().split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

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
  return { status: response.status, data, headers: response.headers };
}

before(async () => {
  setNominationDocStore(memoryDocStore());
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
    "insert into nomination_reminder_prefs (account_id, enabled, days_before, remind_trainers) values ($1, false, '{14,7,1}', false), ($2, false, '{14,7,1}', false)",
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
      ($6, $7, 1, 'original_nomination', 'Foal nomination', $8, 75000, 'published', 'verified', 'official', 'https://example.com/foal', '2026-12-01')`,
    [ageDeadline, ageRace, draftDeadline, stateDeadline, stateRace, foalDeadline, foalRace, daysFromToday(14)],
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
  setNominationDocStore(null);
  setNominationDocHttp(null);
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

test("races for a horse match that horse's eligible suggestions", async () => {
  const suggestions = await call(`/api/nominations/horses/${colt}/suggestions`, tokens.owner);
  assert.equal(suggestions.status, 200);
  const listed = await call(`/api/nominations/races?horseId=${colt}&limit=200&status=all`, tokens.owner);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const eligibleIds = new Set((suggestions.data.eligible ?? []).map((row) => row.raceId));
  assert.equal(listed.data.total, eligibleIds.size);
  assert.equal((listed.data.races ?? []).every((race) => eligibleIds.has(race.id)), true);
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
  assert.equal(unclear.fixes.some((fix) => fix.horseId === colt && fix.field === "stateBred" && fix.label === "Check state-bred eligibility"), true);
  assert.equal(body.data.eligible.some((row) => row.raceName === "Filly Futurity"), false);
  assert.equal(body.data.unclear.some((row) => row.raceName === "Filly Futurity"), false);
});

test("a stallion is not offered a 2-year-old futurity", async () => {
  const open = "12121212-1212-4212-8212-121212121212";
  const youngStallion = "15151515-1515-4515-8515-151515151515";
  const coltId = "14141414-1414-4414-8414-141414141414";
  const race = "13131313-1313-4313-8313-131313131313";
  await db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values
      ($1, $2, 'Open Me', 'Quarter Horse', 'stallion', 2010),
      ($3, $2, 'Young Stallion', 'Quarter Horse', 'stallion', 2025),
      ($4, $2, 'Next Colt', 'Quarter Horse', 'colt', 2025)`,
    [open, owner, youngStallion, coltId],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind)
     values ($1, '2027 Rainbow Futurity', 2027, $2, 'published', 'quarter_horse', 'official')`,
    [race, track],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
     values ($1, $2, 1, 'original_nomination', 'Original nomination', '2027-01-15', 50000, 'published', 'verified', 'official')`,
    ["16161616-1616-4616-8616-161616161616", race],
  );
  const names = async (horse) => {
    const body = await call(`/api/nominations/horses/${horse}/suggestions`, tokens.owner);
    assert.equal(body.status, 200, JSON.stringify(body.data));
    return [...body.data.eligible, ...body.data.unclear].map((row) => row.raceName);
  };
  assert.equal((await names(open)).includes("2027 Rainbow Futurity"), false);
  assert.equal((await names(open)).includes("Two Year Old"), false);
  assert.equal((await names(youngStallion)).includes("2027 Rainbow Futurity"), false);
  assert.equal((await names(coltId)).includes("2027 Rainbow Futurity"), true);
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
  assert.equal(schedule.data.schedule.some((row) => row.expectedFoal === true && row.damName === "Royal Mare" && row.foalYear === 2027), false);
  assert.equal(body.data.expectedFoal.eligible.some((row) => row.race.name === "2027 Futurity"), true);
});

test("age, sex, and breed come from the race name when the fields are empty", () => {
  const { judge } = require("../dist/lib/nominationEligibility");
  const base = {
    eligibilitySexes: [], foalYearMin: null, foalYearMax: null, ageMin: null, ageMax: null, stateBred: null,
    requiredSire: "", requiresSireNomination: false, nominatesUnborn: false,
  };
  const horse = (over) => ({
    id: "h", name: "XS NME", breed: "quarter_horse", sex: "filly", foaledYear: 2023, sire: "", dam: "",
    stateBred: null, stateConflict: false, inFoalTo: null, coverDate: null, inFoalConflict: false, coverConflict: false,
    ...over,
  });
  const race = (name, over = {}) => ({ year: 2027, name, eligibilityBreed: "quarter_horse", ...base, ...over });
  const futurities = ["Black Gold Futurity", "Ed Burke Memorial Futurity", "LQHBA Louisiana Million Futurity", "Mardi Gras Futurity"];
  for (const name of futurities) {
    assert.equal(judge(horse({}), race(name), "", false).bucket, "ineligible", name);
  }
  assert.equal(judge(horse({}), race("Black Gold Futurity"), "", false).summary, "2-year-olds");
  assert.equal(judge(horse({ foaledYear: 2025, sex: "filly", breed: "thoroughbred" }), race("Kentucky Oaks", { eligibilityBreed: "thoroughbred" }), "", false).bucket, "ineligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "filly", breed: "thoroughbred" }), race("Kentucky Oaks", { eligibilityBreed: "thoroughbred" }), "", false).bucket, "eligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "colt", breed: "thoroughbred" }), race("Kentucky Oaks", { eligibilityBreed: "thoroughbred" }), "", false).bucket, "ineligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "colt" }), race("Black Gold Fillies"), "", false).bucket, "ineligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "gelding" }), race("Rainbow Derby"), "", false).bucket, "eligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "gelding" }), race("Rainbow Derby Colts & Geldings"), "", false).bucket, "eligible");
  assert.equal(judge(horse({ foaledYear: 2024, sex: "filly" }), race("Rainbow Derby Colts & Geldings"), "", false).bucket, "ineligible");
  assert.equal(judge(horse({ foaledYear: 2022, sex: "mare" }), race("Fillies & Mares 3 & up"), "", false).bucket, "eligible");
  assert.equal(judge(horse({ foaledYear: null, sex: "filly" }), race("Black Gold Futurity"), "", false).bucket, "unknown");
  assert.equal(judge(horse({ breed: null }), race("Black Gold Futurity"), "", false).reasons.some((row) => row.text === "Set breed to see races"), true);
  const division = judge(horse({ foaledYear: 2025, sex: "filly" }), race("Black Gold Championship Futurity/Fillies"), "", false);
  assert.equal(division.bucket, "eligible");
  assert.equal(division.summary, "2-year-olds · Open and Fillies");
  assert.equal(judge(horse({ foaledYear: 2025, sex: "colt" }), race("Black Gold Championship Futurity/Fillies"), "", false).bucket, "eligible");
  const louisiana = judge(horse({ foaledYear: 2025, sex: "filly", stateBred: null }), race("LQHBA Futurity"), "", false);
  assert.equal(louisiana.checkState, true);
  assert.equal(louisiana.bucket, "unknown");
  assert.equal(judge(horse({ foaledYear: 2025, sex: "filly", stateBred: "TX" }), race("LQHBA Futurity"), "", false).bucket, "ineligible");
  assert.equal(judge(horse({ foaledYear: 2025, sex: "filly", stateBred: "LA" }), race("LQHBA Futurity"), "", false).bucket, "eligible");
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

test("a reminder is sent once, at 9 AM Denver and not before", async () => {
  const early = await runNominationReminders(Date.parse("2026-12-15T15:00:00Z"));
  assert.equal(early, 0);
  await runNominationReminders(Date.parse("2026-12-15T16:00:00Z"));
  await notifySettled();
  const ref = `nomdue:${owner}:${ageDeadline}:d14`;
  const alerts = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(alerts.rows[0].n, 1);
  await runNominationReminders(Date.parse("2026-12-15T16:30:00Z"));
  await notifySettled();
  const again = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(again.rows[0].n, 1);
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

async function pointedHorse(accountId, name, dueOn) {
  const horseId = crypto.randomUUID();
  const raceId = crypto.randomUUID();
  const deadlineId = crypto.randomUUID();
  await db.query(
    "insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values ($1, $2, $3, 'Quarter Horse', 'colt', 2024)",
    [horseId, accountId, name],
  );
  await db.query(
    "insert into nomination_races (id, name, year, track_id, status, source_kind) values ($1, $2, 2027, $3, 'published', 'official')",
    [raceId, name + " race", track],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, status, verification, source_kind, last_verified_on)
     values ($1, $2, 1, 'sustaining', 'Payment', $3, 'published', 'verified', 'official', '2026-12-01')`,
    [deadlineId, raceId, dueOn],
  );
  const nomination = await db.query(
    "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3) returning id",
    [horseId, raceId, accountId],
  );
  return { horseId, raceId, deadlineId, nominationId: nomination.rows[0].id };
}

test("a paid deadline is skipped and an unpaid one is sent once", async () => {
  const paid = await pointedHorse(owner, "Paid Colt", "2027-02-10");
  await db.query(
    "insert into horse_nomination_payments (nomination_id, deadline_id, status) values ($1, $2, 'paid')",
    [paid.nominationId, paid.deadlineId],
  );
  await runNominationReminders(Date.parse("2027-01-27T16:00:00Z"));
  await notifySettled();
  const skipped = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [`nomdue:${owner}:${paid.deadlineId}:d14`]);
  assert.equal(skipped.rows[0].n, 0);

  const open = await pointedHorse(owner, "Open Colt", "2027-01-20");
  const ref = `nomdue:${owner}:${open.deadlineId}:d14`;
  await runNominationReminders(Date.parse("2027-01-06T16:00:00Z"));
  await notifySettled();
  const first = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(first.rows[0].n, 1);
  await runNominationReminders(Date.parse("2027-01-06T16:20:00Z"));
  await notifySettled();
  const second = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(second.rows[0].n, 1);
});

test("automatic reminders stay off when that person turns them off", async () => {
  const quiet = "ab111111-1111-4111-8111-1111111111ab";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [quiet, "quiet@example.test"]);
  await db.query("select public.ensure_account($1)", [quiet]);
  const row = await pointedHorse(quiet, "Quiet Colt", "2027-01-25");
  await db.query(
    "insert into nomination_reminder_prefs (account_id, enabled, days_before, timezone) values ($1, false, '{14,7,1}', 'America/Denver')",
    [quiet],
  );
  const ref = `nomdue:${quiet}:${row.deadlineId}:d14`;
  await runNominationReminders(Date.parse("2027-01-11T16:00:00Z"));
  await notifySettled();
  const quietRun = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(quietRun.rows[0].n, 0);
  await db.query("update nomination_reminder_prefs set enabled = true where account_id = $1", [quiet]);
  await runNominationReminders(Date.parse("2027-01-11T15:00:00Z"));
  await notifySettled();
  const tooEarly = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(tooEarly.rows[0].n, 0);
  await runNominationReminders(Date.parse("2027-01-11T16:00:00Z"));
  await notifySettled();
  const alerts = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(alerts.rows[0].n, 1);
});

test("extra reminders are limited to five and follow horse access", async () => {
  const denied = await call(`/api/nominations/horses/${colt}/deadlines/${ageDeadline}/reminders`, tokens.stranger, {
    method: "POST",
    body: { daysBefore: 7 },
  });
  assert.equal(denied.status, 404);
  const viewerDenied = await call(`/api/nominations/horses/${colt}/deadlines/${ageDeadline}/reminders`, tokens.viewer, {
    method: "POST",
    body: { daysBefore: 7 },
  });
  assert.equal(viewerDenied.status, 403);
  assert.equal(viewerDenied.data.code, "nomination_access");

  const later = await pointedHorse(owner, "Later Colt", "2031-01-15");
  const made = await call(`/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders`, tokens.owner, {
    method: "POST",
    body: { daysBefore: 14, note: "Mail the check" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(made.data.reminder.remindAt, "2031-01-01T16:00:00.000Z");
  assert.equal(made.data.reminder.note, "Mail the check");
  for (let n = 0; n < 4; n += 1) {
    const extra = await call(`/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders`, tokens.owner, {
      method: "POST",
      body: { remindAt: `2031-02-0${n + 1}T16:00:00.000Z` },
    });
    assert.equal(extra.status, 201, JSON.stringify(extra.data));
  }
  const full = await call(`/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders`, tokens.owner, {
    method: "POST",
    body: { daysBefore: 1 },
  });
  assert.equal(full.status, 409);
  assert.equal(full.data.code, "limit");
  const listed = await call(`/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders`, tokens.owner);
  assert.equal(listed.data.reminders.length, 5);
  assert.equal((await call(`/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders`, tokens.stranger)).status, 404);

  const once = await call(`/api/nominations/horses/${colt}/deadlines/${ageDeadline}/reminders`, tokens.owner, {
    method: "POST",
    body: { remindAt: "2028-06-01T16:00:00.000Z", note: "One extra" },
  });
  assert.equal(once.status, 201, JSON.stringify(once.data));
  await runNominationReminders(Date.parse("2028-06-01T16:00:00.000Z"));
  await notifySettled();
  const ref = `nomextra:${once.data.reminder.id}`;
  const alerts = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(alerts.rows[0].n, 1);
  await runNominationReminders(Date.parse("2028-06-01T16:05:00.000Z"));
  await notifySettled();
  const again = await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref]);
  assert.equal(again.rows[0].n, 1);
  const removed = await call(
    `/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders/${made.data.reminder.id}`,
    tokens.owner,
    { method: "DELETE" },
  );
  assert.equal(removed.status, 200);
  assert.equal(
    (await call(
      `/api/nominations/horses/${later.horseId}/deadlines/${later.deadlineId}/reminders/${made.data.reminder.id}`,
      tokens.stranger,
      { method: "DELETE" },
    )).status,
    404,
  );
});

test("official copies stay hidden until the race is published, and a horse's copies are private", async () => {
  const draft = crypto.randomUUID();
  await db.query(
    "insert into nomination_races (id, name, year, track_id, status, source_kind) values ($1, 'Draft Only', 2026, $2, 'draft', 'official')",
    [draft, track],
  );
  assert.equal((await call(`/api/nominations/races/${draft}/documents`, tokens.owner)).status, 404);

  const admin = "c8888888-8888-4888-8888-888888888888";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [admin, "nom-docs@example.test"]);
  await db.query("select public.ensure_account($1)", [admin]);
  const adminToken = session(admin, "nom-docs@example.test", "admin");
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF");
  const uploaded = await fetch(
    `${origin}/api/admin/nominations/races/${ageRace}/documents?title=${encodeURIComponent("Sustaining form")}&kind=nomination_form`,
    { method: "POST", headers: { Authorization: "Bearer " + adminToken, "Content-Type": "application/pdf" }, body: pdf },
  );
  const uploadedBody = await uploaded.json();
  assert.equal(uploaded.status, 201, JSON.stringify(uploadedBody));
  assert.equal(uploadedBody.document.disclaimer, "As published, verify with the track.");
  assert.match(uploadedBody.document.url, /^https:\/\/files\.test\//);

  const listed = await call(`/api/nominations/races/${ageRace}/documents`, tokens.owner);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.documentCount, 1);
  assert.equal(listed.data.documents[0].title, "Sustaining form");
  const detail = await call(`/api/nominations/races/${ageRace}`, tokens.owner);
  assert.equal(detail.data.race.documentCount, 1);

  setNominationDocHttp(async (url) => {
    if (String(url).endsWith("/robots.txt")) {
      return { status: 200, text: async () => "User-agent: *\nDisallow: /\n", arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return { status: 200, text: async () => "", arrayBuffer: async () => pdf.buffer };
  });
  const blocked = await call(`/api/admin/nominations/races/${ageRace}/documents`, adminToken, {
    method: "POST",
    body: { fetchFromUrl: "https://example.com/age", title: "Fetched form", kind: "nomination_form" },
  });
  assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "robots");
  setNominationDocHttp(null);

  const own = await fetch(
    `${origin}/api/nominations/horses/${colt}/nominations/${ageRace}/documents?title=${encodeURIComponent("My receipt")}&kind=receipt`,
    { method: "POST", headers: { Authorization: "Bearer " + tokens.owner, "Content-Type": "application/pdf" }, body: pdf },
  );
  const ownBody = await own.json();
  assert.equal(own.status, 201, JSON.stringify(ownBody));
  assert.equal((await call(`/api/nominations/horses/${colt}/nominations/${ageRace}/documents`, tokens.stranger)).status, 403);
  assert.equal((await call(`/api/nominations/horses/${colt}/nominations/${ageRace}/documents`, tokens.viewer)).status, 403);
  const mine = await call(`/api/nominations/horses/${colt}/nominations/${ageRace}/documents`, tokens.owner);
  assert.equal(mine.status, 200);
  assert.equal(mine.data.documents.length, 1);
  assert.equal(
    (await call(`/api/nominations/horses/${colt}/nominations/${ageRace}/documents/${ownBody.document.id}`, tokens.stranger, { method: "DELETE" })).status,
    403,
  );
  const gone = await call(`/api/nominations/horses/${colt}/nominations/${ageRace}/documents/${ownBody.document.id}`, tokens.owner, { method: "DELETE" });
  assert.equal(gone.status, 200);
  auth.destroySession(adminToken);
});

test("a futurity trial finds the nomination saved on the series, and an unknown nomination stays missing", async () => {
  const futurity = crypto.randomUUID();
  const trial = crypto.randomUUID();
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, source_kind, series_key)
     values ($1, '2027 New Mexican Spring Futurity', 2027, $3, 'published', 'official', 'nm-spring-2027'),
            ($2, '2027 New Mexican Spring Futurity (RG2)', 2027, $3, 'published', 'official', 'nm-spring-2027')`,
    [futurity, trial, track],
  );
  const inserted = await db.query(
    "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3) returning id",
    [colt, futurity, owner],
  );
  const nominationId = inserted.rows[0].id;
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF");
  const posted = await fetch(
    `${origin}/api/nominations/horses/${colt}/nominations/${trial}/documents?title=${encodeURIComponent("RG2 copy")}&kind=receipt`,
    { method: "POST", headers: { Authorization: "Bearer " + tokens.owner, "Content-Type": "application/pdf" }, body: pdf },
  );
  const postedBody = await posted.json();
  assert.equal(posted.status, 201, JSON.stringify(postedBody));
  const listed = await call(`/api/nominations/horses/${colt}/nominations/${trial}/documents`, tokens.owner);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.documents.length, 1);
  assert.equal(listed.data.documents[0].title, "RG2 copy");
  const byNomination = await call(`/api/nominations/horses/${colt}/nominations/${nominationId}/documents`, tokens.owner);
  assert.equal(byNomination.status, 200);
  assert.equal(byNomination.data.documents[0].id, postedBody.document.id);
  const missing = await call(`/api/nominations/horses/${colt}/nominations/${crypto.randomUUID()}/documents`, tokens.owner);
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error, "That nomination was not found.");
});

test("the race page asks for copies with the horse id and that race id, even when no nomination row is stored", async () => {
  const raceId = crypto.randomUUID();
  await db.query(
    "insert into nomination_races (id, name, year, track_id, status, source_kind) values ($1, '2027 New Mexican Spring Futurity (RG2)', 2027, $2, 'published', 'official')",
    [raceId, track],
  );
  const listed = await call(`/api/nominations/horses/${colt}/nominations/${raceId}/documents`, tokens.owner);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listed.data.documents, []);
  const unknown = await call(`/api/nominations/horses/${colt}/nominations/${crypto.randomUUID()}/documents`, tokens.owner);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error, "That nomination was not found.");
});

test("race-day events stay staged until verified, then show on the timeline and calendar", async () => {
  const admin = crypto.randomUUID();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [admin, "nom-events@example.test"]);
  await db.query("select public.ensure_account($1)", [admin]);
  const adminToken = session(admin, "nom-events@example.test", "admin");
  const made = await call("/api/admin/nominations/races", adminToken, {
    method: "POST",
    body: { name: "Dash Stakes", year: 2027, raceDateStart: "2027-12-18", seriesKey: "dash-2027", status: "published" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(made.data.race.seriesKey, "dash-2027");
  const raceId = made.data.race.id;
  const staged = await call(`/api/admin/nominations/races/${raceId}/events`, adminToken);
  assert.equal(staged.data.events.length, 1);
  assert.equal(staged.data.events[0].kind, "stakes_day");
  assert.equal(staged.data.events[0].type, "stakes");
  assert.equal(staged.data.events[0].status, "staged");
  assert.equal((await call(`/api/nominations/races/${raceId}/timeline`, tokens.owner)).status, 404);

  const trial = await call(`/api/admin/nominations/races/${raceId}/events`, adminToken, {
    method: "POST",
    body: { kind: "trial", eventDate: "2027-12-04", track: "Los Alamitos", notes: "Trials" },
  });
  assert.equal(trial.status, 201, JSON.stringify(trial.data));
  const afterTrial = await call(`/api/admin/nominations/races/${raceId}/events`, adminToken);
  assert.equal(afterTrial.data.events.some((row) => row.kind === "stakes_day"), false);
  assert.equal(afterTrial.data.events.some((row) => row.kind === "trial" && row.status === "staged"), true);

  const deadline = await call("/api/admin/nominations/deadlines", adminToken, {
    method: "POST",
    body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-11-01", amountCents: 10000 },
  });
  assert.equal(deadline.status, 201, JSON.stringify(deadline.data));
  const verifiedDeadline = await call(`/api/admin/nominations/deadlines/${deadline.data.deadline.id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash", lastVerifiedOn: "2026-12-01", sourceLabel: "Track", publish: true },
  });
  assert.equal(verifiedDeadline.status, 200, JSON.stringify(verifiedDeadline.data));
  const beforePublish = await call(`/api/nominations/races/${raceId}/timeline`, tokens.owner);
  assert.equal(beforePublish.status, 200, JSON.stringify(beforePublish.data));
  assert.equal(beforePublish.data.timeline.some((row) => row.type === "deadline"), true);
  assert.equal(beforePublish.data.timeline.some((row) => row.type === "trial"), false);

  const published = await call(`/api/admin/nominations/races/${raceId}/events/${trial.data.event.id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash-trials", lastVerifiedOn: "2026-12-01", publish: true },
  });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.published, true);
  assert.equal(published.data.event.type, "trial");

  const sibling = await call("/api/admin/nominations/races", adminToken, {
    method: "POST",
    body: { name: "Dash Final", year: 2027, raceDateStart: "2027-12-18", seriesKey: "dash-2027", status: "published" },
  });
  assert.equal(sibling.status, 201, JSON.stringify(sibling.data));
  const siblingDeadline = await call("/api/admin/nominations/deadlines", adminToken, {
    method: "POST",
    body: { raceId: sibling.data.race.id, kind: "entry_fee", label: "Entry", dueOn: "2027-12-10", amountCents: 20000 },
  });
  await call(`/api/admin/nominations/deadlines/${siblingDeadline.data.deadline.id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash-final", lastVerifiedOn: "2026-12-01", publish: true },
  });
  const finalEvent = await call(`/api/admin/nominations/races/${sibling.data.race.id}/events`, adminToken, {
    method: "POST",
    body: { kind: "final", eventDate: "2027-12-18", track: "Los Alamitos" },
  });
  await call(`/api/admin/nominations/races/${sibling.data.race.id}/events/${finalEvent.data.event.id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash-final-day", lastVerifiedAt: "2026-12-01T12:00:00.000Z", publish: true },
  });

  const timeline = await call(`/api/nominations/races/${raceId}/timeline`, tokens.owner);
  assert.equal(timeline.status, 200, JSON.stringify(timeline.data));
  assert.equal(timeline.data.seriesKey, "dash-2027");
  const dates = timeline.data.timeline.map((row) => row.date);
  assert.deepEqual(dates, [...dates].sort());
  assert.equal(timeline.data.timeline.some((row) => row.type === "trial" && row.date === "2027-12-04"), true);
  assert.equal(timeline.data.timeline.some((row) => row.type === "final" && row.raceId === sibling.data.race.id), true);

  const horse = await call("/api/community/horses", tokens.owner, {
    method: "POST",
    body: { name: "Dash Colt", breed: "Quarter Horse", sex: "colt", foaledYear: 2025 },
  });
  const nominated = await call(`/api/nominations/horses/${horse.data.horse.id}/nominations/${raceId}`, tokens.owner, {
    method: "PUT",
    body: { status: "nominated" },
  });
  assert.equal(nominated.status, 200, JSON.stringify(nominated.data));
  const trialsOnly = await call(`/api/nominations/horses/${horse.data.horse.id}/schedule?types=trial`, tokens.owner);
  assert.equal(trialsOnly.status, 200, JSON.stringify(trialsOnly.data));
  assert.equal(trialsOnly.data.schedule.length > 0, true);
  assert.equal(trialsOnly.data.schedule.every((row) => row.type === "trial"), true);

  const month = await call("/api/nominations/races?month=2027-12&types=trial", tokens.owner);
  assert.equal(month.status, 200, JSON.stringify(month.data));
  assert.equal(month.data.items.length > 0, true);
  assert.equal(month.data.items.every((row) => row.type === "trial"), true);
  assert.equal(month.headers.get("cache-control"), "private, max-age=15");
  assert.equal(trialsOnly.headers.get("cache-control"), "no-store");
  const bad = await call("/api/nominations/races?types=nope", tokens.owner);
  assert.equal(bad.status, 400);
  auth.destroySession(adminToken);
});

test("a trial reminder is sent once, 7 days before, and the off switch skips it", async () => {
  const quiet = crypto.randomUUID();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [quiet, "trial-quiet@example.test"]);
  await db.query("select public.ensure_account($1)", [quiet]);
  const row = await pointedHorse(quiet, "Trial Colt", "2027-03-01");
  const event = await db.query(
    "insert into nomination_race_events (race_id, kind, event_date, track, status) values ($1, 'trial', '2027-02-28', 'Los Alamitos', 'published') returning id",
    [row.raceId],
  );
  const ref = `nomevent:${quiet}:${event.rows[0].id}:d7`;
  await db.query(
    "insert into nomination_reminder_prefs (account_id, enabled, days_before, timezone) values ($1, false, '{14,7,1}', 'America/Denver')",
    [quiet],
  );
  await runNominationReminders(Date.parse("2027-02-21T16:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref])).rows[0].n, 0);
  await db.query("update nomination_reminder_prefs set enabled = true where account_id = $1", [quiet]);
  await runNominationReminders(Date.parse("2027-02-21T15:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref])).rows[0].n, 0);
  await runNominationReminders(Date.parse("2027-02-21T16:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref])).rows[0].n, 1);
  await runNominationReminders(Date.parse("2027-02-21T16:10:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [ref])).rows[0].n, 1);
});

test("a horse that matches a race shows on the week, the month, and the calendar month", async () => {
  const { utahToday } = require("../dist/lib/appTime");
  const today = utahToday();
  const [year, month, day] = today.split("-").map(Number);
  const due = new Date(Date.UTC(year, month - 1, day + 2)).toISOString().slice(0, 10);
  const age = Number(today.slice(0, 4)) - 2024;
  const dash = crypto.randomUUID();
  const dashDue = crypto.randomUUID();
  const hidden = crypto.randomUUID();
  const tbRace = crypto.randomUUID();
  const tbDue = crypto.randomUUID();
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label)
     values ($1, 'Week Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos'),
            ($6, 'Week Thoroughbred', $2, $3, 'published', 'thoroughbred', $4, $4, 'official', $5, 'Los Alamitos')`,
    [dash, Number(today.slice(0, 4)), track, age, today, tbRace],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values
      ($1, $2, 1, 'sustaining', 'Sustaining payment', $3, 20000, 'published', 'verified', 'official', 'https://example.com/week-dash', $4),
      ($5, $2, 2, 'late_payment', 'Not checked yet', $3, 10000, 'draft', 'unverified', 'calendar_lead', '', null),
      ($6, $7, 1, 'sustaining', 'Sustaining payment', $3, 20000, 'published', 'verified', 'official', 'https://example.com/week-tb', $4)`,
    [dashDue, dash, due, today, hidden, tbDue, tbRace],
  );
  const owed = crypto.randomUUID();
  const owedDue = crypto.randomUUID();
  const owedOn = new Date(Date.UTC(year, month - 1, day + 3)).toISOString().slice(0, 10);
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label)
     values ($1, 'Owed Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos')`,
    [owed, Number(today.slice(0, 4)), track, age, today],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 1, 'sustaining', 'Sustaining payment', $3, 20000, 'published', 'verified', 'official', 'https://example.com/owed-dash', $4)`,
    [owedDue, owed, owedOn, today],
  );
  await db.query(
    "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3)",
    [colt, owed, owner],
  );
  const passedId = crypto.randomUUID();
  const passedDueId = crypto.randomUUID();
  const passedOn = new Date(Date.UTC(year, month - 1, day - 5)).toISOString().slice(0, 10);
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label)
     values ($1, 'Passed Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos')`,
    [passedId, Number(today.slice(0, 4)), track, age, today],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 1, 'sustaining', 'Sustaining payment', $3, 20000, 'published', 'verified', 'official', 'https://example.com/passed-dash', $4)`,
    [passedDueId, passedId, passedOn, today],
  );
  const ranId = crypto.randomUUID();
  const ranDueId = crypto.randomUUID();
  const ranOn = new Date(Date.UTC(year, month - 1, day - 20)).toISOString().slice(0, 10);
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label, race_date_end)
     values ($1, 'Already Ran', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos', $6)`,
    [ranId, Number(today.slice(0, 4)), track, age, today, ranOn],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 1, 'sustaining', 'Sustaining payment', $3, 20000, 'published', 'verified', 'official', 'https://example.com/already-ran', $4)`,
    [ranDueId, ranId, due, today],
  );
  await db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values
      ($1, $2, 'No Breed', '', 'colt', $3),
      ($4, $2, 'No Year', 'Quarter Horse', 'colt', null)`,
    [crypto.randomUUID(), owner, Number(today.slice(0, 4)) - age, crypto.randomUUID()],
  );
  const horsesNamed = (row, horseName) => (row.eligibleHorses ?? []).filter((horse) => horse.name === horseName);
  const week = await call("/api/nominations/my-schedule?window=week", tokens.owner);
  assert.equal(week.status, 200, JSON.stringify(week.data));
  const weekDash = (week.data.schedule ?? []).filter((row) => row.raceName === "Week Dash");
  assert.equal(weekDash.length, 1);
  assert.equal(weekDash[0].date, due);
  assert.equal(weekDash[0].count, weekDash[0].eligibleHorses.length);
  assert.equal(weekDash[0].count >= 1, true);
  assert.deepEqual(horsesNamed(weekDash[0], "Fast Colt"), [{ id: colt, name: "Fast Colt", status: "eligible" }]);
  assert.equal(horsesNamed(weekDash[0], "No Breed").length, 0);
  assert.equal(horsesNamed(weekDash[0], "No Year").length, 0);
  assert.equal((week.data.schedule ?? []).some((row) => row.raceName === "Week Thoroughbred" || row.raceName === "Passed Dash"), false);
  assert.equal(week.data.skipped.unsetBreed >= 1, true);
  assert.equal(week.data.skipped.unsetFoalYear >= 1, true);
  const monthView = await call("/api/nominations/my-schedule?window=month", tokens.owner);
  assert.equal(monthView.status, 200, JSON.stringify(monthView.data));
  assert.equal((monthView.data.schedule ?? []).filter((row) => row.raceName === "Week Dash").length, 1);
  assert.equal((monthView.data.schedule ?? []).some((row) => row.raceName === "Already Ran"), false);
  assert.equal((monthView.data.schedule ?? []).some((row) => row.date < today), false);
  const unpaid = await call("/api/nominations/my-schedule?window=unpaid", tokens.owner);
  assert.equal((unpaid.data.schedule ?? []).some((row) => row.raceName === "Week Dash" || row.raceName === "Passed Dash"), false);
  const owedRow = (unpaid.data.schedule ?? []).find((row) => row.raceName === "Owed Dash");
  assert.ok(owedRow);
  assert.deepEqual(horsesNamed(owedRow, "Fast Colt"), [{ id: colt, name: "Fast Colt", status: "nominated" }]);
  assert.equal((unpaid.data.schedule ?? []).some((row) => row.date < today), false);
  const calendar = await call(`/api/nominations/races?month=${due.slice(0, 7)}`, tokens.owner);
  assert.equal(calendar.status, 200, JSON.stringify(calendar.data));
  assert.equal(calendar.headers.get("cache-control"), "private, max-age=15");
  assert.equal((calendar.data.items ?? []).some((row) => row.raceId === dash && row.date === due && row.trackName === "Los Alamitos"), true);
  assert.equal((calendar.data.items ?? []).some((row) => row.id === hidden), false);
  const monthBoard = await call(`/api/nominations/my-schedule?month=${passedOn.slice(0, 7)}`, tokens.owner);
  assert.equal(monthBoard.status, 200, JSON.stringify(monthBoard.data));
  const passed = (monthBoard.data.schedule ?? []).find((row) => row.raceName === "Passed Dash");
  assert.ok(passed);
  assert.equal(passed.status, "passed");
  assert.equal(passed.date, passedOn);
  // A month board only returns that calendar month. Near month-end, today+2 can fall in the next month.
  const upcomingBoard = due.slice(0, 7) === passedOn.slice(0, 7)
    ? monthBoard
    : await call(`/api/nominations/my-schedule?month=${due.slice(0, 7)}`, tokens.owner);
  assert.equal(upcomingBoard.status, 200, JSON.stringify(upcomingBoard.data));
  const upcoming = (upcomingBoard.data.schedule ?? []).find((row) => row.raceName === "Week Dash");
  assert.ok(upcoming);
  assert.equal(upcoming.status, undefined);
  assert.equal(upcoming.date, due);
  const stranger = await call("/api/nominations/my-schedule?window=week", tokens.stranger);
  assert.equal((stranger.data.schedule ?? []).some((row) => row.raceName === "Week Dash"), false);
});

test("account reminders can add a 2 day lead and the day of the deadline", async () => {
  const untouched = await call("/api/nominations/reminders", tokens.stranger);
  assert.equal(untouched.status, 200);
  assert.deepEqual(untouched.data.daysBefore, [14, 7, 1]);
  const saved = await call("/api/nominations/reminders", tokens.stranger, {
    method: "PUT",
    body: { daysBefore: [0, 1, 2, 7, 14] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.daysBefore, [14, 7, 2, 1, 0]);
  const kept = await call("/api/nominations/reminders", tokens.stranger, {
    method: "PUT",
    body: { enabled: true },
  });
  assert.deepEqual(kept.data.daysBefore, [14, 7, 2, 1, 0]);
  const bad = await call("/api/nominations/reminders", tokens.stranger, {
    method: "PUT",
    body: { daysBefore: [3] },
  });
  assert.equal(bad.status, 400);

  const person = crypto.randomUUID();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [person, "leads@example.test"]);
  await db.query("select public.ensure_account($1)", [person]);
  const row = await pointedHorse(person, "Lead Colt", "2027-02-20");
  const twoDays = `nomdue:${person}:${row.deadlineId}:d2`;
  const dayOf = `nomdue:${person}:${row.deadlineId}:d0`;
  await runNominationReminders(Date.parse("2027-02-18T16:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [twoDays])).rows[0].n, 0);
  await db.query(
    "insert into nomination_reminder_prefs (account_id, enabled, days_before) values ($1, true, '{14,7,2,1,0}')",
    [person],
  );
  await runNominationReminders(Date.parse("2027-02-18T16:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [twoDays])).rows[0].n, 1);
  await runNominationReminders(Date.parse("2027-02-18T16:20:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [twoDays])).rows[0].n, 1);
  await runNominationReminders(Date.parse("2027-02-20T16:00:00Z"));
  await notifySettled();
  assert.equal((await db.query("select count(*)::int as n from chat_alerts where ref = $1", [dayOf])).rows[0].n, 1);
});

test("an open calendar keeps tomorrow after more than 500 past deadlines", async () => {
  const { utahToday } = require("../dist/lib/appTime");
  const today = utahToday();
  const shift = (days) => {
    const [year, month, day] = today.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
  };
  const past = shift(-400);
  const yesterday = shift(-1);
  const tomorrow = shift(1);
  const lastRace = "00000000-0000-4000-8000-000000000101";
  try {
    await db.query(
      `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind)
       select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
              'Bulk past ' || lpad(i::text, 3, '0'),
              2026, $1, 'published', 'quarter_horse', 'official'
       from generate_series(1, 101) i`,
      [track],
    );
    await db.query(
      `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
       select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
              s, 'sustaining', 'Past ' || s, $1::date, 1000, 'published', 'verified', 'official'
       from generate_series(1, 101) i
       cross join generate_series(1, 5) s`,
      [past],
    );
    await db.query(
      `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind) values
        ('00000000-0000-4000-8000-000000000001', 6, 'sustaining', 'Yesterday payment', $1, 1100, 'published', 'verified', 'official'),
        ($2, 6, 'sustaining', 'Today payment', $3, 1200, 'published', 'verified', 'official'),
        ($2, 7, 'sustaining', 'Tomorrow payment', $4, 1300, 'published', 'verified', 'official')`,
      [yesterday, lastRace, today, tomorrow],
    );

    const open = await call("/api/nominations/races", tokens.owner);
    assert.equal(open.status, 200, JSON.stringify(open.data));
    const openItems = open.data.items ?? [];
    assert.equal(openItems.some((row) => row.label === "Tomorrow payment" && row.date === tomorrow), true);
    assert.equal(openItems.some((row) => row.label === "Today payment" && row.date === today), true);
    assert.equal(openItems.some((row) => row.date < today), false);

    const names = [];
    let total = 0;
    for (let offset = 0; ; offset += 100) {
      const page = await call(`/api/nominations/races?limit=100&offset=${offset}`, tokens.owner);
      assert.equal(page.status, 200, JSON.stringify(page.data));
      total = page.data.total;
      for (const race of page.data.races ?? []) {
        if (String(race.name).startsWith("Bulk past ")) names.push(race.name);
      }
      if (offset + 100 >= total) break;
    }
    assert.equal(names.length, 101);
    assert.equal(names.includes("Bulk past 001"), true);
    assert.equal(names.includes("Bulk past 101"), true);

    const pastWindow = await call(`/api/nominations/races?from=${past}&to=${past}`, tokens.owner);
    assert.equal(pastWindow.status, 200, JSON.stringify(pastWindow.data));
    assert.equal((pastWindow.data.items ?? []).some((row) => row.date === past), true);
    assert.equal((pastWindow.data.items ?? []).some((row) => row.date === tomorrow), false);

    const pastMonth = await call(`/api/nominations/races?month=${past.slice(0, 7)}`, tokens.owner);
    assert.equal(pastMonth.status, 200, JSON.stringify(pastMonth.data));
    assert.equal((pastMonth.data.items ?? []).some((row) => row.date === past), true);
    assert.equal((pastMonth.data.items ?? []).some((row) => row.date < `${past.slice(0, 7)}-01`), false);
  } finally {
    await db.query("delete from nomination_races where name like 'Bulk past %'");
  }
});

test("the race list includes the stored stake facts and each payment", async () => {
  const raceId = "12121212-1212-4121-8121-121212121212";
  const deadlineId = "13131313-1313-4131-8131-131313131313";
  try {
    await db.query(
      `insert into nomination_races (
         id, name, year, grade, track_id, status, eligibility_breed, source_kind,
         trials_text, finals_text, eligibility_note, race_date_start, race_date_end,
         purse_added_cents, purse_estimated_cents, distance, official_page_url
       ) values (
         $1, 'Shop Stake Facts', 2027, 'G2', $2, 'published', 'quarter_horse', 'official',
         'Trials Aug 14', 'Final Sep 4', 'Foals of 2025', '2027-08-14', '2027-09-04',
         15000000, 17500000, '400 yards', 'https://example.com/shop-stake'
       )`,
      [raceId, track],
    );
    await db.query(
      `insert into nomination_deadlines (
         id, race_id, seq, kind, label, due_on, due_note, amount_cents, status, verification, source_kind
       ) values ($1, $2, 1, 'original_nomination', 'Original nomination', '2026-12-20', 'Postmark', 25000, 'published', 'verified', 'official')`,
      [deadlineId, raceId],
    );
    const page = await call("/api/nominations/races?q=Shop%20Stake%20Facts", tokens.owner);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    const card = (page.data.races ?? []).find((row) => row.id === raceId);
    assert.ok(card, JSON.stringify(page.data));
    assert.equal(card.name, "Shop Stake Facts");
    assert.equal(card.year, 2027);
    assert.equal(card.grade, "G2");
    assert.equal(card.trialsText, "Trials Aug 14");
    assert.equal(card.finalsText, "Final Sep 4");
    assert.equal(card.eligibilityNote, "Foals of 2025");
    assert.equal(card.raceDateStart, "2027-08-14");
    assert.equal(card.raceDateEnd, "2027-09-04");
    assert.equal(card.purseAddedCents, 15000000);
    assert.equal(card.purseEstimatedCents, 17500000);
    assert.equal(card.purseCents, 15000000);
    assert.equal(card.distance, "400 yards");
    assert.equal(card.officialPageUrl, "https://example.com/shop-stake");
    assert.equal(card.deadlines.length, 1);
    assert.equal(card.deadlines[0].dueOn, "2026-12-20");
    assert.equal(card.deadlines[0].label, "Original nomination");
    assert.equal(card.deadlines[0].amountCents, 25000);
    assert.equal(card.deadlines[0].kind, "original_nomination");
    assert.equal(card.deadlines[0].dueNote, "Postmark");

    const listed = await call("/api/nominations/races?q=Two%20Year%20Old", tokens.owner);
    const plain = (listed.data.races ?? []).find((row) => row.id === ageRace);
    assert.ok(plain, JSON.stringify(listed.data));
    assert.equal(plain.trialsText, null);
    assert.equal(plain.finalsText, null);
    assert.equal(plain.eligibilityNote, null);
    assert.equal(plain.raceDateEnd, null);
    assert.equal(plain.purseAddedCents, null);
    assert.equal(plain.purseEstimatedCents, null);
    assert.equal(plain.officialPageUrl, null);
    assert.equal(plain.deadlines[0].dueOn, "2026-12-29");
    assert.equal(plain.deadlines[0].label, "Sustaining payment");
    assert.equal(plain.deadlines[0].amountCents, 25000);
    assert.equal(plain.deadlines[0].kind, "sustaining");
    assert.equal(plain.deadlines[0].dueNote, null);
  } finally {
    await db.query("delete from nomination_races where id = $1", [raceId]);
  }
});

test("a passed deadline cannot be marked paid, and a closed race cannot be mailed", async () => {
  await db.query("update nomination_deadlines set due_on = '2026-01-02' where id = $1", [ageDeadline]);
  const marked = await call(`/api/nominations/horses/${colt}/payments/${ageDeadline}`, tokens.owner, {
    method: "PUT",
    body: { status: "paid" },
  });
  assert.equal(marked.status, 409, JSON.stringify(marked.data));
  assert.equal(marked.data.code, "deadline_passed");
  await db.query("update nomination_deadlines set due_on = '2026-12-29' where id = $1", [ageDeadline]);

  process.env.FEATURE_NOMINATION_MAIL = "on";
  try {
    await db.query("update nomination_deadlines set due_on = '2026-01-02' where id = $1", [ageDeadline]);
    const mailPrice = paidFeature("postgrid_mail");
    await db.query(
      `insert into paid_feature_consents (user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
       values ($1, 'postgrid_mail', $2, $3, $4, $5)`,
      [owner, mailPrice.priceSummary, mailPrice.priceCents, mailPrice.billingUnit, mailPrice.termsVersion],
    );
    const mailed = await call("/api/nominations/mail", tokens.owner, {
      method: "POST",
      body: { horseId: colt, raceId: ageRace, acknowledgedFinalAt: new Date().toISOString() },
    });
    assert.equal(mailed.status, 409, JSON.stringify(mailed.data));
    assert.equal(mailed.data.code, "deadline_passed");
  } finally {
    await db.query("update nomination_deadlines set due_on = '2026-12-29' where id = $1", [ageDeadline]);
    delete process.env.FEATURE_NOMINATION_MAIL;
  }
});

test("a seed-only race is not saved, and a reminder on it still stores", async () => {
  const previous = process.env.NOMINATION_STAKES_SEED;
  process.env.NOMINATION_STAKES_SEED = "on";
  try {
    const seed = require("../src/data/nominationStakesSeed.json");
    const race = seed.races.find((row) => row.form_url && row.deadlines.some((item) => item.due_on));
    const deadline = race.deadlines.find((item) => item.due_on);
    const detail = await call(`/api/nominations/races/${race.id}`, tokens.owner);
    assert.equal(detail.status, 200, JSON.stringify(detail.data));
    assert.equal(detail.data.race.seedOnly, true);
    assert.equal(detail.data.race.formUrl, race.form_url);

    const saved = await call(`/api/nominations/horses/${colt}/nominations/${race.id}`, tokens.owner, {
      method: "PUT",
      body: { status: "nominated" },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.seedOnly, true);
    assert.equal(saved.data.formUrl, race.form_url);
    assert.equal((await db.query("select id from horse_nominations where horse_id=$1 and race_id=$2", [colt, race.id])).rows.length, 0);

    const missed = await call(`/api/nominations/horses/${colt}/deadlines/12345678-1234-4234-8234-123456789012/reminders`, tokens.owner, {
      method: "POST",
      body: { remindAt: new Date().toISOString() },
    });
    assert.equal(missed.status, 404);

    const remindAt = new Date(Date.now() - 60_000).toISOString();
    const made = await call(`/api/nominations/horses/${colt}/deadlines/${deadline.id}/reminders`, tokens.owner, {
      method: "POST",
      body: { remindAt, note: "Seed form reminder" },
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    assert.equal(made.data.seedOnly, true);
    assert.equal(made.data.formUrl, race.form_url);
    assert.equal(made.data.reminder.deadlineId, deadline.id);

    const listed = await call(`/api/nominations/horses/${colt}/deadlines/${deadline.id}/reminders`, tokens.owner);
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.data.reminders.length, 1);
    assert.equal(listed.data.reminders[0].note, "Seed form reminder");

    await runNominationReminders(Date.now());
    await notifySettled();
    const alerts = async () =>
      (await db.query("select body from chat_alerts where user_id=$1 and kind='nomination' and ref=$2", [owner, `nomseed:${made.data.reminder.id}`])).rows;
    assert.equal((await alerts()).length, 1);
    assert.match((await alerts())[0].body, /Fast Colt/);
    assert.match((await alerts())[0].body, /Seed form reminder/);
    await runNominationReminders(Date.now());
    await notifySettled();
    assert.equal((await alerts()).length, 1);

    const removed = await call(
      `/api/nominations/horses/${colt}/deadlines/${deadline.id}/reminders/${made.data.reminder.id}`,
      tokens.owner,
      { method: "DELETE" },
    );
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
    const again = await call(`/api/nominations/horses/${colt}/deadlines/${deadline.id}/reminders`, tokens.owner);
    assert.equal(again.data.reminders.length, 0);
  } finally {
    if (previous === undefined) delete process.env.NOMINATION_STAKES_SEED;
    else process.env.NOMINATION_STAKES_SEED = previous;
  }
});
