// Care network phase 1: verified ownership, sending a horse, and provider records.
// Real SQL (PGlite). No email or SMS is sent. Storage is an in-memory bucket.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.REGISTRY_INGEST_SECRET = "test-registry-ingest-secret-32chars";
process.env.REGISTRY_INBOUND_SECRET = "test-registry-inbound-secret-32ch";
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

const DISCLAIMER = "Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses).";
const filingQuery = "evidence=registration&breed=quarter_horse&registry=AQHA&registrationNumber=QH1&documentName=Shared%20Name";

test("a registry filing is the only way a claim is documented, and a second match is held", async () => {
  const id = await horse(ann, { name: "Shared Name", breed: "Quarter Horse", foaledYear: 2019 });
  const other = await horse(ben, { name: "Shared Name", breed: "Quarter Horse", foaledYear: 2019 });
  const first = await call(ann, `/api/my-horses/${id}/claim?${filingQuery}`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.claim.status, "claim_pending");
  assert.equal(first.data.disclaimer, DISCLAIMER);
  const pendingHorse = (await call(ann, `/api/community/horses/${id}`)).data.horse;
  assert.equal(pendingHorse.registryDocumented, false);
  assert.equal(pendingHorse.owned, false);
  assert.equal(pendingHorse.ownershipStatus, "claim_pending");
  assert.equal(pendingHorse.registry, "AQHA");
  assert.equal(pendingHorse.registrationNumber, "QH1");
  assert.equal(pendingHorse.ownershipFrozen, false);

  const second = await call(ben, `/api/my-horses/${other}/claim?${filingQuery}`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.claim.status, "held");
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.registryDocumented, false);
  assert.equal((await call(ben, `/api/community/horses/${other}`)).data.horse.registryDocumented, false);

  const queue = await call(staff, "/api/admin/care/claims?status=held");
  assert.equal(queue.status, 200);
  assert.ok(queue.data.claims.length >= 2);
  assert.equal((await call(ann, "/api/admin/care/claims")).status, 403);

  const word = await horse(ann, { name: "Word Only", breed: "Thoroughbred", foaledYear: 2017 });
  const talk = await call(ann, `/api/my-horses/${word}/claim`, { body: { evidence: "transfer", breed: "thoroughbred" } });
  assert.equal(talk.status, 201, JSON.stringify(talk.data));
  const refused = await call(staff, `/api/admin/care/claims/${talk.data.claim.id}`, { body: { decision: "document" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "not_registry_filing");
  assert.equal((await call(ann, `/api/community/horses/${word}`)).data.horse.registryDocumented, false);

  const decided = await call(staff, `/api/admin/care/claims/${second.data.claim.id}`, { body: { decision: "document", note: "AQHA certificate matches." } });
  assert.equal(decided.status, 200, JSON.stringify(decided.data));
  assert.equal(decided.data.claim.status, "registry_documented");
  const shown = await call(ben, `/api/community/horses/${other}`);
  assert.equal(shown.data.horse.registryDocumented, true);
  assert.equal(shown.data.horse.owned, true);
  assert.equal(shown.data.horse.ownershipStatus, "registry_documented");
  assert.equal(shown.data.horse.registry, "AQHA");
  assert.equal(shown.data.horse.registrationNumber, "QH1");
  assert.equal(shown.data.horse.ownershipFrozen, false);
  assert.equal(shown.data.horse.disclaimer, DISCLAIMER);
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
  const blocked = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "trainer", providerId: ben, access: "edit_records", defaultPayer: "trainer", paperIds: [] },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "registry_required");
  await db.query("update owner_horses set ownership_status='claim_pending' where id=$1", [id]);
  const viewOnly = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "trainer", providerId: ben, access: "edit_records", defaultPayer: "owner", paperIds: [] },
  });
  assert.equal(viewOnly.status, 403);
  assert.equal(viewOnly.data.code, "registry_required");
  const peek = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "vet", providerId: staff, access: "view", defaultPayer: "owner", paperIds: [] },
  });
  assert.equal(peek.status, 201, JSON.stringify(peek.data));
  await db.query("update owner_horses set ownership_status='registry_documented', registry='JC', ownership_breed='thoroughbred' where id=$1", [id]);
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
  const local = await call(ben, "/api/inventory", { stable, body: { horseName: "Barn Only", breed: "Thoroughbred" } });
  assert.equal(local.status, 201, JSON.stringify(local.data));
  const list = await call(ben, "/api/inventory", { stable });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const sentRow = list.data.items.find((item) => item.ownerHorseId === id);
  const localRow = list.data.items.find((item) => item.horseName === "Barn Only");
  assert.equal(sentRow.registryDocumented, true);
  assert.equal(sentRow.owned, true);
  assert.equal(sentRow.ownerClaim, "registry_documented");
  assert.equal(localRow.ownerHorseId, null);
  assert.equal(localRow.registryDocumented, false);
  assert.equal(localRow.owned, false);
  assert.equal(localRow.ownerClaim, null);
  assert.equal(list.data.disclaimer, DISCLAIMER);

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
  const lowered = await call(ann, `/api/my-horses/${id}/providers/${sent.data.provider.id}`, { method: "PATCH", body: { access: "view" } });
  assert.equal(lowered.status, 200, JSON.stringify(lowered.data));
  const ended = await call(ann, `/api/my-horses/${id}/providers/${sent.data.provider.id}`, { method: "PATCH", body: { end: true } });
  assert.equal(ended.status, 200);
  assert.equal((await call(ben, `/api/horses/${id}/records`)).status, 404);
  assert.equal((await call(ann, `/api/horses/${id}/records`)).data.records.length, 1);
  const activity = await call(ann, `/api/my-horses/${id}/activity`);
  assert.ok(activity.data.activity.some((row) => row.action === "access_ended"));
  assert.ok(activity.data.activity.some((row) => row.action === "access_changed"));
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
  assert.equal((await call(ben, `/api/community/horses/${next}`)).data.horse.registryDocumented, false);
  const still = await call(staff, `/api/admin/care/claims/${claim.data.claim.id}`, { body: { decision: "document" } });
  assert.equal(still.status, 409);
  assert.equal(still.data.code, "not_registry_filing");
});

