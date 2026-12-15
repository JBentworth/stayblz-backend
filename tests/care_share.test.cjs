// Care simple share. FEATURE_CARE_SIMPLE_SHARE is off unless it is exactly "on".
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_CARE_SIMPLE_SHARE;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { stayDays } = require("../dist/lib/careShare");

const ann = "a1111111-1111-4111-8111-111111111111";
const dee = "d4444444-4444-4444-8444-444444444444";
const cal = "c3333333-3333-4333-8333-333333333333";
let db, database, server, origin, tokens;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query(
    "insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)",
    [ann, "ann@example.test", dee, "dee@example.test", cal, "cal@example.test"],
  );
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer', status='active' where id=$1", [ann]);
  await db.query("update accounts set email='dee@example.test', first_name='Dee', last_name='Dale', status='active' where id=$1", [dee]);
  await db.query("update accounts set email='cal@example.test', first_name='Cal', last_name='Cole', status='active' where id=$1", [cal]);
  tokens = {
    ann: auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" }),
    dee: auth.createSession({ id: dee, username: "dee@example.test", displayName: "Dee Dale", role: "member", email: "dee@example.test" }),
    cal: auth.createSession({ id: cal, username: "cal@example.test", displayName: "Cal Cole", role: "member", email: "cal@example.test" }),
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of Object.values(tokens)) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

function call(who, path, { method = "GET", body } = {}) {
  return fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + tokens[who], "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async (response) => ({ status: response.status, data: await response.json().catch(() => null) }));
}

test("the stay counts the arrival day and not the departure day", () => {
  assert.equal(stayDays("2026-12-01", "2026-12-04", "2026-12-15"), 3);
  assert.equal(stayDays("2026-12-01", "2026-12-01", "2026-12-15"), 0);
  assert.equal(stayDays("2026-12-14", null, "2026-12-15"), 2);
  assert.equal(stayDays(null, null, "2026-12-15"), 0);
});

