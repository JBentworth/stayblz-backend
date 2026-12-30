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
const { lockAndDisburse } = require("../dist/lib/challenge/lock");

let database, db, server, origin, token, otherToken, admin;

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
  otherToken = auth.createSession({
    id: CHALLENGE_DEMO_OWNERS[1].id,
    username: CHALLENGE_DEMO_OWNERS[1].email,
    displayName: "Morgan Vega",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[1].email,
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
  auth.destroySession(otherToken);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function ownedHorse() {
  return (
    await db.query(
      `select n.horse_id, n.sire_slot_id, n.breeder_user_id, n.registration_number, h.owner_id, s.owner_user_id as stallion_owner_id
       from challenge_nominations n
       join owner_horses h on h.id = n.horse_id
       join challenge_stallion_slots s on s.id = n.sire_slot_id
       where h.owner_id = $1
       limit 1`,
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0];
}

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
        [row.user_id, "a".repeat(64)],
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

async function verifyRelatedParties() {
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
          (claimant_user_id, horse_id, stallion_slot_id, role, proof_document_type, document_reference, legal_entity_name, race_record_match_status, verification_status, reviewer_id, reviewed_at, review_notes, audit_trail)
         values ($1, $2, $3, $4, $5, 'QH-PROOF', 'Demo Entity', 'matched', 'verified', $6, now(), 'seeded for disbursement test', '[]'::jsonb)`,
        [userId, horseId, slotId, role, proof, "c0a1ad00-1111-4111-8111-111111111111"],
      );
    }
  }
}

test("submit ownership proof and list the claimant's verification statuses", async () => {
  const horse = await ownedHorse();
  const denied = await fetch(origin + "/api/challenge/verifications", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "owner" }),
  });
  assert.equal(denied.status, 401);

  const bad = await fetch(origin + "/api/challenge/verifications", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ role: "owner", horseId: horse.horse_id, proofDocumentType: "jockey_license", documentReference: "LIC-1" }),
  });
  assert.equal(bad.status, 400);

  const res = await fetch(origin + "/api/challenge/verifications", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      role: "owner",
      horseId: horse.horse_id,
      proofDocumentType: "aqha_registration",
      documentReference: horse.registration_number || "QH-PENDING",
      legalEntityName: "Hart Racing LLC",
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.equal(body.verification.verificationStatus, "pending_verification");
  assert.equal(body.verification.role, "owner");
  assert.equal(body.verification.claimantUserId, CHALLENGE_DEMO_OWNERS[0].id);
  assert.ok(Array.isArray(body.verification.auditTrail));

  const mine = await fetch(origin + "/api/challenge/verifications/mine", {
    headers: { authorization: "Bearer " + token },
  });
  const mineBody = await mine.json();
  assert.equal(mine.status, 200);
  assert.ok(mineBody.verifications.some((row) => row.id === body.verification.id));

  const other = await fetch(origin + "/api/challenge/verifications/mine", {
    headers: { authorization: "Bearer " + otherToken },
  });
  const otherBody = await other.json();
  assert.equal(other.status, 200);
  assert.equal(
    otherBody.verifications.some((row) => row.id === body.verification.id),
    false,
  );
});

test("admin lists pending verifications and can approve or reject with audit notes", async () => {
  const horse = await ownedHorse();
  const submitted = await fetch(origin + "/api/challenge/verifications", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      role: "breeder",
      horseId: horse.horse_id,
      proofDocumentType: "transfer_papers",
      documentReference: "TRANSFER-100",
      legalEntityName: "Hart Racing LLC",
    }),
  });
  const created = await submitted.json();
  assert.equal(submitted.status, 201);

  const memberList = await fetch(origin + "/api/challenge/admin/verifications", {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(memberList.status, 403);

  const pending = await fetch(origin + "/api/challenge/admin/verifications", {
    headers: { authorization: "Bearer " + admin },
  });
  const pendingBody = await pending.json();
  assert.equal(pending.status, 200);
  assert.ok(pendingBody.verifications.some((row) => row.id === created.verification.id));

  const missingNotes = await fetch(origin + `/api/challenge/admin/verifications/${created.verification.id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ decision: "verified" }),
  });
  assert.equal(missingNotes.status, 400);

  const approved = await fetch(origin + `/api/challenge/admin/verifications/${created.verification.id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ decision: "verified", notes: "AQHA papers match the nominated horse." }),
  });
  const approvedBody = await approved.json();
  assert.equal(approved.status, 200);
  assert.equal(approvedBody.verification.verificationStatus, "verified");
  assert.equal(approvedBody.verification.reviewNotes, "AQHA papers match the nominated horse.");
  assert.ok(approvedBody.verification.auditTrail.some((event) => event.action === "verified"));

  const rejectSubmit = await fetch(origin + "/api/challenge/verifications", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      role: "trainer",
      horseId: horse.horse_id,
      proofDocumentType: "trainer_license",
      documentReference: "TR-9",
      legalEntityName: "Hart Racing LLC",
    }),
  });
  const rejectCreated = await rejectSubmit.json();
  const rejected = await fetch(origin + `/api/challenge/admin/verifications/${rejectCreated.verification.id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ decision: "rejected", notes: "License image is unreadable." }),
  });
  const rejectedBody = await rejected.json();
  assert.equal(rejected.status, 200);
  assert.equal(rejectedBody.verification.verificationStatus, "rejected");
});

