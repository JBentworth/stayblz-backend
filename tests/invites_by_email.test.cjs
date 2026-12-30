// Email invites for barn teams and horse co-owners. Real SQL (PGlite). Resend is stubbed; nothing leaves the test.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");
const sms = require("../dist/lib/sms");
const { invitesByEmailOn } = require("../dist/lib/features");
const { sendInviteText } = require("../dist/lib/invitesByEmail");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const tokens = new Map();
let database, db, server, origin, horse, stable;
const sent = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, first, last] of [
    [ann, "Ann", "Archer"],
    [ben, "Ben", "Bishop"],
    [cat, "Cat", "Carter"],
  ]) {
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
  mail.useTransactionalEmailFetch(null);
  sms.useSmsFetch(null);
  delete process.env.FEATURE_INVITES_BY_EMAIL;
  delete process.env.FEATURE_SMS;
  delete process.env.FEATURE_SMS_SELF_SERVE_NUMBERS;
  delete process.env.SMS_POOL_NUMBERS;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_MESSAGING_PROFILE_ID;
  delete process.env.TELNYX_PUBLIC_KEY;
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, stableId } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(stableId ? { "X-Stayblz-Stable": stableId } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {}
  return { status: response.status, data };
}

function enableMail() {
  process.env.FEATURE_INVITES_BY_EMAIL = "on";
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  sent.length = 0;
  mail.useTransactionalEmailFetch(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
}

function tokenFromMail(kind) {
  const last = sent[sent.length - 1];
  assert.ok(last, "an invite email was sent");
  const blob = `${last.body.text}\n${last.body.html}`;
  const match = blob.match(kind === "horse" ? /horseInvite=([a-f0-9]{64})/ : /stableInvite=([a-f0-9]{64})/);
  assert.ok(match, blob);
  return match[1];
}

async function addPerson(id, email, first) {
  await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, "Invitee"]);
  tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} Invitee`, role: "member", email }));
}

test("flag is off unless FEATURE_INVITES_BY_EMAIL is exactly on", () => {
  delete process.env.FEATURE_INVITES_BY_EMAIL;
  assert.equal(invitesByEmailOn(), false);
  process.env.FEATURE_INVITES_BY_EMAIL = "ON";
  assert.equal(invitesByEmailOn(), false);
  process.env.FEATURE_INVITES_BY_EMAIL = "on";
  assert.equal(invitesByEmailOn(), true);
});

test("text hook stays unavailable until the invite and pool flags are on", async () => {
  assert.equal(await sendInviteText({ phone: "+15055550100", body: "invite" }), "texting_unavailable");
});

test("flag off keeps barn invites and co-owner email routes as they are today", async () => {
  delete process.env.FEATURE_INVITES_BY_EMAIL;
  sent.length = 0;
  const createdStable = await call(ann, "/api/workspaces", { body: { name: "Flag Off Barn" } });
  assert.equal(createdStable.status, 201, JSON.stringify(createdStable.data));
  const barn = createdStable.data.stable.id;
  const invited = await call(ann, "/api/workspaces/invitations", {
    stableId: barn,
    body: { email: "nobody@example.test", role: "member" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.token.length, 64);
  assert.equal(invited.data.delivery, undefined);
  assert.equal(sent.length, 0);
  assert.equal((await call(ann, `/api/workspaces/invitations/${invited.data.invitation.id}/resend`, { stableId: barn, body: {} })).status, 404);

  const createdHorse = await call(ann, "/api/community/horses", {
    body: { name: "Flag Horse", breed: "Thoroughbred", status: "racing", visibility: "private" },
  });
  assert.equal(createdHorse.status, 201);
  assert.equal(
    (await call(ann, `/api/community/horses/${createdHorse.data.horse.id}/owners/email`, { body: { email: "nobody@example.test" } })).status,
    404,
  );
});

test("barn invite emails the invitee and can be resent", async () => {
  enableMail();
  const createdStable = await call(ann, "/api/workspaces", { body: { name: "Mail Barn" } });
  assert.equal(createdStable.status, 201, JSON.stringify(createdStable.data));
  stable = createdStable.data.stable.id;

  const invited = await call(ann, "/api/workspaces/invitations", {
    stableId: stable,
    body: { email: "new.teammate@example.test", role: "member", phone: "5055550100" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.delivery.email, "sent");
  assert.equal(invited.data.delivery.text, "texting_unavailable");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.subject, /Ann Archer invited you to join Mail Barn on Stayblz/);
  assert.match(sent[0].body.html, /Join this barn/);
  const firstToken = tokenFromMail("barn");
  assert.equal(firstToken, invited.data.token);

  const resent = await call(ann, `/api/workspaces/invitations/${invited.data.invitation.id}/resend`, { stableId: stable, body: {} });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(sent.length, 2);
  assert.notEqual(resent.data.token, firstToken);
  assert.equal(
    (await call(ben, "/api/workspaces/accept-invitation", { body: { token: firstToken } })).status,
    400,
    "the old token stops working after resend",
  );
});

test("co-owner invite for a non-member, signup with the same email, accept, share kept", async () => {
  enableMail();
  const created = await call(ann, "/api/community/horses", {
    body: { name: "Shared Star", breed: "Thoroughbred", status: "racing", visibility: "private" },
  });
  assert.equal(created.status, 201);
  horse = created.data.horse.id;

  const unknown = await call(ann, `/api/community/horses/${horse}/owners/email`, {
    body: { email: "jason.hall@example.test", shareBps: 2500, phone: "5055550199" },
  });
  const member = await call(ann, `/api/community/horses/${horse}/owners/email`, {
    body: { email: "ben@example.test", shareBps: 1000 },
  });
  assert.equal(unknown.status, 201, JSON.stringify(unknown.data));
  assert.equal(member.status, 201, JSON.stringify(member.data));
  assert.deepEqual(Object.keys(unknown.data).sort(), Object.keys(member.data).sort());
  assert.equal(unknown.data.invited, true);
  assert.equal(member.data.invited, true);
  assert.equal(unknown.data.accountExists, undefined);
  assert.equal(member.data.accountExists, undefined);
  const token = (() => {
    const horseMail = [...sent].reverse().find((row) => /horseInvite=/.test(`${row.body.text}\n${row.body.html}`));
    assert.ok(horseMail, "the non-member invite email includes the join link");
    return horseMail.body.text.match(/horseInvite=([a-f0-9]{64})/)[1];
  })();

  const owners = (await call(ann, `/api/community/horses/${horse}/owners`)).data.owners;
  assert.ok(owners.some((o) => o.name === "Invited · jason.hall@example.test" && o.kind === "email" && o.shareBps === 2500));
  assert.ok(owners.some((o) => o.id === ben && o.status === "pending" && o.shareBps === 1000));

  const preview = await call(null, `/api/public/horse-owner-invites/${token}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.valid, true);
  assert.equal(preview.data.horse.name, "Shared Star");
  assert.equal(preview.data.cta, "Join this horse");
  assert.equal(preview.data.invitedBy, "Ann Archer");
  assert.equal(preview.data.email, undefined);

  const dana = "d4444444-4444-4444-8444-444444444444";
  await addPerson(dana, "jason.hall@example.test", "Jason");
  const pending = await call(dana, "/api/community/horse-invites");
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.invites.length, 1);
  assert.equal(pending.data.invites[0].horse.name, "Shared Star");
  assert.equal(pending.data.invites[0].shareBps, 2500);

  const accepted = await call(dana, `/api/community/horse-invites/${horse}/accept`, { body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.horse.role, "coowner");
  const after = (await call(ann, `/api/community/horses/${horse}/owners`)).data.owners;
  const jason = after.find((o) => o.id === dana);
  assert.equal(jason.status, "accepted");
  assert.equal(jason.shareBps, 2500);
  assert.equal(after.some((o) => o.email === "jason.hall@example.test"), false);
});

