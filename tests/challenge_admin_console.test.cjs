const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
delete process.env.RACING_CHALLENGE_ALLOWED_USER_IDS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");

const JASON_ID = "fee2bc5f-3d44-4e28-a92f-635c3e97876a";
const OTHER_ADMIN_ID = "c0a1ad00-1111-4111-8111-111111111111";

let database, db, server, origin;
let jason, otherAdmin, member;
let tbSlotId, tbNominationId, qhSlotCount, qhNominationCount;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await db.query("insert into auth.users(id, email) values ($1, $2)", [JASON_ID, "jason.berry@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Jason', last_name='Berry' where id=$1", [JASON_ID]);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [OTHER_ADMIN_ID, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin' where id=$1", [OTHER_ADMIN_ID]);
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });

  qhSlotCount = (await db.query("select count(*)::int as n from challenge_stallion_slots where breed='QH'")).rows[0].n;
  qhNominationCount = (await db.query("select count(*)::int as n from challenge_nominations where breed='QH'")).rows[0].n;

  tbSlotId = (
    await db.query(
      `insert into challenge_stallion_slots
        (slot_number, stallion_name, equibase_sire_id, owner_user_id, status, enrollment_year, annual_fee_paid, breed)
       values (51, 'Into Mischief', 'TB-SIRE-001', $1, 'active', 2026, true, 'TB')
       returning id`,
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0].id;
  const tbHorseId = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'TB Admin Colt', 'Thoroughbred', 'colt', 2025, 'Into Mischief', $2) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id, "Leslie's Lady"],
    )
  ).rows[0].id;
  tbNominationId = (
    await db.query(
      `insert into challenge_nominations
        (horse_id, sire_slot_id, dam_name, foal_year, age_category, status, nomination_fee_paid, qtr_sustaining_paid, breed)
       values ($1, $2, $3, 2025, 'yearling', 'eligible', true, true, 'TB')
       returning id`,
      [tbHorseId, tbSlotId, "Leslie's Lady"],
    )
  ).rows[0].id;
  await db.query(
    `insert into challenge_fee_ledger (quarter_id, kind, amount, stallion_slot_id, nomination_id)
     values ('2027-Q1', 'stallion_annual', 5000, $1, null),
            ('2027-Q1', 'yearling', 700, null, $2)`,
    [tbSlotId, tbNominationId],
  );

  jason = auth.createSession({
    id: JASON_ID,
    username: "jason.berry@example.test",
    displayName: "Jason Berry",
    role: "admin",
    email: "jason.berry@example.test",
  });
  otherAdmin = auth.createSession({
    id: OTHER_ADMIN_ID,
    username: "challenge.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.admin@example.test",
  });
  member = auth.createSession({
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
  auth.destroySession(jason);
  auth.destroySession(otherAdmin);
  auth.destroySession(member);
  await new Promise((resolve) => server.close(resolve));
});

async function json(path, options = {}) {
  const res = await fetch(origin + path, options);
  return { status: res.status, body: await res.json() };
}

test("admin console answers 404 for anonymous, member, and other admin callers", async () => {
  const paths = [
    "/api/challenge/admin/overview",
    "/api/challenge/admin/slots",
    "/api/challenge/admin/nominations",
    "/api/challenge/admin/audit-log",
  ];
  for (const path of paths) {
    const anon = await json(path);
    assert.equal(anon.status, 404);
    const asMember = await json(path, { headers: { authorization: "Bearer " + member } });
    assert.equal(asMember.status, 404);
    const asOtherAdmin = await json(path, { headers: { authorization: "Bearer " + otherAdmin } });
    assert.equal(asOtherAdmin.status, 404);
  }
  const syncAnon = await json("/api/challenge/admin/sync/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "fixture" }),
  });
  assert.equal(syncAnon.status, 404);
  const syncOther = await json("/api/challenge/admin/sync/run", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherAdmin },
    body: JSON.stringify({ source: "fixture" }),
  });
  assert.equal(syncOther.status, 404);
});

test("allowed admin can read overview, slots, and nominations for one breed", async () => {
  const overview = await json("/api/challenge/admin/overview", { headers: { authorization: "Bearer " + jason } });
  assert.equal(overview.status, 200);
  assert.equal(overview.body.breed, "QH");
  assert.equal(overview.body.slots.filled, qhSlotCount - 1);
  assert.equal(overview.body.slots.cap, 50);
  assert.equal(typeof overview.body.waitlistCount, "number");
  assert.equal(typeof overview.body.renewalsDueIn60Days, "number");
  assert.ok(Array.isArray(overview.body.foals));
  assert.ok(overview.body.payments);
  assert.equal(typeof overview.body.cashCollected, "number");
  assert.equal(typeof overview.body.adminReserve, "number");
  assert.equal(typeof overview.body.currentPool, "number");
  assert.ok(Array.isArray(overview.body.nextDeadlines));
  assert.ok(Array.isArray(overview.body.syncHealth));
  assert.ok(overview.body.verification.w9);
  assert.ok(overview.body.verification.ownership);
  assert.ok(overview.body.verification.connect);

  const slots = await json("/api/challenge/admin/slots?breed=QH", { headers: { authorization: "Bearer " + jason } });
  assert.equal(slots.status, 200);
  assert.equal(slots.body.breed, "QH");
  assert.equal(slots.body.slots.length, qhSlotCount);
  assert.ok(slots.body.slots.every((slot) => slot.breed === "QH"));
  assert.ok(slots.body.slots[0].holder);
  assert.ok("wave" in slots.body.slots[0]);
  assert.ok("price" in slots.body.slots[0]);
  assert.ok("renewalDate" in slots.body.slots[0]);
  assert.ok("status" in slots.body.slots[0]);

  const nominations = await json("/api/challenge/admin/nominations?breed=QH&stage=yearling", {
    headers: { authorization: "Bearer " + jason },
  });
  assert.equal(nominations.status, 200);
  assert.equal(nominations.body.breed, "QH");
  assert.ok(nominations.body.nominations.every((row) => row.breed === "QH" && row.stage === "yearling"));
});

