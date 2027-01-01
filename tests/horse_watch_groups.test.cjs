// Private shared horse watch groups: create, invite, add a horse with a target, comment, simulate an entry alert.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { notifySettled } = require("../dist/lib/notify");
const { raceKindOf } = require("../dist/lib/horseWatchAlerts");
const site = require("../dist/lib/site");

const owner = "91111111-1111-4111-8111-111111111111";
const partner = "92222222-2222-4222-8222-222222222222";
const outsider = "93333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [partner, "George"], [outsider, "Otto"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query(
      "insert into public.accounts(id,email,first_name,last_name,status) values($1,$2,$3,'Test','active') on conflict (id) do update set first_name = excluded.first_name, email = excluded.email, status = 'active'",
      [id, email, name],
    );
    tokens[id] = auth.createSession({ id, username: email, displayName: name + " Test", role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("race kind treats optional claiming separately from a straight tag", () => {
  assert.equal(raceKindOf("Optional Claiming 20000", "", 20000), "optional_claiming");
  assert.equal(raceKindOf("Claiming 20000", "", 20000), "claiming");
  assert.equal(raceKindOf("Allowance", "", null), "allowance");
});

test("members can share a group, add a horse, comment, and get one entry alert", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "Pinhooking" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const groupId = created.data.group.id;
  assert.equal(created.data.group.name, "Pinhooking");
  assert.match(created.data.group.inviteUrl, /\/watch-groups\/join\/[0-9a-f]{48}$/);

  const invited = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { query: "george@example.test" } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const token = invited.data.invite.inviteUrl.split("/").pop();

  const preview = await call(`/api/public/watch-groups/${token}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.valid, true);
  assert.equal(preview.data.groupName, "Pinhooking");

  const hidden = await call(`/api/watch-groups/${groupId}`, { as: outsider });
  assert.equal(hidden.status, 404);

  const joined = await call(`/api/watch-groups/join/${token}`, { as: partner, json: {} });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  const added = await call(`/api/watch-groups/${groupId}/horses`, {
    as: partner,
    json: {
      horseName: "Test Mare",
      horseKey: "gallops|test mare",
      code: "gallops",
      targetClaimUsd: 20000,
      comment: "Would claim at 20k, skip 40k.",
    },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const horseId = added.data.horse.id;
  assert.equal(added.data.horse.targetClaimUsd, 20000);
  assert.equal(added.data.horse.addedBy.includes("George"), true);

  const comments = await call(`/api/watch-groups/${groupId}/horses/${horseId}/comments`, { as: owner });
  assert.equal(comments.status, 200);
  assert.equal(comments.data.comments.length, 1);

  const reply = await call(`/api/watch-groups/${groupId}/horses/${horseId}/comments`, {
    as: owner,
    json: { body: "Agreed, wait for the drop.", parentId: comments.data.comments[0].id },
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));

  const simulated = await call(`/api/watch-groups/${groupId}/horses/${horseId}/simulate-entry`, {
    as: owner,
    json: { track: "Oaklawn", raceNumber: 4, claimingPrice: 20000, raceDate: "2026-12-31", postTime: "2:15 PM", raceKind: "claiming" },
  });
  assert.equal(simulated.status, 200, JSON.stringify(simulated.data));
  assert.equal(simulated.data.nextEntry.atOrBelowTarget, true);
  assert.equal(simulated.data.nextEntry.claimingPrice, 20000);
  await notifySettled();

  const again = await call(`/api/watch-groups/${groupId}/horses/${horseId}/simulate-entry`, {
    as: owner,
    json: { track: "Oaklawn", raceNumber: 4, claimingPrice: 20000, raceDate: "2026-12-31", postTime: "2:15 PM", raceKind: "claiming" },
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.sent, 0);

  const page = await call(`/api/watch-groups/${groupId}?sort=priority`, { as: partner });
  assert.equal(page.status, 200);
  assert.equal(page.data.group.horses[0].atOrBelowTarget, true);
  assert.equal(page.data.group.horses[0].nextEntry.track, "Oaklawn");

  const alerts = await db.query("select user_id, kind, chat_title, body, link from chat_alerts where kind = 'watch_group_entry'");
  const recipients = new Set(alerts.rows.map((row) => row.user_id));
  assert.equal(recipients.has(owner), true);
  assert.equal(recipients.has(partner), true);
  assert.equal(alerts.rows.length, 2);
  assert.match(alerts.rows[0].chat_title, /tag|entered/i);
  assert.match(alerts.rows[0].body, /Oaklawn/);
  assert.match(alerts.rows[0].body, /race 4/);
  assert.match(alerts.rows[0].body, /20,000|20000/);
  assert.match(alerts.rows[0].link, /\/watch-groups\//);
});

test("only the owner can rename, remove members, or delete", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "Claiming mares" } });
  const groupId = created.data.group.id;
  const invite = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { query: "george@example.test" } });
  const token = invite.data.invite.inviteUrl.split("/").pop();
  await call(`/api/watch-groups/join/${token}`, { as: partner, json: {} });

  const rename = await call(`/api/watch-groups/${groupId}`, { as: partner, method: "PATCH", json: { name: "Nope" } });
  assert.equal(rename.status, 403);

  const renamed = await call(`/api/watch-groups/${groupId}`, { as: owner, method: "PATCH", json: { name: "Mares" } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.group.name, "Mares");

  const removed = await call(`/api/watch-groups/${groupId}/members/${partner}`, { as: owner, method: "DELETE" });
  assert.equal(removed.status, 200);
  const gone = await call(`/api/watch-groups/${groupId}`, { as: partner });
  assert.equal(gone.status, 404);

  const deleted = await call(`/api/watch-groups/${groupId}`, { as: owner, method: "DELETE" });
  assert.equal(deleted.status, 200);
});

test("owner can invite a member by id, list the pending invite, revoke it, and open group chat", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "Pinhooking partners" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const groupId = created.data.group.id;

  const invited = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { userId: partner } });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.invite.userId, partner);
  assert.match(invited.data.invite.inviteUrl, /\/watch-groups\/join\/[0-9a-f]{48}$/);

  const page = await call(`/api/watch-groups/${groupId}`, { as: owner });
  assert.equal(page.status, 200);
  assert.equal(page.data.group.pendingInvites.length, 1);
  assert.equal(page.data.group.pendingInvites[0].userId, partner);
  assert.match(page.data.group.pendingInvites[0].inviteUrl, /\/watch-groups\/join\//);

  const revoked = await call(`/api/watch-groups/${groupId}/invites/${page.data.group.pendingInvites[0].id}`, { as: owner, method: "DELETE" });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  const after = await call(`/api/watch-groups/${groupId}`, { as: owner });
  assert.equal(after.data.group.pendingInvites.length, 0);

  const preview = await call(`/api/public/watch-groups/${invited.data.invite.inviteUrl.split("/").pop()}`);
  assert.equal(preview.data.valid, false);

  const chat = await call(`/api/watch-groups/${groupId}/chat`, { as: owner });
  assert.equal(chat.status, 200, JSON.stringify(chat.data));
  assert.match(chat.data.chat.conversationId, /^[0-9a-f-]{36}$/);
  const again = await call(`/api/watch-groups/${groupId}/chat`, { as: owner });
  assert.equal(again.data.chat.conversationId, chat.data.chat.conversationId);

  const outsiderChat = await call(`/api/watch-groups/${groupId}/chat`, { as: outsider });
  assert.equal(outsiderChat.status, 404);

  const phoneInvite = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { phone: "8015550199" } });
  assert.equal(phoneInvite.status, 201, JSON.stringify(phoneInvite.data));
  assert.equal(phoneInvite.data.invite.pendingSignup, true);
  const pending = await call(`/api/watch-groups/${groupId}`, { as: owner });
  assert.equal(pending.data.group.pendingInvites.some((row) => row.phone === "+18015550199"), true);
});

test("only the owner can invite, invite replies hide contact details, and invites are rate limited", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "Invite guards" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const groupId = created.data.group.id;

  const ownerInvite = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { query: "george@example.test" } });
  assert.equal(ownerInvite.status, 201, JSON.stringify(ownerInvite.data));
  const token = ownerInvite.data.invite.inviteUrl.split("/").pop();
  const joined = await call(`/api/watch-groups/join/${token}`, { as: partner, json: {} });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  const memberInvite = await call(`/api/watch-groups/${groupId}/invite`, { as: partner, json: { userId: outsider } });
  assert.equal(memberInvite.status, 403, JSON.stringify(memberInvite.data));
  assert.equal(memberInvite.data.code, "owner_only");

  const byId = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { userId: outsider } });
  assert.equal(byId.status, 201, JSON.stringify(byId.data));
  assert.equal(byId.data.invite.userId, outsider);
  assert.equal(byId.data.invite.email, undefined);
  assert.equal(byId.data.invite.phone, undefined);
  assert.equal(JSON.stringify(byId.data).includes("otto@example.test"), false);
  assert.equal(JSON.stringify(byId.data).includes("@example.test"), false);

  const page = await call(`/api/watch-groups/${groupId}`, { as: owner });
  assert.equal(page.status, 200);
  const pending = page.data.group.pendingInvites.find((row) => row.userId === outsider);
  assert.ok(pending);
  assert.equal(pending.email, undefined);
  assert.equal(pending.phone, undefined);
  assert.equal(JSON.stringify(page.data.group.pendingInvites).includes("@example.test"), false);

  const limitedGroup = await call("/api/watch-groups", { as: owner, json: { name: "Invite limit" } });
  const limitedId = limitedGroup.data.group.id;
  let last;
  for (let i = 0; i < 21; i++) {
    last = await call(`/api/watch-groups/${limitedId}/invite`, { as: owner, json: { email: `limit${i}@example.test` } });
  }
  assert.equal(last.status, 429, JSON.stringify(last.data));
  assert.equal(last.data.code, "auth_rate_limited");
});

test("group chat does not reuse an unrelated private chat and member removal leaves that chat", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "Chat isolation" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const groupId = created.data.group.id;

  const unrelated = await db.query(
    `insert into personal_conversations(title, created_by, member_ids, member_names, kind)
     values ($1, $2, $3::uuid[], $4::jsonb, 'group') returning id`,
    ["Chat isolation", owner, [owner], JSON.stringify({ [owner]: "Olive Test" })],
  );
  const unrelatedId = unrelated.rows[0].id;
  await db.query(
    "insert into personal_messages(conversation_id, sender_id, sender, body, client_id) values ($1,$2,'Olive Test','Private history',$3)",
    [unrelatedId, owner, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
  );

  const chat = await call(`/api/watch-groups/${groupId}/chat`, { as: owner });
  assert.equal(chat.status, 200, JSON.stringify(chat.data));
  assert.notEqual(chat.data.chat.conversationId, unrelatedId);

  const leftover = await db.query("select member_ids from personal_conversations where id=$1", [unrelatedId]);
  assert.deepEqual(leftover.rows[0].member_ids, [owner]);
  const history = await db.query("select body from personal_messages where conversation_id=$1", [unrelatedId]);
  assert.equal(history.rows[0].body, "Private history");

  const invited = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { userId: partner } });
  const token = invited.data.invite.inviteUrl.split("/").pop();
  await call(`/api/watch-groups/join/${token}`, { as: partner, json: {} });
  const opened = await call(`/api/watch-groups/${groupId}/chat`, { as: owner });
  assert.equal(opened.data.chat.conversationId, chat.data.chat.conversationId);
  const withPartner = await db.query("select member_ids from personal_conversations where id=$1", [chat.data.chat.conversationId]);
  assert.equal(withPartner.rows[0].member_ids.includes(partner), true);

  const removed = await call(`/api/watch-groups/${groupId}/members/${partner}`, { as: owner, method: "DELETE" });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const after = await db.query("select member_ids from personal_conversations where id=$1", [chat.data.chat.conversationId]);
  assert.equal(after.rows[0].member_ids.includes(partner), false);
});

test("a regular member cannot simulate an entry in production", async () => {
  const created = await call("/api/watch-groups", { as: owner, json: { name: "No fake entries" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const groupId = created.data.group.id;
  const invite = await call(`/api/watch-groups/${groupId}/invite`, { as: owner, json: { userId: partner } });
  const token = invite.data.invite.inviteUrl.split("/").pop();
  await call(`/api/watch-groups/join/${token}`, { as: partner, json: {} });
  const added = await call(`/api/watch-groups/${groupId}/horses`, {
    as: owner,
    json: { horseName: "Stored Mare", horseKey: "gallops|stored mare", code: "gallops" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const horseId = added.data.horse.id;

  const original = site.isProduction;
  site.isProduction = () => true;
  try {
    const simulated = await call(`/api/watch-groups/${groupId}/horses/${horseId}/simulate-entry`, {
      as: partner,
      json: { track: "Test Park", raceNumber: 4, claimingPrice: 20000, raceDate: "2026-12-31", postTime: "2:15 PM", raceKind: "claiming" },
    });
    assert.equal(simulated.status, 403, JSON.stringify(simulated.data));
    assert.equal(simulated.data.code, "simulate_disabled");
  } finally {
    site.isProduction = original;
  }

  const stored = await db.query("select next_entry, sale_hit from horse_watch_group_horses where id=$1", [horseId]);
  assert.equal(stored.rows[0].next_entry, null);
  const alerts = await db.query("select id from chat_alerts where kind = 'watch_group_entry' and link like $1", [`%/watch-groups/${groupId}%`]);
  assert.equal(alerts.rows.length, 0);
});
