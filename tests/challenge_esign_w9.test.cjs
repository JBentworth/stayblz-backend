const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const zlib = require("node:zlib");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
require("./support/challengeAccess.cjs").allowChallengeTestUsers();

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
    await db.query("update accounts set first_name=$2, last_name=$3, email=$4 where id=$1", [
      owner.id,
      owner.first,
      owner.last,
      owner.email,
    ]);
  }
  const adminId = "c0a1ad00-1111-4111-8111-111111111111";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [adminId, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin', email=$2 where id=$1", [
    adminId,
    "challenge.admin@example.test",
  ]);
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

async function json(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (!headers.authorization && !headers.Authorization) headers.authorization = "Bearer " + token;
  const res = await fetch(origin + path, { ...options, headers });
  return { status: res.status, body: await res.json() };
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** Uncompressed-looking RGB PNG in the 200–500 KB range of an iPhone Retina signature canvas. */
function retinaSignaturePng() {
  const width = 640;
  const height = 220;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 1;
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const i = row + 1 + x * 3;
      raw[i] = seed & 255;
      raw[i + 1] = (seed >>> 8) & 255;
      raw[i + 2] = (seed >>> 16) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("pool-summary and stallion slots report founding-wave size and uncapped enrollment", async () => {
  const pool = await json("/api/challenge/pool-summary");
  assert.equal(pool.status, 200);
  assert.equal(pool.body.maxStallionSlots, 50);

  const slots = await json("/api/challenge/slots");
  assert.equal(slots.status, 200);
  assert.equal(slots.body.uncapped, true);
  assert.equal(slots.body.foundingWaveSlots, 50);
  assert.equal(typeof slots.body.foundingSlotsRemaining, "number");

  const config = await json("/api/challenge/config");
  assert.equal(config.body.maxStallionSlots, 50);
  assert.equal(config.body.uncappedStallions, true);
});

test("stallion enrollment continues past the founding wave instead of waitlisting", async () => {
  const first = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ kind: "stallion_slot", stallionName: "Cap Dash", equibaseSireId: "QH-SIRE-CAP-50" }),
  });
  const firstBody = await first.json();
  assert.equal(first.status, 201);
  assert.equal(firstBody.maxStallionSlots, 50);

  const second = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ kind: "stallion_slot", stallionName: "Over Cap Dash", equibaseSireId: "QH-SIRE-CAP-51" }),
  });
  const next = await second.json();
  assert.equal(second.status, 201);
  assert.equal(next.waitlisted, undefined);
  assert.equal(next.uncappedStallions, true);
  assert.ok(next.slotId);
});

test("POST /api/challenge/signatures stores an ESIGN consent record and SHA-256 hash", async () => {
  const denied = await fetch(origin + "/api/challenge/signatures", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ consentAccepted: true }),
  });
  assert.equal(denied.status, 404);

  const noConsent = await json("/api/challenge/signatures", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      documentType: "stallion_agreement",
      documentText: "Stayblz stallion agreement",
      signerName: "Riley Hart",
      signatureMethod: "typed",
      signatureData: "Riley Hart",
      consentAccepted: false,
    }),
  });
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.body.code, "consent_required");

  const documentText = "Stayblz native stallion agreement 2026-v1";
  const created = await json("/api/challenge/signatures", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token,
      "user-agent": "StayblzTest/1.0",
    },
    body: JSON.stringify({
      documentType: "stallion_agreement",
      documentVersion: "2026-v1",
      documentText,
      signerName: "Riley Hart",
      signatureMethod: "typed",
      signatureData: "Riley Hart",
      consentAccepted: true,
      referenceId: "slot-demo",
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.signature.documentHash, createHash("sha256").update(documentText, "utf8").digest("hex"));
  assert.equal(created.body.signature.consentAccepted, true);
  assert.equal(created.body.signature.signatureMethod, "typed");
  assert.ok(created.body.signature.signedAt);
  assert.equal(created.body.signature.userAgent, "StayblzTest/1.0");

  const mine = await json("/api/challenge/signatures/me", {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.signatures[0].id, created.body.signature.id);

  const other = await json("/api/challenge/signatures/me", {
    headers: { authorization: "Bearer " + otherToken },
  });
  assert.equal(other.body.signatures.some((row) => row.id === created.body.signature.id), false);
});