test("QH and TB admin reads stay inside one breed", async () => {
  const qhSlots = await json("/api/challenge/admin/slots?breed=QH", { headers: { authorization: "Bearer " + jason } });
  const tbSlots = await json("/api/challenge/admin/slots?breed=TB", { headers: { authorization: "Bearer " + jason } });
  assert.equal(qhSlots.body.slots.some((slot) => slot.slotId === tbSlotId), false);
  assert.equal(tbSlots.body.slots.length, 1);
  assert.equal(tbSlots.body.slots[0].slotId, tbSlotId);
  assert.equal(tbSlots.body.slots[0].stallionName, "Into Mischief");

  const qhNoms = await json("/api/challenge/admin/nominations?breed=QH", { headers: { authorization: "Bearer " + jason } });
  const tbNoms = await json("/api/challenge/admin/nominations?breed=TB", { headers: { authorization: "Bearer " + jason } });
  assert.equal(qhNoms.body.nominations.length, qhNominationCount);
  assert.equal(qhNoms.body.nominations.some((row) => row.nominationId === tbNominationId), false);
  assert.equal(tbNoms.body.nominations.length, 1);
  assert.equal(tbNoms.body.nominations[0].nominationId, tbNominationId);

  const qhOverview = await json("/api/challenge/admin/overview?breed=QH", { headers: { authorization: "Bearer " + jason } });
  const tbOverview = await json("/api/challenge/admin/overview?breed=TB", { headers: { authorization: "Bearer " + jason } });
  assert.equal(tbOverview.body.slots.filled, 1);
  assert.ok(tbOverview.body.cashCollected >= 5700);
  assert.ok(qhOverview.body.cashCollected < tbOverview.body.cashCollected || qhOverview.body.cashCollected >= 0);
  assert.notEqual(qhOverview.body.slots.filled, tbOverview.body.slots.filled);
});

test("existing admin mutations write audit rows the console can page", async () => {
  const config = await json("/api/challenge/admin/config", {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherAdmin },
    body: JSON.stringify({ weanlingFee: 710 }),
  });
  assert.equal(config.status, 200);

  const signatureId = (
    await db.query(
      `insert into challenge_signatures
        (user_id, document_type, document_version, document_hash, signer_name, signer_email, signature_method, signature_data, consent_accepted)
       values ($1, 'w9_certification', 'w9-2026-v1', $2, 'Riley Hart', $3, 'typed', 'Riley Hart', true)
       returning id`,
      [CHALLENGE_DEMO_OWNERS[0].id, "a".repeat(64), CHALLENGE_DEMO_OWNERS[0].email],
    )
  ).rows[0].id;
  const w9Id = (
    await db.query(
      `insert into challenge_w9_submissions
        (user_id, legal_name, tax_classification, address_line1, city, state, postal_code, tin_type, tin_last4, signature_id, status)
       values ($1, 'Riley Hart', 'individual', '1 Main', 'Ogden', 'UT', '84401', 'ssn', '1234', $2, 'submitted')
       returning id`,
      [CHALLENGE_DEMO_OWNERS[0].id, signatureId],
    )
  ).rows[0].id;
  const w9 = await json(`/api/challenge/admin/w9/${w9Id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherAdmin },
    body: JSON.stringify({ decision: "verified", reviewNotes: "Looks complete." }),
  });
  assert.equal(w9.status, 200);

  const sync = await json("/api/challenge/cron/equibase-sync", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherAdmin },
    body: JSON.stringify({ raceDate: "2027-03-27", source: "fixture" }),
  });
  assert.equal(sync.status, 200);

  const lock = await json("/api/challenge/quarter/lock-and-disburse", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + otherAdmin },
    body: JSON.stringify({ quarter: "2027-Q1" }),
  });
  assert.equal(lock.status, 200);

  const manual = await json("/api/challenge/admin/sync/run", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + jason },
    body: JSON.stringify({ breed: "QH", raceDate: "2027-03-27", source: "fixture" }),
  });
  assert.equal(manual.status, 200);
  assert.equal(manual.body.breed, "QH");

  const actions = (
    await db.query("select action from challenge_admin_audit_log order by created_at")
  ).rows.map((row) => row.action);
  assert.ok(actions.includes("config_patch"));
  assert.ok(actions.includes("w9_review"));
  assert.ok(actions.includes("sync_trigger"));
  assert.ok(actions.includes("lock_and_disburse"));

  const page = await json("/api/challenge/admin/audit-log?page=1&pageSize=2", {
    headers: { authorization: "Bearer " + jason },
  });
  assert.equal(page.status, 200);
  assert.equal(page.body.page, 1);
  assert.equal(page.body.pageSize, 2);
  assert.ok(page.body.total >= 4);
  assert.equal(page.body.entries.length, 2);
  assert.ok(page.body.entries[0].actorUserId);
  assert.ok(page.body.entries[0].action);
  assert.ok("before" in page.body.entries[0]);
  assert.ok("after" in page.body.entries[0]);
});
