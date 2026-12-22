// Nominations calendar: the flag, horse access, suggestions, and once-only reminders.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "";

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
const { useNominationMail } = require("../dist/lib/nominationMail");
const { ChequeNotCreated } = require("../dist/lib/postgridCheque");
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label, source_url)
     values ($1, 'Two Year Old', 2026, $2, 'published', 'quarter_horse', 2, 2, 'official', '2026-12-01', 'Los Alamitos', 'https://example.com/two-year-old')`,
    [ageRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, state_bred, source_kind, source_url, last_verified_on)
     values ($1, 'California Futurity', 2026, $2, 'published', 'quarter_horse', 2, 2, 'CA', 'official', 'https://example.com/california-futurity', '2026-12-01')`,
    [stateRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, eligibility_sexes, source_kind, source_url, last_verified_on)
     values ($1, 'Filly Futurity', 2026, $2, 'published', 'quarter_horse', 2, 2, '{filly}', 'official', 'https://example.com/filly-futurity', '2026-12-01')`,
    [fillyRace, track],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, foal_year_min, foal_year_max, nominates_unborn, source_kind, source_url, last_verified_on)
     values ($1, '2027 Futurity', 2027, $2, 'published', 'quarter_horse', 2027, 2027, true, 'official', 'https://example.com/2027-futurity', '2026-12-01')`,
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
  process.env.FEATURE_NOMINATIONS_CALENDAR = "";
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

test("owners list pending co-owner changes, and only the other owner can accept", async () => {
  const proposed = await call(`/api/nominations/horses/${mare}/races/${foalRace}`, tokens.coowner, {
    method: "PUT",
    body: { status: "considering", subject: "horse" },
  });
  assert.equal(proposed.status, 202, JSON.stringify(proposed.data));
  const changeId = proposed.data.change.id;

  const forOwner = await call(`/api/nominations/horses/${mare}/changes`, tokens.owner);
  assert.equal(forOwner.status, 200, JSON.stringify(forOwner.data));
  const row = forOwner.data.changes.find((item) => item.id === changeId);
  assert.ok(row, "the owner sees the pending change");
  assert.equal(row.kind, "nomination");
  assert.equal(row.payload.status, "considering");
  assert.equal(row.raceId, foalRace);
  assert.ok(row.raceName.length > 0);
  assert.equal(row.mine, false);
  assert.equal(row.canAccept, true);
  assert.notEqual(row.proposedBy.name, "You");

  const forProposer = await call(`/api/nominations/horses/${mare}/changes`, tokens.coowner);
  assert.equal(forProposer.status, 200);
  const own = forProposer.data.changes.find((item) => item.id === changeId);
  assert.equal(own.mine, true);
  assert.equal(own.canAccept, false);
  assert.equal(own.proposedBy.name, "You");

  const vet = await call(`/api/nominations/horses/${mare}/changes`, tokens.vet);
  assert.ok(vet.status === 403 || vet.status === 404, `vet ${vet.status}`);
  const stranger = await call(`/api/nominations/horses/${colt}/changes`, tokens.coowner);
  assert.equal(stranger.status, 404);

  const selfAccept = await call(`/api/nominations/horses/${mare}/changes/${changeId}/accept`, tokens.coowner, { method: "POST" });
  assert.equal(selfAccept.status, 403);
  const declined = await call(`/api/nominations/horses/${mare}/changes/${changeId}/decline`, tokens.owner, { method: "POST" });
  assert.equal(declined.status, 200);
  const after = await call(`/api/nominations/horses/${mare}/changes`, tokens.owner);
  assert.equal(after.data.changes.some((item) => item.id === changeId), false, "a declined change leaves the list");
  const saved = await db.query("select status from horse_nominations where horse_id = $1 and race_id = $2 and subject = 'horse'", [mare, foalRace]);
  assert.equal(saved.rows[0].status, "nominated", "declining keeps the earlier accepted nomination");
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, source_url, last_verified_on)
     values ($1, '2027 Rainbow Futurity', 2027, $2, 'published', 'quarter_horse', 'official', 'https://example.com/rainbow', '2026-12-01')`,
    [race, track],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 1, 'original_nomination', 'Original nomination', '2027-01-15', 50000, 'published', 'verified', 'official', 'https://example.com/rainbow', '2026-12-01')`,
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
  assert.equal(schedule.data.schedule.some((row) => row.expectedFoal === true && row.damName === "Royal Mare" && row.foalYear === 2027), true);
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
    [JSON.stringify({ race_name: "Verified Futurity", year: "2027", eligibility_breed: "quarter_horse", kind: "original_nomination", label: "Original nomination", due_on: "2027-01-15" })],
  );
  const verified = await call(`/api/admin/nominations/staging/${staged.rows[0].id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/verified", lastVerifiedOn: "2026-12-01", sourceLabel: "Track", publish: true },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.published, true);
  assert.equal(verified.data.publishProblem, null);
  const race = await db.query("select status, source_kind, source_url, last_verified_on, verified_by, verified_at from nomination_races where id = $1", [verified.data.raceId]);
  assert.equal(race.rows[0].status, "published");
  assert.equal(race.rows[0].source_kind, "official");
  assert.equal(race.rows[0].source_url, "https://example.com/verified");
  assert.ok(race.rows[0].last_verified_on);
  assert.equal(race.rows[0].verified_by, admin);
  assert.ok(race.rows[0].verified_at);
  const seen = await call(`/api/nominations/races/${verified.data.raceId}`, tokens.owner);
  assert.equal(seen.status, 200);
  assert.equal(seen.data.race.name, "Verified Futurity");

  // Verifying the same row again reuses its deadline instead of making a second copy.
  const again = await call(`/api/admin/nominations/staging/${staged.rows[0].id}/verify`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/verified", lastVerifiedOn: "2026-12-01", sourceLabel: "Track", publish: true },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.deadline.id, verified.data.deadline.id);
  const copies = await db.query("select count(*)::int as n from nomination_deadlines where race_id = $1", [verified.data.raceId]);
  assert.equal(copies.rows[0].n, 1);

  // Without an official https link nothing is written: no race, no deadline, and the row stays new.
  const unchecked = await db.query(
    `insert into nomination_import_staging (batch_id, sheet_tab, row_number, raw, normalized, state)
     values (gen_random_uuid(), 'Calendar Deadlines', 3, '{}'::jsonb, $1::jsonb, 'new') returning id`,
    [JSON.stringify({ race_name: "Unchecked Futurity", year: "2027", kind: "original_nomination", label: "Original", due_on: "2027-01-20" })],
  );
  for (const body of [
    { lastVerifiedOn: "2026-12-01", publish: true },
    { officialUrl: "http://example.com/plain", lastVerifiedOn: "2026-12-01", publish: true },
    { officialUrl: "https://example.com/future", lastVerifiedOn: "2099-01-01", publish: true },
  ]) {
    const refused = await call(`/api/admin/nominations/staging/${unchecked.rows[0].id}/verify`, adminToken, { method: "POST", body });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
  }
  assert.equal((await db.query("select count(*)::int as n from nomination_races where name = 'Unchecked Futurity'")).rows[0].n, 0);
  assert.equal((await db.query("select state from nomination_import_staging where id = $1", [unchecked.rows[0].id])).rows[0].state, "new");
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
    "insert into nomination_races (id, name, year, track_id, status, source_kind, source_url, last_verified_on) values ($1, $2, 2027, $3, 'published', 'official', 'https://example.com/pointed', '2026-12-01')",
    [raceId, name + " race", track],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 1, 'sustaining', 'Payment', $3, 'published', 'verified', 'official', 'https://example.com/pointed', '2026-12-01')`,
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
    `insert into nomination_races (id, name, year, track_id, status, source_kind, series_key, source_url, last_verified_on)
     values ($1, '2027 New Mexican Spring Futurity', 2027, $3, 'published', 'official', 'nm-spring-2027', 'https://example.com/nm-spring', '2026-12-01'),
            ($2, '2027 New Mexican Spring Futurity (RG2)', 2027, $3, 'published', 'official', 'nm-spring-2027', 'https://example.com/nm-spring', '2026-12-01')`,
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
    "insert into nomination_races (id, name, year, track_id, status, source_kind, source_url, last_verified_on) values ($1, '2027 New Mexican Spring Futurity (RG2)', 2027, $2, 'published', 'official', 'https://example.com/nm-spring', '2026-12-01')",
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
    body: { name: "Dash Stakes", year: 2027, raceDateStart: "2027-12-18", seriesKey: "dash-2027" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(made.data.race.status, "draft");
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
  const racePublished = await call(`/api/admin/nominations/races/${raceId}/publish`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash", lastVerifiedOn: "2026-12-01", sourceLabel: "Track", eligibilityBreed: "quarter_horse" },
  });
  assert.equal(racePublished.status, 200, JSON.stringify(racePublished.data));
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
    body: { name: "Dash Final", year: 2027, raceDateStart: "2027-12-18", seriesKey: "dash-2027" },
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
  const siblingPublished = await call(`/api/admin/nominations/races/${sibling.data.race.id}/publish`, adminToken, {
    method: "POST",
    body: { officialUrl: "https://example.com/dash-final", lastVerifiedOn: "2026-12-01", eligibilityBreed: "quarter_horse" },
  });
  assert.equal(siblingPublished.status, 200, JSON.stringify(siblingPublished.data));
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label, source_url)
     values ($1, 'Week Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos', 'https://example.com/week-dash'),
            ($6, 'Week Thoroughbred', $2, $3, 'published', 'thoroughbred', $4, $4, 'official', $5, 'Los Alamitos', 'https://example.com/week-tb')`,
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label, source_url)
     values ($1, 'Owed Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos', 'https://example.com/owed-dash')`,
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, last_verified_on, source_label, source_url)
     values ($1, 'Passed Dash', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', $5, 'Los Alamitos', 'https://example.com/passed-dash')`,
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
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, source_url, last_verified_on, source_label, race_date_end)
     values ($1, 'Already Ran', $2, $3, 'published', 'quarter_horse', $4, $4, 'official', 'https://example.com/already-ran-race', $5, 'Los Alamitos', $6)`,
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
  const upcoming = (monthBoard.data.schedule ?? []).find((row) => row.raceName === "Week Dash");
  assert.ok(upcoming);
  assert.equal(upcoming.status, undefined);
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
      `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, source_url, last_verified_on)
       select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
              'Bulk past ' || lpad(i::text, 3, '0'),
              2026, $1, 'published', 'quarter_horse', 'official', 'https://example.com/bulk-past', '2026-12-01'
       from generate_series(1, 101) i`,
      [track],
    );
    await db.query(
      `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
       select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
              s, 'sustaining', 'Past ' || s, $1::date, 1000, 'published', 'verified', 'official', 'https://example.com/bulk-past', '2026-12-01'
       from generate_series(1, 101) i
       cross join generate_series(1, 5) s`,
      [past],
    );
    await db.query(
      `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on) values
        ('00000000-0000-4000-8000-000000000001', 6, 'sustaining', 'Yesterday payment', $1, 1100, 'published', 'verified', 'official', 'https://example.com/bulk-past', '2026-12-01'),
        ($2, 6, 'sustaining', 'Today payment', $3, 1200, 'published', 'verified', 'official', 'https://example.com/bulk-past', '2026-12-01'),
        ($2, 7, 'sustaining', 'Tomorrow payment', $4, 1300, 'published', 'verified', 'official', 'https://example.com/bulk-past', '2026-12-01')`,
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
         purse_added_cents, purse_estimated_cents, distance, official_page_url, source_url, last_verified_on
       ) values (
         $1, 'Shop Stake Facts', 2027, 'G2', $2, 'published', 'quarter_horse', 'official',
         'Trials Aug 14', 'Final Sep 4', 'Foals of 2025', '2027-08-14', '2027-09-04',
         15000000, 17500000, '400 yards', 'https://example.com/shop-stake', 'https://example.com/shop-stake', '2026-12-01'
       )`,
      [raceId, track],
    );
    await db.query(
      `insert into nomination_deadlines (
         id, race_id, seq, kind, label, due_on, due_note, amount_cents, status, verification, source_kind, source_url, last_verified_on
       ) values ($1, $2, 1, 'original_nomination', 'Original nomination', '2026-12-20', 'Postmark', 25000, 'published', 'verified', 'official', 'https://example.com/shop-stake', '2026-12-01')`,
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

async function withSeed(run) {
  const previous = process.env.NOMINATION_STAKES_SEED;
  process.env.NOMINATION_STAKES_SEED = "on";
  try {
    await run(require("../src/data/nominationStakesSeed.json"));
  } finally {
    if (previous === undefined) delete process.env.NOMINATION_STAKES_SEED;
    else process.env.NOMINATION_STAKES_SEED = previous;
  }
}

/** A seed race with a form, a purse, a breed, a payee, and a priced deadline well ahead. */
const seedSample = (seed) =>
  seed.races.find((row) => row.form_url && row.eligibility_breed && row.payee_key && row.purse_added_cents && row.deadlines.some((item) => item.due_on > "2027-02-15" && item.amount_cents));

test("members never get a seed race or deadline, and staff get every one as an unverified draft", async () => {
  await withSeed(async (seed) => {
    const sample = seedSample(seed);
    const deadline = sample.deadlines.find((item) => item.due_on > "2027-02-15" && item.amount_cents);
    const raceIds = new Set(seed.races.map((row) => row.id));

    const list = await call("/api/nominations/races?limit=100", tokens.owner);
    assert.equal(list.status, 200, JSON.stringify(list.data));
    assert.ok(list.data.races.length > 0, "published races still show");
    assert.deepEqual(list.data.races.filter((row) => row.seedOnly || raceIds.has(row.id)), []);
    const month = await call(`/api/nominations/races?month=${deadline.due_on.slice(0, 7)}`, tokens.owner);
    assert.deepEqual(month.data.items.filter((row) => raceIds.has(row.raceId)), []);
    const search = await call(`/api/nominations/races?q=${encodeURIComponent(sample.name)}`, tokens.owner);
    assert.equal(search.data.total, 0);
    for (const path of ["/api/nominations/filters", "/api/nominations/my-schedule?window=month", `/api/nominations/horses/${colt}/suggestions`]) {
      const answer = await call(path, tokens.owner);
      assert.equal(answer.status, 200, path);
      const body = JSON.stringify(answer.data);
      assert.ok(!seed.races.some((row) => body.includes(row.id)) && !seed.tracks.some((row) => body.includes(row.id)), path);
    }
    assert.equal((await call(`/api/nominations/races/${sample.id}`, tokens.owner)).status, 404);
    const saved = await call(`/api/nominations/horses/${colt}/nominations/${sample.id}`, tokens.owner, { method: "PUT", body: { status: "nominated" } });
    assert.equal(saved.status, 404);
    const reminder = await call(`/api/nominations/horses/${colt}/deadlines/${deadline.id}/reminders`, tokens.owner, { method: "POST", body: { daysBefore: 7 } });
    assert.equal(reminder.status, 404);

    const admin = await guardAdmin("nom-seed-staff@example.test");
    const races = (await call("/api/admin/nominations/races", admin.token)).data.races.filter((row) => row.seedOnly);
    assert.equal(races.length, seed.races.length, "every lead is listed for review");
    assert.ok(races.every((row) => row.status === "draft"));
    const deadlines = (await call("/api/admin/nominations/deadlines", admin.token)).data.deadlines.filter((row) => row.seedOnly);
    assert.equal(deadlines.length, seed.races.reduce((sum, row) => sum + row.deadlines.length, 0));
    assert.ok(deadlines.every((row) => row.status === "draft" && row.verification === "unverified"));
    assert.equal((await call(`/api/admin/nominations/races/${sample.id}/publish`, admin.token, { method: "POST", body: {} })).status, 409);
  });
});

test("a published race shows only its own values, and taking it offline does not bring back its seed copy", async () => {
  await withSeed(async (seed) => {
    const sample = seedSample(seed);
    const lead = sample.deadlines.find((item) => item.due_on > "2027-02-15" && item.amount_cents);
    const hub = seed.tracks.find((row) => row.slug === sample.track_slug);
    const official = "https://example.com/official-seed-match";
    const place = (await db.query("insert into nomination_tracks (name, slug, state) values ($1, $2, $3) returning id", [hub.name, hub.slug, hub.state])).rows[0].id;
    const raceId = (await db.query(
      `insert into nomination_races (name, year, track_id, status, source_kind, source_url, last_verified_on)
       values ($1, $2, $3, 'published', 'official', $4, '2026-12-01') returning id`,
      [sample.name, sample.year, place, official],
    )).rows[0].id;
    try {
      await db.query(
        `insert into nomination_deadlines (race_id, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on)
         values ($1, 'sustaining', 'Checked payment', $2, 'published', 'verified', 'official', $3, '2026-12-01')`,
        [raceId, lead.due_on, official],
      );
      const find = (extra = "") => call(`/api/nominations/races?q=${encodeURIComponent(sample.name)}${extra}`, tokens.owner);

      const shop = await find(`&breed=${sample.eligibility_breed}`);
      assert.deepEqual(shop.data.races.map((row) => row.id), [raceId], "the breed filter still finds it");
      const detail = await call(`/api/nominations/races/${raceId}`, tokens.owner);
      assert.equal(detail.status, 200, JSON.stringify(detail.data));
      const race = detail.data.race;
      assert.equal(race.seedOnly, false);
      assert.equal(race.purseAddedCents, null);
      assert.equal(race.formUrl, null);
      assert.equal(race.deadlines.length, 1);
      assert.equal(race.deadlines[0].label, "Checked payment");
      assert.equal(race.deadlines[0].amountCents, null, "the lead's amount is not shown as checked");
      assert.equal(race.deadlines[0].payee, null);

      const admin = await guardAdmin("nom-seed-offline@example.test");
      const staffRow = async () => (await call("/api/admin/nominations/races", admin.token)).data.races.find((row) => row.id === raceId);
      assert.ok((await staffRow()).seedFilled.includes("form_url"), "staff still see what the lead says");

      const unset = async () => (await call("/api/nominations/filters", tokens.owner)).data.unsetBreed;
      const before = await unset();
      assert.ok((await staffRow()).seedFilled.includes("eligibility_breed"));
      const proof = { officialUrl: official, lastVerifiedOn: "2026-12-01" };
      const refused = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: proof });
      assert.equal(refused.data.code, "breed_required", "a breed only the seed file has is not enough");
      const stored = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: { ...proof, eligibilityBreed: sample.eligibility_breed } });
      assert.equal(stored.status, 200, JSON.stringify(stored.data));
      assert.equal((await db.query("select eligibility_breed from nomination_races where id = $1", [raceId])).rows[0].eligibility_breed, sample.eligibility_breed);
      assert.equal(await unset(), before - 1, "a breed filled from the seed counts as not set until it is stored");
      const checked = await staffRow();
      assert.equal(checked.status, "published");
      assert.equal(checked.eligibilityBreed, sample.eligibility_breed);
      assert.ok(!checked.seedFilled.includes("eligibility_breed"));

      const offline = await call(`/api/admin/nominations/races/${raceId}/unpublish`, admin.token, { method: "POST", body: {} });
      assert.equal(offline.status, 200, JSON.stringify(offline.data));
      assert.equal((await find()).data.total, 0);
      assert.equal((await call(`/api/nominations/races/${raceId}`, tokens.owner)).status, 404);
      assert.equal((await call(`/api/nominations/races/${sample.id}`, tokens.owner)).status, 404);
      assert.equal((await staffRow()).status, "draft");

      const again = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: { officialUrl: official, lastVerifiedOn: "2026-12-01" } });
      assert.equal(again.status, 200, JSON.stringify(again.data));
      assert.deepEqual((await find()).data.races.map((row) => row.id), [raceId]);
    } finally {
      await db.query("delete from nomination_races where id = $1", [raceId]);
      await db.query("delete from nomination_tracks where id = $1", [place]);
    }
  });
});