test("nominate records rules acceptance and refuses excluded participant states", async () => {
  const horse = (
    await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam) values ($1, 'Compliance Colt', 'Quarter Horse', 'colt', 2025, 'First Down Dash', 'Dashin Follies') returning id",
      [CHALLENGE_DEMO_OWNERS[0].id],
    )
  ).rows[0];
  const slot = (await db.query("select id from challenge_stallion_slots where status='active' limit 1")).rows[0];

  await db.query("update challenge_config set excluded_states = $1 where id=1", [["WA"]]);
  const blocked = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      kind: "offspring",
      horseId: horse.id,
      sireSlotId: slot.id,
      damName: "Dashin Follies",
      foalYear: 2025,
      ageCategory: "2yo",
      participantState: "wa",
    }),
  });
  const blockedBody = await blocked.json();
  assert.equal(blocked.status, 403);
  assert.equal(blockedBody.code, "state_excluded");
  assert.match(blockedBody.error, /WA/);

  const allowed = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      kind: "offspring",
      horseId: horse.id,
      sireSlotId: slot.id,
      damName: "Dashin Follies",
      foalYear: 2025,
      ageCategory: "2yo",
      participantState: "OK",
      rulesVersion: "2026-v1",
      rulesAcceptedAt: "2026-12-24T12:00:00.000Z",
    }),
  });
  const allowedBody = await allowed.json();
  assert.equal(allowed.status, 201);
  assert.equal(allowedBody.participantState, "OK");
  assert.equal(allowedBody.rulesVersion, "2026-v1");
  const stored = (
    await db.query("select participant_state, rules_version, rules_accepted_at from challenge_nominations where horse_id=$1", [horse.id])
  ).rows[0];
  assert.equal(stored.participant_state, "OK");
  assert.equal(stored.rules_version, "2026-v1");
  assert.ok(stored.rules_accepted_at);

  await db.query("update challenge_config set excluded_states = $1 where id=1", [[]]);
});

test("unverified related parties are held, then dry-run after ownership is verified", async () => {
  const started = await lockAndDisburse("2027-Q1", new Date("2027-04-01T00:00:00Z"));
  assert.equal(started.phase, "provisional");
  const held = await lockAndDisburse("2027-Q1", new Date("2027-04-09T00:00:00Z"));
  assert.equal(held.phase, "locked");
  assert.ok(held.heldForVerification > 0);
  assert.ok(held.transfers.some((row) => row.status === "pending_verification"));
  assert.equal(
    held.transfers.some((row) => row.status === "sent"),
    false,
  );
  const sent = await db.query("select count(*)::int as n from challenge_disbursements where status='sent'");
  assert.equal(sent.rows[0].n, 0);

  let ledger;
  try {
    ledger = await fetch(origin + "/api/challenge/payout-ledger?quarter=2027-Q1", {
      headers: { authorization: "Bearer " + token },
    });
  } catch (error) {
    if (error?.cause?.code !== "ECONNRESET") throw error;
    ledger = await fetch(origin + "/api/challenge/payout-ledger?quarter=2027-Q1", {
      headers: { authorization: "Bearer " + token },
    });
  }
  const ledgerBody = await ledger.json();
  assert.equal(ledger.status, 200);
  if (ledgerBody.horses[0]) {
    assert.ok(ledgerBody.horses[0].stakeholders.every((row) => "ownershipStatus" in row));
    assert.ok(["unverified", "pending_verification", "rejected"].includes(ledgerBody.horses[0].stakeholders[0].ownershipStatus));
  }

  await verifyRelatedParties();
  await seedVerifiedW9s();
  const paid = await lockAndDisburse("2027-Q1", new Date("2027-04-10T00:00:00Z"));
  assert.equal(paid.phase, "disbursed");
  assert.equal(paid.heldForVerification, 0);
  assert.ok(paid.transfers.length > 0);
  assert.ok(paid.transfers.every((row) => row.status === "dry_run" || row.status === "skipped"));
  const stillSent = await db.query("select count(*)::int as n from challenge_disbursements where stripe_transfer_id is not null");
  assert.equal(stillSent.rows[0].n, 0);

  const verifiedLedger = await fetch(origin + "/api/challenge/payout-ledger?quarter=2027-Q1", {
    headers: { authorization: "Bearer " + token },
  });
  const verifiedBody = await verifiedLedger.json();
  if (verifiedBody.horses[0]) {
    assert.equal(verifiedBody.horses[0].stakeholders[0].ownershipStatus, "verified");
  }
});