test("POST /api/challenge/signatures accepts a Retina drawn PNG and still rejects huge bodies", async () => {
  const png = retinaSignaturePng();
  assert.ok(png.length >= 200_000 && png.length <= 500_000);
  assert.equal(png[0], 0x89);
  assert.equal(png.toString("ascii", 1, 4), "PNG");
  const signatureData = "data:image/png;base64," + png.toString("base64");
  assert.ok(signatureData.length > 32_768);
  assert.ok(signatureData.length >= 200_000 && signatureData.length <= 700_000);

  const created = await json("/api/challenge/signatures", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      documentType: "stallion_agreement",
      documentVersion: "2026-v1",
      documentText: "Stayblz native stallion agreement 2026-v1 drawn",
      signerName: "Riley Hart",
      signatureMethod: "drawn",
      signatureData,
      consentAccepted: true,
      referenceId: "slot-retina",
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.signature.signatureMethod, "drawn");
  assert.equal(created.body.signature.signatureData, signatureData);

  const stored = (
    await db.query("select char_length(signature_data) as n from challenge_signatures where id=$1", [created.body.signature.id])
  ).rows[0];
  assert.equal(Number(stored.n), signatureData.length);

  const tooLong = await json("/api/challenge/signatures", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      documentType: "stallion_agreement",
      documentText: "Stayblz native stallion agreement 2026-v1 drawn",
      signerName: "Riley Hart",
      signatureMethod: "drawn",
      signatureData: "data:image/png;base64," + "A".repeat(1_500_000),
      consentAccepted: true,
    }),
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, "invalid_signature");

  const huge = await fetch(origin + "/api/challenge/signatures", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      documentType: "stallion_agreement",
      documentText: "Stayblz native stallion agreement 2026-v1 drawn",
      signerName: "Riley Hart",
      signatureMethod: "drawn",
      signatureData: "data:image/png;base64," + "A".repeat(2_200_000),
      consentAccepted: true,
    }),
  });
  const hugeBody = await huge.json();
  assert.equal(huge.status, 413);
  assert.equal(hugeBody.code, "too_large");

  const unrelated = await fetch(origin + "/api/challenge/nominate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ kind: "stallion_slot", stallionName: "x".repeat(40_000) }),
  });
  const unrelatedBody = await unrelated.json();
  assert.equal(unrelated.status, 413);
  assert.equal(unrelatedBody.code, "too_large");
});

test("W-9 submission accepts an inline e-sign, stores last4 only, and admin can verify", async () => {
  const fullTin = await json("/api/challenge/w9", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      legalName: "Riley Hart",
      taxClassification: "individual",
      addressLine1: "100 Ranch Road",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      tinType: "ssn",
      tinLast4: "123-45-6789",
      signature: {
        signerName: "Riley Hart",
        signatureMethod: "typed",
        signatureData: "Riley Hart",
        consentAccepted: true,
        documentText: "W-9 certification",
      },
    }),
  });
  assert.equal(fullTin.status, 400);
  assert.equal(fullTin.body.code, "tin_last4_only");

  const submitted = await json("/api/challenge/w9", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      legalName: "Riley Hart",
      businessName: "Hart Racing",
      taxClassification: "llc",
      llcTaxClass: "partnership",
      addressLine1: "100 Ranch Road",
      city: "Austin",
      state: "tx",
      postalCode: "78701",
      tinType: "ein",
      tinLast4: "6789",
      documentUrl: "https://stayblz-app.com/challenge/w9/hart.pdf",
      signature: {
        signerName: "Riley Hart",
        signatureMethod: "typed",
        signatureData: "Riley Hart",
        consentAccepted: true,
        documentText: "W-9 certification for Riley Hart",
      },
    }),
  });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.ok, true);
  assert.equal(submitted.body.w9.tinLast4, "6789");
  assert.equal(submitted.body.w9.status, "submitted");
  assert.equal("ssn" in submitted.body.w9, false);
  assert.equal("ein" in submitted.body.w9, false);
  const stored = (await db.query("select tin_last4, status from challenge_w9_submissions where user_id=$1", [CHALLENGE_DEMO_OWNERS[0].id])).rows[0];
  assert.equal(stored.tin_last4, "6789");
  const signature = (
    await db.query("select document_type, consent_accepted from challenge_signatures where id=$1", [submitted.body.w9.signatureId])
  ).rows[0];
  assert.equal(signature.document_type, "w9_certification");
  assert.equal(signature.consent_accepted, true);

  const memberList = await fetch(origin + "/api/challenge/admin/w9", {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(memberList.status, 403);

  const pending = await json("/api/challenge/admin/w9?status=submitted", {
    headers: { authorization: "Bearer " + admin },
  });
  assert.equal(pending.status, 200);
  assert.ok(pending.body.submissions.some((row) => row.id === submitted.body.w9.id));

  const missingNotes = await json(`/api/challenge/admin/w9/${submitted.body.w9.id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ decision: "verified" }),
  });
  assert.equal(missingNotes.status, 400);

  const approved = await json(`/api/challenge/admin/w9/${submitted.body.w9.id}/review`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + admin },
    body: JSON.stringify({ decision: "verified", reviewNotes: "TIN last4 matches the uploaded W-9." }),
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.w9.status, "verified");
});

test("GET /api/challenge/w9/me reports payout readiness and blocking reasons", async () => {
  const before = await json("/api/challenge/w9/me", {
    headers: { authorization: "Bearer " + otherToken },
  });
  assert.equal(before.status, 200);
  assert.equal(before.body.w9, null);
  assert.equal(before.body.payoutReadiness.w9Status, "not_started");
  assert.equal(before.body.payoutReadiness.eligibleForPayout, false);
  assert.ok(before.body.payoutReadiness.blockingReasons.includes("w9_missing"));
  assert.ok(before.body.payoutReadiness.blockingReasons.includes("ownership_unverified"));
  assert.ok(before.body.payoutReadiness.blockingReasons.includes("stripe_not_ready"));

  const mine = await json("/api/challenge/w9/me", {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.w9.status, "verified");
  assert.equal(mine.body.payoutReadiness.w9Status, "verified");
  assert.equal(mine.body.w9.tinLast4, "6789");
});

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
          (claimant_user_id, horse_id, stallion_slot_id, role, proof_document_type, document_reference, verification_status, audit_trail)
         values ($1, $2, $3, $4, $5, 'QH-PROOF', 'verified', '[]'::jsonb)`,
        [userId, horseId, slotId, role, proof],
      );
    }
  }
}