test("a reminder already set on a seed race is still sent once, names the race, and never links to a page members can't open", async () => {
  await withSeed(async (seed) => {
    const sample = seedSample(seed);
    const lead = sample.deadlines.find((item) => item.due_on > "2027-02-15" && item.amount_cents);
    const hub = seed.tracks.find((row) => row.slug === sample.track_slug);
    const add = async (event, over = {}) => {
      const detail = { id: crypto.randomUUID(), horseId: colt, horseName: "Fast Colt", deadlineId: lead.id, raceId: sample.id, note: "Seed form reminder", remindAt: new Date(Date.now() - 60_000).toISOString(), ...over };
      await db.query("insert into account_events (account_id, actor_id, event, detail) values ($1, $1, $2, $3)", [owner, event, JSON.stringify(detail)]);
      return detail;
    };
    const run = async () => {
      await runNominationReminders(Date.now());
      await notifySettled();
    };
    const alerts = async (ref) => (await db.query("select body, link from chat_alerts where user_id = $1 and ref = $2", [owner, ref])).rows;

    const first = await add("nomination.seed_reminder");
    await run();
    const [alert, ...more] = await alerts(`nomseed:${first.id}`);
    assert.equal(more.length, 0);
    assert.match(alert.body, /Fast Colt: Seed form reminder\. /);
    assert.ok(alert.body.includes(`${sample.name} isn't listed on Stayblz now. Check its official form.`), alert.body);
    assert.equal(alert.link, "/nominations");
    // Alerts are deleted after 30 days. The reminder must not go out again when its alert is gone.
    await db.query("delete from chat_alerts where user_id = $1 and ref = $2", [owner, `nomseed:${first.id}`]);
    await run();
    assert.equal((await alerts(`nomseed:${first.id}`)).length, 0);
    assert.equal((await db.query("select id from account_events where event = 'nomination.seed_reminder' and detail->>'id' = $1", [first.id])).rows.length, 1, "the record is kept");

    // A season reminder on a race that is offline.
    const offlineId = (await db.query("insert into nomination_races (name, year, status) values ('Offline Season Futurity', 2027, 'draft') returning id")).rows[0].id;
    const season = await add("nomination.season_watch", { raceId: offlineId, raceName: "Offline Season Futurity", note: undefined });
    await run();
    const [seasonAlert] = await alerts(`nomseason:${season.id}`);
    assert.match(seasonAlert.body, /Offline Season Futurity isn't listed on Stayblz now/);
    assert.equal(seasonAlert.link, "/nominations");
    await db.query("delete from nomination_races where id = $1", [offlineId]);

    // Staff published the lead as a real race: the reminder opens that one.
    const place = (await db.query("insert into nomination_tracks (name, slug, state) values ($1, $2, $3) returning id", [hub.name, hub.slug, hub.state])).rows[0].id;
    const raceId = (await db.query(
      `insert into nomination_races (name, year, track_id, status, eligibility_breed, source_kind, source_url, last_verified_on)
       values ($1, $2, $3, 'published', $4, 'official', 'https://example.com/from-lead', '2026-12-01') returning id`,
      [sample.name, sample.year, place, sample.eligibility_breed],
    )).rows[0].id;
    try {
      await db.query(
        `insert into nomination_deadlines (race_id, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on)
         values ($1, 'sustaining', 'Sustaining', $2, 'published', 'verified', 'official', 'https://example.com/from-lead', '2026-12-01')`,
        [raceId, lead.due_on],
      );
      const later = await add("nomination.seed_reminder");
      await run();
      const [opened] = await alerts(`nomseed:${later.id}`);
      assert.equal(opened.link, `/nominations/races/${raceId}`);
      assert.doesNotMatch(opened.body, /isn't listed/);
    } finally {
      await db.query("delete from nomination_races where id = $1", [raceId]);
      await db.query("delete from nomination_tracks where id = $1", [place]);
    }

    const waiting = await add("nomination.seed_reminder", { remindAt: "2030-01-01T00:00:00.000Z" });
    const removed = await call(`/api/nominations/horses/${colt}/deadlines/${lead.id}/reminders/${waiting.id}`, tokens.owner, { method: "DELETE" });
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
  });
});

test("a personal reminder on a race taken offline still goes out, without a link to its page", async () => {
  const raceId = (await db.query(
    "insert into nomination_races (name, year, status) values ('Offline Personal Futurity', 2027, 'draft') returning id",
  )).rows[0].id;
  const deadlineId = (await db.query(
    "insert into nomination_deadlines (race_id, kind, label, due_on, status, verification) values ($1, 'sustaining', 'Sustaining', '2027-06-01', 'draft', 'unverified') returning id",
    [raceId],
  )).rows[0].id;
  const id = (await db.query(
    "insert into nomination_reminders (user_id, horse_id, deadline_id, remind_at, note) values ($1, $2, $3, now() - interval '1 minute', 'Call the office') returning id",
    [owner, colt, deadlineId],
  )).rows[0].id;
  try {
    await runNominationReminders(Date.now());
    await notifySettled();
    const alerts = await db.query("select body, link from chat_alerts where ref = $1", [`nomextra:${id}`]);
    assert.equal(alerts.rows.length, 1);
    assert.match(alerts.rows[0].body, /Call the office\. Offline Personal Futurity isn't listed on Stayblz now/);
    assert.equal(alerts.rows[0].link, "/nominations");
  } finally {
    await db.query("delete from nomination_races where id = $1", [raceId]);
  }
});

/* ------------------------------------------------- Stage 1: only verify and publish can publish */

async function guardAdmin(email) {
  const id = crypto.randomUUID();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
  await db.query("select public.ensure_account($1)", [id]);
  return { id, token: session(id, email, "admin") };
}

test("generic create and edit can't verify or publish a race or a deadline", async () => {
  const admin = await guardAdmin("nom-guard-a@example.test");
  const published = await call("/api/admin/nominations/races", admin.token, {
    method: "POST",
    body: { name: "Guard Published Futurity", year: 2027, status: "published" },
  });
  assert.equal(published.status, 400, JSON.stringify(published.data));
  assert.equal(published.data.code, "use_publish_endpoint");
  assert.equal((await db.query("select count(*)::int as n from nomination_races where name = 'Guard Published Futurity'")).rows[0].n, 0);

  const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "Guard Futurity", year: 2027 } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(made.data.race.status, "draft");
  const raceId = made.data.race.id;

  for (const extra of [{ verification: "verified" }, { status: "published" }]) {
    const refused = await call("/api/admin/nominations/deadlines", admin.token, {
      method: "POST",
      body: { raceId, kind: "sustaining", label: "Refused", dueOn: "2027-05-01", ...extra },
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
    assert.equal(refused.data.code, "use_verify_endpoint");
  }
  assert.equal((await db.query("select count(*)::int as n from nomination_deadlines where race_id = $1", [raceId])).rows[0].n, 0);

  const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
    method: "POST",
    body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-05-01", status: "draft", verification: "unverified" },
  });
  assert.equal(deadline.status, 201, JSON.stringify(deadline.data));
  const deadlineId = deadline.data.deadline.id;
  for (const body of [{ verification: "verified" }, { status: "published" }]) {
    const refused = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
    assert.equal(refused.data.code, "use_verify_endpoint");
  }
  const row = await db.query("select status, verification from nomination_deadlines where id = $1", [deadlineId]);
  assert.deepEqual({ ...row.rows[0] }, { status: "draft", verification: "unverified" });

  const racePublish = await call(`/api/admin/nominations/races/${raceId}`, admin.token, { method: "PATCH", body: { status: "published" } });
  assert.equal(racePublish.status, 400);
  assert.equal(racePublish.data.code, "use_publish_endpoint");
  const archived = await call(`/api/admin/nominations/races/${raceId}`, admin.token, { method: "PATCH", body: { status: "archived" } });
  assert.equal(archived.status, 200, JSON.stringify(archived.data));
  assert.equal(archived.data.race.status, "archived");
  auth.destroySession(admin.token);
});

test("a race is published only with its own official source and a verified deadline", async () => {
  const admin = await guardAdmin("nom-guard-b@example.test");
  const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "Publish Futurity", year: 2027 } });
  const raceId = made.data.race.id;
  const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
    method: "POST",
    body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-06-01", amountCents: 10000 },
  });
  const deadlineId = deadline.data.deadline.id;
  const proof = { officialUrl: "https://example.com/publish-futurity", lastVerifiedOn: "2026-12-01", sourceLabel: "Track" };

  const early = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: proof });
  assert.equal(early.status, 409, JSON.stringify(early.data));
  assert.equal(early.data.code, "no_verified_deadline");

  for (const [id, body, status] of [
    [deadlineId, { ...proof, officialUrl: "http://example.com/plain" }, 400],
    [deadlineId, { ...proof, officialUrl: "" }, 400],
    [deadlineId, { ...proof, lastVerifiedOn: "2099-01-01" }, 400],
    [deadlineId, { ...proof, lastVerifiedOn: "2026-02-31" }, 400],
    [deadlineId, { officialUrl: proof.officialUrl }, 400],
    [crypto.randomUUID(), proof, 404],
    ["not-an-id", proof, 404],
  ]) {
    const refused = await call(`/api/admin/nominations/deadlines/${id}/verify`, admin.token, { method: "POST", body });
    assert.equal(refused.status, status, JSON.stringify(refused.data));
  }
  assert.equal((await db.query("select verification from nomination_deadlines where id = $1", [deadlineId])).rows[0].verification, "unverified");

  const verified = await call(`/api/admin/nominations/deadlines/${deadlineId}/verify`, admin.token, {
    method: "POST",
    body: { ...proof, publish: true },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  const checked = await db.query(
    "select status, verification, source_kind, source_url, last_verified_on, verified_by, verified_at from nomination_deadlines where id = $1",
    [deadlineId],
  );
  assert.equal(checked.rows[0].status, "published");
  assert.equal(checked.rows[0].verification, "verified");
  assert.equal(checked.rows[0].source_kind, "official");
  assert.equal(checked.rows[0].source_url, proof.officialUrl);
  assert.ok(checked.rows[0].last_verified_on);
  assert.equal(checked.rows[0].verified_by, admin.id);
  assert.ok(checked.rows[0].verified_at);
  assert.equal((await db.query("select count(*)::int as n from nomination_deadline_sources where deadline_id = $1", [deadlineId])).rows[0].n, 1);
  assert.equal(
    (await db.query("select count(*)::int as n from nomination_change_log where entity_id = $1 and reason = 'verified and published'", [deadlineId])).rows[0].n,
    1,
  );
  assert.equal((await call(`/api/nominations/races/${raceId}`, tokens.owner)).status, 404);

  for (const body of [{ ...proof, officialUrl: "" }, { ...proof, lastVerifiedOn: "2099-01-01" }]) {
    const refused = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));
  }
  const unset = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: proof });
  assert.equal(unset.status, 409, JSON.stringify(unset.data));
  assert.equal(unset.data.code, "breed_required");
  const unknown = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: { ...proof, eligibilityBreed: "paint" } });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.data));
  assert.equal((await call(`/api/nominations/races/${raceId}`, tokens.owner)).status, 404);
  const published = await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: { ...proof, eligibilityBreed: "thoroughbred" } });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.race.status, "published");
  assert.equal((await db.query("select eligibility_breed from nomination_races where id = $1", [raceId])).rows[0].eligibility_breed, "thoroughbred");
  const race = await db.query("select source_kind, source_url, last_verified_on, verified_by, verified_at from nomination_races where id = $1", [raceId]);
  assert.equal(race.rows[0].source_kind, "official");
  assert.equal(race.rows[0].source_url, proof.officialUrl);
  assert.ok(race.rows[0].last_verified_on);
  assert.equal(race.rows[0].verified_by, admin.id);
  assert.ok(race.rows[0].verified_at);
  assert.equal((await db.query("select count(*)::int as n from nomination_change_log where entity_id = $1 and reason = 'published'", [raceId])).rows[0].n, 1);
  assert.equal((await call(`/api/nominations/races/${raceId}`, tokens.owner)).status, 200);

  // A non-material edit keeps it published. Changing what members rely on, including the name, takes it offline.
  const quiet = await call(`/api/admin/nominations/races/${raceId}`, admin.token, { method: "PATCH", body: { seriesKey: "publish-futurity" } });
  assert.equal(quiet.data.race.status, "published");
  const renamed = await call(`/api/admin/nominations/races/${raceId}`, admin.token, { method: "PATCH", body: { name: "Publish Futurity Renamed" } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(renamed.data.race.status, "draft");
  assert.equal((await call(`/api/nominations/races/${raceId}`, tokens.owner)).status, 404);
  const reasons = await db.query("select reason from nomination_change_log where entity_id = $1 order by changed_at desc limit 1", [raceId]);
  assert.match(reasons.rows[0].reason, /changed name; taken offline/);

  assert.equal((await call(`/api/admin/nominations/races/${raceId}/publish`, admin.token, { method: "POST", body: proof })).status, 200);
  const offline = await call(`/api/admin/nominations/races/${raceId}/unpublish`, admin.token, { method: "POST", body: { reason: "checking the form" } });
  assert.equal(offline.status, 200, JSON.stringify(offline.data));
  assert.equal(offline.data.race.status, "draft");
  auth.destroySession(admin.token);
});

