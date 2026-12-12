// Care network phase 1: verified ownership, sending a horse, and provider records.
// Real SQL (PGlite). No email or SMS is sent. Storage is an in-memory bucket.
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
const people = { [ann]: ["Ann", "Archer"], [ben]: ["Ben", "Bishop"], [staff]: ["Sam", "Staff"] };
const tokens = new Map();
const files = new Map();
let db, database, server, origin;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: id === staff ? "admin" : "member", email }));
  }
  await db.query("update accounts set platform_role='admin' where id=$1", [staff]);
  Object.defineProperty(supabase, "storage", {
    configurable: true,
    value: { from: () => ({
      async upload(path, body, { contentType }) {
        files.set(path, { body: Buffer.from(body), type: contentType });
        return { data: { path }, error: null };
      },
      async download(path) {
        const file = files.get(path);
        if (!file) return { data: null, error: { message: "Object not found" } };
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
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, raw, type, method, stable } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
      ...(raw ? { "Content-Type": type } : { "Content-Type": "application/json" }),
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString()); } catch { /* file */ }
  return { status: response.status, data, buf, headers: response.headers };
}

async function horse(owner, fields = {}) {
  const created = await call(owner, "/api/community/horses", {
    body: { name: "Bold Ruler", breed: "Thoroughbred", foaledYear: 2020, status: "racing", visibility: "members", ...fields },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.horse.id;
}

test("a claim stays unverified until staff decide, and a second matching claim holds both", async () => {
  const id = await horse(ann, { name: "Shared Name", breed: "Quarter Horse", foaledYear: 2019 });
  const other = await horse(ben, { name: "Shared Name", breed: "Quarter Horse", foaledYear: 2019 });
  const first = await call(ann, `/api/my-horses/${id}/claim`, { body: { evidence: "transfer", breed: "quarter_horse" } });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.claim.status, "claimed_pending");
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.owned, false);

  const second = await call(ben, `/api/my-horses/${other}/claim?evidence=registration&breed=quarter_horse`, {
    raw: JPEG, type: "image/jpeg",
  });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.claim.status, "held");
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.owned, false);
  assert.equal((await call(ben, `/api/community/horses/${other}`)).data.horse.owned, false);

  const queue = await call(staff, "/api/admin/care/claims?status=held");
  assert.equal(queue.status, 200);
  assert.ok(queue.data.claims.length >= 2);
  assert.equal((await call(ann, "/api/admin/care/claims")).status, 403);

  const decided = await call(staff, `/api/admin/care/claims/${second.data.claim.id}`, { body: { decision: "verify", note: "Papers match." } });
  assert.equal(decided.status, 200);
  assert.equal(decided.data.claim.status, "verified");
  const shown = await call(ben, `/api/community/horses/${other}`);
  assert.equal(shown.data.horse.owned, true);
  assert.equal(shown.data.horse.breed, "Quarter Horse");
  const locked = await call(ben, `/api/community/horses/${other}`, {
    method: "PATCH",
    body: { name: "Shared Name", breed: "Thoroughbred", status: "racing", visibility: "members" },
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.data.code, "breed_locked");

  const stranger = await call(null, "/api/public/invites/ab");
  assert.equal(stranger.status, 404);
});

test("sending a horse notifies an existing trainer and only previews a new person's invite", async () => {
  const id = await horse(ann, { name: "Visit Horse", breed: "Thoroughbred" });
  const sent = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "trainer", providerId: ben, access: "edit_records", defaultPayer: "trainer", paperIds: [] },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.link, null);
  assert.equal(sent.data.provider.billingEnabled, false);
  assert.equal(sent.data.provider.defaultPayer, "trainer");
  const invites = await call(ben, "/api/provider-invites");
  assert.equal(invites.data.invites.length, 1);
  const accepted = await call(ben, `/api/provider-invites/${invites.data.invites[0].id}/accept`, { method: "POST" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const barn = await db.query("select id, stable_id from member_horses where owner_horse_id=$1", [id]);
  assert.equal(barn.rows.length, 1);
  const stable = barn.rows[0].stable_id;
  const local = await call(ben, "/api/inventory", { stable, body: { horseName: "Barn Only" } });
  assert.equal(local.status, 201, JSON.stringify(local.data));
  const list = await call(ben, "/api/inventory", { stable });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const sentRow = list.data.items.find((item) => item.ownerHorseId === id);
  const localRow = list.data.items.find((item) => item.horseName === "Barn Only");
  assert.equal(sentRow.owned, false);
  assert.equal(sentRow.ownerClaim, "unverified");
  assert.equal(localRow.ownerHorseId, null);
  assert.equal(localRow.owned, false);
  assert.equal(localRow.ownerClaim, null);
  await db.query("update owner_horses set ownership_status='verified' where id=$1", [id]);
  const verified = await call(ben, "/api/inventory", { stable });
  const verifiedRow = verified.data.items.find((item) => item.ownerHorseId === id);
  assert.equal(verifiedRow.owned, true);
  assert.equal(verifiedRow.ownerClaim, "verified");

  const emailed = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "vet", email: "new-vet@example.test", access: "view", defaultPayer: "owner" },
  });
  assert.equal(emailed.status, 201);
  assert.match(emailed.data.link, /utm_source=care/);
  assert.match(emailed.data.suggestedText, /Visit Horse/);
  const token = emailed.data.link.split("/care/invite/")[1].split("?")[0];
  const preview = await call(null, `/api/public/invites/${token}`);
  assert.equal(preview.status, 200);
  assert.deepEqual(Object.keys(preview.data.invite).sort(), ["breed", "horseName", "senderFirstName"]);
  assert.equal(preview.data.invite.horseName, "Visit Horse");
  assert.equal(preview.data.invite.senderFirstName, "Ann");
  assert.equal(JSON.stringify(preview.data).includes("example.test"), false);

  const record = await call(ben, `/api/horses/${id}/records`, {
    body: { kind: "shoeing", recordOn: "2026-12-12", shoeType: "steel", front: "plain", hind: "plain", nextDue: "2027-02-12", notes: "Reset" },
  });
  assert.equal(record.status, 201, JSON.stringify(record.data));
  const ended = await call(ann, `/api/my-horses/${id}/providers/${sent.data.provider.id}`, { method: "PATCH", body: { end: true } });
  assert.equal(ended.status, 200);
  assert.equal((await call(ben, `/api/horses/${id}/records`)).status, 404);
  assert.equal((await call(ann, `/api/horses/${id}/records`)).data.records.length, 1);
  const activity = await call(ann, `/api/my-horses/${id}/activity`);
  assert.ok(activity.data.activity.some((row) => row.action === "access_ended"));
});

