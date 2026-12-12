// Stallion breeding reports. Scratch database. No registry is contacted.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { r2Storage } = require("../dist/lib/r2Storage");
r2Storage.isConfigured = () => false;

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const staff = "d4444444-4444-4444-8444-444444444444";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
let db, database, server, origin, tokens;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name, role] of [[ann, "Ann Archer", "member"], [ben, "Ben Bishop", "member"], [staff, "Sam Staff", "admin"]]) {
    const email = name.split(" ")[0].toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, name.split(" ")[0], name.split(" ")[1]]);
    tokens = tokens ?? {};
    tokens[id] = auth.createSession({ id, username: email, displayName: name, role, email });
  }
  await db.query("update accounts set platform_role='admin' where id=$1", [staff]);
  const files = new Map();
  Object.defineProperty(supabase, "storage", {
    configurable: true,
    value: { from: () => ({
      async upload(path, body, { contentType }) {
        files.set(path, { body: Buffer.from(body), type: contentType });
        return { data: { path }, error: null };
      },
      async download(path) {
        const file = files.get(path);
        if (!file) return { data: null, error: { message: "missing" } };
        return { data: new Blob([file.body], { type: file.type }), error: null };
      },
      async remove() { return { data: [], error: null }; },
    }) },
  });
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

async function stallion(owner, breed, registration, name) {
  const row = await db.query(
    `insert into stallions (owner_id, owner_name, name, breed, registration, location, region, season_year, methods, owner_confirmed_at)
     values ($1, 'Owner', $2, $3, $4, 'Kentucky', 'US-KY', 2026, '{live_cover}', now()) returning id`,
    [owner, name, breed, registration],
  );
  return row.rows[0].id;
}

