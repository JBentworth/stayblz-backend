// Bulk verify of nomination drafts, and member search by state and track.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_NOMINATIONS_CALENDAR;
delete process.env.NOMINATIONS_BULK_VERIFY;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const admin = "a7777777-7777-4777-8777-777777777777";
const member = "a1111111-1111-4111-8111-111111111111";
const trackCa = "11111111-1111-4111-8111-111111111111";
const trackOk = "22222222-2222-4222-8222-222222222222";
const dash = "33333333-3333-4333-8333-333333333333";
const oklahoma = "44444444-4444-4444-8444-444444444444";
const unmapped = "55555555-5555-4555-8555-555555555555";
const ready = "66666666-6666-4666-8666-666666666666";
const txRace = "77777777-7777-4777-8777-777777777777";
const missingPdf = "88888888-8888-4888-8888-888888888888";
const httpRace = "99999999-9999-4999-8999-999999999999";
const noDate = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const keptDeadline = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const sha = "ab".repeat(32);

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

async function pdf(raceId, path) {
  await db.query(
    `insert into nomination_documents (race_id, title, kind, storage_path, content_type, byte_size, sha256)
     values ($1, 'Form', 'nomination_form', $2, 'application/pdf', 12, $3)`,
    [raceId, path, sha],
  );
}