test("token misuse, expiry, wrong email, and permissions are rejected", async () => {
  enableMail();
  const created = await call(ann, "/api/community/horses", {
    body: { name: "Token Horse", breed: "Thoroughbred", status: "racing", visibility: "private" },
  });
  const horseId = created.data.horse.id;
  assert.equal((await call(ben, `/api/community/horses/${horseId}/owners/email`, { body: { email: "x@example.test" } })).status, 404);
  assert.equal((await call(cat, `/api/community/horses/${horseId}/owners/email`, { body: { email: "x@example.test" } })).status, 404);
  assert.equal((await call(ann, `/api/community/horses/${horseId}/owners/email`, { body: { email: "not-an-email" } })).status, 400);

  const invited = await call(ann, `/api/community/horses/${horseId}/owners/email`, { body: { email: "riley@example.test", shareBps: 1500 } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const token = tokenFromMail("horse");

  const riley = "e5555555-5555-4555-8555-555555555555";
  await addPerson(riley, "riley@example.test", "Riley");
  assert.equal((await call(cat, "/api/community/horse-owner-invites/accept", { body: { token } })).status, 400);
  assert.equal((await call(riley, "/api/community/horse-owner-invites/accept", { body: { token: "ab".repeat(32) } })).status, 400);

  await db.query("update horse_owner_invitations set expires_at = now() - interval '1 hour' where horse_id=$1 and email=$2", [
    horseId,
    "riley@example.test",
  ]);
  assert.equal((await call(riley, "/api/community/horse-owner-invites/accept", { body: { token } })).status, 400);

  await db.query("update horse_owner_invitations set expires_at = now() + interval '2 days', status='pending' where horse_id=$1 and email=$2", [
    horseId,
    "riley@example.test",
  ]);
  const owners = (await call(ann, `/api/community/horses/${horseId}/owners`)).data.owners;
  const invite = owners.find((o) => o.email === "riley@example.test");
  assert.ok(invite);
  const resent = await call(ann, `/api/community/horses/${horseId}/owner-invites/${invite.inviteId}/resend`, { body: {} });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  const fresh = tokenFromMail("horse");
  assert.notEqual(fresh, token);
  assert.equal((await call(riley, "/api/community/horse-owner-invites/accept", { body: { token } })).status, 400);

  const accepted = await call(riley, "/api/community/horse-owner-invites/accept", { body: { token: fresh } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.horse.role, "coowner");
  assert.equal(accepted.data.shareBps, 1500);
  assert.equal((await call(riley, "/api/community/horse-owner-invites/accept", { body: { token: fresh } })).status, 400);

  const again = await call(ann, `/api/community/horses/${horseId}/owners/email`, { body: { email: "casey@example.test" } });
  assert.equal(again.status, 201);
  const caseyInvite = (await call(ann, `/api/community/horses/${horseId}/owners`)).data.owners.find((o) => o.email === "casey@example.test");
  const cancelled = await call(ann, `/api/community/horses/${horseId}/owner-invites/${caseyInvite.inviteId}/cancel`, { body: {} });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.owners.some((o) => o.email === "casey@example.test"), false);
});

test("barn invite texts from the pool and can be accepted by verified phone", async () => {
  enableMail();
  process.env.FEATURE_SMS = "on";
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_PUBLIC_KEY = "dGVzdA==";
  process.env.SMS_POOL_NUMBERS = "+15055551001";
  const texts = [];
  sms.useSmsFetch(async (url, init) => {
    texts.push(JSON.parse(String(init.body)));
    return { ok: true, json: async () => ({ data: { id: "msg_invite" } }) };
  });

  const createdStable = await call(ann, "/api/workspaces", { body: { name: "Text Barn" } });
  const barn = createdStable.data.stable.id;
  const invited = await call(ann, "/api/workspaces/invitations", {
    stableId: barn,
    body: { phone: "5055550144", role: "member" },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.delivery.text, "sent");
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /^Text Barn:/);
  assert.match(texts[0].text, /Reply STOP to opt out/);
  assert.match(texts[0].text, /stableInvite=/);
  assert.equal(texts[0].from, "+15055551001");

  const preview = await call(null, `/api/public/horse-owner-invites/barn/${invited.data.token}`);
  assert.equal(preview.data.valid, true);
  assert.equal(preview.data.barn.name, "Text Barn");
  assert.equal(preview.data.cta, "Join this barn");

  const pat = "f6666666-6666-4666-8666-666666666666";
  await addPerson(pat, "pat.phone@example.test", "Pat");
  await db.query("update accounts set phone_e164=$2, phone_verified_at=now() where id=$1", [pat, "+15055550144"]);
  const mine = await call(pat, "/api/workspaces/my-invitations");
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  assert.equal(mine.data.invitations.length, 1);
  const accepted = await call(pat, `/api/workspaces/my-invitations/${mine.data.invitations[0].id}/accept`, { body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.stableId, barn);

  const memberInvite = await call(pat, "/api/workspaces/invitations", {
    stableId: barn,
    body: { email: "nope@example.test", role: "manager" },
  });
  assert.equal(memberInvite.status, 403);
});

test("co-owner invite by phone texts the link and claims on verified phone", async () => {
  enableMail();
  process.env.FEATURE_SMS = "on";
  process.env.FEATURE_SMS_SELF_SERVE_NUMBERS = "on";
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.TELNYX_PUBLIC_KEY = "dGVzdA==";
  process.env.SMS_POOL_NUMBERS = "+15055551001";
  const texts = [];
  sms.useSmsFetch(async (_url, init) => {
    texts.push(JSON.parse(String(init.body)));
    return { ok: true, json: async () => ({ data: { id: "msg_horse" } }) };
  });
  const created = await call(ann, "/api/community/horses", {
    body: { name: "Phone Star", breed: "Thoroughbred", status: "racing", visibility: "private" },
  });
  const horseId = created.data.horse.id;
  const invited = await call(ann, `/api/community/horses/${horseId}/owners/email`, { body: { phone: "5055550177", shareBps: 2000 } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.delivery.text, "sent");
  assert.equal(invited.data.delivery.email, "skipped");
  assert.match(texts[0].text, /^Stayblz:/);
  assert.match(texts[0].text, /Reply STOP to opt out/);

  const lee = "a7777777-7777-4777-8777-777777777777";
  await addPerson(lee, "lee.phone@example.test", "Lee");
  await db.query("update accounts set phone_e164=$2, phone_verified_at=now() where id=$1", [lee, "+15055550177"]);
  const pending = await call(lee, "/api/community/horse-invites");
  assert.equal(pending.data.invites.length, 1);
  assert.equal(pending.data.invites[0].shareBps, 2000);
  const accepted = await call(lee, `/api/community/horse-invites/${horseId}/accept`, { body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.horse.role, "coowner");
});