async function horse(owner, fields) {
  const created = await call(owner, "/api/community/horses", {
    body: { name: fields.name, breed: fields.breed, sex: "stallion", status: "breeding", visibility: "members" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  await db.query(
    "update owner_horses set ownership_status=$2, registration_number=$3, registry=$4 where id=$1",
    [created.data.horse.id, fields.status ?? "unverified", fields.registration, fields.registry],
  );
  return created.data.horse.id;
}

test("only a documented owner or an approved agent can file, and unconfirmed mares stay off the report", async () => {
  const qh = await stallion(ann, "quarter_horse", "1234567", "Documented Sire");
  await horse(ann, { name: "Documented Sire", breed: "Quarter Horse", registration: "1234567", registry: "AQHA", status: "registry_documented" });
  const open = await call(ann, `/api/stallions/${qh}/breeding-reports?season=2026`);
  assert.equal(open.status, 200, JSON.stringify(open.data));
  assert.equal(open.data.registry, "AQHA");
  assert.equal(open.data.form, "STALLION BREEDING REPORT");
  assert.match(open.data.deadline, /November 30/);
  assert.equal(open.data.fillable, true);
  assert.ok(open.data.submission.methods.some((method) => method.type === "email" && method.to === "sbr@aqha.org"));
  assert.equal((await call(ben, `/api/stallions/${qh}/breeding-reports?season=2026`)).status, 403);

  const plain = await stallion(ben, "quarter_horse", "7654321", "Unverified Sire");
  await horse(ben, { name: "Unverified Sire", breed: "Quarter Horse", registration: "7654321", registry: "AQHA", status: "unverified" });
  assert.equal((await call(ben, `/api/stallions/${plain}/breeding-reports?season=2026`)).status, 403);

  const claim = await call(ben, `/api/stallions/${qh}/breeding-agents`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(claim.status, 201, JSON.stringify(claim.data));
  assert.equal(claim.data.agent.status, "pending");
  assert.equal((await call(ben, `/api/stallions/${qh}/breeding-reports?season=2026`)).status, 403);
  const approved = await call(staff, `/api/stallions/breeding-agents/${claim.data.agent.id}`, { body: { decision: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal((await call(ben, `/api/stallions/${qh}/breeding-reports?season=2026`)).status, 200);
  const revoked = await call(staff, `/api/stallions/breeding-agents/${claim.data.agent.id}`, { body: { decision: "revoke" } });
  assert.equal(revoked.status, 200);
  assert.equal((await call(ben, `/api/stallions/${qh}/breeding-reports?season=2026`)).status, 403);

  const saved = await call(ann, `/api/stallions/${qh}/breeding-reports`, {
    body: {
      seasonYear: 2026,
      mares: [
        { name: "Kept Mare", registrationNumber: "111", ownerOfRecord: "Mare Owner", method: "live_cover", confirmed: true, datesConfirmed: false, coverStart: "2026-03-01", coverEnd: "2026-03-02" },
        { name: "Left Off", registrationNumber: "222", method: "live_cover", confirmed: false, datesConfirmed: true, coverStart: "2026-04-01", coverEnd: "2026-04-02" },
      ],
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.report.mares.length, 1);
  assert.equal(saved.data.report.mares[0].name, "Kept Mare");
  assert.equal(saved.data.report.mares[0].coverStart, null);
  const dated = await call(ann, `/api/stallions/${qh}/breeding-reports`, {
    body: { seasonYear: 2026, mares: [{ name: "Kept Mare", registrationNumber: "111", ownerOfRecord: "Mare Owner", method: "live_cover", confirmed: true, datesConfirmed: true, coverStart: "2026-03-01", coverEnd: "2026-03-02" }] },
  });
  assert.equal(dated.data.report.mares[0].coverStart, "2026-03-01");

  const pdf = await call(ann, `/api/stallions/${qh}/breeding-reports/prefill`, { body: { seasonYear: 2026 } });
  assert.equal(pdf.status, 200, pdf.buf.slice(0, 40).toString());
  assert.equal(pdf.buf.subarray(0, 5).toString(), "%PDF-");
  const sent = await call(ann, `/api/stallions/${qh}/breeding-reports/status`, { body: { seasonYear: 2026, status: "submitted", method: "email", submittedOn: "2026-11-01" } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.filing.method, "email");
  const pub = await call(null, `/api/public/stallions/${qh}/breeding-report?season=2026`);
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  assert.equal(pub.data.exists, true);
  assert.equal(pub.data.mares, undefined);

  const tb = await stallion(ann, "thoroughbred", "TB12345", "Documented TB");
  await horse(ann, { name: "Documented TB", breed: "Thoroughbred", registration: "TB12345", registry: "JC", status: "registry_documented" });
  const jc = await call(ann, `/api/stallions/${tb}/breeding-reports?season=2026`);
  assert.equal(jc.status, 200, JSON.stringify(jc.data));
  assert.equal(jc.data.registry, "JC");
  assert.equal(jc.data.form, "Report of Mares Bred");
  assert.match(jc.data.deadline, /August 1/);
  assert.equal(jc.data.onlineUrl, "https://registry.jockeyclub.com");
  assert.equal(jc.data.fillable, false);
  assert.deepEqual(jc.data.breedingMethods, ["live_cover"]);
  assert.equal(JSON.stringify(jc.data).includes("embryo"), false);
  const blocked = await call(ann, `/api/stallions/${tb}/breeding-reports`, {
    body: { seasonYear: 2026, mares: [{ name: "ET Mare", method: "frozen", confirmed: true }] },
  });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, "embryo_not_allowed");
  const values = await call(ann, `/api/stallions/${tb}/breeding-reports/prefill`, { body: { seasonYear: 2026 } });
  assert.equal(values.data.mode, "values");
  assert.equal(values.data.openLabel, "Open on Jockey Club");

  process.env.FEATURE_STALLION_BREEDING_REPORT = "off";
  assert.equal((await call(ann, `/api/stallions/${qh}/breeding-reports?season=2026`)).status, 404);
  delete process.env.FEATURE_STALLION_BREEDING_REPORT;
});