async function seedVerifiedW9sExcept(skipUserId) {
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
    if (row.user_id === skipUserId) continue;
    const existing = (await db.query("select id from challenge_w9_submissions where user_id=$1", [row.user_id])).rows[0];
    if (existing) {
      await db.query("update challenge_w9_submissions set status='verified', updated_at=now() where user_id=$1", [row.user_id]);
      continue;
    }
    const signature = (
      await db.query(
        `insert into challenge_signatures
          (user_id, document_type, document_version, document_hash, signer_name, signer_email, signature_method, signature_data, consent_accepted)
         values ($1, 'w9_certification', 'w9-2026-v1', $2, 'Demo Signer', 'demo@example.test', 'typed', 'Demo Signer', true)
         returning id`,
        [row.user_id, "c".repeat(64)],
      )
    ).rows[0];
    await db.query(
      `insert into challenge_w9_submissions
        (user_id, legal_name, tax_classification, address_line1, city, state, postal_code, tin_type, tin_last4, signature_id, status)
       values ($1, 'Demo Entity', 'individual', '1 Ranch Rd', 'Austin', 'TX', '78701', 'ssn', '1234', $2, 'verified')`,
      [row.user_id, signature.id],
    );
  }
}

test("lock-and-disburse holds payouts without a verified W-9 and dry-runs after verification", async () => {
  const started = await lockAndDisburse("2027-Q1", new Date("2027-04-01T00:00:00Z"));
  assert.equal(started.phase, "provisional");

  await verifyRelatedParties();
  await seedVerifiedW9sExcept(CHALLENGE_DEMO_OWNERS[0].id);
  await db.query("update challenge_w9_submissions set status='submitted' where user_id=$1", [CHALLENGE_DEMO_OWNERS[0].id]);

  const held = await lockAndDisburse("2027-Q1", new Date("2027-04-09T00:00:00Z"));
  assert.equal(held.phase, "locked");
  assert.ok(held.heldForTaxForm > 0);
  assert.ok(held.transfers.some((row) => row.status === "pending_tax_form"));
  assert.ok(held.transfers.some((row) => String(row.hold_reason || "").includes("W-9")));
  assert.equal(
    held.transfers.some((row) => row.status === "sent"),
    false,
  );

  await db.query("update challenge_w9_submissions set status='verified', updated_at=now() where user_id=$1", [CHALLENGE_DEMO_OWNERS[0].id]);
  const paid = await lockAndDisburse("2027-Q1", new Date("2027-04-10T00:00:00Z"));
  assert.equal(paid.phase, "disbursed");
  assert.equal(paid.heldForTaxForm, 0);
  assert.ok(paid.transfers.every((row) => row.status === "dry_run" || row.status === "skipped"));
  const sent = await db.query("select count(*)::int as n from challenge_disbursements where stripe_transfer_id is not null");
  assert.equal(sent.rows[0].n, 0);
});