test("a material deadline edit needs verification again, moves pending extra reminders, and keeps the sent ledger", async () => {
  const admin = await guardAdmin("nom-guard-c@example.test");
  const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "Edit Futurity", year: 2027 } });
  const raceId = made.data.race.id;
  const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
    method: "POST",
    body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-06-01", amountCents: 10000 },
  });
  const deadlineId = deadline.data.deadline.id;
  const proof = { officialUrl: "https://example.com/edit-futurity", lastVerifiedOn: "2026-12-01", publish: true };
  const verify = () => call(`/api/admin/nominations/deadlines/${deadlineId}/verify`, admin.token, { method: "POST", body: proof });
  const state = async () => ({ ...(await db.query("select status, verification from nomination_deadlines where id = $1", [deadlineId])).rows[0] });
  assert.equal((await verify()).status, 200);

  const quiet = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { seq: 2, sourceLabel: "Track office" } });
  assert.equal(quiet.status, 200, JSON.stringify(quiet.data));
  assert.deepEqual(await state(), { status: "published", verification: "verified" });

  const relabeled = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { label: "Second sustaining" } });
  assert.equal(relabeled.status, 200, JSON.stringify(relabeled.data));
  assert.deepEqual(await state(), { status: "draft", verification: "unverified" });
  assert.equal((await verify()).status, 200);

  await db.query("insert into nomination_reminders_sent (account_id, horse_id, deadline_id, step) values ($1, $2, $3, 'd14')", [owner, colt, deadlineId]);
  await db.query(
    "insert into nomination_reminders (user_id, horse_id, deadline_id, remind_at) values ($1, $2, $3, '2027-05-25T15:00:00Z')",
    [owner, colt, deadlineId],
  );
  await db.query(
    "insert into nomination_reminders (user_id, horse_id, deadline_id, remind_at, sent_at) values ($1, $2, $3, '2027-05-18T15:00:00Z', now())",
    [owner, colt, deadlineId],
  );
  const moved = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { dueOn: "2027-06-08" } });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.deepEqual(await state(), { status: "draft", verification: "unverified" });
  const ledger = await db.query("select account_id, horse_id, step from nomination_reminders_sent where deadline_id = $1", [deadlineId]);
  assert.equal(ledger.rows.length, 1, "the sent d14 record is kept, so that step is not sent again");
  assert.deepEqual({ ...ledger.rows[0] }, { account_id: owner, horse_id: colt, step: "d14" });
  const extras = await db.query("select remind_at, sent_at from nomination_reminders where deadline_id = $1 order by remind_at", [deadlineId]);
  assert.equal(extras.rows.length, 2);
  assert.equal(new Date(extras.rows[0].remind_at).toISOString(), "2027-05-18T15:00:00.000Z", "a sent reminder stays as it was");
  assert.ok(extras.rows[0].sent_at, "a sent reminder stays marked sent");
  assert.equal(new Date(extras.rows[1].remind_at).toISOString(), "2027-06-01T15:00:00.000Z", "an unsent reminder moves 7 days");
  assert.equal(extras.rows[1].sent_at, null, "a moved reminder is still unsent");
  const reason = await db.query("select reason from nomination_change_log where entity_id = $1 order by changed_at desc limit 1", [deadlineId]);
  assert.match(reason.rows[0].reason, /changed due_on; needs verification again/);

  assert.equal((await verify()).status, 200);
  const disputed = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { verification: "disputed" } });
  assert.equal(disputed.status, 200, JSON.stringify(disputed.data));
  assert.deepEqual(await state(), { status: "draft", verification: "disputed" });

  await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { status: "cancelled" } });
  const closed = await verify();
  assert.equal(closed.status, 409, JSON.stringify(closed.data));
  assert.equal(closed.data.code, "deadline_closed");
  auth.destroySession(admin.token);
});

test("the database refuses a published row without an official source, and leaves older rows alone", async () => {
  const raceId = crypto.randomUUID();
  await db.query("insert into nomination_races (id, name, year, status, source_kind) values ($1, 'Guard Draft', 2027, 'draft', 'official')", [raceId]);
  const refused = async (sql, params) => {
    await assert.rejects(db.query(sql, params), (error) => error.code === "23514");
  };
  const insert =
    "insert into nomination_deadlines (race_id, seq, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on) values ($1, $2, 'sustaining', 'Guard', '2027-01-01', 'published', $3, $4, $5, $6)";
  await refused(insert, [raceId, 1, "unverified", "official", "https://example.com/g", "2026-12-01"]);
  await refused(insert, [raceId, 2, "verified", "calendar_lead", "https://example.com/g", "2026-12-01"]);
  await refused(insert, [raceId, 3, "verified", "official", "", "2026-12-01"]);
  await refused(insert, [raceId, 4, "verified", "official", "https://example.com/g", null]);
  await db.query(insert, [raceId, 5, "verified", "association_email", "https://example.com/g", "2026-12-01"]);

  const raceInsert = "insert into nomination_races (name, year, status, source_kind, source_url, last_verified_on) values ($1, 2027, 'published', $2, $3, $4)";
  await refused(raceInsert, ["Guard Race 1", "official", "", "2026-12-01"]);
  await refused(raceInsert, ["Guard Race 2", "calendar_lead", "https://example.com/r", "2026-12-01"]);
  await refused(raceInsert, ["Guard Race 3", "official", "https://example.com/r", null]);
  await db.query(raceInsert, ["Guard Race 4", "official", "https://example.com/r", "2026-12-01"]);
  await refused("update nomination_races set status = 'published' where id = $1", [raceId]);

  // A row published before the guard existed stays visible, and unrelated updates to it still work.
  const legacy = crypto.randomUUID();
  await db.query("alter table nomination_deadlines disable trigger nomination_deadlines_publish_guard");
  try {
    await db.query(
      "insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, status, verification) values ($1, $2, 9, 'sustaining', 'Legacy', '2027-02-01', 'published', 'verified')",
      [legacy, raceId],
    );
  } finally {
    await db.query("alter table nomination_deadlines enable trigger nomination_deadlines_publish_guard");
  }
  await db.query("update nomination_deadlines set seq = 10, label = 'Legacy row' where id = $1", [legacy]);
  await refused("update nomination_deadlines set source_url = '' where id = $1", [legacy]);
  await db.query("update nomination_deadlines set status = 'draft' where id = $1", [legacy]);
  await refused("update nomination_deadlines set status = 'published' where id = $1", [legacy]);
});

test("a failed reminder move after a due-date change answers 503 and keeps the saved deadline", async () => {
  const admin = await guardAdmin("nom-guard-move-fail@example.test");
  try {
    const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "Move Fail Futurity", year: 2027 } });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
      method: "POST",
      body: { raceId: made.data.race.id, kind: "sustaining", label: "Sustaining", dueOn: "2027-06-01" },
    });
    assert.equal(deadline.status, 201, JSON.stringify(deadline.data));
    const deadlineId = deadline.data.deadline.id;
    await db.query(
      "insert into nomination_reminders (user_id, horse_id, deadline_id, remind_at) values ($1, $2, $3, '2027-05-25T15:00:00Z')",
      [owner, colt, deadlineId],
    );

    // Only the update of a personal reminder fails. Reading the reminders and saving the deadline use the real database.
    const realFrom = supabase.from;
    supabase.from = (table) => {
      const query = realFrom(table);
      if (table !== "nomination_reminders") return query;
      query.update = () => ({ eq: () => ({ is: async () => ({ data: null, error: { code: "XX000", message: "test failure" } }) }) });
      return query;
    };
    let failed;
    try {
      failed = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "PATCH", body: { dueOn: "2027-06-08" } });
    } finally {
      supabase.from = realFrom;
    }
    assert.equal(failed.status, 503, JSON.stringify(failed.data));
    assert.equal(failed.data.code, "reminders_not_moved");

    const saved = await db.query("select due_on from nomination_deadlines where id = $1", [deadlineId]);
    assert.equal(new Date(saved.rows[0].due_on).toISOString().slice(0, 10), "2027-06-08", "the deadline change stays saved");
    const extra = await db.query("select remind_at, sent_at from nomination_reminders where deadline_id = $1", [deadlineId]);
    assert.equal(extra.rows.length, 1);
    assert.equal(new Date(extra.rows[0].remind_at).toISOString(), "2027-05-25T15:00:00.000Z", "the reminder that failed to move keeps its date");
    assert.equal(extra.rows[0].sent_at, null);
  } finally {
    auth.destroySession(admin.token);
  }
});

test("a failed in-use check stops a deadline delete, so its payment marks stay", async () => {
  const admin = await guardAdmin("nom-guard-delete-fail@example.test");
  try {
    const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "Delete Fail Futurity", year: 2027 } });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const raceId = made.data.race.id;
    const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
      method: "POST",
      body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-06-01" },
    });
    assert.equal(deadline.status, 201, JSON.stringify(deadline.data));
    const deadlineId = deadline.data.deadline.id;
    const nomination = await db.query(
      "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3) returning id",
      [colt, raceId, owner],
    );
    // Deleting the deadline would delete this mark with it (on delete cascade).
    const mark = await db.query(
      "insert into horse_nomination_payments (nomination_id, deadline_id, status, reference, marked_by) values ($1, $2, 'paid', '#3003', $3) returning id",
      [nomination.rows[0].id, deadlineId, owner],
    );

    // Only the in-use check on payment marks fails. Everything else, the delete included, uses the real database.
    const realFrom = supabase.from;
    let checks = 0;
    supabase.from = (table) => {
      const query = realFrom(table);
      if (table !== "horse_nomination_payments") return query;
      query.select = () => ({
        eq: () => ({
          limit: async () => {
            checks += 1;
            return { data: null, error: { code: "XX000", message: "test failure" } };
          },
        }),
      });
      return query;
    };
    let failed;
    try {
      failed = await call(`/api/admin/nominations/deadlines/${deadlineId}`, admin.token, { method: "DELETE" });
    } finally {
      supabase.from = realFrom;
    }
    assert.equal(checks, 1, "the in-use check ran and failed");
    assert.equal(failed.status, 503, JSON.stringify(failed.data));
    assert.equal(failed.data.code, "unavailable");
    assert.equal(failed.data.error, "Nominations are unavailable.");

    const kept = await db.query("select id from nomination_deadlines where id = $1", [deadlineId]);
    assert.equal(kept.rows.length, 1, "the deadline is not deleted");
    const marks = await db.query("select id, status, reference from horse_nomination_payments where deadline_id = $1", [deadlineId]);
    assert.deepEqual(marks.rows.map((row) => ({ ...row })), [{ id: mark.rows[0].id, status: "paid", reference: "#3003" }], "the payment mark is unchanged");
    const logged = await db.query("select count(*)::int as n from nomination_change_log where entity_id = $1 and reason = 'deleted'", [deadlineId]);
    assert.equal(logged.rows[0].n, 0, "no deletion is logged");
  } finally {
    auth.destroySession(admin.token);
  }
});

test("verify and publish need 2-step login when REQUIRE_STAFF_MFA is on", async () => {
  const admin = await guardAdmin("nom-guard-mfa@example.test");
  const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "MFA Futurity", year: 2027 } });
  const raceId = made.data.race.id;
  const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
    method: "POST",
    body: { raceId, kind: "sustaining", label: "Sustaining", dueOn: "2027-06-01" },
  });
  const proof = { officialUrl: "https://example.com/mfa", lastVerifiedOn: "2026-12-01", publish: true };
  const before = process.env.REQUIRE_STAFF_MFA;
  process.env.REQUIRE_STAFF_MFA = "true";
  try {
    for (const path of [`/api/admin/nominations/deadlines/${deadline.data.deadline.id}/verify`, `/api/admin/nominations/races/${raceId}/publish`]) {
      const blocked = await call(path, admin.token, { method: "POST", body: proof });
      assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
      assert.equal(blocked.data.code, "mfa_setup_required");
    }
  } finally {
    if (before === undefined) delete process.env.REQUIRE_STAFF_MFA;
    else process.env.REQUIRE_STAFF_MFA = before;
  }
  const row = await db.query("select verification, status from nomination_deadlines where id = $1", [deadline.data.deadline.id]);
  assert.deepEqual({ ...row.rows[0] }, { verification: "unverified", status: "draft" });
  auth.destroySession(admin.token);
});

