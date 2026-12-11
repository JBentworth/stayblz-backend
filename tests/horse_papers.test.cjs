// Horse papers (routes/horsePapers.ts): microchip / ID, Coggins, health certificate and registration papers on a
// member's horse. Only the horse's owners (lead + accepted co-owners) see or change them; files are checked by their
// first bytes, kept under stayblz/community/papers/ (fake R2 here: nothing contacts Cloudflare) and never cached.
// Real SQL (PGlite with every migration).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { setR2ClientForTests } = require("../dist/lib/r2Storage");
const { horseAlertsSettled } = require("../dist/lib/horseAlerts");
const { paperInput, fileNameFrom, contentDisposition } = require("../dist/lib/horsePapers");

const R2_ENV = {
  R2_ACCESS_KEY_ID: "test-access-key-id-0000000000000",
  R2_SECRET_ACCESS_KEY: "test-secret-0000000000000000000000000000000000000000000000000000",
  R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  R2_BUCKET_PRIVATE: "shared-private",
  R2_BUCKET_PUBLIC: "shared-public",
};

/** In-memory R2: every key must stay in the Stayblz folder. */
const objects = new Map();
const fakeR2 = {
  async send(command) {
    const kind = command.constructor.name;
    const { Bucket, Key, Body, ContentType } = command.input;
    assert.ok(Key.startsWith("stayblz/community/papers/"), "paper files stay in stayblz/community/papers/: " + Key);
    const id = `${Bucket}/${Key}`;
    if (kind === "PutObjectCommand") return void objects.set(id, { body: Buffer.from(Body), type: ContentType });
    if (kind === "GetObjectCommand") {
      const found = objects.get(id);
      if (!found) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      return { ContentType: found.type, ContentLength: found.body.length, Body: { transformToByteArray: async () => new Uint8Array(found.body) } };
    }
    if (kind === "DeleteObjectCommand") return void objects.delete(id);
    throw new Error("unexpected " + kind);
  },
};

const ann = "a1111111-1111-4111-8111-111111111111", // lead owner
  ben = "b2222222-2222-4222-8222-222222222222", // co-owner
  cat = "c3333333-3333-4333-8333-333333333333", // stranger
  dan = "d4444444-4444-4444-8444-444444444444"; // invited, hasn't accepted
const people = { [ann]: ["Ann", "Archer"], [ben]: ["Ben", "Archer"], [cat]: ["Cat", "Carter"], [dan]: ["Dan", "Dale"] };
const tokens = new Map();
let db, database, server, origin;

before(async () => {
  Object.assign(process.env, R2_ENV);
  setR2ClientForTests(fakeR2);
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  setR2ClientForTests(null);
  for (const k of Object.keys(R2_ENV)) process.env[k] = "";
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, raw, type } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tokens.get(user), "Content-Type": type ?? "application/json" },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {}
  return { status: response.status, data, bytes, headers: response.headers };
}
const P = "/api/horse-papers";
const PDF = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake jpeg body")]);
const paperKeys = () => [...objects.keys()].filter((k) => k.includes("/papers/"));

let horse;