test("the previous owner confirms a transfer and the claimant cannot", async () => {
  const next = await horse(ben, { name: "Transfer Horse", breed: "Thoroughbred", foaledYear: 2018 });
  await horse(ann, { name: "Transfer Horse", breed: "Thoroughbred", foaledYear: 2018 });
  const claim = await call(ben, `/api/my-horses/${next}/claim`, { body: { evidence: "transfer", breed: "thoroughbred" } });
  assert.equal(claim.status, 201, JSON.stringify(claim.data));
  assert.equal((await call(ben, `/api/my-horses/${next}/claim/confirm`, { method: "POST" })).status, 403);
  assert.equal((await call(staff, `/api/my-horses/${next}/claim/confirm`, { method: "POST" })).status, 403);
  const confirmed = await call(ann, `/api/my-horses/${next}/claim/confirm`, { method: "POST" });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const row = await db.query("select transfer_from from care_claims where id=$1", [claim.data.claim.id]);
  assert.equal(row.rows[0].transfer_from, ann);
  assert.equal((await call(ben, `/api/community/horses/${next}`)).data.horse.owned, false);
});

test("claims are rate limited", async () => {
  const id = await horse(ann, { name: "Limit Horse" });
  let last;
  for (let i = 0; i < 11; i++) last = await call(ann, `/api/my-horses/${id}/claim`, { body: { evidence: "transfer", breed: "thoroughbred" } });
  assert.equal(last.status, 429);
});