test("admin race and deadline lists carry their source and say whether a row is seed-only", async () => {
  const admin = await guardAdmin("nom-admin-lists@example.test");
  const made = await call("/api/admin/nominations/races", admin.token, { method: "POST", body: { name: "List Source Futurity", year: 2027 } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const raceId = made.data.race.id;
  const deadline = await call("/api/admin/nominations/deadlines", admin.token, {
    method: "POST",
    body: { raceId, label: "Nomination", kind: "original_nomination", dueOn: "2027-05-01" },
  });
  assert.equal(deadline.status, 201, JSON.stringify(deadline.data));
  const deadlineId = deadline.data.deadline.id;
  const verified = await call(`/api/admin/nominations/deadlines/${deadlineId}/verify`, admin.token, {
    method: "POST",
    body: { officialUrl: "https://example.com/list-source", lastVerifiedOn: "2026-12-01", sourceLabel: "Example Association" },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));

  const races = await call("/api/admin/nominations/races?q=list%20source", admin.token);
  assert.equal(races.status, 200);
  const race = races.data.races.find((row) => row.id === raceId);
  assert.ok(race);
  assert.equal(race.seedOnly, false);
  assert.equal(race.status, "draft");
  assert.equal(race.lastVerifiedOn, null);

  const deadlines = await call(`/api/admin/nominations/deadlines?raceId=${raceId}`, admin.token);
  assert.equal(deadlines.status, 200);
  const row = deadlines.data.deadlines.find((item) => item.id === deadlineId);
  assert.equal(row.seedOnly, false);
  assert.equal(row.sourceUrl, "https://example.com/list-source");
  assert.equal(row.sourceLabel, "Example Association");
  assert.equal(String(row.lastVerifiedOn).slice(0, 10), "2026-12-01");
  assert.equal(row.verification, "verified");
});

// Payment detail preservation: a status-only save (Mark as paid on a mailed check) keeps the stored details.
// Its own race and deadlines keep these rows apart from the tests above.
const keepRace = "a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7";
const keepDirect = "a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a1";
const keepExplicit = "a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a2";
const keepNew = "a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a3";
const keepApproval = "a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a4";
const keepLegacy = "a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a5";
const keepProof = "a9a9a9a9-a9a9-4a9a-8a9a-a9a9a9a9a9a9";
const keepStored = { paid_on: "2026-12-10", amount_cents: 25000, method: "check", reference: "#1042", note: "Sent by courier", proof_document_id: keepProof };
let keepNominations = null;

/** One open race with five future deadlines, nominations for the colt (owner) and the mare (co-owner approval). */
async function keepSetup() {
  if (keepNominations) return keepNominations;
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, source_url, last_verified_on)
     values ($1, 'Keep Details Futurity', 2027, $2, 'published', 'quarter_horse', 'official', 'https://example.com/keep', '2026-12-01')`,
    [keepRace, track],
  );
  const deadlines = [keepDirect, keepExplicit, keepNew, keepApproval, keepLegacy];
  for (const [index, id] of deadlines.entries()) {
    await db.query(
      `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind, source_url, last_verified_on)
       values ($1, $2, $3, 'sustaining', $4, $5, 25000, 'published', 'verified', 'official', 'https://example.com/keep', '2026-12-01')`,
      [id, keepRace, index + 1, `Keep payment ${index + 1}`, daysFromToday(30 + index)],
    );
  }
  const made = await db.query(
    `insert into horse_nominations (horse_id, race_id, subject, status, created_by) values
      ($1, $3, 'horse', 'nominated', $4), ($2, $3, 'horse', 'nominated', $4)
     returning id, horse_id`,
    [colt, mare, keepRace, owner],
  );
  keepNominations = Object.fromEntries(made.rows.map((row) => [row.horse_id, row.id]));
  return keepNominations;
}

/** A mailed payment with every detail filled, stamped a minute ago so a later proposal is not "changed since". */
async function keepSeedMailed(nominationId, deadlineId) {
  await db.query(
    `insert into horse_nomination_payments (nomination_id, deadline_id, status, paid_on, amount_cents, method, reference, note, proof_document_id, marked_by, marked_at, updated_at)
     values ($1, $2, 'mailed', $3, $4, $5, $6, $7, $8, $9, now() - interval '1 minute', now() - interval '1 minute')`,
    [nominationId, deadlineId, keepStored.paid_on, keepStored.amount_cents, keepStored.method, keepStored.reference, keepStored.note, keepStored.proof_document_id, owner],
  );
}

async function keepRow(nominationId, deadlineId) {
  const { rows } = await db.query(
    `select status, to_char(paid_on, 'YYYY-MM-DD') as paid_on, amount_cents, method, reference, note, proof_document_id, marked_by
       from horse_nomination_payments where nomination_id = $1 and deadline_id = $2`,
    [nominationId, deadlineId],
  );
  return rows[0] ?? null;
}

function keepDetails(row) {
  return {
    paid_on: row.paid_on,
    amount_cents: row.amount_cents,
    method: row.method,
    reference: row.reference,
    note: row.note,
    proof_document_id: row.proof_document_id,
  };
}

const keepCleared = { paid_on: null, amount_cents: null, method: null, reference: "", note: "", proof_document_id: null };

test("a status-only payment save keeps the stored payment details", async () => {
  const noms = await keepSetup();
  await keepSeedMailed(noms[colt], keepDirect);
  const saved = await call(`/api/nominations/horses/${colt}/payments/${keepDirect}`, tokens.owner, {
    method: "PUT",
    body: { status: "paid" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.payment.status, "paid");
  assert.equal(saved.data.payment.reference, "#1042");
  const row = await keepRow(noms[colt], keepDirect);
  assert.equal(row.status, "paid");
  assert.deepEqual(keepDetails(row), keepStored);
  assert.equal(row.marked_by, owner);
});

test("sending one payment detail replaces all six, and the omitted ones are cleared", async () => {
  const noms = await keepSetup();
  await keepSeedMailed(noms[colt], keepExplicit);
  const saved = await call(`/api/nominations/horses/${colt}/payments/${keepExplicit}`, tokens.owner, {
    method: "PUT",
    body: { status: "paid", reference: "#2001" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const row = await keepRow(noms[colt], keepExplicit);
  assert.equal(row.status, "paid");
  assert.deepEqual(keepDetails(row), { ...keepCleared, reference: "#2001" });
});

test("a status-only save with no stored payment creates the row with empty details", async () => {
  const noms = await keepSetup();
  assert.equal(await keepRow(noms[colt], keepNew), null);
  const saved = await call(`/api/nominations/horses/${colt}/payments/${keepNew}`, tokens.owner, {
    method: "PUT",
    body: { status: "mailed" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.payment.status, "mailed");
  const row = await keepRow(noms[colt], keepNew);
  assert.equal(row.status, "mailed");
  assert.deepEqual(keepDetails(row), keepCleared);
  assert.equal(row.marked_by, owner);
});

test("an accepted co-owner status-only payment keeps the stored payment details", async () => {
  const noms = await keepSetup();
  await keepSeedMailed(noms[mare], keepApproval);
  const proposed = await call(`/api/nominations/horses/${mare}/payments/${keepApproval}`, tokens.coowner, {
    method: "PUT",
    body: { status: "paid" },
  });
  assert.equal(proposed.status, 202, JSON.stringify(proposed.data));
  assert.equal((await keepRow(noms[mare], keepApproval)).status, "mailed", "nothing changes until the other owner accepts");
  const stored = await db.query("select payload from horse_nomination_changes where id = $1", [proposed.data.change.id]);
  assert.equal(stored.rows[0].payload.details, false, "the proposal remembers it was status-only");
  const accepted = await call(`/api/nominations/horses/${mare}/changes/${proposed.data.change.id}/accept`, tokens.owner, { method: "POST" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const row = await keepRow(noms[mare], keepApproval);
  assert.equal(row.status, "paid");
  assert.deepEqual(keepDetails(row), keepStored);
});

test("a pending payment proposal saved before the details flag still replaces the details when accepted", async () => {
  const noms = await keepSetup();
  await keepSeedMailed(noms[mare], keepLegacy);
  // The payload shape paymentInput stored before `details` existed: every field present, empty when not sent.
  const legacy = await db.query(
    `insert into horse_nomination_changes (horse_id, race_id, deadline_id, proposed_by, kind, subject, payload, status, created_at)
     values ($1, $2, $3, $4, 'payment', 'horse', $5, 'pending', now()) returning id`,
    [
      mare,
      keepRace,
      keepLegacy,
      coowner,
      JSON.stringify({ status: "paid", method: null, paidOn: null, amount: null, note: "", reference: "", proof: null, subject: "horse", nominationId: noms[mare] }),
    ],
  );
  const accepted = await call(`/api/nominations/horses/${mare}/changes/${legacy.rows[0].id}/accept`, tokens.owner, { method: "POST" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const row = await keepRow(noms[mare], keepLegacy);
  assert.equal(row.status, "paid");
  assert.deepEqual(keepDetails(row), keepCleared, "a missing flag keeps the old full replacement");
});

// Mailed checks: the amount, the payee, and the closed check all come from one published, open deadline.
// The real mail store runs against the test database. Only the Stripe charger is fake.

/**
 * Makes a published race with these deadlines, in the order given, each with its own payee. The race has no payee.
 * Then asks for a quote, starts a mailing, and returns both answers with the saved rows and the charges.
 */
async function mailCase(name, deadlines) {
  const raceId = crypto.randomUUID();
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, source_url, last_verified_on)
     values ($1, $2, 2027, $3, 'published', 'quarter_horse', 'official', 'https://example.com/mail', '2026-12-01')`,
    [raceId, name, track],
  );
  for (const [index, item] of deadlines.entries()) {
    const payee = await db.query(
      `insert into nomination_payees (name, payable_to, address_line1, city, state, zip, status)
       values ($1, $1, '1 Track Road', 'Cypress', 'CA', '90630', 'verified') returning id`,
      [item.payee],
    );
    await db.query(
      `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, payee_id, status, verification, source_kind, source_url, last_verified_on)
       values ($1, $2, 'sustaining', $3, $4, $5, $6, $7, 'verified', 'official', 'https://example.com/mail', '2026-12-01')`,
      [raceId, index + 1, `Payment ${index + 1}`, item.due, item.cents, payee.rows[0].id, item.status ?? "published"],
    );
  }
  const price = paidFeature("postgrid_mail");
  await db.query(
    `insert into paid_feature_consents (user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, 'postgrid_mail', $2, $3, $4, $5)`,
    [owner, price.priceSummary, price.priceCents, price.billingUnit, price.termsVersion],
  );
  const charges = [];
  const flag = process.env.FEATURE_NOMINATION_MAIL;
  process.env.FEATURE_NOMINATION_MAIL = "on";
  useNominationMail({
    charger: {
      async start(input) {
        charges.push(input);
        return { checkoutUrl: "https://checkout.test/pay", clientSecret: null, providerRef: "cs_test_" + input.mailingId };
      },
      async paid() {
        return false;
      },
      async refund() {
        throw new Error("nothing is refunded in these tests");
      },
    },
  });
  try {
    const quote = await call(`/api/nominations/mail/quote?horseId=${colt}&raceId=${raceId}`, tokens.owner);
    const started = await call("/api/nominations/mail", tokens.owner, {
      method: "POST",
      body: { horseId: colt, raceId, acknowledgedFinalAt: new Date().toISOString() },
    });
    const saved = await db.query("select id, nomination_cents, total_cents, provider_cost_cents, fee_cents, payee_name from nomination_mailings where race_id = $1", [raceId]);
    return { quote, started, rows: saved.rows, charges };
  } finally {
    useNominationMail({ charger: null });
    if (flag === undefined) delete process.env.FEATURE_NOMINATION_MAIL;
    else process.env.FEATURE_NOMINATION_MAIL = flag;
  }
}

/** The quote, the saved mailing, and the Stripe charge all carry this amount and payee. */
function assertMailed(result, cents, payee) {
  assert.equal(result.quote.status, 200, JSON.stringify(result.quote.data));
  assert.equal(result.quote.data.available, true, JSON.stringify(result.quote.data));
  assert.equal(result.quote.data.nominationAmount, cents / 100);
  assert.equal(result.quote.data.payee, payee);
  assert.equal(result.started.status, 201, JSON.stringify(result.started.data));
  assert.equal(result.rows.length, 1);
  const [row] = result.rows;
  assert.equal(row.id, result.started.data.mailingId);
  assert.equal(row.nomination_cents, cents);
  assert.equal(row.payee_name, payee);
  assert.equal(result.charges.length, 1);
  const [charge] = result.charges;
  assert.equal(charge.mailingId, row.id);
  assert.equal(charge.nominationCents, cents);
  assert.equal(charge.nominationCents + charge.mailingCents + charge.feeCents, row.total_cents);
  assert.equal(Math.round(result.quote.data.total * 100), row.total_cents, "the quoted total is the charged total");
}

/** The mailing is refused, with nothing saved and nothing charged. */
function assertNotMailed(result, status, code) {
  assert.equal(result.started.status, status, JSON.stringify(result.started.data));
  assert.equal(result.started.data.code, code);
  assert.equal(result.quote.status, 200, JSON.stringify(result.quote.data));
  assert.equal(result.quote.data.available, false, "the quote does not offer what the mailing refuses");
  assert.equal(result.quote.data.nominationAmount, null);
  assert.equal(result.rows.length, 0, "no mailing is saved");
  assert.equal(result.charges.length, 0, "nothing is charged");
}

test("a mailed check skips an expired deadline and uses the open one's amount and payee", async () => {
  const result = await mailCase("Mail Expired Futurity", [
    { cents: 25000, due: daysFromToday(-20), payee: "Expired Payee" },
    { cents: 40000, due: daysFromToday(20), payee: "Open Payee" },
  ]);
  assertMailed(result, 40000, "Open Payee");
});

for (const status of ["draft", "superseded", "cancelled"]) {
  test(`a mailed check ignores an earlier ${status} deadline`, async () => {
    const result = await mailCase(`Mail ${status} Futurity`, [
      { cents: 25000, due: daysFromToday(10), payee: "Unpublished Payee", status },
      { cents: 40000, due: daysFromToday(20), payee: "Published Payee" },
    ]);
    assertMailed(result, 40000, "Published Payee");
  });
}

test("a mailed check uses the earliest open deadline, whatever order they were added in", async () => {
  const result = await mailCase("Mail Reverse Futurity", [
    { cents: 40000, due: daysFromToday(40), payee: "Later Payee" },
    { cents: 25000, due: daysFromToday(10), payee: "Sooner Payee" },
  ]);
  assertMailed(result, 25000, "Sooner Payee");
});