test("paper details: kinds, dates, numbers and card numbers are checked", () => {
  assert.deepEqual(paperInput({ kind: "coggins", number: " EIA 2026-114 ", issuedOn: "2026-03-01", expiresOn: "2027-03-01", label: "", notes: "Dr. Reyes" }), {
    kind: "coggins",
    label: "",
    number: "EIA 2026-114",
    issued_on: "2026-03-01",
    expires_on: "2027-03-01",
    notes: "Dr. Reyes",
  });
  assert.deepEqual(paperInput({ kind: "microchip", number: "985141000123456" }).number, "985141000123456");
  for (const body of [
    { kind: "passport" },
    { kind: "coggins", issuedOn: "2026-02-30" },
    { kind: "coggins", issuedOn: "2027-01-01", expiresOn: "2026-01-01" },
    { kind: "coggins", expiresOn: "12/01/2026" },
    { kind: "other", number: "<script>" },
    { kind: "other", label: "x".repeat(81) },
    { kind: "other", notes: 5 },
  ])
    assert.throws(() => paperInput(body), undefined, JSON.stringify(body));
  assert.throws(() => paperInput({ kind: "other", notes: "card 4242 4242 4242 4242" }), (e) => e.code === "card_number_blocked");
  assert.equal(fileNameFrom("C:\\fakepath\\Coggins \"2026\".pdf", "application/pdf"), "Coggins 2026.pdf");
  assert.equal(fileNameFrom("../../", "image/jpeg"), "paper.jpg");
  assert.equal(fileNameFrom("a".repeat(200) + ".pdf", "application/pdf").length, 120);
  assert.match(contentDisposition("attachment", "Señor's papers.pdf"), /^attachment; filename="Se_or's papers.pdf"; filename\*=UTF-8''Se%C3%B1or's%20papers.pdf$/);
});

test("the lead owner keeps a microchip number and a Coggins with its PDF; strangers can't see any of it", async () => {
  const created = await call(ann, "/api/community/horses", { body: { name: "Quarter Queen", breed: "Quarter Horse", status: "racing", visibility: "members" } });
  assert.equal(created.status, 201);
  horse = created.data.horse.id;

  assert.deepEqual((await call(ann, `${P}/${horse}`)).data.papers, []);

  const chip = await call(ann, `${P}/${horse}`, { body: { kind: "microchip", number: "985141000123456" } });
  assert.equal(chip.status, 201, JSON.stringify(chip.data));
  assert.equal(chip.data.paper.number, "985141000123456");
  assert.equal(chip.data.paper.file, null);
  assert.equal(chip.data.paper.canRemove, true);
  assert.equal(chip.data.paper.addedBy.name, "Ann Archer");

  const coggins = await call(ann, `${P}/${horse}`, { body: { kind: "coggins", issuedOn: "2026-03-01", expiresOn: "2027-03-01" } });
  assert.equal(coggins.status, 201);
  const id = coggins.data.paper.id;

  // The file: allowed type, matching first bytes, up to 10 MB.
  assert.equal((await call(ann, `${P}/${horse}/${id}/file`, { raw: Buffer.from("<svg/>"), type: "image/svg+xml" })).status, 415);
  assert.equal((await call(ann, `${P}/${horse}/${id}/file`, { raw: Buffer.from("not a pdf"), type: "application/pdf" })).status, 415);
  assert.equal((await call(ann, `${P}/${horse}/${id}/file`, { raw: Buffer.alloc(10 * 1024 * 1024 + 1, 0x25), type: "application/pdf" })).status, 413);
  const up = await call(ann, `${P}/${horse}/${id}/file?name=${encodeURIComponent("Coggins 2026.pdf")}`, { raw: PDF, type: "application/pdf" });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.deepEqual(up.data.paper.file, { name: "Coggins 2026.pdf", type: "application/pdf", size: PDF.length });
  assert.equal(paperKeys().length, 1);
  assert.match(paperKeys()[0], new RegExp(`^shared-private/stayblz/community/papers/${horse}/[0-9a-f-]{36}\\.pdf$`));

  const file = await call(ann, `${P}/${horse}/${id}/file`);
  assert.equal(file.status, 200);
  assert.ok(file.bytes.equals(PDF));
  assert.equal(file.headers.get("content-type"), "application/pdf");
  assert.match(file.headers.get("content-disposition"), /^attachment; filename="Coggins 2026.pdf"/, "PDFs download, never open on our site");
  assert.equal(file.headers.get("cache-control"), "private, no-store");
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");

  // A visible horse, but its papers are the owners' only.
  assert.equal((await call(cat, `/api/community/horses/${horse}`)).status, 200);
  assert.equal((await call(cat, `${P}/${horse}`)).status, 404);
  assert.equal((await call(cat, `${P}/${horse}/${id}/file`)).status, 404);
  assert.equal((await call(cat, `${P}/${horse}`, { body: { kind: "other", label: "Mine now" } })).status, 404);
  assert.equal((await call(cat, `${P}/${horse}/${id}`, { body: { kind: "other" } })).status, 404);
  assert.equal((await call(cat, `${P}/${horse}/${id}/file`, { raw: PDF, type: "application/pdf" })).status, 404);
  assert.equal((await call(cat, `${P}/${horse}/${id}/remove`, { body: {} })).status, 404);
  assert.equal((await call(ann, `${P}/not-a-horse`)).status, 404);
  assert.equal((await call(ann, `${P}/${horse}/00000000-0000-4000-8000-000000000000/file`)).status, 404);
  assert.equal(paperKeys().length, 1, "nothing a stranger sent was stored");

  // Bad input never saves.
  assert.equal((await call(ann, `${P}/${horse}`, { body: { kind: "other", notes: "pay with 4242 4242 4242 4242" } })).status, 422);
  assert.equal((await call(ann, `${P}/${horse}`, { body: { kind: "coggins", issuedOn: "2027-01-01", expiresOn: "2026-01-01" } })).status, 400);
  assert.equal((await call(ann, `${P}/${horse}`)).data.papers.length, 2);
});

test("co-owners share the papers: they see, add and change them, and the other owners hear about it", async () => {
  assert.equal((await call(ann, `/api/community/horses/${horse}/owners`, { body: { accountId: ben } })).status, 201);
  assert.equal((await call(ann, `/api/community/horses/${horse}/owners`, { body: { accountId: dan } })).status, 201);
  assert.equal((await call(ben, `/api/community/horse-invites/${horse}/accept`, { body: {} })).status, 200);
  // Dan hasn't accepted: not an owner yet.
  assert.equal((await call(dan, `${P}/${horse}`)).status, 404);

  const list = await call(ben, `${P}/${horse}`);
  assert.equal(list.status, 200);
  assert.equal(list.data.role, "coowner");
  assert.deepEqual(list.data.papers.map((p) => [p.kind, p.canRemove]), [["microchip", false], ["coggins", false]]);

  const health = await call(ben, `${P}/${horse}`, { body: { kind: "health", label: "Travel certificate", issuedOn: "2026-12-01", expiresOn: "2026-12-31" } });
  assert.equal(health.status, 201);
  assert.equal(health.data.paper.canRemove, true);
  const photo = await call(ben, `${P}/${horse}/${health.data.paper.id}/file?name=cert.jpg`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(photo.status, 200);
  const shown = await call(ann, `${P}/${horse}/${health.data.paper.id}/file`);
  assert.equal(shown.headers.get("content-type"), "image/jpeg");
  assert.match(shown.headers.get("content-disposition"), /^inline; filename="cert.jpg"/);
  assert.match((await call(ann, `${P}/${horse}/${health.data.paper.id}/file?download=1`)).headers.get("content-disposition"), /^attachment;/);

  await horseAlertsSettled();
  const { rows } = await db.query("select user_id, chat_title, body, link from chat_alerts where kind='horse' and body like '%health certificate%'");
  assert.deepEqual(rows.map((r) => r.user_id), [ann], "only the other owner hears, never the one who added it");
  assert.equal(rows[0].link, `/community/horses/${horse}#papers`);
  assert.equal(rows[0].chat_title, "Papers for Quarter Queen");

  // Ben can correct the lead's Coggins details, but only the lead (or whoever added it) can delete it.
  const coggins = list.data.papers[1];
  const changed = await call(ben, `${P}/${horse}/${coggins.id}`, { body: { kind: "coggins", number: "EIA-77", issuedOn: "2026-03-01", expiresOn: "2027-03-01" } });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.paper.number, "EIA-77");
  assert.equal(changed.data.paper.file.name, "Coggins 2026.pdf", "changing details keeps the file");
  const refused = await call(ben, `${P}/${horse}/${coggins.id}/remove`, { body: {} });
  assert.equal(refused.status, 403);
  assert.equal(refused.data.code, "not_yours");
});

test("replacing a file removes the old one; deleting a paper removes its file", async () => {
  const papers = (await call(ann, `${P}/${horse}`)).data.papers;
  const coggins = papers.find((p) => p.kind === "coggins");
  const before = paperKeys();
  const replaced = await call(ann, `${P}/${horse}/${coggins.id}/file?name=new.jpg`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.paper.file.type, "image/jpeg");
  assert.equal(paperKeys().length, before.length, "one file in, one file out");
  assert.ok(!paperKeys().some((k) => k.endsWith(".pdf")));

  const removed = await call(ann, `${P}/${horse}/${coggins.id}/remove`, { body: {} });
  assert.equal(removed.status, 200);
  assert.equal(paperKeys().length, before.length - 1);
  assert.equal((await call(ann, `${P}/${horse}/${coggins.id}/file`)).status, 404);
  assert.deepEqual((await call(ann, `${P}/${horse}`)).data.papers.map((p) => p.kind), ["microchip", "health"]);
});

test("removing the horse removes its papers and their files", async () => {
  assert.ok(paperKeys().length > 0);
  assert.equal((await call(ann, `/api/community/horses/${horse}/remove`, { body: {} })).status, 200);
  assert.equal(paperKeys().length, 0);
  const { rows } = await db.query("select count(*)::int as n from owner_horse_papers");
  assert.equal(rows[0].n, 0);
  assert.equal((await call(ann, `${P}/${horse}`)).status, 404);
});
