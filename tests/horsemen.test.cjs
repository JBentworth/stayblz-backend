// Horsemen's Hub: groups, join requests, posts, polls, meetings, and regional horse listings.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_HORSEMEN_HUB = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
const rider = "b2222222-2222-4222-8222-222222222222";
const outsider = "c3333333-3333-4333-8333-333333333333";
const tokens = new Map();
let db, database, server, origin, groupId, privateId, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [owner, "Olive", "Owner", "trainer"],
    [rider, "Rita", "Rider", "jockey"],
    [outsider, "Omar", "Outsider", "owner"],
  ];
  for (const [id, first, last, role] of people) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query(
      "update accounts set email=$2, first_name=$3, last_name=$4, racing_role=$5, community_roles=$6, status='active' where id=$1",
      [id, email, first, last, role, [role]],
    );
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  horseId = "d4444444-4444-4444-8444-444444444444";
  await db.query("insert into owner_horses (id, owner_id, name, breed, sex) values ($1, $2, 'Night Watch', 'Thoroughbred', 'gelding')", [horseId, owner]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { method, body } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(user),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

test("the hub flag stays off unless FEATURE_HORSEMEN_HUB is exactly on", async () => {
  const features = require("../dist/lib/features");
  process.env.FEATURE_HORSEMEN_HUB = "on";
  assert.equal(features.horsemenHubOn(), true);
  process.env.FEATURE_HORSEMEN_HUB = "ON";
  assert.equal(features.horsemenHubOn(), false);
  process.env.FEATURE_HORSEMEN_HUB = "on";
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).horsemenHub, true);
});