test("a future draft deadline does not reopen a race whose published deadline has passed", async () => {
  const result = await mailCase("Mail Closed Futurity", [
    { cents: 25000, due: daysFromToday(-5), payee: "Passed Payee" },
    { cents: 40000, due: daysFromToday(20), payee: "Draft Payee", status: "draft" },
  ]);
  assertNotMailed(result, 409, "deadline_passed");
});

test("a next deadline with no amount is refused, not replaced by a later one", async () => {
  const result = await mailCase("Mail No Amount Futurity", [
    { cents: null, due: daysFromToday(10), payee: "No Amount Payee" },
    { cents: 40000, due: daysFromToday(20), payee: "Later Payee" },
  ]);
  assertNotMailed(result, 400, "mail_unavailable");
  assert.equal(result.started.data.error, "The nomination amount isn't set.");
});

test("an undated deadline does not come before a dated open one", async () => {
  const result = await mailCase("Mail Undated Futurity", [
    { cents: 25000, due: null, payee: "Undated Payee" },
    { cents: 40000, due: daysFromToday(20), payee: "Dated Payee" },
  ]);
  assertMailed(result, 40000, "Dated Payee");
});

test("a deadline due today can still be mailed", async () => {
  const result = await mailCase("Mail Today Futurity", [{ cents: 25000, due: daysFromToday(0), payee: "Today Payee" }]);
  assertMailed(result, 25000, "Today Payee");
});

test("two open deadlines on the same earliest day are refused", async () => {
  const result = await mailCase("Mail Same Day Futurity", [
    { cents: 25000, due: daysFromToday(10), payee: "First Payee" },
    { cents: 40000, due: daysFromToday(10), payee: "Second Payee" },
  ]);
  assertNotMailed(result, 400, "mail_unavailable");
  assert.match(result.started.data.error, /more than one payment due on the same day/);
  assert.match(result.quote.data.reason, /more than one payment due on the same day/);
});

// A mailed check marks its own payment as mailed, once PostGrid says it is in the mail.
// Stripe and PostGrid are fake. The mail store, the signed webhook, and the payment marks are real.