async function ingest(body, secret = process.env.REGISTRY_INGEST_SECRET) {
  const response = await fetch(origin + "/api/internal/registry-evidence", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(secret ? { Authorization: "Bearer " + secret } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("a matching registry email documents a claim, and a mismatch waits for staff", async () => {
  assert.equal((await ingest({ source: "registry_email", raw: "nope" }, "")).status, 401);
  const id = await horse(ann, { name: "Mail Horse", breed: "Thoroughbred", foaledYear: 2016 });
  const claim = await call(ann, `/api/my-horses/${id}/claim?evidence=registration&breed=thoroughbred&registry=JC&registrationNumber=TB123&documentName=Ann%20Archer`, {
    raw: JPEG, type: "image/jpeg",
  });
  assert.equal(claim.status, 201, JSON.stringify(claim.data));
  const matched = await ingest({
    source: "registry_email",
    messageId: "jc-msg-1",
    raw: "The Jockey Club confirmation\nRegistration: TB123\nOwner: Ann Archer\nEvent: registration\n",
  });
  assert.equal(matched.status, 201, JSON.stringify(matched.data));
  assert.equal(matched.data.outcome, "documented");
  assert.equal(matched.data.disclaimer, DISCLAIMER);
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.registryDocumented, true);
  const missed = await ingest({
    source: "registry_feed",
    registry: "JC",
    registrationNumber: "TB999",
    ownerNameOnRecord: "Not Ann",
    event: "registration",
    messageId: "feed-miss",
  });
  assert.equal(missed.status, 201, JSON.stringify(missed.data));
  assert.equal(missed.data.outcome, "queued");
  const queue = await call(staff, "/api/admin/care/evidence");
  assert.equal(queue.status, 200);
  assert.ok(queue.data.evidence.some((row) => row.registrationNumber === "TB999"));
});

test("a transfer needs both parties and a 72-hour hold, and a registry filing can start that hold", async () => {
  const id = await horse(ann, { name: "Sold Horse", breed: "Thoroughbred", foaledYear: 2015 });
  await db.query("update owner_horses set ownership_status='registry_documented', registry='JC', registration_number='TB50', ownership_breed='thoroughbred' where id=$1", [id]);
  const none = await call(ann, `/api/my-horses/${id}/transfers`);
  assert.equal(none.status, 200, JSON.stringify(none.data));
  assert.equal(none.data.transfer, null);
  const started = await call(ann, `/api/my-horses/${id}/transfers`, { body: { buyerId: ben } });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  assert.equal(started.data.transfer.status, "owner_started");
  const open = await call(ann, `/api/my-horses/${id}/transfers`);
  assert.equal(open.status, 200, JSON.stringify(open.data));
  assert.equal(open.data.transfer.id, started.data.transfer.id);
  assert.equal((await call(ben, `/api/my-horses/${id}/transfers`)).status, 404);
  const confirmed = await call(ben, `/api/ownership-transfers/${started.data.transfer.id}/confirm?documentType=jc_transfer&registry=JC&registrationNumber=TB50&documentName=Ben%20Bishop`, {
    raw: JPEG, type: "image/jpeg",
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.transfer.status, "both_confirmed");
  const held = await ingest({
    source: "registry_email",
    messageId: "jc-transfer-1",
    raw: "The Jockey Club confirmation\nRegistration: TB50\nOwner: Ben Bishop\nEvent: transfer\n",
  });
  assert.equal(held.status, 201, JSON.stringify(held.data));
  assert.equal(held.data.outcome, "transfer_hold");
  const during = await call(ben, `/api/ownership-transfers/${started.data.transfer.id}/settle`, { method: "POST" });
  assert.equal(during.status, 409);
  assert.equal(during.data.code, "hold");
  assert.equal((await db.query("select owner_id from owner_horses where id=$1", [id])).rows[0].owner_id, ann);
  const disputed = await call(ann, `/api/ownership-transfers/${started.data.transfer.id}/dispute`, { body: { note: "Wrong buyer." } });
  assert.equal(disputed.status, 200, JSON.stringify(disputed.data));
  assert.equal((await call(ben, `/api/ownership-transfers/${started.data.transfer.id}/settle`, { method: "POST" })).status, 409);
  const stopped = await call(staff, `/api/admin/care/transfers/${started.data.transfer.id}`, { body: { decision: "cancel" } });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.data));

  const again = await call(ann, `/api/my-horses/${id}/transfers`, { body: { buyerId: ben } });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  const proof = await call(ben, `/api/ownership-transfers/${again.data.transfer.id}/confirm?documentType=jc_transfer&registry=JC&registrationNumber=TB50&documentName=Ben%20Bishop`, {
    raw: JPEG, type: "image/jpeg",
  });
  assert.equal(proof.status, 200, JSON.stringify(proof.data));
  const approved = await call(staff, `/api/admin/care/transfers/${again.data.transfer.id}`, { body: { decision: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.transfer.status, "staff_approved");
  await db.query("update ownership_transfers set hold_until = now() - interval '1 minute' where id=$1", [again.data.transfer.id]);
  const settled = await call(ann, `/api/ownership-transfers/${again.data.transfer.id}/settle`, { method: "POST" });
  assert.equal(settled.status, 200, JSON.stringify(settled.data));
  assert.equal(settled.data.transfer.status, "completed");
  assert.equal((await db.query("select owner_id, ownership_status from owner_horses where id=$1", [id])).rows[0].owner_id, ben);
  const trail = await call(ben, `/api/my-horses/${id}/activity`);
  assert.ok(trail.data.activity.some((row) => row.action === "transfer_completed"));
});

test("breed is required, must match the registry, and only staff can change a documented breed", async () => {
  assert.equal((await call(ann, "/api/community/horses", { body: { name: "No Breed", status: "racing" } })).status, 400);
  const id = await horse(ann, { name: "Locked Breed", breed: "Quarter Horse" });
  const wrong = await call(ann, `/api/my-horses/${id}/claim?evidence=registration&breed=quarter_horse&registry=JC&registrationNumber=QH9&documentName=Ann%20Archer`, {
    raw: JPEG, type: "image/jpeg",
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.code, "registry_mismatch");
  await db.query("update owner_horses set ownership_status='registry_documented', registry='AQHA', ownership_breed='quarter_horse' where id=$1", [id]);
  const ownerEdit = await call(ann, `/api/community/horses/${id}`, {
    method: "PATCH",
    body: { name: "Locked Breed", breed: "Thoroughbred", status: "racing", visibility: "members" },
  });
  assert.equal(ownerEdit.status, 409);
  assert.equal(ownerEdit.data.code, "breed_locked");
  assert.equal((await call(staff, `/api/admin/care/horses/${id}/breed`, { body: { breed: "Quarter Horse" } })).status, 400);
  const changed = await call(staff, `/api/admin/care/horses/${id}/breed`, { body: { breed: "American Quarter Horse", reason: "Certificate spells the breed out." } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  const conflict = await call(staff, `/api/admin/care/horses/${id}/breed`, { body: { breed: "Thoroughbred", reason: "Trying the other registry." } });
  assert.equal(conflict.status, 400);
  assert.equal(conflict.data.code, "registry_mismatch");
  const activity = await call(ann, `/api/my-horses/${id}/activity`);
  assert.ok(activity.data.activity.some((row) => row.action === "breed_changed" && row.summary.includes("Certificate spells")));

  const docs = await call(ann, `/api/my-horses/${id}/filings/documents`);
  assert.equal(docs.status, 200, JSON.stringify(docs.data));
  assert.ok(docs.data.documents.length > 0);
  assert.ok(docs.data.documents.every((doc) => doc.registry === "AQHA"));
  assert.equal(docs.data.documents.some((doc) => /embryo|artificial/i.test(doc.title + doc.category)), true);
  const registration = docs.data.documents.find((doc) => doc.id === "aqha-registration-application");
  const transferDoc = docs.data.documents.find((doc) => doc.id === "aqha-transfer-report");
  assert.equal(registration.breed, "Quarter Horse");
  assert.ok(registration.document);
  assert.equal(registration.confidence, "confirmed");
  assert.equal(registration.rush.usd, 100);
  assert.match(transferDoc.fee, /Transfer|non-member|\$40|\$110/);
  assert.equal(transferDoc.breed, "Quarter Horse");
  assert.match(transferDoc.category, /transfer/i);
  const tb = await horse(ann, { name: "TB Forms", breed: "Thoroughbred" });
  const tbDocs = await call(ann, `/api/my-horses/${tb}/filings/documents`);
  assert.equal(tbDocs.data.documents.some((doc) => doc.id === "jc-not-eligible-ai-et-frozen"), false);
  const foal = tbDocs.data.documents.find((doc) => doc.id === "jc-foal-registration");
  assert.equal(foal.breed, "Thoroughbred");
  assert.equal(foal.fee, null);
  assert.equal(foal.fees, null);
  assert.equal(foal.rush, null);
  assert.ok(tbDocs.data.documents.some((doc) => doc.id === "jc-transfer-of-ownership" && /transfer/i.test(doc.category)));
  const draft = await call(ann, `/api/my-horses/${tb}/filings`, { body: { documentType: "jc-transfer-of-ownership" } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(draft.data.filing.status, "draft");
  assert.equal(draft.data.filing.registry, "JC");
  assert.equal((await call(ann, `/api/my-horses/${tb}/filings`, { body: { documentType: "aqha-transfer-report" } })).status, 400);
  const early = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}/submit`, { body: { submittedVia: "portal" } });
  assert.equal(early.status, 422);
  assert.equal(early.data.code, "photos_required");
  assert.deepEqual(early.data.missing, ["front", "rear", "left", "right"]);
  const checked = await call(ann, `/api/my-horses/${tb}/filing-photos/check?angle=front`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(checked.status, 200, JSON.stringify(checked.data));
  assert.equal(checked.data.ok, true);
  assert.deepEqual(checked.data.issues, []);
  assert.equal(checked.data.skipped, true);
  assert.equal(checked.data.markings, undefined);
  const { parsePhotoIssues, markingsReady } = require("../dist/lib/filingPhotos");
  assert.deepEqual(parsePhotoIssues("legs hidden. A blanket, wraps, and heavy mud. blurry"), ["legs_hidden", "dirty_or_blanketed", "blurry"]);
  assert.equal(markingsReady([
    { angle: "front", check_ok: true, check_skipped: false },
    { angle: "rear", check_ok: true, check_skipped: false },
    { angle: "left", check_ok: true, check_skipped: false },
    { angle: "right", check_ok: true, check_skipped: true },
  ]), false);
  assert.equal((await call(ben, `/api/my-horses/${tb}/filing-photos/check?angle=front`, { raw: JPEG, type: "image/jpeg" })).status, 404);
  for (const angle of ["rear", "left", "right"]) {
    const up = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}/files?angle=${angle}`, { raw: JPEG, type: "image/jpeg" });
    assert.equal(up.status, 201, JSON.stringify(up.data));
  }
  const still = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}`, { method: "PATCH", body: { status: "ready_to_sign" } });
  assert.equal(still.status, 422);
  assert.deepEqual(still.data.missing, ["front"]);
  const front = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}/files?angle=front`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(front.status, 201);
  const ready = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}`, { method: "PATCH", body: { status: "ready_to_sign" } });
  assert.equal(ready.status, 200, JSON.stringify(ready.data));
  const submitted = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}/submit`, { body: { submittedVia: "portal" } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  const confirmed = await call(ann, `/api/my-horses/${tb}/filings/${draft.data.filing.id}/confirm`, {
    body: { raw: "The Jockey Club confirmation\nRegistration: TB777\nOwner: Ann Archer\nEvent: transfer\n" },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.status, "confirmed");
  assert.ok(confirmed.data.evidence.id);
});

function certificatePdf(lines) {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(lines.join("\n")), Buffer.from("\n%%EOF")]);
}

test("a certificate or a verified registry email confirms the breed, and a mismatch waits for staff", async () => {
  const id = await horse(ann, { name: "Cert Horse", breed: "Quarter Horse", foaledYear: 2019, sire: "Easy Jet", dam: "Public Dam" });
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.breedConfirmationNeeded, true);
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.breedConfirmed, false);
  assert.equal((await call(ann, `/api/community/horses/${id}`)).data.horse.breedConfirmStatus, null);
  const file = certificatePdf([
    "Registry: AQHA",
    "Registration: 1234567",
    "Horse: Cert Horse",
    "Breed: Quarter Horse",
    "Sire: Easy Jet",
    "Dam: Public Dam",
    "Foal year: 2019",
    "Owner: Ann Archer",
  ]);
  const uploaded = await call(ann, `/api/my-horses/${id}/certificate`, { raw: file, type: "application/pdf" });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.breedConfirmed, true);
  assert.equal(uploaded.data.ownerMismatch, false);
  const shown = await call(ann, `/api/community/horses/${id}`);
  assert.equal(shown.data.horse.breedConfirmed, true);
  assert.equal(shown.data.horse.breedConfirmationNeeded, false);
  assert.equal(shown.data.horse.breedConfirmStatus, "confirmed");
  assert.equal(shown.data.horse.registryDocumented, true);
  assert.equal((await call(ann, `/api/my-horses/${id}/certificate`)).status, 200);

  const other = await horse(ben, { name: "Second Cert", breed: "Quarter Horse", foaledYear: 2018, sire: "Easy Jet", dam: "Public Dam" });
  const clash = await call(ben, `/api/my-horses/${other}/certificate`, {
    raw: certificatePdf([
      "Registry: AQHA", "Registration: 1234567", "Horse: Second Cert", "Breed: Quarter Horse",
      "Sire: Easy Jet", "Dam: Public Dam", "Foal year: 2018", "Owner: Ben Bishop",
    ]),
    type: "application/pdf",
  });
  assert.equal(clash.status, 201, JSON.stringify(clash.data));
  assert.equal(clash.data.needsReview, true);
  assert.equal(clash.data.breedConfirmed, false);
  assert.equal((await call(ben, `/api/community/horses/${other}`)).data.horse.breedConfirmStatus, "in_review");

  const flagged = await horse(ann, { name: "Flag Horse", breed: "Quarter Horse", foaledYear: 2017, sire: "Easy Jet", dam: "Public Dam" });
  const mismatch = await call(ann, `/api/my-horses/${flagged}/certificate`, {
    raw: certificatePdf([
      "Registry: AQHA", "Registration: 7654321", "Horse: Flag Horse", "Breed: Quarter Horse",
      "Sire: Easy Jet", "Dam: Public Dam", "Foal year: 2017", "Owner: Someone Else",
    ]),
    type: "application/pdf",
  });
  assert.equal(mismatch.data.breedConfirmed, true);
  assert.equal(mismatch.data.ownerMismatch, true);
  assert.equal((await call(ann, `/api/community/horses/${flagged}`)).data.horse.registryDocumented, false);
  const queue = await call(staff, "/api/admin/care/evidence");
  assert.ok(queue.data.evidence.some((row) => row.ownerMismatch === true || row.needsReview === true));

  const mailed = await horse(ann, { name: "Mail Horse", breed: "Quarter Horse", foaledYear: 2016, sire: "Easy Jet", dam: "Public Dam" });
  const inbox = await call(ann, `/api/my-horses/${mailed}/registry-inbox`);
  assert.match(inbox.data.address, /^reg-[0-9a-f]{32}@stayblz-app\.com$/);
  const weak = await fetch(origin + "/api/internal/registry-inbound", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.REGISTRY_INBOUND_SECRET },
    body: JSON.stringify({ to: inbox.data.address, from: "friend@example.test", text: "AQHA\nRegistration: 2222222\nOwner: Ann Archer\nEvent: registration\nHorse: Mail Horse\nSire: Easy Jet\nDam: Public Dam\nBreed: Quarter Horse\n", authenticationResults: "" }),
  });
  const weakBody = await weak.json();
  assert.equal(weak.status, 202);
  assert.equal(weakBody.needsReview, true);
  const strong = await fetch(origin + "/api/internal/registry-inbound", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.REGISTRY_INBOUND_SECRET },
    body: JSON.stringify({
      to: inbox.data.address,
      originalFrom: "records@aqha.org",
      text: "AQHA confirmation\nRegistration: 2222222\nOwner: Ann Archer\nEvent: registration\nHorse: Mail Horse\nSire: Easy Jet\nDam: Public Dam\nBreed: Quarter Horse\n",
      authenticationResults: "dkim=pass header.d=aqha.org",
    }),
  });
  const strongBody = await strong.json();
  assert.equal(strong.status, 202, JSON.stringify(strongBody));
  assert.equal(strongBody.breedConfirmed, true);
  assert.equal((await fetch(origin + "/api/internal/registry-inbound", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
});

test("a registry membership changes the filing fee and reminds the owner in the app", async () => {
  const id = await horse(ann, { name: "Member Horse", breed: "Quarter Horse" });
  const isoDays = (n) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const expires = isoDays(10);
  const created = await call(ann, "/api/registry-memberships", { body: { registry: "AQHA", memberId: "998877", expiresOn: expires, term: "12-month" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.membership.status, "expiring");
  assert.match(created.data.membership.renewal.cost, /\$70/);
  assert.equal(created.data.membership.renewal.url, "https://www.aqha.com/aqha-fees");
  const docs = await call(ann, `/api/my-horses/${id}/filings/documents`);
  const transfer = docs.data.documents.find((doc) => doc.id === "aqha-transfer-report");
  assert.match(transfer.fee, /non-member/);
  assert.ok(transfer.renewal);
  const current = await call(ann, `/api/registry-memberships/${created.data.membership.id}`, {
    method: "PATCH",
    body: { registry: "AQHA", memberId: "998877", expiresOn: isoDays(90), term: "12-month" },
  });
  assert.equal(current.data.membership.status, "current");
  assert.equal(current.data.membership.renewal, null);
  const memberDocs = await call(ann, `/api/my-horses/${id}/filings/documents`);
  assert.match(memberDocs.data.documents.find((doc) => doc.id === "aqha-transfer-report").fee, /member/);
  await call(ann, `/api/registry-memberships/${created.data.membership.id}`, {
    method: "PATCH",
    body: { registry: "AQHA", memberId: "998877", expiresOn: isoDays(7), term: "12-month" },
  });
  const { remindMemberships } = require("../dist/lib/membershipReminders");
  const sent = await remindMemberships(new Date());
  assert.equal(sent, 1);
  const alerts = await db.query("select chat_title, link from chat_alerts where user_id=$1 and ref like $2", [ann, `membership-7:${created.data.membership.id}%`]);
  assert.equal(alerts.rows.length, 1);
  assert.equal(alerts.rows[0].link, "/account/preferences");
  assert.equal((await call(ann, `/api/registry-memberships/${created.data.membership.id}`, { method: "DELETE" })).status, 200);
});

test("a provider sees only the records named on the invite", async () => {
  const id = await horse(ann, { name: "Note Horse", breed: "Thoroughbred" });
  await db.query("update owner_horses set ownership_status='registry_documented', registry='JC', ownership_breed='thoroughbred' where id=$1", [id]);
  const exam = await call(ann, `/api/horses/${id}/records`, { body: { kind: "exam", recordOn: "2026-12-01", notes: "Sound for the exam." } });
  assert.equal(exam.status, 201, JSON.stringify(exam.data));
  const xray = await call(ann, `/api/horses/${id}/records`, { body: { kind: "xray", recordOn: "2026-12-02", notes: "Private x-ray note." } });
  assert.equal(xray.status, 201, JSON.stringify(xray.data));
  const paper = await db.query("insert into owner_horse_papers(horse_id, added_by, kind, label, number) values ($1,$2,'coggins','Coggins','C1') returning id", [id, ann]);
  const hiddenPaper = await db.query("insert into owner_horse_papers(horse_id, added_by, kind, label) values ($1,$2,'registration','Papers') returning id", [id, ann]);
  await db.query(
    "insert into registry_document_filings(horse_id, document_key, status, tracking_number, updated_by) values ($1,'jc_foal_registration_application','submitted','TRACK-99',$2)",
    [id, ann],
  );
  const sent = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "vet", providerId: ben, access: "edit_records", defaultPayer: "owner", paperIds: [paper.rows[0].id], recordIds: [exam.data.record.id] },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const invites = await call(ben, "/api/provider-invites");
  const invite = invites.data.invites.find((row) => row.horseId === id);
  assert.equal((await call(ben, `/api/provider-invites/${invite.id}/accept`, { method: "POST" })).status, 200);

  const seen = await call(ben, `/api/horses/${id}/records`);
  assert.equal(seen.status, 200, JSON.stringify(seen.data));
  assert.deepEqual(seen.data.records.map((row) => row.id), [exam.data.record.id]);
  assert.equal(JSON.stringify(seen.data).includes("Private x-ray"), false);
  assert.equal((await call(ben, `/api/horses/${id}/records/${xray.data.record.id}/files/00000000-0000-4000-8000-000000000001`)).status, 404);
  assert.equal((await call(ben, `/api/community/horses/${id}`)).data.horse.careAccess, "provider");

  const viewSent = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "farrier", providerId: staff, access: "view", defaultPayer: "owner", paperIds: [paper.rows[0].id], recordIds: [exam.data.record.id] },
  });
  assert.equal(viewSent.status, 201, JSON.stringify(viewSent.data));
  const staffInvite = (await call(staff, "/api/provider-invites")).data.invites.find((row) => row.horseId === id);
  assert.equal((await call(staff, `/api/provider-invites/${staffInvite.id}/accept`, { method: "POST" })).status, 200);
  const blocked = await call(staff, `/api/horses/${id}/records`, { body: { kind: "shoeing", recordOn: "2026-12-03", notes: "No", shoeType: "steel" } });
  assert.equal(blocked.status, 403);
  assert.deepEqual((await call(staff, `/api/horses/${id}/records`)).data.records.map((row) => row.kind), ["exam"]);

  const docs = await call(ben, `/api/my-horses/${id}/registry-documents`);
  assert.equal(docs.status, 200, JSON.stringify(docs.data));
  assert.equal(docs.data.groups.length, 0);
  assert.deepEqual(docs.data.papers.map((row) => row.id), [paper.rows[0].id]);
  assert.equal(JSON.stringify(docs.data).includes("TRACK-99"), false);
  assert.equal(JSON.stringify(docs.data).includes(hiddenPaper.rows[0].id), false);
  assert.equal(JSON.stringify(await call(ann, `/api/my-horses/${id}/registry-documents`)).includes("TRACK-99"), true);

  const caring = await call(ben, "/api/provider-invites/horses");
  assert.equal(caring.status, 200);
  assert.equal(caring.data.horses.find((row) => row.horseId === id).access, "edit_records");

  const door = await call(ann, `/api/horses/${id}/care`);
  assert.equal(door.data.role, "lead");
  assert.equal(door.data.canWrite, true);
  assert.equal(door.data.canTransfer, true);

  const strangerId = "c3333333-3333-4333-8333-333333333333";
  await db.query("insert into auth.users(id, email) values ($1, $2)", [strangerId, "cara@example.test"]);
  await db.query("update accounts set email=$2, first_name='Cara', last_name='Cole' where id=$1", [strangerId, "cara@example.test"]);
  tokens.set(strangerId, auth.createSession({ id: strangerId, username: "cara@example.test", displayName: "Cara Cole", role: "member", email: "cara@example.test" }));
  assert.equal((await call(strangerId, `/api/horses/${id}/records`)).status, 404);
  assert.equal((await call(null, `/api/horses/${id}/records`)).status, 401);
  await db.query("insert into owner_horse_members(horse_id, account_id, status, accepted_at) values ($1,$2,'accepted',now())", [id, strangerId]);
  const shared = await call(strangerId, `/api/horses/${id}/records`);
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.equal(shared.data.records.length, 2);
  assert.equal((await call(strangerId, `/api/horses/${id}/records`, { body: { kind: "exam", recordOn: "2026-12-04", notes: "No" } })).status, 403);
  const coDoor = await call(strangerId, `/api/horses/${id}/care`);
  assert.equal(coDoor.data.role, "coowner");
  assert.equal(coDoor.data.canWrite, false);
  assert.equal(coDoor.data.canTransfer, false);
  assert.equal((await call(strangerId, `/api/community/horses/${id}`)).data.horse.careAccess, "coowner");

  await db.query("update care_providers set status='ended', ended_at=now() where horse_id=$1 and account_id=$2", [id, ben]);
  assert.equal((await call(ben, `/api/horses/${id}/records`)).status, 404);
  const again = await call(ann, `/api/my-horses/${id}/send`, {
    body: { providerType: "vet", providerId: ben, access: "view", defaultPayer: "owner", recordIds: [exam.data.record.id] },
  });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  const againInvite = (await call(ben, "/api/provider-invites")).data.invites.find((row) => row.horseId === id);
  assert.equal((await call(ben, `/api/provider-invites/${againInvite.id}/accept`, { method: "POST" })).status, 200);
  await db.query(
    "update care_providers set last_record_at = now() - interval '40 days', accepted_at = now() - interval '40 days', created_at = now() - interval '40 days' where horse_id=$1 and account_id=$2 and status='active'",
    [id, ben],
  );
  assert.equal((await call(ben, `/api/horses/${id}/records`)).status, 404);
  assert.equal((await call(ben, `/api/horses/${id}/care`)).status, 404);
});

test("claims are rate limited", async () => {
  const id = await horse(ann, { name: "Limit Horse" });
  let last;
  for (let i = 0; i < 11; i++) last = await call(ann, `/api/my-horses/${id}/claim`, { body: { evidence: "transfer", breed: "thoroughbred" } });
  assert.equal(last.status, 429);
});