test("share stays hidden unless the flag is exactly on, then an owner can invite without a claim", async () => {
  const created = await call("ann", "/api/community/horses", {
    method: "POST",
    body: { name: "April Foal", breed: "Thoroughbred", status: "retired", visibility: "private" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const horseId = created.data.horse.id;
  const hidden = await call("ann", `/api/horses/${horseId}/shares`, {
    method: "POST",
    body: { role: "vet", name: "Cal Cole", email: "cal@example.test" },
  });
  assert.equal(hidden.status, 404);
  process.env.FEATURE_CARE_SIMPLE_SHARE = "ON";
  assert.equal((await call("ann", `/api/horses/${horseId}/shares`, { method: "POST", body: { role: "vet", email: "cal@example.test" } })).status, 404);
  process.env.FEATURE_CARE_SIMPLE_SHARE = "on";

  const stranger = await call("dee", `/api/horses/${horseId}/shares`, { method: "POST", body: { role: "farrier", name: "Dee Dale" } });
  assert.equal(stranger.status, 403);

  const sent = await call("ann", `/api/horses/${horseId}/shares`, {
    method: "POST",
    body: { role: "vet", name: "Cal Cole", email: "cal@example.test", arrivedAt: "2026-12-01", dayRateCents: 2500 },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.share.status, "invited");
  assert.equal(sent.data.share.permission, "add_records");
  assert.equal(sent.data.link, null);
  const shareId = sent.data.share.id;
  const fresh = await call("ann", `/api/horses/${horseId}/shares`, {
    method: "POST",
    body: { role: "trainer", name: "New Trainer", email: "new.trainer@example.test" },
  });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
  assert.match(fresh.data.link, /\/care\/share\/[0-9a-f]{64}$/);
  assert.match(fresh.data.suggestedText, /April Foal/);
  assert.equal(fresh.data.share.permission, "add_records");
  const token = fresh.data.link.split("/").pop();
  await db.query("update care_shares set token_expires = now() - interval '1 day' where id = $1", [fresh.data.share.id]);
  const expired = await call("dee", "/api/care-shares/accept", { method: "POST", body: { token } });
  assert.equal(expired.status, 410, JSON.stringify(expired.data));
  await db.query("update care_shares set token_expires = now() + interval '14 days' where id = $1", [fresh.data.share.id]);
  const once = await call("dee", "/api/care-shares/accept", { method: "POST", body: { token } });
  assert.equal(once.status, 200, JSON.stringify(once.data));
  assert.equal(once.data.share.permission, "add_records");
  const twice = await call("dee", "/api/care-shares/accept", { method: "POST", body: { token } });
  assert.equal(twice.status, 404);

  assert.equal((await call("cal", `/api/community/horses/${horseId}`)).status, 404);
  const accepted = await call("cal", `/api/horses/${horseId}/shares/${shareId}/accept`, { method: "POST", body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.share.status, "active");

  const assigned = await call("cal", "/api/care-shares/assigned");
  assert.equal(assigned.status, 200);
  assert.equal(assigned.data.horses.length, 1);
  assert.equal(assigned.data.horses[0].horseName, "April Foal");
  assert.equal(assigned.data.horses[0].ownerName, "Ann Archer");
  assert.match(assigned.data.rule, /arrival day/);

  const seen = await call("cal", `/api/community/horses/${horseId}`);
  assert.equal(seen.status, 200, JSON.stringify(seen.data));
  const note = await call("cal", `/api/horses/${horseId}/records`, {
    method: "POST",
    body: { kind: "exam", recordOn: "2026-12-02", notes: "Sound." },
  });
  assert.equal(note.status, 201, JSON.stringify(note.data));

  await db.query(
    "insert into owner_horse_members(horse_id, account_id, status, invited_by) values ($1, $2, 'accepted', $3)",
    [horseId, dee, ann],
  );
  const coInvite = await call("dee", `/api/horses/${horseId}/shares`, {
    method: "POST",
    body: { role: "farrier", name: "Pat Pike", phone: "8015550100", permission: "view" },
  });
  assert.equal(coInvite.status, 201, JSON.stringify(coInvite.data));
  const coWrite = await call("dee", `/api/horses/${horseId}/records`, {
    method: "POST",
    body: { kind: "exam", recordOn: "2026-12-03", notes: "Co-owner note." },
  });
  assert.equal(coWrite.status, 403);
  const door = await call("dee", `/api/horses/${horseId}/care`);
  assert.equal(door.data.canInvite, true);
  assert.equal(door.data.canWrite, false);
  assert.equal(door.data.canTransfer, false);
  const leadDoor = await call("ann", `/api/horses/${horseId}/care`);
  assert.equal(leadDoor.data.canInvite, true);
  assert.equal(leadDoor.data.canSend, true);
  const vetDoor = await call("cal", `/api/horses/${horseId}/care`);
  assert.equal(vetDoor.data.role, "provider");
  assert.equal(vetDoor.data.canInvite, false);
  assert.equal(vetDoor.data.canTransfer, false);
  assert.equal(vetDoor.data.canClaim, false);

  const left = await call("ann", `/api/horses/${horseId}/shares/${shareId}`, {
    method: "PATCH",
    body: { leftAt: "2026-12-04", endAccess: "view" },
  });
  assert.equal(left.status, 200, JSON.stringify(left.data));
  assert.equal(left.data.share.bill.days, 3);
  assert.equal(left.data.share.bill.subtotalCents, 7500);
  assert.equal(left.data.share.permission, "view");
  const audit = left.data.share.events.find((event) => event.field === "left_at");
  assert.equal(audit.changedBy, "Ann Archer");
  assert.equal(audit.to, "2026-12-04");
  assert.equal(audit.canConfirm, false);

  const vetView = await call("cal", `/api/horses/${horseId}/shares`);
  const vetShare = vetView.data.shares.find((row) => row.id === shareId);
  assert.equal(vetShare.events.find((event) => event.field === "left_at").canConfirm, true);
  const confirmed = await call("cal", `/api/horses/${horseId}/shares/${shareId}/confirm`, { method: "POST", body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.confirmed > 0, true);
  assert.equal(confirmed.data.share.events.find((event) => event.field === "left_at").confirmedBy, "Cal Cole");

  const extra = await call("cal", `/api/horses/${horseId}/shares/${shareId}/charges`, {
    method: "POST",
    body: { description: "Poultice", date: "2026-12-02", amountCents: 500 },
  });
  assert.equal(extra.status, 201, JSON.stringify(extra.data));
  assert.equal(extra.data.share.bill.extrasCents, 500);
  assert.equal(extra.data.share.bill.totalCents, 8000);
  const ownerBill = await call("ann", `/api/horses/${horseId}/shares`);
  assert.equal(ownerBill.data.shares.find((row) => row.id === shareId).bill.totalCents, 8000);

  const ended = await call("ann", `/api/horses/${horseId}/shares/${shareId}`, { method: "DELETE" });
  assert.equal(ended.status, 200);
  assert.equal((await call("cal", `/api/community/horses/${horseId}`)).status, 404);
  assert.equal((await call("cal", `/api/horses/${horseId}/records`)).status, 404);
  assert.equal((await call("cal", "/api/care-shares/assigned")).data.horses.length, 0);

  const viewOnly = await call("ann", `/api/horses/${horseId}/shares`, {
    method: "POST",
    body: { role: "farrier", email: "cal@example.test", permission: "view" },
  });
  assert.equal(viewOnly.status, 201, JSON.stringify(viewOnly.data));
  assert.equal(viewOnly.data.share.permission, "view");
  const viewAccept = await call("cal", `/api/horses/${horseId}/shares/${viewOnly.data.share.id}/accept`, { method: "POST", body: {} });
  assert.equal(viewAccept.status, 200, JSON.stringify(viewAccept.data));
  const denied = await call("cal", `/api/horses/${horseId}/records`, {
    method: "POST",
    body: { kind: "exam", recordOn: "2026-12-05", notes: "No." },
  });
  assert.equal(denied.status, 403);
  assert.equal((await call("cal", `/api/horses/${horseId}/records`)).status, 200);
  assert.equal((await call("ann", `/api/horses/${horseId}/shares/${viewOnly.data.share.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call("cal", `/api/community/horses/${horseId}`)).status, 404);
  assert.equal((await call("cal", `/api/horses/${horseId}/records`)).status, 404);
});