/** Two horses nominated to one race with two payments due. The first horse's next payment is the one mailed. */
async function sentCase(name, { sender, run }) {
  const horse = await pointedHorse(owner, name, daysFromToday(20));
  const payee = await db.query(
    `insert into nomination_payees (name, payable_to, address_line1, city, state, zip, status)
     values ($1, $1, '1 Track Road', 'Cypress', 'CA', '90630', 'verified') returning id`,
    [name + " payee"],
  );
  await db.query("update nomination_deadlines set amount_cents = 25000, payee_id = $2 where id = $1", [horse.deadlineId, payee.rows[0].id]);
  const later = crypto.randomUUID();
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, payee_id, status, verification, source_kind, source_url, last_verified_on)
     values ($1, $2, 2, 'sustaining', 'Later payment', $3, 40000, $4, 'published', 'verified', 'official', 'https://example.com/sent', '2026-12-01')`,
    [later, horse.raceId, daysFromToday(60), payee.rows[0].id],
  );
  const otherHorse = await pointedHorse(owner, name + " Other", daysFromToday(20));
  const other = await db.query(
    "insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3) returning id",
    [otherHorse.horseId, horse.raceId, owner],
  );
  // The other horse has the same payment on file as unpaid, and an unpaid payment on another race.
  for (const [nominationId, deadlineId] of [[other.rows[0].id, horse.deadlineId], [otherHorse.nominationId, otherHorse.deadlineId]]) {
    await db.query("insert into horse_nomination_payments (nomination_id, deadline_id, status) values ($1, $2, 'unpaid')", [nominationId, deadlineId]);
  }
  const price = paidFeature("postgrid_mail");
  await db.query(
    `insert into paid_feature_consents (user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, 'postgrid_mail', $2, $3, $4, $5)`,
    [owner, price.priceSummary, price.priceCents, price.billingUnit, price.termsVersion],
  );
  const chequeId = "cheque_" + horse.horseId;
  const before = { flag: process.env.FEATURE_NOMINATION_MAIL, secret: process.env.POSTGRID_WEBHOOK_SECRET };
  process.env.FEATURE_NOMINATION_MAIL = "on";
  process.env.POSTGRID_WEBHOOK_SECRET = "hook-secret";
  let refunds = 0;
  useNominationMail({
    charger: {
      start: async (input) => ({ checkoutUrl: "https://checkout.test/pay", clientSecret: null, providerRef: "cs_test_" + input.mailingId }),
      paid: async () => true,
      paidAt: async () => new Date().toISOString(),
      refund: async () => {
        refunds += 1;
      },
    },
    sender: sender ?? (async () => ({ id: chequeId, status: "ready", imbStatus: null, trackingNumber: null })),
    wait: async () => {},
  });
  try {
    const started = await call("/api/nominations/mail", tokens.owner, {
      method: "POST",
      body: { horseId: horse.horseId, raceId: horse.raceId, acknowledgedFinalAt: new Date().toISOString() },
    });
    assert.equal(started.status, 201, JSON.stringify(started.data));
    await run({
      ...horse,
      later,
      otherHorseId: otherHorse.horseId,
      refunds: () => refunds,
      /** Opening the status page settles the payment and creates the check. */
      settle: async () => {
        const seen = await call("/api/nominations/mail/" + started.data.mailingId, tokens.owner);
        assert.equal(seen.status, 200, JSON.stringify(seen.data));
        return seen.data.status;
      },
      /** A signed PostGrid event for this check. */
      event: async (status) => {
        const body = JSON.stringify({ data: { id: chequeId, status } });
        const stamp = String(Date.now());
        const signature = createHmac("sha256", "hook-secret").update(`${stamp}.${body}`).digest("hex");
        const answer = await fetch(origin + "/api/nominations/mail/postgrid", {
          method: "POST",
          headers: { "Content-Type": "application/json", "PostGrid-Signature": `t=${stamp},v1=${signature}` },
          body,
        });
        await answer.text();
        return answer.status;
      },
      mark: () => keepRow(horse.nominationId, horse.deadlineId),
    });
    // Whatever happened to the mailed payment, nothing else moved.
    assert.equal(await keepRow(horse.nominationId, later), null, "the later payment is not marked");
    assert.equal((await keepRow(other.rows[0].id, horse.deadlineId)).status, "unpaid", "the other horse in this race is unchanged");
    assert.equal((await keepRow(otherHorse.nominationId, otherHorse.deadlineId)).status, "unpaid", "another race is unchanged");
  } finally {
    useNominationMail({ charger: null, sender: null, wait: null });
    if (before.flag === undefined) delete process.env.FEATURE_NOMINATION_MAIL;
    else process.env.FEATURE_NOMINATION_MAIL = before.flag;
    if (before.secret === undefined) delete process.env.POSTGRID_WEBHOOK_SECRET;
    else process.env.POSTGRID_WEBHOOK_SECRET = before.secret;
  }
}

test("a check marks its payment mailed only once it is in the mail, and repeated events change nothing", async () => {
  await sentCase("Sent Colt", {
    run: async ({ settle, event, mark, nominationId }) => {
      assert.equal(await settle(), "mailing");
      assert.equal(await mark(), null, "a created check is not mailed yet");
      assert.equal(await event("printing"), 200);
      assert.equal(await mark(), null, "a printing check is not mailed yet");

      assert.equal(await event("processed_for_delivery"), 200);
      const first = await mark();
      assert.equal(first.status, "mailed");
      assert.equal(first.marked_by, owner);
      const saved = async () => (await db.query("select id, marked_at, updated_at from horse_nomination_payments where nomination_id = $1", [nominationId])).rows;
      const stored = await saved();
      assert.equal(stored.length, 1);

      assert.equal(await event("processed_for_delivery"), 200);
      assert.equal(await event("completed"), 200);
      assert.equal(await settle(), "delivered");
      assert.deepEqual(await mark(), first);
      assert.deepEqual(await saved(), stored, "the mark is written once");
    },
  });
});

test("marking a payment mailed keeps its stored details", async () => {
  await sentCase("Sent Details Colt", {
    run: async ({ settle, event, mark, nominationId, deadlineId }) => {
      await keepSeedMailed(nominationId, deadlineId);
      await db.query("update horse_nomination_payments set status = 'planned' where nomination_id = $1", [nominationId]);
      await settle();
      assert.equal(await event("processed_for_delivery"), 200);
      const row = await mark();
      assert.equal(row.status, "mailed");
      assert.deepEqual(keepDetails(row), keepStored);
    },
  });
});

test("a payment already settled, or changed after the check went out, is left alone", async () => {
  for (const status of ["paid", "confirmed", "not_applicable", "mailed"]) {
    await sentCase(`Sent ${status} Colt`, {
      run: async ({ settle, event, mark, nominationId, deadlineId }) => {
        await keepSeedMailed(nominationId, deadlineId);
        await db.query("update horse_nomination_payments set status = $2 where nomination_id = $1", [nominationId, status]);
        const before = await mark();
        await settle();
        assert.equal(await event("processed_for_delivery"), 200);
        assert.deepEqual(await mark(), before);
      },
    });
  }
  await sentCase("Sent Corrected Colt", {
    run: async ({ settle, event, mark, horseId, deadlineId }) => {
      await settle();
      assert.equal(await event("processed_for_delivery"), 200);
      assert.equal((await mark()).status, "mailed");
      const corrected = await call(`/api/nominations/horses/${horseId}/payments/${deadlineId}`, tokens.owner, { method: "PUT", body: { status: "unpaid" } });
      assert.equal(corrected.status, 200, JSON.stringify(corrected.data));
      assert.equal(await event("processed_for_delivery"), 200);
      assert.equal((await mark()).status, "unpaid", "a repeated event does not undo the owner's change");
    },
  });
});

test("a check that can't be created, or is cancelled before mailing, does not mark the payment", async () => {
  await sentCase("Sent Failed Colt", {
    sender: async () => {
      throw new ChequeNotCreated("PostGrid refused the cheque (400).");
    },
    run: async ({ settle, mark, refunds }) => {
      assert.equal(await settle(), "refunded");
      assert.equal(refunds(), 1);
      assert.equal(await mark(), null);
    },
  });
  await sentCase("Sent Cancelled Colt", {
    run: async ({ settle, event, mark }) => {
      assert.equal(await settle(), "mailing");
      assert.equal(await event("cancelled"), 200);
      assert.equal(await settle(), "failed");
      assert.equal(await mark(), null);
    },
  });
});

test("a payment mark that fails to save is saved when PostGrid sends the event again", async () => {
  await sentCase("Sent Retry Colt", {
    run: async ({ settle, event, mark }) => {
      await settle();
      const realFrom = supabase.from;
      supabase.from = (table) => {
        const query = realFrom(table);
        if (table === "horse_nomination_payments") query.insert = async () => ({ data: null, error: { code: "XX000", message: "test failure" } });
        return query;
      };
      try {
        assert.equal(await event("processed_for_delivery"), 500);
      } finally {
        supabase.from = realFrom;
      }
      assert.equal(await mark(), null);
      assert.equal(await event("processed_for_delivery"), 200);
      assert.equal((await mark()).status, "mailed");
    },
  });
});

test("reminders stop for the horse whose check was mailed, and go on for the other horse", async () => {
  await sentCase("Sent Reminder Colt", {
    run: async ({ settle, event, mark, horseId, otherHorseId, deadlineId }) => {
      await db.query(
        `insert into nomination_reminder_prefs (account_id, enabled, days_before, timezone) values ($1, true, '{14}', 'America/Denver')
         on conflict (account_id) do update set enabled = true, days_before = '{14}', timezone = 'America/Denver'`,
        [owner],
      );
      const day = daysFromToday(6); // 14 days before the payment is due
      for (const id of [horseId, otherHorseId]) {
        await db.query("insert into nomination_reminders (user_id, horse_id, deadline_id, remind_at) values ($1, $2, $3, $4)", [owner, id, deadlineId, `${day}T15:00:00Z`]);
      }
      await settle();
      assert.equal(await event("processed_for_delivery"), 200);
      assert.equal((await mark()).status, "mailed");
      await runNominationReminders(Date.parse(`${day}T16:00:00Z`));
      await notifySettled();
      const automatic = await db.query("select horse_id from nomination_reminders_sent where deadline_id = $1 and account_id = $2", [deadlineId, owner]);
      assert.deepEqual(automatic.rows.map((row) => row.horse_id), [otherHorseId]);
      const extra = await db.query("select horse_id from nomination_reminders where deadline_id = $1 and sent_at is not null", [deadlineId]);
      assert.deepEqual(extra.rows.map((row) => row.horse_id), [otherHorseId]);
    },
  });
});

// An unfinished checkout is reused only while it is open and still matches. Otherwise it is closed before a new one opens.
// Stripe and PostGrid are fake, except in the last test, which checks the requests the real Stripe code sends.

/** A horse with one $250 payment due, and a first mailing whose checkout was opened but not paid. */
async function checkoutCase(name, run, { charger } = {}) {
  const horse = await pointedHorse(owner, name, daysFromToday(20));
  const addPayee = async (label) => {
    const made = await db.query(
      `insert into nomination_payees (name, payable_to, address_line1, city, state, zip, status)
       values ($1, $1, '1 Track Road', 'Cypress', 'CA', '90630', 'verified') returning id`,
      [label],
    );
    return made.rows[0].id;
  };
  const payeeId = await addPayee(name + " payee");
  await db.query("update nomination_deadlines set amount_cents = 25000, payee_id = $2 where id = $1", [horse.deadlineId, payeeId]);
  const price = paidFeature("postgrid_mail");
  await db.query(
    `insert into paid_feature_consents (user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, 'postgrid_mail', $2, $3, $4, $5)`,
    [owner, price.priceSummary, price.priceCents, price.billingUnit, price.termsVersion],
  );
  /** Every checkout opened, by id: what it charges and whether it can still be paid. */
  const sessions = new Map();
  const cheques = [];
  const fake = {
    start: async (input) => {
      const ref = "cs_test_" + input.mailingId;
      sessions.set(ref, { ...input, state: "open" });
      return { checkoutUrl: "https://checkout.test/" + ref, clientSecret: null, providerRef: ref };
    },
    paid: async (ref) => sessions.get(ref).state === "complete",
    paidAt: async (ref) => sessions.get(ref).paidAt ?? new Date().toISOString(),
    state: async (ref) => sessions.get(ref).state,
    // Like Stripe: only an open checkout can be closed.
    expire: async (ref) => {
      if (sessions.get(ref).state !== "open") throw new Error("not open");
      sessions.get(ref).state = "expired";
    },
    refund: async () => {
      throw new Error("nothing is refunded in these tests");
    },
  };
  const flag = process.env.FEATURE_NOMINATION_MAIL;
  process.env.FEATURE_NOMINATION_MAIL = "on";
  useNominationMail({
    charger: charger === null ? null : fake,
    sender: async (input) => {
      cheques.push(input);
      return { id: "cheque_" + horse.horseId, status: "ready", imbStatus: null, trackingNumber: null };
    },
    wait: async () => {},
  });
  const start = () =>
    call("/api/nominations/mail", tokens.owner, {
      method: "POST",
      body: { horseId: horse.horseId, raceId: horse.raceId, acknowledgedFinalAt: new Date().toISOString() },
    });
  try {
    const first = await start();
    assert.equal(first.status, 201, JSON.stringify(first.data));
    await run({
      ...horse,
      payeeId,
      addPayee,
      first: first.data,
      start,
      fake,
      sessions,
      cheques,
      session: (mailingId) => sessions.get("cs_test_" + mailingId),
      openSessions: () => [...sessions.values()].filter((item) => item.state === "open").length,
      rows: async () =>
        (await db.query("select id, status, nomination_cents, payee_name, mail_line1 from nomination_mailings where race_id = $1 order by created_at, id", [horse.raceId])).rows,
      notedDeadline: async (mailingId) =>
        (await db.query("select detail from account_events where event = 'nomination.mail_deadline' and detail->>'mailingId' = $1", [mailingId])).rows.map((row) => row.detail.deadlineId),
    });
  } finally {
    useNominationMail({ charger: null, sender: null, wait: null });
    if (flag === undefined) delete process.env.FEATURE_NOMINATION_MAIL;
    else process.env.FEATURE_NOMINATION_MAIL = flag;
  }
}

/** The second try got a new mailing, the old one is retired, and only the new checkout can be paid. */
async function assertReplaced(second, { first, rows, session, openSessions, sessions }) {
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.notEqual(second.data.mailingId, first.mailingId);
  assert.notEqual(second.data.checkoutUrl, first.checkoutUrl);
  const saved = await rows();
  assert.equal(saved.length, 2);
  assert.equal(saved.find((row) => row.id === first.mailingId).status, "failed");
  const row = saved.find((item) => item.id === second.data.mailingId);
  assert.equal(row.status, "pending_payment");
  assert.equal(sessions.size, 2);
  assert.equal(session(first.mailingId).state, "expired", "the old checkout can't be paid");
  assert.equal(openSessions(), 1);
  assert.equal(session(second.data.mailingId).nominationCents, row.nomination_cents, "the charge is the saved amount");
  return row;
}

test("an open checkout that still matches is reused", async () => {
  await checkoutCase("Checkout Same Colt", async ({ first, start, sessions, openSessions, rows }) => {
    const second = await start();
    assert.equal(second.status, 201, JSON.stringify(second.data));
    assert.deepEqual(second.data, first);
    assert.equal(sessions.size, 1);
    assert.equal(openSessions(), 1);
    assert.equal((await rows()).length, 1);
  });
});

test("a changed amount closes the old checkout and charges the new amount", async () => {
  await checkoutCase("Checkout Amount Colt", async (scene) => {
    await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [scene.deadlineId]);
    const second = await scene.start();
    const row = await assertReplaced(second, scene);
    assert.equal(row.nomination_cents, 40000);
    const third = await scene.start();
    assert.deepEqual(third.data, second.data, "the new checkout is reused in turn");
    assert.equal(scene.sessions.size, 2);
  });
});

test("a changed payee, or a changed payee address, closes the old checkout", async () => {
  await checkoutCase("Checkout Payee Colt", async (scene) => {
    await db.query("update nomination_deadlines set payee_id = $2 where id = $1", [scene.deadlineId, await scene.addPayee("New Payee")]);
    const row = await assertReplaced(await scene.start(), scene);
    assert.equal(row.payee_name, "New Payee");
  });
  await checkoutCase("Checkout Address Colt", async (scene) => {
    await db.query("update nomination_payees set address_line1 = '2 New Road' where id = $1", [scene.payeeId]);
    const row = await assertReplaced(await scene.start(), scene);
    assert.equal(row.mail_line1, "2 New Road");
  });
});

test("a different deadline with the same amount and payee closes the old checkout", async () => {
  await checkoutCase("Checkout Deadline Colt", async (scene) => {
    const next = crypto.randomUUID();
    await db.query("update nomination_deadlines set status = 'superseded' where id = $1", [scene.deadlineId]);
    await db.query(
      `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, payee_id, status, verification, source_kind, source_url, last_verified_on)
       values ($1, $2, 2, 'sustaining', 'Next payment', $3, 25000, $4, 'published', 'verified', 'official', 'https://example.com/next', '2026-12-01')`,
      [next, scene.raceId, daysFromToday(30), scene.payeeId],
    );
    const second = await scene.start();
    await assertReplaced(second, scene);
    assert.deepEqual(await scene.notedDeadline(scene.first.mailingId), [scene.deadlineId]);
    assert.deepEqual(await scene.notedDeadline(second.data.mailingId), [next], "the new mailing will mark the new deadline");
  });
});

test("an expired checkout is replaced even when nothing changed", async () => {
  await checkoutCase("Checkout Expired Colt", async (scene) => {
    scene.session(scene.first.mailingId).state = "expired";
    const row = await assertReplaced(await scene.start(), scene);
    assert.equal(row.nomination_cents, 25000);
  });
});

test("a completed checkout is never charged again, and one check goes out for what was paid", async () => {
  await checkoutCase("Checkout Complete Colt", async ({ first, start, session, sessions, rows, cheques, deadlineId }) => {
    session(first.mailingId).state = "complete";
    await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
    const second = await start();
    assert.equal(second.status, 201, JSON.stringify(second.data));
    assert.deepEqual(second.data, { mailingId: first.mailingId }, "no payment page is offered");
    assert.equal(sessions.size, 1);
    // With the amount back to what was paid, the check can go out. A lasting change is refunded (tests below).
    await db.query("update nomination_deadlines set amount_cents = 25000 where id = $1", [deadlineId]);
    for (let look = 0; look < 2; look += 1) {
      const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
      assert.equal(seen.data.status, "mailing");
    }
    assert.equal((await start()).data.mailingId, first.mailingId);
    assert.equal(sessions.size, 1);
    assert.equal((await rows()).length, 1);
    assert.equal(cheques.length, 1);
    assert.equal(cheques[0].nominationCents, 25000, "the check is for the amount that was paid");
  });
});

test("when the old checkout is paid while it is being replaced, no second one opens", async () => {
  await checkoutCase("Checkout Race Colt", async ({ first, start, fake, session, sessions, rows, deadlineId }) => {
    await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
    // It was open when checked, and paid before it could be closed.
    fake.state = async (ref) => {
      const { state } = sessions.get(ref);
      session(first.mailingId).state = "complete";
      return state;
    };
    const blocked = await start();
    assert.equal(blocked.status, 503, JSON.stringify(blocked.data));
    assert.equal(sessions.size, 1);
    const saved = await rows();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].status, "pending_payment", "the paid mailing is kept so it can still be sent");
    const again = await start();
    assert.deepEqual(again.data, { mailingId: first.mailingId });
    assert.equal(sessions.size, 1);
  });
});

test("an old checkout paid after the race changed is refunded, and no check goes out", async () => {
  const changes = {
    Amount: ({ deadlineId }) => db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]),
    Payee: async ({ deadlineId, addPayee }) => db.query("update nomination_deadlines set payee_id = $2 where id = $1", [deadlineId, await addPayee("Replacement Payee")]),
    Address: ({ payeeId }) => db.query("update nomination_payees set address_line1 = '2 New Road' where id = $1", [payeeId]),
    Passed: ({ deadlineId }) => db.query("update nomination_deadlines set due_on = $2 where id = $1", [deadlineId, daysFromToday(-1)]),
    Offline: ({ raceId }) => db.query("update nomination_races set status = 'draft' where id = $1", [raceId]),
    Replaced: async ({ deadlineId, raceId, payeeId }) => {
      await db.query("update nomination_deadlines set status = 'superseded' where id = $1", [deadlineId]);
      await db.query(
        `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, payee_id, status, verification, source_kind, source_url, last_verified_on)
         values ($1, 2, 'sustaining', 'Next payment', $2, 25000, $3, 'published', 'verified', 'official', 'https://example.com/next', '2026-12-01')`,
        [raceId, daysFromToday(30), payeeId],
      );
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    await checkoutCase(`Paid Late ${name} Colt`, async (scene) => {
      const refunds = [];
      scene.fake.refund = async (input) => {
        refunds.push(input);
      };
      // The member never pressed Pay again. They paid in the tab that was already open.
      await change(scene);
      const paid = scene.session(scene.first.mailingId);
      paid.state = "complete";
      for (let look = 0; look < 2; look += 1) {
        const seen = await call("/api/nominations/mail/" + scene.first.mailingId, tokens.owner);
        assert.equal(seen.status, 200, JSON.stringify(seen.data));
        assert.equal(seen.data.status, "refunded", name);
        assert.deepEqual(seen.data.timeline.map((step) => step.label), ["Paid", "Refunded"]);
      }
      assert.equal(scene.cheques.length, 0, `${name}: no check is created`);
      assert.equal(refunds.length, 1, `${name}: refunded once`);
      assert.equal(refunds[0].providerRef, "cs_test_" + scene.first.mailingId);
      assert.equal(refunds[0].amountCents, paid.nominationCents + paid.mailingCents + paid.feeCents, "everything paid is returned");
      assert.equal(await keepRow(scene.nominationId, scene.deadlineId), null, "the payment is not marked mailed");
    });
  }
});

test("renaming the horse after checkout does not refund the payment", async () => {
  await checkoutCase("Paid Renamed Colt", async ({ first, session, cheques, horseId }) => {
    await db.query("update owner_horses set name = 'New Name' where id = $1", [horseId]);
    session(first.mailingId).state = "complete";
    const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
    assert.equal(seen.data.status, "mailing", JSON.stringify(seen.data));
    assert.equal(cheques.length, 1);
  });
});

test("a failed lookup neither refunds nor mails, and the next look finishes the mailing", async () => {
  await checkoutCase("Paid Outage Colt", async ({ first, session, cheques, rows }) => {
    session(first.mailingId).state = "complete";
    const look = () => call("/api/nominations/mail/" + first.mailingId, tokens.owner);
    const realFrom = supabase.from;
    supabase.from = (table) => {
      const query = realFrom(table);
      if (table === "nomination_deadlines") query.execute = async () => ({ data: null, error: { code: "XX000", message: "test failure" } });
      return query;
    };
    try {
      // The fake refund throws, and a failed refund would leave this mailing "failed".
      assert.equal((await look()).status, 503);
    } finally {
      supabase.from = realFrom;
    }
    assert.equal((await rows())[0].status, "paid");
    assert.equal(cheques.length, 0);
    assert.equal((await look()).data.status, "mailing");
    assert.equal(cheques.length, 1);
  });
});

test("a check that may already exist is held for staff, not sent again or refunded", async () => {
  await checkoutCase("Paid Interrupted Colt", async ({ first, session, fake, cheques, rows, deadlineId }) => {
    let refunds = 0;
    fake.refund = async () => {
      refunds += 1;
    };
    session(first.mailingId).state = "complete";
    // The server stopped after it began making the check and before it saved PostGrid's id.
    await db.query("update nomination_mailings set status = 'mailing', paid_at = now(), updated_at = now() - interval '1 hour' where id = $1", [first.mailingId]);
    await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
    const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
    assert.equal(seen.data.status, "mailing", JSON.stringify(seen.data));
    assert.equal((await rows())[0].status, "mailing");
    assert.equal(cheques.length, 0);
    assert.equal(refunds, 0);
  });
});

test("a replaced checkout shows as replaced, and a paid mailing that failed still shows as failed", async () => {
  const admin = await guardAdmin("nom-mail-replaced@example.test");
  try {
    await checkoutCase("Shown Replaced Colt", async ({ first, start, session, fake, deadlineId }) => {
      const look = async (id) => (await call("/api/nominations/mail/" + id, tokens.owner)).data;
      const listed = async (id) => (await call("/api/admin/nominations/mailings", admin.token)).data.mailings.find((row) => row.id === id);
      await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
      const second = (await start()).data;

      const old = await look(first.mailingId);
      assert.equal(old.status, "replaced");
      assert.deepEqual(old.timeline, [], "it does not say Paid or Couldn't be mailed");
      const oldListed = await listed(first.mailingId);
      assert.equal(oldListed.status, "replaced");
      assert.equal(oldListed.paidAt, null);

      // Paid, then the race changed and the refund itself failed: a real failure.
      session(second.mailingId).state = "complete";
      await db.query("update nomination_deadlines set amount_cents = 50000 where id = $1", [deadlineId]);
      fake.refund = async () => {
        throw new Error("refund refused");
      };
      const failed = await look(second.mailingId);
      assert.equal(failed.status, "failed");
      assert.deepEqual(failed.timeline.map((step) => step.label), ["Paid", "Couldn't be mailed"]);
      assert.equal((await listed(second.mailingId)).status, "failed");
    });
  } finally {
    auth.destroySession(admin.token);
  }
});

/** The first instant of a Utah date. */
function utahMidnight(day) {
  const start = [6, 7].map((hours) => Date.parse(`${day}T00:00:00Z`) + hours * 3600000).find((ms) => utahToday(ms) === day && utahToday(ms - 1) < day);
  assert.ok(start, "Utah midnight for " + day);
  return start;
}

test("a payment made by the deadline is mailed, however late the status page is opened", async () => {
  const due = daysFromToday(-1);
  const midnight = utahMidnight(daysFromToday(0));
  const cases = [
    { name: "Early", paidAt: midnight - 40 * 3600000, sent: true },
    { name: "Last Second", paidAt: midnight - 1000, sent: true },
    { name: "Midnight", paidAt: midnight, sent: false },
  ];
  for (const { name, paidAt, sent } of cases) {
    await checkoutCase(`Paid ${name} Colt`, async ({ first, session, fake, cheques, deadlineId, raceId, payeeId }) => {
      let refunds = 0;
      fake.refund = async () => {
        refunds += 1;
      };
      Object.assign(session(first.mailingId), { state: "complete", paidAt: new Date(paidAt).toISOString() });
      // The deadline has passed by the time the page is opened, and the race's next payment is now the open one.
      await db.query("update nomination_deadlines set due_on = $2 where id = $1", [deadlineId, due]);
      await db.query(
        `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, payee_id, status, verification, source_kind, source_url, last_verified_on)
         values ($1, 2, 'sustaining', 'Next payment', $2, 40000, $3, 'published', 'verified', 'official', 'https://example.com/next', '2026-12-01')`,
        [raceId, daysFromToday(30), payeeId],
      );
      const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
      assert.equal(seen.data.status, sent ? "mailing" : "refunded", `${name}: ${JSON.stringify(seen.data)}`);
      assert.equal(cheques.length, sent ? 1 : 0, name);
      assert.equal(refunds, sent ? 0 : 1, name);
      const saved = await db.query("select paid_at from nomination_mailings where id = $1", [first.mailingId]);
      assert.equal(new Date(saved.rows[0].paid_at).getTime(), paidAt, "the saved payment time is Stripe's");
    });
  }
});

test("a timely payment is still refunded when the amount changed before the page was opened", async () => {
  await checkoutCase("Paid Timely Changed Colt", async ({ first, session, fake, cheques, deadlineId }) => {
    let refunds = 0;
    fake.refund = async () => {
      refunds += 1;
    };
    Object.assign(session(first.mailingId), { state: "complete", paidAt: new Date(utahMidnight(daysFromToday(0)) - 40 * 3600000).toISOString() });
    await db.query("update nomination_deadlines set due_on = $2, amount_cents = 40000 where id = $1", [deadlineId, daysFromToday(-1)]);
    const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
    assert.equal(seen.data.status, "refunded", JSON.stringify(seen.data));
    assert.equal(cheques.length, 0);
    assert.equal(refunds, 1);
  });
});

test("without a payment time nothing is mailed or refunded, and a later look finishes the mailing", async () => {
  await checkoutCase("Paid Unknown Colt", async ({ first, start, session, sessions, fake, cheques, rows, deadlineId }) => {
    let refunds = 0;
    fake.refund = async () => {
      refunds += 1;
    };
    session(first.mailingId).state = "complete";
    await db.query("update nomination_deadlines set due_on = $2 where id = $1", [deadlineId, daysFromToday(-1)]);
    const known = fake.paidAt;
    const outage = async () => {
      throw new Error("Stripe is down");
    };
    for (const paidAt of [async () => null, outage]) {
      fake.paidAt = paidAt;
      const seen = await call("/api/nominations/mail/" + first.mailingId, tokens.owner);
      assert.equal(seen.status, 200, JSON.stringify(seen.data));
      assert.equal(seen.data.status, "paid");
      assert.equal((await rows())[0].status, "paid");
    }
    assert.equal(cheques.length, 0);
    assert.equal(refunds, 0);

    fake.paidAt = known;
    session(first.mailingId).paidAt = new Date(utahMidnight(daysFromToday(0)) - 40 * 3600000).toISOString();
    assert.equal((await call("/api/nominations/mail/" + first.mailingId, tokens.owner)).data.status, "mailing");
    assert.equal(cheques.length, 1);
    assert.equal(refunds, 0);
    assert.equal(sessions.size, 1);
  });
});

test("the Stripe code takes the payment time only from a card charge that succeeded", async () => {
  const realFetch = globalThis.fetch;
  const key = process.env.STRIPE_SECRET_KEY;
  const created = Math.floor(Date.now() / 1000) - 60;
  const card = { created, status: "succeeded", paid: true, captured: true, payment_method_details: { type: "card" } };
  let charge = null;
  const lookups = [];
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).startsWith("https://api.stripe.com/")) return realFetch(url, options);
    if (options.method === "POST") {
      assert.ok(!String(url).includes("refunds"), "nothing is refunded");
      return Response.json({ id: "cs_test_time", url: "https://checkout.test/time" });
    }
    const asked = new URL(url);
    if (!asked.search) return Response.json({ status: "complete", payment_status: "paid", payment_intent: "pi_test" });
    lookups.push(asked.searchParams.get("expand[]"));
    return Response.json({ created: 1, payment_status: "paid", payment_intent: { created: 2, latest_charge: charge } });
  };
  try {
    await checkoutCase(
      "Checkout Time Colt",
      async ({ first, cheques }) => {
        const look = async () => (await call("/api/nominations/mail/" + first.mailingId, tokens.owner)).data.status;
        const unsure = [null, { ...card, payment_method_details: { type: "us_bank_account" } }, { ...card, status: "pending", paid: false }, { ...card, captured: false }, { ...card, created: undefined }];
        for (charge of unsure) assert.equal(await look(), "paid", JSON.stringify(charge));
        assert.equal(cheques.length, 0);
        charge = card;
        assert.equal(await look(), "mailing");
        assert.equal(cheques.length, 1);
        assert.deepEqual([...new Set(lookups)], ["payment_intent.latest_charge"]);
        const saved = await db.query("select paid_at from nomination_mailings where id = $1", [first.mailingId]);
        assert.equal(new Date(saved.rows[0].paid_at).getTime(), created * 1000);
      },
      { charger: null },
    );
  } finally {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
  }
});

// The Stripe webhook finishes a mailing when the member never comes back. Signatures, the route, and the mail store are
// real; Stripe's answers and PostGrid are fake.

const hookSecret = "whsec_nominationtestsecret";

/** checkoutCase, with the webhook secret set and a way to send events. */
async function webhookCase(name, run) {
  const before = { own: process.env.STRIPE_NOMINATION_WEBHOOK_SECRET, shared: process.env.STRIPE_WEBHOOK_SECRET };
  process.env.STRIPE_NOMINATION_WEBHOOK_SECRET = hookSecret;
  process.env.STRIPE_WEBHOOK_SECRET = "";
  try {
    await checkoutCase(name, async (scene) => {
      const refunds = [];
      scene.fake.refund = async (input) => {
        refunds.push(input);
      };
      const mailingId = scene.first.mailingId;
      const event = async (type, { payment = "paid", secret = hookSecret, age = 0, livemode = false, checkout = {} } = {}) => {
        const body = JSON.stringify({
          id: "evt_test_" + mailingId,
          type: "checkout.session." + type,
          livemode,
          data: { object: { id: "cs_test_" + mailingId, payment_status: payment, metadata: { mailingId }, ...checkout } },
        });
        const stamp = Math.floor(Date.now() / 1000) - age;
        const signature = createHmac("sha256", secret).update(`${stamp}.${body}`).digest("hex");
        const answer = await fetch(origin + "/api/nominations/mail/stripe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${stamp},v1=${signature}` },
          body,
        });
        await answer.text();
        return answer.status;
      };
      await run({
        ...scene,
        refunds,
        event,
        pay: () => Object.assign(scene.session(mailingId), { state: "complete" }),
        look: () => call("/api/nominations/mail/" + mailingId, tokens.owner),
        stored: async () => (await db.query("select status, postgrid_id, paid_at, refunded_at from nomination_mailings where id = $1", [mailingId])).rows[0],
        /** As if whoever was working on it stopped an hour ago. */
        idle: () => db.query("update nomination_mailings set updated_at = now() - interval '1 hour' where id = $1", [mailingId]),
      });
    });
  } finally {
    for (const [key, value] of [["STRIPE_NOMINATION_WEBHOOK_SECRET", before.own], ["STRIPE_WEBHOOK_SECRET", before.shared]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Everything written to the error log while this runs, one string per line. */
async function loggedErrors(run) {
  const real = console.error;
  const lines = [];
  console.error = (...parts) => lines.push(parts.map(String).join(" "));
  try {
    await run();
  } finally {
    console.error = real;
  }
  return lines;
}

/** Holds everyone who asks Stripe whether it was paid until this many have asked, so they all start from the same row. */
function meetAtPayment(fake, count) {
  const paid = fake.paid;
  let waiting = 0;
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  fake.paid = async (ref) => {
    waiting += 1;
    if (waiting >= count) open();
    await gate;
    return paid(ref);
  };
}

test("a paid mailing is sent by the webhook alone, and repeats send nothing more", async () => {
  await webhookCase("Hook Paid Colt", async ({ pay, event, look, stored, cheques, refunds }) => {
    pay();
    assert.equal(await event("completed"), 200);
    const row = await stored();
    assert.equal(row.status, "mailing");
    assert.ok(row.postgrid_id);
    assert.ok(row.paid_at);
    assert.equal(cheques.length, 1);
    assert.equal(await event("completed"), 200);
    assert.equal(await event("async_payment_succeeded"), 200);
    assert.equal((await look()).data.status, "mailing");
    assert.equal(cheques.length, 1);
    assert.equal(refunds.length, 0);
  });
});

test("webhooks and status pages at the same moment make one check, or one refund", async () => {
  for (const changed of [false, true]) {
    await webhookCase(`Hook Together ${changed} Colt`, async ({ pay, event, look, stored, fake, cheques, refunds, deadlineId }) => {
      if (changed) await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
      pay();
      meetAtPayment(fake, 4);
      const [first, second, ...looks] = await Promise.all([event("completed"), event("completed"), look(), look()]);
      for (const status of [first, second]) assert.ok(status === 200 || status === 500, String(status));
      for (const seen of looks) assert.equal(seen.status, 200, JSON.stringify(seen.data));
      assert.equal(cheques.length, changed ? 0 : 1);
      assert.equal(refunds.length, changed ? 1 : 0);
      assert.equal((await stored()).status, changed ? "refunded" : "mailing");
      assert.equal(await event("completed"), 200, "a retry finds it finished");
      assert.equal(cheques.length + refunds.length, 1);
    });
  }
});

test("a Stripe event that is not genuine, not ours, in the wrong mode, or sent while mail is off changes nothing", async () => {
  await webhookCase("Hook Refused Colt", async ({ pay, event, stored, cheques, refunds }) => {
    pay();
    assert.equal(await event("completed", { secret: "whsec_someoneelse" }), 400);
    assert.equal(await event("completed", { age: 3600 }), 400, "an old signature is not accepted");
    process.env.STRIPE_NOMINATION_WEBHOOK_SECRET = "";
    assert.equal(await event("completed", { secret: "" }), 503, "no secret is set");
    process.env.STRIPE_WEBHOOK_SECRET = hookSecret;
    assert.equal(await event("expired"), 200, "the shared secret is used when mail has none of its own");
    process.env.STRIPE_NOMINATION_WEBHOOK_SECRET = hookSecret;
    assert.equal(await event("completed", { livemode: true }), 503);
    assert.equal(await event("completed", { checkout: { metadata: {} } }), 200);
    assert.equal(await event("completed", { checkout: { id: "cs_test_other" } }), 200);
    assert.equal(await event("completed", { checkout: { metadata: { mailingId: crypto.randomUUID() } } }), 200);
    process.env.FEATURE_NOMINATION_MAIL = "";
    assert.equal(await event("completed"), 404);
    process.env.FEATURE_NOMINATION_MAIL = "on";
    assert.equal((await stored()).status, "pending_payment");
    assert.equal(cheques.length, 0);
    assert.equal(refunds.length, 0);
  });
});

test("a bank payment sends nothing while it clears, and is held once it does", async () => {
  await webhookCase("Hook Bank Colt", async ({ pay, event, stored, fake, cheques, refunds }) => {
    assert.equal(await event("completed", { payment: "unpaid" }), 200);
    assert.equal((await stored()).status, "pending_payment");
    pay();
    fake.paidAt = async () => null; // Stripe has no payment time that can be trusted for a bank payment.
    assert.equal(await event("async_payment_succeeded"), 200, "asking again would not help");
    const held = await stored();
    assert.equal(held.status, "paid");
    assert.equal(held.paid_at, null);
    assert.equal(cheques.length, 0);
    assert.equal(refunds.length, 0);
  });
});

test("a bank payment that fails is not mailed, and the member can start again", async () => {
  await webhookCase("Hook Bank Failed Colt", async ({ first, start, session, event, look, fake, cheques, refunds }) => {
    session(first.mailingId).state = "complete";
    fake.paid = async () => false;
    assert.equal(await event("completed", { payment: "unpaid" }), 200);
    assert.deepEqual((await start()).data, { mailingId: first.mailingId }, "no second payment while the first may still clear");
    assert.equal(await event("async_payment_failed", { payment: "unpaid" }), 200);
    assert.equal(await event("async_payment_failed", { payment: "unpaid" }), 200);
    const seen = await look();
    assert.equal(seen.data.status, "replaced");
    assert.deepEqual(seen.data.timeline, []);
    const again = await start();
    assert.equal(again.status, 201, JSON.stringify(again.data));
    assert.notEqual(again.data.mailingId, first.mailingId);
    assert.ok(again.data.checkoutUrl);
    assert.equal(cheques.length, 0);
    assert.equal(refunds.length, 0);
  });
});

test("an event Stripe can't confirm yet is answered 500, and the retry finishes it", async () => {
  await webhookCase("Hook Retry Colt", async ({ pay, event, stored, fake, cheques, refunds }) => {
    assert.equal(await event("completed"), 500, "Stripe's own answer does not say paid yet");
    assert.equal((await stored()).status, "pending_payment");
    pay();
    const known = fake.paidAt;
    fake.paidAt = async () => {
      throw new Error("Stripe is down");
    };
    assert.equal(await event("completed"), 500);
    assert.equal((await stored()).status, "paid");
    assert.equal(cheques.length, 0);
    fake.paidAt = known;
    assert.equal(await event("completed"), 200);
    assert.equal(cheques.length, 1);
    assert.equal(refunds.length, 0);
  });
});

test("a check that was made but not saved is never refunded or made again", async () => {
  await webhookCase("Hook Unsaved Colt", async ({ first, pay, event, stored, idle, refunds }) => {
    pay();
    const keys = [];
    const realFrom = supabase.from;
    useNominationMail({
      sender: async (input) => {
        keys.push(input.idempotencyKey);
        if (keys.length === 1) {
          // The database stops answering just after PostGrid makes the check.
          supabase.from = (table) => {
            const query = realFrom(table);
            if (table === "nomination_mailings") query.execute = async () => ({ data: null, error: { code: "XX000", message: "test failure" } });
            return query;
          };
        }
        return { id: "cheque_unsaved", status: "ready", imbStatus: null, trackingNumber: null };
      },
    });
    const errors = await loggedErrors(async () => {
      try {
        assert.equal(await event("completed"), 500);
      } finally {
        supabase.from = realFrom;
      }
    });
    assert.ok(errors.some((line) => line.includes("made but not saved") && line.includes(first.mailingId) && line.includes("cheque_unsaved")), "the log has what staff need");
    assert.equal((await stored()).status, "mailing");
    assert.equal((await stored()).postgrid_id, "");
    assert.equal(await event("completed"), 500, "it may still be in progress, so it is left alone");
    assert.equal(keys.length, 1);

    await idle();
    assert.equal(await event("completed"), 200, "it waits for staff, so another event would not help");
    assert.equal((await stored()).status, "mailing");
    assert.equal(keys.length, 1, "a later run never tries again");
    assert.equal(refunds.length, 0);
  });
});

test("no refund goes out while any try to make the check is unknown", async () => {
  const refused = () => new ChequeNotCreated("PostGrid refused the cheque (422).");
  const unknown = () => new Error("PostGrid could not be reached.");
  const cases = [
    { name: "All Unknown", tries: [unknown, unknown, unknown], refunded: false },
    { name: "Unknown First", tries: [unknown, refused, refused], refunded: false },
    { name: "Unknown Last", tries: [refused, refused, unknown], refunded: false },
    { name: "All Refused", tries: [refused, refused, refused], refunded: true },
  ];
  for (const { name, tries, refunded } of cases) {
    await webhookCase(`Hook ${name} Colt`, async ({ first, pay, event, look, stored, idle, refunds }) => {
      pay();
      const keys = [];
      useNominationMail({
        sender: async (input) => {
          keys.push(input.idempotencyKey);
          throw (tries[keys.length - 1] ?? refused)();
        },
      });
      const errors = await loggedErrors(async () => {
        assert.equal(await event("completed"), refunded ? 200 : 500, name);
      });
      assert.ok(errors.some((line) => line.includes(first.mailingId) && line.includes(refunded ? "confirmed that no check was made" : "UNCERTAIN")), errors.join("\n"));
      assert.deepEqual(keys, Array(3).fill("nomination-mail:" + first.mailingId));
      assert.equal((await stored()).status, refunded ? "refunded" : "mailing");
      // Later events and views would only be refused now. They must not turn an unknown check into a refund.
      await idle();
      assert.equal(await event("completed"), 200);
      assert.equal((await look()).data.status, refunded ? "refunded" : "mailing");
      assert.equal(keys.length, 3, "a later run never tries again");
      assert.equal(refunds.length, refunded ? 1 : 0);
    });
  }
});

test("a check is not tried again once two minutes have passed", async () => {
  await webhookCase("Hook Slow Colt", async ({ pay, event, stored, refunds }) => {
    pay();
    const realNow = Date.now;
    let tries = 0;
    useNominationMail({
      sender: async () => {
        tries += 1;
        Date.now = () => realNow() + 3 * 60000;
        throw new Error("PostGrid could not be reached.");
      },
    });
    try {
      assert.equal(await event("completed"), 500);
    } finally {
      Date.now = realNow;
    }
    assert.equal(tries, 1);
    assert.equal((await stored()).status, "mailing");
    assert.equal(refunds.length, 0);
  });
});

test("a webhook that isn't set up answers 503 and says which setting, without its value", async () => {
  await webhookCase("Hook Setup Colt", async ({ first, pay, event, stored, cheques }) => {
    pay();
    const realNow = Date.now;
    // Past the once-a-minute limit, whatever earlier tests logged.
    Date.now = () => realNow() + 2 * 60000;
    try {
      for (const value of ["", "not-a-secret-value"]) {
        process.env.STRIPE_NOMINATION_WEBHOOK_SECRET = value;
        const errors = await loggedErrors(async () => {
          assert.equal(await event("completed"), 503);
          assert.equal(await event("completed"), 503);
        });
        const named = errors.filter((line) => line.includes("STRIPE_NOMINATION_WEBHOOK_SECRET"));
        assert.equal(named.length, 1, "logged once a minute: " + errors.join("\n"));
        assert.ok(!errors.join().includes("not-a-secret-value"));
      }
      process.env.STRIPE_NOMINATION_WEBHOOK_SECRET = hookSecret;
      const forged = await loggedErrors(async () => {
        assert.equal(await event("completed", { secret: "whsec_someoneelse" }), 400);
        assert.equal(await event("completed", { secret: "whsec_someoneelse" }), 400);
      });
      assert.equal(forged.filter((line) => line.includes("signature doesn't match")).length, 1);
      const mode = await loggedErrors(async () => {
        assert.equal(await event("completed", { livemode: true }), 503);
      });
      assert.ok(mode.some((line) => line.includes("different modes") && line.includes(first.mailingId)));
      assert.equal((await stored()).status, "pending_payment");
      assert.equal(cheques.length, 0);
      assert.equal(await event("completed"), 200, "once it is set up, Stripe's retry finishes the mailing");
      assert.equal(cheques.length, 1);
    } finally {
      Date.now = realNow;
    }
  });
});

test("a Stripe key that can't be used is an error Stripe retries, not a payment time that can't be trusted", async () => {
  await webhookCase("Hook Key Colt", async ({ first, event, stored, cheques, refunds }) => {
    await db.query("update nomination_mailings set status = 'paid' where id = $1", [first.mailingId]);
    useNominationMail({ charger: null }); // The real Stripe code. Without a key it asks Stripe nothing.
    const key = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "";
    try {
      const errors = await loggedErrors(async () => {
        assert.equal(await event("completed"), 500);
      });
      assert.ok(errors.some((line) => line.includes("not finished") && line.includes(first.mailingId) && line.includes("STRIPE_SECRET_KEY")), errors.join("\n"));
    } finally {
      if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = key;
    }
    assert.equal((await stored()).status, "paid");
    assert.equal(cheques.length, 0);
    assert.equal(refunds.length, 0);
  });
});

test("a refund that was interrupted is finished, and never becomes a check", async () => {
  await webhookCase("Hook Refund Stopped Colt", async ({ first, pay, event, stored, idle, cheques, refunds }) => {
    pay();
    // The server stopped after it began the refund. The race would accept this mailing again now.
    await db.query("update nomination_mailings set status = 'paid', paid_at = now(), refunded_at = now(), updated_at = now() where id = $1", [first.mailingId]);
    assert.equal(await event("completed"), 500, "it may still be in progress, so it is left alone");
    assert.equal(refunds.length, 0);
    await idle();
    assert.equal(await event("completed"), 200);
    assert.equal((await stored()).status, "refunded");
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].idempotencyKey, "refund:" + first.mailingId);
    assert.equal(cheques.length, 0);
  });
});

test("the Stripe code checks and closes the old checkout before it opens a new one", async () => {
  const realFetch = globalThis.fetch;
  const key = process.env.STRIPE_SECRET_KEY;
  const requests = [];
  let opened = 0;
  let closes = false;
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).startsWith("https://api.stripe.com/")) return realFetch(url, options);
    const path = String(url).slice("https://api.stripe.com/v1/checkout/sessions".length);
    const method = options.method ?? "GET";
    requests.push({ method, path, key: options.headers["Idempotency-Key"], amount: options.body?.get("line_items[0][price_data][unit_amount]") });
    if (method === "GET") return Response.json({ status: "open", payment_status: "unpaid" });
    if (path.endsWith("/expire")) return closes ? Response.json({ status: "expired" }) : Response.json({ error: {} }, { status: 400 });
    opened += 1;
    return Response.json({ id: "cs_test_" + opened, url: "https://checkout.test/" + opened });
  };
  try {
    await checkoutCase(
      "Checkout Stripe Colt",
      async ({ first, start, rows, deadlineId }) => {
        await db.query("update nomination_deadlines set amount_cents = 40000 where id = $1", [deadlineId]);
        const refused = await start();
        assert.equal(refused.status, 503, JSON.stringify(refused.data));
        assert.match(refused.data.error, /couldn't be closed/);
        assert.equal(opened, 1, "no new checkout while the old one may be payable");
        assert.equal((await rows()).length, 1);

        closes = true;
        const second = await start();
        assert.equal(second.status, 201, JSON.stringify(second.data));
        assert.deepEqual(requests, [
          { method: "POST", path: "", key: "nomination-mail-checkout:" + first.mailingId, amount: "25000" },
          { method: "GET", path: "/cs_test_1", key: undefined, amount: undefined },
          { method: "POST", path: "/cs_test_1/expire", key: undefined, amount: undefined },
          { method: "GET", path: "/cs_test_1", key: undefined, amount: undefined },
          { method: "POST", path: "/cs_test_1/expire", key: undefined, amount: undefined },
          { method: "POST", path: "", key: "nomination-mail-checkout:" + second.data.mailingId, amount: "40000" },
        ]);
      },
      { charger: null },
    );
  } finally {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
  }
});

