// Barn Office Stayblz invites. Real SQL (PGlite) through the real API. Nothing is emailed or texted
// unless the owner calls the invite route, and that route still returns the link when delivery is off.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { claimClientInvite } = require("../dist/lib/clientInvites");

const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const eve = "e5555555-5555-4555-8555-555555555555";
const hal = "a8888888-8888-4888-8888-888888888888";
const ann = "a1111111-1111-4111-8111-111111111111";
const ivy = "a9999999-9999-4999-8999-999999999999";
const people = {
  [ben]: ["Ben", "Bishop", "member"],
  [cat]: ["Cat", "Carter", "member"],
  [dan]: ["Dan", "Diaz", "member"],
  [eve]: ["Eve", "Evans", "member"],
  [hal]: ["Hal", "Hunt", "member"],
  [ann]: ["Ann", "Archer", "member"],
  [ivy]: ["Ivy", "Ingram", "member"],
};
const tokens = new Map();
let db, database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last, role]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  await db.query("update auth.users set raw_user_meta_data = $2::jsonb where id = $1", [hal, JSON.stringify({ phone: "+1 (801) 555-0199" })]);
  await db.query("update auth.users set raw_user_meta_data = $2::jsonb where id = $1", [ivy, JSON.stringify({ phone: "801-555-0199" })]);
  const avatarVersion = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await db.query(
    "insert into account_avatars(account_id, path, content_type, size_bytes) values($1, $2, 'image/jpeg', 120)",
    [eve, `avatars/${eve}/${avatarVersion}`],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call(ben, "/api/workspaces", { body: { name: "Invite Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query(
    "insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Cat Carter','manager'),($1,$3,'Dan Diaz','member')",
    [stable, cat, dan],
  );
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, team } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(team ? { "X-Stayblz-Stable": team } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const textBody = await response.text();
  let data = null;
  try {
    data = JSON.parse(textBody);
  } catch {
    data = textBody;
  }
  return { status: response.status, data };
}
const sb = (user, path, opts = {}) => call(user, "/api/workspace/billing" + path, { ...opts, team: opts.team ?? stable });

function memberShape(userId, email, name) {
  return {
    userId,
    displayName: name,
    username: email,
    handle: null,
    profilePath: `/community/people/${userId}`,
  };
}

test("a client with the same email is a Stayblz member, and saving them sends nothing", async () => {
  const before = (await db.query("select count(*)::int as n from billing_client_invites")).rows[0].n;
  const created = await sb(ben, "/clients", { body: { name: "Eve Evans", email: "EVE@example.test", phone: "" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.client.stayblzInvite, null);
  assert.equal(created.data.client.stayblzMember.avatarUrl, `/api/avatars/${eve}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
  assert.deepEqual(
    {
      userId: created.data.client.stayblzMember.userId,
      displayName: created.data.client.stayblzMember.displayName,
      username: created.data.client.stayblzMember.username,
      handle: created.data.client.stayblzMember.handle,
      profilePath: created.data.client.stayblzMember.profilePath,
    },
    memberShape(eve, "eve@example.test", "Eve Evans"),
  );
  const after = (await db.query("select count(*)::int as n from billing_client_invites")).rows[0].n;
  assert.equal(after, before, "creating a client does not invite them");
  const list = await sb(cat, "/clients");
  const row = list.data.clients.find((client) => client.id === created.data.client.id);
  assert.equal(row.stayblzMember.userId, eve);
  assert.equal(row.stayblzInvite, null);
  const blocked = await sb(ben, `/clients/${created.data.client.id}/invite`, { body: { channel: "email" } });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "already_member");
  assert.equal(blocked.data.stayblzMember.profilePath, `/community/people/${eve}`);
  assert.equal((await db.query("select count(*)::int as n from billing_client_invites")).rows[0].n, before);
});

test("a US phone matches one account, and two accounts with that phone match nobody", async () => {
  const matched = await sb(ben, "/clients", { body: { name: "Phone Match", email: "", phone: "801.555.0199" } });
  assert.equal(matched.status, 201, JSON.stringify(matched.data));
  assert.equal(matched.data.client.stayblzMember, null, "two accounts share this phone, so it is not a match");
  await db.query("update auth.users set raw_user_meta_data = '{}'::jsonb where id = $1", [ivy]);
  const again = await sb(ben, `/clients/${matched.data.client.id}`);
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.client.stayblzMember.userId, hal);
  assert.equal(again.data.client.stayblzMember.profilePath, `/community/people/${hal}`);
  assert.equal(again.data.client.stayblzMember.username, "hal@example.test");
  assert.equal(again.data.client.stayblzInvite, null);
});

test("email and phone that point at different people stay unmatched", async () => {
  await db.query("update auth.users set raw_user_meta_data = $2::jsonb where id = $1", [eve, JSON.stringify({ phone: "8015550177" })]);
  const created = await sb(ben, "/clients", { body: { name: "Split Contact", email: "hal@example.test", phone: "8015550177" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.client.stayblzMember, null);
  await db.query("update auth.users set raw_user_meta_data = '{}'::jsonb where id = $1", [eve]);
});

test("a client who is not a member can be invited by link, email, or text, and only when asked", async () => {
  const created = await sb(cat, "/clients", { body: { name: "Pat Client", email: "pat.client@example.test", phone: "8015550188" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.client.stayblzMember, null);
  assert.equal(created.data.client.stayblzInvite, null);
  const id = created.data.client.id;
  const linked = await sb(ben, `/clients/${id}/invite`, { body: {} });
  assert.equal(linked.status, 201, JSON.stringify(linked.data));
  assert.equal(linked.data.delivered, false);
  assert.match(linked.data.deliveryNote, /Nothing was sent/);
  assert.match(linked.data.inviteUrl, /^https:\/\/stayblz-app\.com\/invite\/client\/[0-9a-f]{64}$/);
  assert.equal(linked.data.channel, "link");
  const token = linked.data.inviteUrl.split("/").pop();
  const preview = await call(null, `/api/public/client-invites/${token}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data, {
    barnName: "Invite Barn",
    clientFirstName: "Pat",
    clientName: "Pat",
    valid: true,
    alreadyAccepted: false,
    expired: false,
    status: "valid",
  });
  const emailed = await sb(cat, `/clients/${id}/invite`, { body: { channel: "email" } });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.delivered, false);
  assert.match(emailed.data.deliveryNote, /Email isn't set up/);
  assert.equal(emailed.data.inviteUrl, linked.data.inviteUrl);
  assert.equal(emailed.data.channel, "email");
  const texted = await sb(ben, `/clients/${id}/invite`, { body: { channel: "sms" } });
  assert.equal(texted.status, 200, JSON.stringify(texted.data));
  assert.equal(texted.data.delivered, false);
  assert.match(texted.data.deliveryNote, /Texting isn't set up|valid phone|opted out|text/i);
  assert.equal(texted.data.inviteUrl, linked.data.inviteUrl);
  const bad = await sb(ben, `/clients/${id}/invite`, { body: { channel: "mail" } });
  assert.equal(bad.status, 400);
  assert.equal((await sb(dan, `/clients/${id}/invite`, { body: { channel: "link" } })).status, 403);
  const other = await call(ann, "/api/workspaces", { body: { name: "Other Barn" } });
  assert.equal(other.status, 201);
  assert.equal((await sb(ann, `/clients/${id}/invite`, { body: {}, team: other.data.stable.id })).status, 404);
  const page = await sb(ben, `/clients/${id}`);
  assert.equal(page.data.client.stayblzMember, null);
  assert.equal(page.data.client.stayblzInvite.status, "pending");
  assert.equal(page.data.client.stayblzInvite.channel, "sms");
  assert.equal(page.data.client.stayblzInvite.inviteUrl, linked.data.inviteUrl);

  const stranger = await call(null, `/api/public/client-invites/${token}/accept`, { body: {} });
  assert.equal(stranger.status, 401);
  const accepted = await call(hal, `/api/public/client-invites/${token}/accept`, { body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.ok, true);
  assert.equal(accepted.data.alreadyAccepted, false);
  const again = await call(hal, `/api/public/client-invites/${token}/accept`, { body: {} });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.alreadyAccepted, true);
  const stolen = await call(ann, `/api/public/client-invites/${token}/accept`, { body: {} });
  assert.equal(stolen.status, 409);
  const after = await sb(ben, `/clients/${id}`);
  assert.equal(after.data.client.stayblzMember.userId, hal);
  assert.equal(after.data.client.stayblzMember.profilePath, `/community/people/${hal}`);
  assert.equal(after.data.client.stayblzInvite.status, "accepted");
  assert.equal(after.data.client.stayblzInvite.inviteUrl, linked.data.inviteUrl);
  const repeat = await sb(ben, `/clients/${id}/invite`, { body: { channel: "email" } });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.data.code, "already_member");
  const seen = await call(null, `/api/public/client-invites/${token}`);
  assert.equal(seen.data.alreadyAccepted, true);
  assert.equal(seen.data.valid, true);
  assert.equal(seen.data.clientFirstName, "Pat");
  assert.equal(seen.data.clientName, "Pat");
  assert.equal(seen.data.status, "used");
  assert.equal(seen.data.expired, false);
  const missing = await call(null, "/api/public/client-invites/not-a-token");
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.data, { barnName: null, clientFirstName: null, clientName: null, valid: false, alreadyAccepted: false, expired: false, status: "invalid" });
});

test("sign-in completion with the invite token links the client", async () => {
  const created = await sb(ben, "/clients", { body: { name: "Login Client", email: "login.client@example.test", phone: "" } });
  const invited = await sb(ben, `/clients/${created.data.client.id}/invite`, { body: { channel: "link" } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const token = invited.data.inviteUrl.split("/").pop();
  const claimed = await claimClientInvite(ann, token);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const page = await sb(cat, `/clients/${created.data.client.id}`);
  assert.equal(page.data.client.stayblzMember.userId, ann);
  assert.equal(page.data.client.stayblzMember.profilePath, `/community/people/${ann}`);
  assert.equal(page.data.client.stayblzInvite.status, "accepted");
});

test("a suspended linked account is not shown as a member", async () => {
  const created = await sb(ben, "/clients", { body: { name: "Quiet Client", email: "quiet.client@example.test", phone: "" } });
  const invited = await sb(ben, `/clients/${created.data.client.id}/invite`, { body: { channel: "link" } });
  const token = invited.data.inviteUrl.split("/").pop();
  assert.equal((await claimClientInvite(dan, token)).ok, true);
  await db.query("update accounts set status = 'suspended' where id = $1", [dan]);
  const page = await sb(ben, `/clients/${created.data.client.id}`);
  assert.equal(page.data.client.stayblzMember, null);
  await db.query("update accounts set status = 'active' where id = $1", [dan]);
});

test("without the invite migration the client list still answers and an invite does not 500", async () => {
  await db.exec("drop function if exists public.billing_user_contacts_json(text, text)");
  await db.exec("drop table if exists public.billing_client_invites");
  await db.exec("alter table public.billing_clients drop column if exists linked_user_id");
  const list = await sb(ben, "/clients");
  assert.equal(list.status, 200, JSON.stringify(list.data).slice(0, 400));
  const eveRow = list.data.clients.find((client) => client.email === "eve@example.test");
  assert.equal(eveRow.stayblzMember.userId, eve);
  assert.equal(eveRow.stayblzMember.profilePath, `/community/people/${eve}`);
  assert.ok(list.data.clients.every((client) => client.stayblzInvite === null));
  const fresh = await sb(ben, "/clients", { body: { name: "No Match", email: "nobody.here@example.test", phone: "" } });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.data.client.stayblzMember, null);
  assert.equal(fresh.data.client.stayblzInvite, null);
  const invite = await sb(ben, `/clients/${fresh.data.client.id}/invite`, { body: { channel: "email" } });
  assert.equal(invite.status, 503, JSON.stringify(invite.data));
  assert.notEqual(invite.status, 500);
  assert.equal(invite.data.code, "invites_unavailable");
  const preview = await call(null, "/api/public/client-invites/" + "ab".repeat(32));
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.valid, false);
});
