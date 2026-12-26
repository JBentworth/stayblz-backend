const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { MAX_STALLION_SLOTS, configFromRow } = require("../dist/lib/challenge/config");
const {
  hashDocument,
  looksLikeFullTin,
  validateSignatureData,
  isSignatureDocumentType,
  DRAWN_SIGNATURE_MAX,
} = require("../dist/lib/challenge/signatures");

test("founding wave default is 50 and stallion enrollment stays uncapped", () => {
  assert.equal(MAX_STALLION_SLOTS, 50);
  assert.equal(configFromRow({}).maxStallionSlots, 50);
  assert.equal(configFromRow({}).foundingWaveSlots, 50);
  assert.equal(configFromRow({}).uncappedStallions, true);
  assert.equal(configFromRow({}).founding1Fee, 500);
  assert.equal(configFromRow({}).founding2Fee, 1500);
  assert.equal(configFromRow({}).founding3Fee, 2500);
  assert.equal(configFromRow({}).growthWaveFee, 4000);
  assert.equal(configFromRow({}).openWaveFee, 5000);
  assert.equal(configFromRow({ max_stallion_slots: 60 }).maxStallionSlots, 60);
  assert.equal(configFromRow({ founding_wave_slots: 40 }).foundingWaveSlots, 40);
});

test("native e-sign hashes the document with SHA-256 and bounds signature payloads", () => {
  const hash = hashDocument("Supreme Q stallion agreement v1");
  assert.equal(hash.length, 64);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hashDocument("Supreme Q stallion agreement v1"), hash);
  assert.notEqual(hashDocument("Supreme Q stallion agreement v2"), hash);

  assert.equal(isSignatureDocumentType("w9_certification"), true);
  assert.equal(isSignatureDocumentType("docusign"), false);

  const typed = validateSignatureData("typed", "Riley Hart");
  assert.equal(typed.data, "Riley Hart");
  assert.ok(validateSignatureData("typed", "x".repeat(201)).error);
  assert.ok(validateSignatureData("drawn", "not-an-image").error);
  const drawn = validateSignatureData("drawn", "data:image/png;base64,aaaa");
  assert.equal(drawn.data, "data:image/png;base64,aaaa");

  const retina = "data:image/png;base64," + "A".repeat(400_000);
  assert.ok(retina.length > 65_536);
  assert.ok(retina.length < DRAWN_SIGNATURE_MAX);
  assert.equal(validateSignatureData("drawn", retina).data, retina);
  assert.ok(validateSignatureData("drawn", "data:image/png;base64," + "A".repeat(DRAWN_SIGNATURE_MAX)).error);
});

test("W-9 helpers reject a full SSN or EIN and keep last-four only", () => {
  assert.equal(looksLikeFullTin("123-45-6789"), true);
  assert.equal(looksLikeFullTin("12-3456789"), true);
  assert.equal(looksLikeFullTin("6789"), false);
});