before(async () => {
  delete process.env.NOMINATIONS_BULK_VERIFY;
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [admin, "admin@example.test"],
    [member, "member@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("select public.ensure_account($1)", [id]);
  }
  await db.query(
    `insert into nomination_tracks (id, name, short_name, city, state) values
      ($1, 'Los Alamitos', 'LA', 'Cypress', 'California'),
      ($2, 'Remington Park', 'RP', 'Oklahoma City', 'Oklahoma')`,
    [trackCa, trackOk],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind) values
      ($1, 'Dash Futurity', 2026, $2, 'published', 'quarter_horse', 'official'),
      ($3, 'Oklahoma Derby', 2026, $4, 'published', 'thoroughbred', 'official'),
      ($5, 'Unmapped Stakes', 2026, null, 'published', null, 'official')`,
    [dash, trackCa, oklahoma, trackOk, unmapped],
  );
  await db.query(
    `update nomination_races set eligibility_sexes = '{colt,filly}', age_min = 2, age_max = 2, distance = '440 yards', purse_added_cents = 500000, form_url = 'https://example.com/dash-form' where id = $1`,
    [dash],
  );
  await db.query(
    `insert into nomination_deadlines (race_id, kind, label, due_on, verification, status) values
      ($1, 'original_nomination', 'Dash payment', '2027-02-01', 'verified', 'published'),
      ($2, 'original_nomination', 'Oklahoma payment', '2027-03-01', 'verified', 'published'),
      ($3, 'original_nomination', 'Unmapped payment', '2027-01-15', 'verified', 'published')`,
    [dash, oklahoma, unmapped],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, source_kind) values
      ($1, 'Ready Futurity', 2026, $2, 'draft', 'official'),
      ($3, 'Transaction Futurity', 2026, $2, 'draft', 'official'),
      ($4, 'No Paper', 2026, $2, 'draft', 'official'),
      ($5, 'Plain Link', 2026, $2, 'draft', 'official'),
      ($6, 'No Day', 2026, $2, 'draft', 'official')`,
    [ready, trackCa, txRace, missingPdf, httpRace, noDate],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, kind, label, due_on, verification, status, verified_at) values
      ($1, $2, 'sustaining', 'Already checked', '2026-05-01', 'verified', 'published', '2026-01-01T00:00:00Z')`,
    [keptDeadline, ready],
  );
  await db.query(
    `insert into nomination_deadlines (race_id, kind, label, due_on, verification, status) values
      ($1, 'original_nomination', 'Ready payment', '2026-06-01', 'unverified', 'draft'),
      ($1, 'late_payment', 'No day yet', null, 'unverified', 'draft'),
      ($2, 'original_nomination', 'Transaction payment', '2026-06-15', 'unverified', 'draft'),
      ($3, 'original_nomination', 'Paperless', '2026-06-01', 'unverified', 'draft'),
      ($4, 'original_nomination', 'Linked', '2026-06-01', 'unverified', 'draft'),
      ($5, 'original_nomination', 'Undated', null, 'unverified', 'draft')`,
    [ready, txRace, missingPdf, httpRace, noDate],
  );
  await db.query("update nomination_deadlines set how_to_pay = 'See http://example.com/form' where race_id = $1", [httpRace]);
  for (const [id, path] of [
    [ready, "forms/ready.pdf"],
    [txRace, "forms/tx.pdf"],
    [httpRace, "forms/http.pdf"],
    [noDate, "forms/nodate.pdf"],
  ]) await pdf(id, path);

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  tokens = {
    admin: session(admin, "admin@example.test", "admin"),
    member: session(member, "member@example.test"),
  };
  process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
  const hidden = await call("/api/admin/nominations/verify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: true },
  });
  assert.equal(hidden.status, 404);
  assert.equal((await call("/api/admin/nominations/drafts", tokens.admin)).status, 404);
  assert.equal((await call("/api/admin/nominations/verify-bulk", null, { method: "POST", body: { scope: "all_drafts", dryRun: true } })).status, 401);
  const flags = await call("/api/features");
  assert.equal(flags.data.nominationsBulkVerify, false);
  process.env.NOMINATIONS_BULK_VERIFY = "ON";
  assert.equal((await call("/api/admin/nominations/drafts", tokens.admin)).status, 404);
  process.env.NOMINATIONS_BULK_VERIFY = "on";
});

after(async () => {
  delete process.env.FEATURE_NOMINATIONS_CALENDAR;
  delete process.env.NOMINATIONS_BULK_VERIFY;
  for (const token of Object.values(tokens ?? {})) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("verified races filter by state, track, breed, and text", async () => {
  const state = await db.query("select state from nomination_races where id = $1", [dash]);
  assert.equal(state.rows[0].state, "CA");
  const slug = await db.query("select slug from nomination_tracks where id = $1", [trackCa]);
  assert.equal(slug.rows[0].slug, "los-alamitos");

  const filters = await call("/api/nominations/filters", tokens.member);
  assert.equal(filters.status, 200);
  assert.deepEqual(filters.data.states.map((row) => row.state), ["CA", "OK"]);
  assert.equal(filters.data.tracks.find((row) => row.slug === "los-alamitos").count, 1);
  assert.equal(filters.data.unmapped.length, 1);
  assert.equal(filters.data.unmapped[0].id, unmapped);
  assert.deepEqual(filters.data.unmapped[0].missing.sort(), ["state", "track"]);
  assert.equal(filters.data.unsetBreed, 1);
  const quarter = await call("/api/nominations/filters?breed=quarter_horse", tokens.member);
  assert.equal(quarter.status, 200);
  assert.deepEqual(quarter.data.states.map((row) => row.state), ["CA"]);
  assert.equal(quarter.data.unsetBreed, 1);
  assert.equal((await call("/api/nominations/filters?breed=paint", tokens.member)).status, 400);

  const all = await call("/api/nominations/races?limit=10", tokens.member);
  assert.equal(all.status, 200);
  assert.deepEqual(all.data.races.map((row) => row.name), ["Unmapped Stakes", "Dash Futurity", "Oklahoma Derby"]);
  assert.equal(all.data.total, 3);
  assert.equal(all.data.races[1].state, "CA");
  assert.equal(all.data.races[1].track.slug, "los-alamitos");
  assert.equal(all.data.races[1].purseCents, 500000);
  assert.equal(all.data.races[1].distance, "440 yards");
  assert.equal(all.data.races[1].formUrl, "https://example.com/dash-form");
  assert.deepEqual(all.data.races[1].age, { min: 2, max: 2 });
  assert.deepEqual(all.data.races[1].sex, ["colt", "filly"]);
  assert.equal(all.data.races.find((row) => row.name === "Oklahoma Derby").purseCents, undefined);

  const page = await call("/api/nominations/races?limit=1&offset=1", tokens.member);
  assert.equal(page.data.total, 3);
  assert.deepEqual(page.data.races.map((row) => row.name), ["Dash Futurity"]);

  const ca = await call("/api/nominations/races?state=CA&state=OK", tokens.member);
  assert.deepEqual(ca.data.races.map((row) => row.name).sort(), ["Dash Futurity", "Oklahoma Derby"]);
  const oneState = await call("/api/nominations/races?state=ca", tokens.member);
  assert.deepEqual(oneState.data.races.map((row) => row.name), ["Dash Futurity"]);
  const bySlug = await call("/api/nominations/races?track=los-alamitos", tokens.member);
  assert.deepEqual(bySlug.data.races.map((row) => row.name), ["Dash Futurity"]);
  const byId = await call(`/api/nominations/races?track=${trackOk}`, tokens.member);
  assert.deepEqual(byId.data.races.map((row) => row.name), ["Oklahoma Derby"]);
  const breed = await call("/api/nominations/races?breed=thoroughbred", tokens.member);
  assert.deepEqual(breed.data.races.map((row) => row.name), ["Oklahoma Derby"]);
  const text = await call("/api/nominations/races?q=california", tokens.member);
  assert.deepEqual(text.data.races.map((row) => row.name), ["Dash Futurity"]);
  const empty = await call("/api/nominations/races?q=zzzz-not-a-race", tokens.member);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.races, []);
  assert.equal(empty.data.total, 0);
  const dated = await call("/api/nominations/races?from=2030-01-01&to=2030-01-31", tokens.member);
  assert.deepEqual(dated.data.races, []);
  assert.equal((await call("/api/nominations/races?state=California", tokens.member)).status, 400);
  assert.equal((await call("/api/nominations/races?track=not a track", tokens.member)).status, 400);
});

test("dry run lists ineligible drafts and a failed write verifies nothing", async () => {
  assert.equal((await call("/api/admin/nominations/verify-bulk", tokens.member, { method: "POST", body: { scope: "all_drafts", dryRun: true } })).status, 403);
  const drafts = await call("/api/admin/nominations/drafts", tokens.admin);
  assert.equal(drafts.status, 200);
  assert.equal(drafts.data.ready, 2);
  assert.equal(drafts.data.attention, 3);
  const dry = await call("/api/admin/nominations/verify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: true },
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.dryRun, true);
  assert.equal(dry.data.batchId, null);
  assert.equal(dry.data.counts.races, 2);
  assert.equal(dry.data.counts.deadlines, 2);
  assert.equal(dry.data.counts.documents, 2);
  const reasons = Object.fromEntries(dry.data.ineligible.filter((row) => row.kind === "race").map((row) => [row.name, row.reasons]));
  assert.deepEqual(reasons["No Paper"], ["missing PDF"]);
  assert.deepEqual(reasons["Plain Link"], ["http:// link"]);
  assert.deepEqual(reasons["No Day"], ["no deadline date"]);
  assert.equal(dry.data.ineligible.some((row) => row.kind === "deadline" && row.reasons.includes("no deadline date")), true);
  const still = await db.query("select status from nomination_races where id = $1", [ready]);
  assert.equal(still.rows[0].status, "draft");
  const batches = await db.query("select count(*)::int as n from nomination_verify_batches");
  assert.equal(batches.rows[0].n, 0);

  const { error } = await supabase.rpc("nomination_bulk_verify", {
    p_admin: crypto.randomUUID(),
    p_race_ids: null,
    p_all: true,
    p_dry: false,
  });
  assert.ok(error);
  const afterFail = await db.query("select status, verified_at from nomination_races where id = $1", [ready]);
  assert.equal(afterFail.rows[0].status, "draft");
  assert.equal(afterFail.rows[0].verified_at, null);
  const batchAfter = await db.query("select count(*)::int as n from nomination_verify_batches");
  assert.equal(batchAfter.rows[0].n, 0);
});

test("a real verify is idempotent and undo restores only that batch", async () => {
  const first = await call("/api/admin/nominations/verify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: false },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.counts.races, 2);
  assert.ok(first.data.batchId);
  const row = await db.query("select status, verified_by, verified_at from nomination_races where id = $1", [ready]);
  assert.equal(row.rows[0].status, "published");
  assert.equal(row.rows[0].verified_by, admin);
  assert.ok(row.rows[0].verified_at);
  const deadline = await db.query(
    "select verification, status, verified_by from nomination_deadlines where race_id = $1 and label = 'Ready payment'",
    [ready],
  );
  assert.equal(deadline.rows[0].verification, "verified");
  assert.equal(deadline.rows[0].status, "published");
  assert.equal(deadline.rows[0].verified_by, admin);
  const kept = await db.query("select verification, verified_at from nomination_deadlines where id = $1", [keptDeadline]);
  assert.equal(kept.rows[0].verification, "verified");
  assert.equal(new Date(kept.rows[0].verified_at).toISOString(), "2026-01-01T00:00:00.000Z");
  const doc = await db.query("select verified_by from nomination_documents where race_id = $1", [ready]);
  assert.equal(doc.rows[0].verified_by, admin);
  const left = await db.query("select status from nomination_races where id = $1", [missingPdf]);
  assert.equal(left.rows[0].status, "draft");

  const again = await call("/api/admin/nominations/verify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: false },
  });
  assert.equal(again.data.counts.races, 0);
  assert.equal(again.data.batchId, null);
  const batches = await db.query("select count(*)::int as n from nomination_verify_batches");
  assert.equal(batches.rows[0].n, 1);

  const undoDry = await call("/api/admin/nominations/unverify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: true },
  });
  assert.equal(undoDry.data.counts.races, 2);
  assert.equal((await db.query("select status from nomination_races where id = $1", [ready])).rows[0].status, "published");

  const undo = await call("/api/admin/nominations/unverify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: false },
  });
  assert.equal(undo.data.counts.races, 2);
  assert.equal((await db.query("select status, verified_at from nomination_races where id = $1", [ready])).rows[0].status, "draft");
  assert.equal((await db.query("select verified_at from nomination_races where id = $1", [ready])).rows[0].verified_at, null);
  const restored = await db.query(
    "select verification, status, verified_at from nomination_deadlines where race_id = $1 and label = 'Ready payment'",
    [ready],
  );
  assert.equal(restored.rows[0].verification, "unverified");
  assert.equal(restored.rows[0].status, "draft");
  assert.equal(restored.rows[0].verified_at, null);
  const keptAfter = await db.query("select verification, verified_at from nomination_deadlines where id = $1", [keptDeadline]);
  assert.equal(keptAfter.rows[0].verification, "verified");
  assert.equal(new Date(keptAfter.rows[0].verified_at).toISOString(), "2026-01-01T00:00:00.000Z");
  const second = await call("/api/admin/nominations/unverify-bulk", tokens.admin, {
    method: "POST",
    body: { scope: "all_drafts", dryRun: false },
  });
  assert.equal(second.data.alreadyUndone, true);
  assert.equal(second.data.counts.races, 0);
});