/** Runs with the calendar on, and with every read of one table failing when `table` is given. */
async function calendarOn(run, table = "") {
  const flag = process.env.FEATURE_NOMINATIONS_CALENDAR;
  const realFrom = supabase.from;
  process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
  if (table) {
    supabase.from = (name) => {
      const query = realFrom(name);
      if (name === table) query.then = (ok, err) => Promise.resolve({ data: null, error: { code: "XX000", message: "test failure" } }).then(ok, err);
      return query;
    };
  }
  try {
    return await run();
  } finally {
    supabase.from = realFrom;
    process.env.FEATURE_NOMINATIONS_CALENDAR = flag;
  }
}

test("a payee is verified only from an official link and day, and a material edit takes that away", async () => {
  await calendarOn(async () => {
    const admin = await guardAdmin("nom-payee-proof@example.test");
    const path = "/api/admin/nominations/payees";
    const save = (id, body) => call(id ? `${path}/${id}` : path, admin.token, { method: id ? "PATCH" : "POST", body });
    const proof = { officialUrl: "https://example.com/official-form", lastVerifiedOn: "2026-12-01" };
    const base = { name: "Proof Association", payableTo: "Proof Cup", addressLine1: "1 Form Road", paymentUrl: "https://example.com/pay" };

    assert.equal((await save(null, { ...base, status: "verified" })).status, 400);
    assert.equal((await save(null, { ...base, paymentUrlVerified: true })).status, 400);
    const made = await save(null, base);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const id = made.data.payee.id;
    assert.equal((await save(id, { status: "verified" })).status, 400);
    assert.equal((await save(id, { status: "verified", ...proof, lastVerifiedOn: "2999-01-01" })).status, 400);

    const checked = await save(id, { status: "verified", paymentUrlVerified: true, ...proof });
    assert.equal(checked.status, 200, JSON.stringify(checked.data));
    assert.equal(checked.data.payee.status, "verified");
    assert.equal(checked.data.payee.source_url, proof.officialUrl);
    assert.equal(String(checked.data.payee.last_verified_on).slice(0, 10), proof.lastVerifiedOn);

    // Saving the same details again, or a fee note, is not a new claim.
    const same = await save(id, { ...base, cardFeeNote: "3% on cards", status: "verified", paymentUrlVerified: true });
    assert.equal(same.status, 200, JSON.stringify(same.data));
    assert.equal(same.data.payee.status, "verified");

    assert.equal((await save(id, { addressLine1: "2 New Road", status: "verified" })).status, 400, "a changed address needs a new check");
    const moved = await save(id, { addressLine1: "2 New Road" });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.equal(moved.data.payee.status, "draft");
    assert.equal(moved.data.payee.payment_url_verified, false);
    const log = await db.query("select reason from nomination_change_log where entity = 'payee' and entity_id = $1 order by changed_at desc limit 1", [id]);
    assert.match(log.rows[0].reason, /address_line1; needs verification again/);
  });
});

