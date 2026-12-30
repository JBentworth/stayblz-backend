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
const { applyChallengeStripeEvent, applyChallengePayment } = require("../dist/lib/challenge/payments");
const { matchEquibaseResult, syncEquibaseNight } = require("../dist/lib/challenge/sync");
const { setEquibaseClient, FixtureEquibaseClient } = require("../dist/lib/challenge/equibase");
const { buildDisbursementLines, lockAndDisburse } = require("../dist/lib/challenge/lock");
const { loadSlotScarcity } = require("../dist/lib/challenge/slots");

let database, db, server, origin, token, admin;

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
  token = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[0].id,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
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
  auth.destroySession(token);
  auth.destroySession(admin);
  setEquibaseClient(null);
  await new Promise((resolve) => server.close(resolve));
});

test("slot scarcity reports filled founding slots and stays uncapped past the old waitlist wall", async () => {
  const summary = await fetch(origin + "/api/challenge/slots");
  const body = await summary.json();
  assert.equal(summary.status, 200);
  assert.equal(body.uncapped, true);
  assert.equal(body.foundingWaveSlots, 50);
  assert.ok(body.filled >= 49);

  const res = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ kind: "stallion_slot", stallionName: "Waitlist Dash", equibaseSireId: "QH-SIRE-WAIT" }),
  });
  const enrolled = await res.json();
  assert.equal(res.status, 201);
  assert.equal(enrolled.waitlisted, undefined);
  assert.ok(enrolled.slotId);
  const after = await loadSlotScarcity();
  assert.equal(after.uncapped, true);
});

