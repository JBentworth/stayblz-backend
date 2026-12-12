// AI markings. No Anthropic call. The key stays unset, so draw answers 503.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.ANTHROPIC_API_KEY;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { r2Storage } = require("../dist/lib/r2Storage");
const { PDFDocument } = require("pdf-lib");
const { parseVisionMarkings, markingsSvg } = require("../dist/lib/markings");
r2Storage.isConfigured = () => false;

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
let database, server, origin, tokens;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ben', last_name='Bishop' where id=$1", [ben, "ben@example.test"]);
  Object.defineProperty(supabase, "storage", {
    configurable: true,
    value: { from: () => ({
      async upload(path, body) { return { data: { path }, error: null }; },
      async download() { return { data: null, error: { message: "Object not found" } }; },
      async remove() { return { data: [], error: null }; },
    }) },
  });
  tokens = {
    [ann]: auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" }),
    [ben]: auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }),
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  delete supabase.storage;
  for (const token of Object.values(tokens)) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, raw, type, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens[user] } : {}),
      ...(raw ? { "Content-Type": type } : { "Content-Type": "application/json" }),
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString()); } catch { /* pdf */ }
  return { status: response.status, data, buf };
}

async function horse() {
  const created = await call(ann, "/api/community/horses", {
    body: { name: "Marked Mare", breed: "Quarter Horse", foaledYear: 2024, sex: "filly", color: "sorrel", sire: "Easy Jet", dam: "Public Dam", status: "racing", visibility: "members" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.horse.id;
}

async function headText(buf) {
  const pdf = await PDFDocument.load(buf);
  return pdf.getForm().getTextField("Head").getText() ?? "";
}

test("the vision reply becomes the fixed marking codes", () => {
  const parsed = parseVisionMarkings('Notes:\n{"face":["star","blaze","purple"],"legs":{"leftFore":"sock","rightFore":"none","leftHind":"ankle","rightHind":"stocking"}}');
  assert.deepEqual(parsed.face, ["star", "blaze"]);
  assert.equal(parsed.legs.leftFore, "sock");
  assert.equal(parsed.legs.leftHind, "none");
  assert.equal(parsed.legs.rightHind, "stocking");
  assert.match(markingsSvg(parsed), /id="view-left"/);
  assert.match(markingsSvg(parsed), /id="mark-face-star"/);
  assert.equal(parseVisionMarkings("no json"), null);
});

test("photos are stored on the horse, draw waits for a real check, and confirm stamps only then", async () => {
  const id = await horse();
  const missing = await call(ann, `/api/my-horses/${id}/markings/draw`, { method: "POST" });
  assert.equal(missing.status, 422);
  assert.equal(missing.data.code, "photos_required");
  assert.deepEqual(missing.data.missing, ["front", "rear", "left", "right"]);

  for (const angle of ["front", "rear", "left", "right"]) {
    const checked = await call(ann, `/api/my-horses/${id}/filing-photos/check?angle=${angle}`, { raw: JPEG, type: "image/jpeg" });
    assert.equal(checked.status, 200, JSON.stringify(checked.data));
    assert.equal(checked.data.skipped, true);
  }
  const stored = await database.db.query("select angle from horse_registration_photos where horse_id=$1 order by angle", [id]);
  assert.deepEqual(stored.rows.map((row) => row.angle), ["front", "left", "rear", "right"]);

  const draft = await call(ann, `/api/my-horses/${id}/filings`, { body: { documentType: "aqha-transfer-report" } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const ready = await call(ann, `/api/my-horses/${id}/filings/${draft.data.filing.id}`, { method: "PATCH", body: { status: "ready_to_sign" } });
  assert.equal(ready.status, 200, JSON.stringify(ready.data));

  const skipped = await call(ann, `/api/my-horses/${id}/markings/draw`, { method: "POST" });
  assert.equal(skipped.status, 422);
  assert.equal(skipped.data.code, "photos_required");

  await database.db.query("update horse_registration_photos set check_ok=true, check_skipped=false where horse_id=$1", [id]);
  const unavailable = await call(ann, `/api/my-horses/${id}/markings/draw`, { method: "POST" });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data.code, "ai_unavailable");
  assert.match(unavailable.data.error, /type the markings/i);

  const typed = await call(ann, `/api/my-horses/${id}/markings/confirm`, {
    method: "PUT",
    body: { description: "Narrow star, owner typed this." },
  });
  assert.equal(typed.status, 200, JSON.stringify(typed.data));
  assert.equal(typed.data.status, "confirmed");
  assert.equal(typed.data.markings.description, "Narrow star, owner typed this.");

  const confirmed = await call(ann, `/api/my-horses/${id}/markings/confirm`, {
    method: "PUT",
    body: {
      face: ["star"],
      legs: { leftFore: "sock", rightFore: "none", leftHind: "none", rightHind: "stocking" },
      description: "Star. Left fore sock. Right hind stocking. Owner checked.",
    },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.status, "confirmed");
  assert.deepEqual(confirmed.data.markings.face, ["star"]);
  assert.equal(confirmed.data.markings.legs.leftFore, "sock");
  assert.match(confirmed.data.svg, /id="mark-face-star"/);
  assert.equal((await call(ben, `/api/my-horses/${id}/markings/confirm`, { method: "PUT", body: { description: "nope" } })).status, 404);

  await database.db.query("update horse_registration_markings set status='needs_owner_confirmation' where horse_id=$1", [id]);
  const held = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_registration_application/prefill`, { body: { proposedNames: ["Marked Mare"] } });
  assert.equal(held.status, 200);
  assert.equal(held.data, null);
  assert.equal((await headText(held.buf)) ?? "", "");

  await database.db.query("update horse_registration_markings set status='confirmed' where horse_id=$1", [id]);
  const stamped = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_registration_application/prefill`, { body: { proposedNames: ["Marked Mare"] } });
  assert.equal(stamped.status, 200);
  const pdf = await PDFDocument.load(stamped.buf);
  assert.equal(pdf.getForm().getTextField("Head").getText(), "Star");
  assert.equal(pdf.getForm().getTextField("Left Fore Leg").getText(), "Sock");
  assert.equal(pdf.getForm().getTextField("Right Hind Leg").getText(), "Stocking");
  assert.equal(pdf.getForm().getTextField("Right Fore Leg").getText() ?? "", "");
  assert.ok(stamped.buf.length > held.buf.length);

  process.env.FEATURE_AI_MARKINGS = "off";
  assert.equal((await call(ann, `/api/my-horses/${id}/markings/draw`, { method: "POST" })).status, 404);
  delete process.env.FEATURE_AI_MARKINGS;
});