test("a failed in-use check stops a payee or track delete", async () => {
  const admin = await guardAdmin("nom-payee-delete@example.test");
  const payee = await db.query("insert into nomination_payees (name) values ('Kept Payee') returning id");
  const spare = await db.query("insert into nomination_tracks (name) values ('Kept Track') returning id");
  await calendarOn(async () => {
    assert.equal((await call(`/api/admin/nominations/payees/${payee.rows[0].id}`, admin.token, { method: "DELETE" })).status, 503);
    assert.equal((await call(`/api/admin/nominations/tracks/${spare.rows[0].id}`, admin.token, { method: "DELETE" })).status, 503);
  }, "nomination_races");
  assert.equal((await db.query("select 1 from nomination_payees where id = $1", [payee.rows[0].id])).rows.length, 1);
  assert.equal((await db.query("select 1 from nomination_tracks where id = $1", [spare.rows[0].id])).rows.length, 1);
});

/** One person with one horse on a payment due in 7 days, whose nomination sorts after every other. */
async function reminderCase(email, run) {
  const person = (await db.query("insert into auth.users(id, email) values (gen_random_uuid(), $1) returning id", [email])).rows[0].id;
  await db.query("select public.ensure_account($1)", [person]);
  const horse = (await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Last Page Colt', 'Quarter Horse', 'colt') returning id", [person])).rows[0].id;
  const race = (await db.query(
    `insert into nomination_races (name, year, status, source_kind, source_url, last_verified_on)
     values ('Last Page Futurity', 2031, 'published', 'official', 'https://example.com/last-page', '2026-12-01') returning id`,
  )).rows[0].id;
  const deadline = (await db.query(
    `insert into nomination_deadlines (race_id, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on)
     values ($1, 'sustaining', 'Sustaining', '2031-05-15', 'published', 'verified', 'official', 'https://example.com/last-page', '2026-12-01') returning id`,
    [race],
  )).rows[0].id;
  const nomination = (await db.query(
    "insert into horse_nominations (id, horse_id, race_id, subject, status, created_by) values ('ffffffff-ffff-4fff-bfff-ffffffffffff', $1, $2, 'horse', 'nominated', $3) returning id",
    [horse, race, person],
  )).rows[0].id;
  const tick = () => runNominationReminders(Date.parse("2031-05-08T16:00:00Z"));
  const sent = async () => (await db.query("select step from nomination_reminders_sent where account_id = $1 and deadline_id = $2", [person, deadline])).rows.map((row) => row.step);
  try {
    await run({ person, horse, race, deadline, nomination, tick, sent });
  } finally {
    await notifySettled();
    await db.query("delete from owner_horses where owner_id = $1", [person]);
    await db.query("delete from nomination_races where id = $1", [race]);
  }
}

test("a reminder still goes out when more than 1,000 nominations come before it", async () => {
  await reminderCase("nom-last-page@example.test", async ({ person, tick, sent }) => {
    const filler = (await db.query("insert into nomination_races (name, year, status) values ('Filler Futurity', 2031, 'draft') returning id")).rows[0].id;
    try {
      await db.query("insert into owner_horses (owner_id, name) select $1, 'Filler ' || n from generate_series(1, 1000) n", [person]);
      await db.query(
        `insert into horse_nominations (horse_id, race_id, subject, status, created_by)
         select id, $2, 'horse', 'nominated', $1 from owner_horses where owner_id = $1 and name like 'Filler %'`,
        [person, filler],
      );
      await calendarOn(tick);
      assert.deepEqual(await sent(), ["d7"]);
    } finally {
      await db.query("delete from nomination_races where id = $1", [filler]);
    }
  });
});

test("no automatic reminder goes out while paid marks or reminder settings can't be read", async () => {
  await reminderCase("nom-read-fails@example.test", async ({ tick, sent }) => {
    for (const table of ["horse_nomination_payments", "nomination_reminder_prefs"]) {
      const errors = await loggedErrors(() => calendarOn(tick, table));
      assert.deepEqual(await sent(), [], table);
      assert.ok(errors.some((line) => line.includes("automatic reminders skipped")), errors.join("\n"));
    }
    await calendarOn(tick);
    assert.deepEqual(await sent(), ["d7"], "the next pass sends it");
  });
});

test("extra reminders on paid deadlines don't hold back an unpaid one", async () => {
  await reminderCase("nom-extra-page@example.test", async ({ person, horse, race, deadline, nomination, tick }) => {
    const paid = (await db.query(
      `insert into nomination_deadlines (race_id, kind, label, due_on, status, verification) values ($1, 'other', 'Paid one', '2031-04-01', 'draft', 'unverified') returning id`,
      [race],
    )).rows[0].id;
    await db.query("insert into horse_nomination_payments (nomination_id, deadline_id, status, marked_by) values ($1, $2, 'paid', $3)", [nomination, paid, person]);
    await db.query(
      `insert into nomination_reminders (id, user_id, horse_id, deadline_id, remind_at)
       select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, $1, $2, $3, '2031-05-01T00:00:00Z' from generate_series(1, 201) n`,
      [person, horse, paid],
    );
    const open = (await db.query(
      `insert into nomination_reminders (id, user_id, horse_id, deadline_id, remind_at)
       values ('ffffffff-ffff-4fff-bfff-fffffffffffe', $1, $2, $3, '2031-05-07T00:00:00Z') returning id`,
      [person, horse, deadline],
    )).rows[0].id;
    await calendarOn(tick);
    const rows = await db.query("select id, sent_at from nomination_reminders where user_id = $1 and sent_at is not null", [person]);
    assert.deepEqual(rows.rows.map((row) => row.id), [open]);
  });
});