test("webhook payment marks stallion fee paid and is idempotent", async () => {
  const slot = (
    await db.query(
      "insert into challenge_stallion_slots (slot_number, stallion_name, equibase_sire_id, owner_user_id, status, enrollment_year, annual_fee_paid) values (90, 'Paid Dash', 'QH-SIRE-PAID', $1, 'pending', 2027, false) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0];
  const payment = (
    await db.query(
      "insert into challenge_payments (user_id, kind, amount, quarter_id, stallion_slot_id, status, stub) values ($1, 'stallion_annual', 5000, '2027-Q1', $2, 'pending', false) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id, slot.id],
    )
  ).rows[0];

  const first = await applyChallengeStripeEvent({
    id: "evt_test_slot_1",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_1", metadata: { paymentId: payment.id }, client_reference_id: payment.id } },
  });
  assert.equal(first.ok, true);
  const paid = (await db.query("select annual_fee_paid, status from challenge_stallion_slots where id=$1", [slot.id])).rows[0];
  assert.equal(paid.annual_fee_paid, true);
  assert.equal(paid.status, "active");

  const second = await applyChallengeStripeEvent({
    id: "evt_test_slot_1",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_1", metadata: { paymentId: payment.id } } },
  });
  assert.equal(second.ignored, "duplicate");
  const ledger = await db.query("select count(*)::int as n from challenge_fee_ledger where stallion_slot_id=$1", [slot.id]);
  assert.equal(ledger.rows[0].n, 1);

  const live = await applyChallengeStripeEvent({
    id: "evt_live_1",
    type: "checkout.session.completed",
    livemode: true,
    data: { object: { metadata: { paymentId: payment.id } } },
  });
  assert.equal(live.ignored, "live");
});

test("sustaining webhook flips nomination paid flags", async () => {
  const nomination = (await db.query("select id from challenge_nominations where qtr_sustaining_paid = false limit 1")).rows[0];
  const payment = (
    await db.query(
      "insert into challenge_payments (user_id, kind, amount, quarter_id, nomination_id, status, stub) values ($1, 'quarterly_sustaining', 500, '2027-Q1', $2, 'pending', false) returning id",
      [CHALLENGE_DEMO_OWNERS[0].id, nomination.id],
    )
  ).rows[0];
  await applyChallengePayment(payment.id);
  const row = (await db.query("select qtr_sustaining_paid, sustaining_paid_on from challenge_nominations where id=$1", [nomination.id])).rows[0];
  assert.equal(row.qtr_sustaining_paid, true);
  assert.ok(row.sustaining_paid_on);
});

test("Equibase matching prefers equibase_horse_id, then name + sire + foal year", () => {
  const index = [
    {
      horseId: "h1",
      horseName: "Corona Cartel 1",
      foalYear: 2025,
      sireId: "QH-SIRE-001",
      equibaseHorseId: "QH-HORSE-001",
      ownerId: "o1",
      nomination: { status: "eligible", qtrSustainingPaid: true, sustainingPaidOn: "2026-12-15" },
    },
  ];
  assert.equal(
    matchEquibaseResult(
      { equibaseHorseId: "QH-HORSE-001", horseName: "Other", sireId: null, foalYear: null },
      index,
    ).horseId,
    "h1",
  );
  assert.equal(
    matchEquibaseResult(
      { equibaseHorseId: null, horseName: "Corona Cartel 1", sireId: "QH-SIRE-001", foalYear: 2025 },
      index,
    ).horseId,
    "h1",
  );
  assert.equal(
    matchEquibaseResult(
      { equibaseHorseId: null, horseName: "Unknown", sireId: "QH-SIRE-001", foalYear: 2025 },
      index,
    ),
    null,
  );
});

test("Equibase sync is idempotent and DQ clears points", async () => {
  const horse = (await db.query("select horse_id from challenge_nominations where equibase_horse_id='QH-HORSE-001'")).rows[0];
  setEquibaseClient(
    new FixtureEquibaseClient([
      {
        equibaseHorseId: "QH-HORSE-001",
        horseName: "Corona Cartel 1",
        sireId: "QH-SIRE-001",
        foalYear: 2025,
        trackCode: "LA",
        trackName: "Los Alamitos",
        raceDate: "2027-03-28",
        raceNumber: 3,
        raceClass: "Allowance",
        finishPosition: 1,
        fieldSize: 8,
        officialEarnings: 12000,
        speedIndex: 90,
        chartPdfUrl: "https://www.equibase.com/static/chart/pdf/LA032827USA3.pdf",
        isDisqualified: false,
      },
    ]),
  );
  const first = await syncEquibaseNight("2027-03-28");
  const second = await syncEquibaseNight("2027-03-28");
  assert.equal(first.upserted, 1);
  assert.equal(second.upserted, 1);
  const count = await db.query(
    "select count(*)::int as n, max(points_awarded)::float as pts, bool_or(is_disqualified) as dq from challenge_race_results where horse_id=$1 and race_date='2027-03-28'",
    [horse.horse_id],
  );
  assert.equal(count.rows[0].n, 1);
  assert.ok(count.rows[0].pts > 0);

  setEquibaseClient(
    new FixtureEquibaseClient([
      {
        equibaseHorseId: "QH-HORSE-001",
        horseName: "Corona Cartel 1",
        sireId: "QH-SIRE-001",
        foalYear: 2025,
        trackCode: "LA",
        trackName: "Los Alamitos",
        raceDate: "2027-03-28",
        raceNumber: 3,
        raceClass: "Allowance",
        finishPosition: 1,
        fieldSize: 8,
        officialEarnings: 0,
        speedIndex: 90,
        chartPdfUrl: "https://www.equibase.com/static/chart/pdf/LA032827USA3.pdf",
        isDisqualified: true,
      },
    ]),
  );
  await syncEquibaseNight("2027-03-28");
  const dq = await db.query(
    "select points_awarded::float as pts, is_disqualified from challenge_race_results where horse_id=$1 and race_date='2027-03-28'",
    [horse.horse_id],
  );
  assert.equal(dq.rows[0].pts, 0);
  assert.equal(dq.rows[0].is_disqualified, true);
});

async function seedVerifiedW9s() {
  const users = (
    await db.query(
      `select distinct user_id from (
         select owner_id as user_id from owner_horses
         union
         select breeder_user_id from challenge_nominations
         union
         select owner_user_id from challenge_stallion_slots
       ) related where user_id is not null`,
    )
  ).rows;
  for (const row of users) {
    const signature = (
      await db.query(
        `insert into challenge_signatures
          (user_id, document_type, document_version, document_hash, signer_name, signer_email, signature_method, signature_data, consent_accepted)
         values ($1, 'w9_certification', 'w9-2026-v1', $2, 'Demo Signer', 'demo@example.test', 'typed', 'Demo Signer', true)
         returning id`,
        [row.user_id, "b".repeat(64)],
      )
    ).rows[0];
    await db.query(
      `insert into challenge_w9_submissions
        (user_id, legal_name, tax_classification, address_line1, city, state, postal_code, tin_type, tin_last4, signature_id, status)
       values ($1, 'Demo Entity', 'individual', '1 Ranch Rd', 'Austin', 'TX', '78701', 'ssn', '1234', $2, 'verified')
       on conflict (user_id) do update set status = 'verified', signature_id = excluded.signature_id, updated_at = now()`,
      [row.user_id, signature.id],
    );
  }
}

async function verifySeededRelatedParties() {
  const rows = (
    await db.query(
      `select n.horse_id, n.sire_slot_id, n.breeder_user_id, h.owner_id, s.owner_user_id as stallion_owner_id
       from challenge_nominations n
       join owner_horses h on h.id = n.horse_id
       join challenge_stallion_slots s on s.id = n.sire_slot_id`,
    )
  ).rows;
  for (const row of rows) {
    const inserts = [
      [row.owner_id, row.horse_id, null, "owner", "aqha_registration"],
      [row.breeder_user_id, row.horse_id, null, "breeder", "aqha_registration"],
      [row.stallion_owner_id, row.horse_id, row.sire_slot_id, "stallion_owner", "stallion_farm_agreement"],
    ];
    for (const [userId, horseId, slotId, role, proof] of inserts) {
      if (!userId) continue;
      await db.query(
        `insert into challenge_ownership_verifications
          (claimant_user_id, horse_id, stallion_slot_id, role, proof_document_type, document_reference, verification_status, audit_trail)
         values ($1, $2, $3, $4, $5, 'QH-PROOF', 'verified', '[]'::jsonb)`,
        [userId, horseId, slotId, role, proof],
      );
    }
  }
}

test("lock and disburse math splits stakeholder shares and stays idempotent", async () => {
  const lines = buildDisbursementLines({
    id: "p1",
    horse_id: "h1",
    owner_share: 80,
    breeder_share: 10,
    stallion_share: 10,
    trainer_share: 0,
    jockey_share: 0,
    ownerUserId: "o",
    breederUserId: "b",
    stallionUserId: "s",
  });
  assert.deepEqual(
    lines.map((line) => [line.stakeholder, line.amount]),
    [
      ["owner", 80],
      ["breeder", 10],
      ["stallion", 10],
    ],
  );

  const started = await lockAndDisburse("2027-Q1", new Date("2027-04-01T00:00:00Z"));
  assert.equal(started.phase, "provisional");
  const stillOpen = await lockAndDisburse("2027-Q1", new Date("2027-04-03T00:00:00Z"));
  assert.equal(stillOpen.phase, "provisional");
  await verifySeededRelatedParties();
  await seedVerifiedW9s();
  const done = await lockAndDisburse("2027-Q1", new Date("2027-04-09T00:00:00Z"));
  assert.equal(done.phase, "disbursed");
  assert.ok(done.transfers.length > 0);
  assert.ok(done.transfers.every((row) => row.status === "dry_run" || row.status === "skipped"));
  const again = await lockAndDisburse("2027-Q1", new Date("2027-04-10T00:00:00Z"));
  assert.equal(again.idempotent, true);
  const count = await db.query("select count(*)::int as n from challenge_disbursements where quarter_id='2027-Q1'");
  assert.equal(count.rows[0].n, done.transfers.length);
});

async function fetchAfterIdle(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    if (error?.cause?.code !== "ECONNRESET") throw error;
    return fetch(url, options);
  }
}

test("payout ledger returns stakeholder Connect stubs for the signed-in owner", async () => {
  const res = await fetchAfterIdle(origin + "/api/challenge/payout-ledger?quarter=2027-Q1", {
    headers: { authorization: "Bearer " + token },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.quarter, "2027-Q1");
  if (body.horses[0]) {
    assert.ok(Array.isArray(body.horses[0].stakeholders));
    assert.equal(body.horses[0].stakeholders[0].connectStatus, "not_configured");
    assert.equal(typeof body.horses[0].projectedAmount, "number");
    assert.equal(typeof body.horses[0].disbursedAmount, "number");
    assert.equal(typeof body.horses[0].stakeholders[0].projectedAmount, "number");
    assert.equal(typeof body.horses[0].stakeholders[0].disbursedAmount, "number");
    assert.equal(body.horses[0].totalAward, body.horses[0].projectedAmount);
  }
});