test("a trainer can open a public group, and another horseman can join past the old 30-person chat cap", async () => {
  const created = await call(owner, "/api/horsemen/groups", {
    body: {
      name: "Mountain West HBPA",
      description: "Condition book notes for the mountain circuit.",
      visibility: "public",
      region: "Mountain West",
      track: "Wyoming Downs",
      discipline: "Thoroughbred",
      interest: "HBPA",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  groupId = created.data.group.id;
  assert.equal(created.data.group.memberCount, 1);
  assert.ok(created.data.group.conversationId);

  const joined = await call(rider, `/api/horsemen/groups/${groupId}/join`, { body: {} });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  assert.equal(joined.data.membership.status, "active");

  const extraIds = [];
  for (let i = 0; i < 30; i += 1) {
    const id = `e${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`;
    extraIds.push(id);
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, `extra${i}@example.test`]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Hand', status='active' where id=$1", [
      id,
      `extra${i}@example.test`,
      `Extra${i}`,
    ]);
    tokens.set(id, auth.createSession({ id, username: `extra${i}@example.test`, displayName: `Extra${i} Hand`, role: "member", email: `extra${i}@example.test` }));
    const add = await call(id, `/api/horsemen/groups/${groupId}/join`, { body: {} });
    assert.equal(add.status, 200, JSON.stringify(add.data));
  }
  const detail = await call(owner, `/api/horsemen/groups/${groupId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.members.length, 32);
  const chat = await db.query("select cardinality(member_ids) as n from personal_conversations where id=$1", [created.data.group.conversationId]);
  assert.equal(Number(chat.rows[0].n), 32);
});

test("members can post, owners can run a poll and a meeting, and listings feed regional supply", async () => {
  const post = await call(rider, `/api/horsemen/groups/${groupId}/posts`, { body: { body: "Who is pointing maidens at the August meet?" } });
  assert.equal(post.status, 201, JSON.stringify(post.data));
  const poll = await call(owner, `/api/horsemen/groups/${groupId}/polls`, {
    body: { question: "Move the meeting to Thursday?", options: ["Thursday", "Friday"] },
  });
  assert.equal(poll.status, 201, JSON.stringify(poll.data));
  const page = await call(rider, `/api/horsemen/groups/${groupId}`);
  const optionId = page.data.polls[0].options[0].id;
  const vote = await call(rider, `/api/horsemen/groups/${groupId}/polls/${page.data.polls[0].id}/vote`, { body: { optionId } });
  assert.equal(vote.status, 200, JSON.stringify(vote.data));
  const event = await call(owner, `/api/horsemen/groups/${groupId}/events`, {
    body: { title: "Condition book meeting", startsAt: "2027-01-12T18:00:00.000Z", location: "Track kitchen" },
  });
  assert.equal(event.status, 201, JSON.stringify(event.data));
  const listing = await call(owner, "/api/horsemen/inventory", {
    method: "PUT",
    body: { horseId, region: "Mountain West", track: "Wyoming Downs", condition: "Maiden", readiness: "race_ready", surface: "dirt", distance: "sprint" },
  });
  assert.equal(listing.status, 200, JSON.stringify(listing.data));
  const hub = await call(owner, "/api/horsemen/hub");
  assert.equal(hub.status, 200, JSON.stringify(hub.data));
  assert.ok(hub.data.mine.some((group) => group.id === groupId));
  assert.ok(hub.data.activity.some((item) => /maidens/.test(item.text)));
  assert.ok(hub.data.supply.some((row) => row.region === "Mountain West" && row.raceReady >= 1));
  const browse = await call(rider, "/api/horsemen/inventory/browse?region=Mountain%20West&condition=Maiden&readiness=race_ready");
  assert.equal(browse.status, 200, JSON.stringify(browse.data));
  assert.ok(browse.data.horses.some((horse) => horse.name === "Night Watch" && horse.region === "Mountain West"));
  const otherRegion = await call(rider, "/api/horsemen/inventory/browse?region=Kentucky");
  assert.equal(otherRegion.data.horses.length, 0);
  const colts = await call(rider, "/api/horsemen/inventory/browse?sexBand=Colt%2FGelding");
  assert.equal(colts.status, 200, JSON.stringify(colts.data));
  assert.ok(colts.data.horses.some((horse) => horse.name === "Night Watch" && horse.sexBand === "Colt/Gelding"));
  const fillies = await call(rider, "/api/horsemen/inventory/browse?sexBand=Filly%2FMare");
  assert.equal(fillies.status, 200, JSON.stringify(fillies.data));
  assert.equal(fillies.data.horses.length, 0);
});

test("a private group waits for the owner, and an ordinary chat still stops at 30", async () => {
  const created = await call(owner, "/api/horsemen/groups", {
    body: { name: "Closed owners", visibility: "private", region: "Kentucky", discipline: "Thoroughbred", interest: "Owners" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  privateId = created.data.group.id;
  const asked = await call(outsider, `/api/horsemen/groups/${privateId}/join`, { body: {} });
  assert.equal(asked.data.membership.status, "pending");
  const hidden = await call(outsider, `/api/horsemen/groups/${privateId}`);
  assert.equal(hidden.data.members.length, 0);
  const accept = await call(owner, `/api/horsemen/groups/${privateId}/requests/${outsider}`, { body: { accept: true } });
  assert.equal(accept.status, 200, JSON.stringify(accept.data));
  const open = await call(outsider, `/api/horsemen/groups/${privateId}`);
  assert.equal(open.data.members.length, 2);

  const chat = await db.query(
    "insert into personal_conversations(title, created_by, member_ids, member_names, kind) values ('Barn chat', $1, $2, $3, 'group') returning id",
    [owner, [owner], { [owner]: "Olive Owner" }],
  );
  const chatId = chat.rows[0].id;
  const crowd = [owner];
  for (let i = 0; i < 29; i += 1) {
    const id = `f${String(i).padStart(7, "0")}-2222-4222-8222-222222222222`;
    crowd.push(id);
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, `chat${i}@example.test`]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Chat', status='active' where id=$1", [id, `chat${i}@example.test`, `Chat${i}`]);
  }
  await db.query("update personal_conversations set member_ids=$2 where id=$1", [chatId, crowd]);
  const extra = "f9999999-2222-4222-8222-222222222222";
  await db.query("insert into auth.users(id,email) values($1,$2)", [extra, "chatx@example.test"]);
  await db.query("update accounts set email=$2, first_name='Chat', last_name='Last', status='active' where id=$1", [extra, "chatx@example.test"]);
  const added = await supabase.rpc("chat_add_members", {
    p_kind: "personal",
    p_user: owner,
    p_stable: null,
    p_conversation: chatId,
    p_display: "Olive Owner",
    p_ids: [extra],
  });
  assert.match(String(added.error?.message ?? added.error ?? ""), /conversation_full/);
});

test("an association can announce, record dues, and start a paddock call", async () => {
  process.env.FEATURE_HORSEMEN_VIDEO = "on";
  const created = await call(owner, "/api/horsemen/groups", {
    body: {
      name: "WABRA",
      kind: "association",
      description: "Washington breeders.",
      about: "Official association for Washington breeders.",
      visibility: "public",
      region: "Mountain West",
      contactEmail: "office@example.test",
      website: "https://example.test",
      duesAmountCents: 7500,
      duesInterval: "annual",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.group.kind, "association");
  const id = created.data.group.id;
  const joined = await call(rider, `/api/horsemen/groups/${id}/join`, { body: {} });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  const blocked = await call(rider, `/api/horsemen/groups/${id}/announcements`, { body: { body: "Members cannot announce." } });
  assert.equal(blocked.status, 403);
  const posted = await call(owner, `/api/horsemen/groups/${id}/announcements`, { body: { body: "Annual meeting is in March." } });
  assert.equal(posted.status, 201, JSON.stringify(posted.data));
  const page = await call(rider, `/api/horsemen/groups/${id}`);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.announcements[0].body, "Annual meeting is in March.");
  assert.equal(page.data.group.contactEmail, "office@example.test");
  const marked = await call(owner, `/api/horsemen/groups/${id}/dues/${rider}`, { body: { paid: true, note: "Check 104" } });
  assert.equal(marked.status, 200, JSON.stringify(marked.data));
  const dues = await call(owner, `/api/horsemen/groups/${id}`);
  const riderDues = dues.data.dues.members.find((row) => row.id === rider);
  assert.equal(riderDues.paid, true);
  assert.equal(riderDues.status, "paid");
  assert.ok(riderDues.paidAt);
  assert.equal(dues.data.dues.paidCount, 1);
  assert.equal(dues.data.dues.onlinePay, false);
  const undone = await call(owner, `/api/horsemen/groups/${id}/dues/${rider}`, { body: { paid: false } });
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  const afterUndo = await call(owner, `/api/horsemen/groups/${id}`);
  assert.equal(afterUndo.data.dues.members.find((row) => row.id === rider).paid, false);
  const callStart = await call(owner, `/api/horsemen/groups/${id}/call`, { body: {} });
  assert.equal(callStart.status, 201, JSON.stringify(callStart.data));
  assert.match(callStart.data.code, /^[a-z]{4}-[a-z]{4}$/);
  process.env.FEATURE_HORSEMEN_VIDEO = "off";
  const hidden = await call(owner, `/api/horsemen/groups/${id}/call`, { body: {} });
  assert.equal(hidden.status, 404);
  process.env.FEATURE_HORSEMEN_VIDEO = "on";
});

test("the hub stays hidden when the flag is off", async () => {
  process.env.FEATURE_HORSEMEN_HUB = "off";
  const hidden = await call(owner, "/api/horsemen/hub");
  assert.equal(hidden.status, 404);
  process.env.FEATURE_HORSEMEN_HUB = "on";
});
