// SB-054: unread, assistant proactive, and Claim Game picks stay cached, invalidate on writes,
// and keep the same answers as an uncached read.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.USER_CACHE = "on";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { clearUserCache } = require("../dist/lib/userCache");
const assistant = require("../dist/lib/globalAssistant");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, annToken, benToken, adminToken, today, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  await db.query("insert into auth.users(id,email) values($1,$2),($3,$4),($5,$6)", [
    ann, "ann-slow@example.test",
    ben, "ben-slow@example.test",
    jay, "jay-slow@example.test",
  ]);
  await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann-slow@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ben', last_name='Bishop' where id=$1", [ben, "ben-slow@example.test"]);
  await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin', platform_role='admin' where id=$1", [jay, "jay-slow@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Slow Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  annToken = auth.createSession({ id: ann, username: "ann-slow@example.test", displayName: "Ann Archer", role: "member", email: "ann-slow@example.test" });
  benToken = auth.createSession({ id: ben, username: "ben-slow@example.test", displayName: "Ben Bishop", role: "member", email: "ben-slow@example.test" });
  adminToken = auth.createSession({ id: jay, username: "jay-slow@example.test", displayName: "Jay Admin", role: "admin", email: "jay-slow@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  assistant.resetAssistantSchemaCache();
  picks.forgetClaimPicks(jay);
  game.clearClaimBoardCache();
  clearUserCache();
  auth.destroySession(annToken);
  auth.destroySession(benToken);
  auth.destroySession(adminToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  delete process.env.USER_CACHE;
  delete process.env.CLAIM_BOARD_CACHE;
});

async function call(token, path, { method = "GET", body, stable } = {}) {
  const started = Date.now();
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    data: await response.json(),
    ms: Date.now() - started,
    timing: response.headers.get("server-timing"),
  };
}

test("unread counts reuse the per-person cache and drop it after a send", async () => {
  clearUserCache();
  const made = await call(annToken, "/api/messages/direct", { method: "POST", body: { email: "ben-slow@example.test" } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const chat = made.data.conversation.id;
  assert.equal((await call(benToken, `/api/messages/${chat}/accept`, { method: "POST", body: {} })).status, 200);

  const reads = { unread: 0, delivered: 0 };
  const originalRpc = supabase.rpc.bind(supabase);
  supabase.rpc = (name, args) => {
    if (name === "chat_unread") reads.unread += 1;
    if (name === "chat_mark_delivered") reads.delivered += 1;
    return originalRpc(name, args);
  };
  try {
    const first = await call(benToken, "/api/messages/unread");
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.match(String(first.timing || ""), /messages-unread;dur=\d+/);
    const afterFirst = reads.unread;
    assert.equal(afterFirst >= 1, true);
    const second = await call(benToken, "/api/messages/unread");
    assert.equal(second.status, 200);
    assert.deepEqual(second.data, first.data);
    assert.equal(reads.unread, afterFirst, "warm unread re-read chat_unread");
    assert.equal(second.ms < 200, true, "warm unread took " + second.ms + "ms");

    const sent = await call(annToken, `/api/messages/${chat}/messages`, {
      method: "POST",
      body: { body: "Cache drop", clientId: crypto.randomUUID() },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    const afterSend = await call(benToken, "/api/messages/unread");
    assert.equal(afterSend.status, 200);
    assert.equal(afterSend.data.personal >= 1, true);
    assert.equal(reads.unread > afterFirst, true, "send did not drop the unread cache");
    const listed = await call(annToken, "/api/messages");
    assert.equal(listed.data.conversations.find((row) => row.id === chat).lastStatus, "delivered");
  } finally {
    supabase.rpc = originalRpc;
  }
});

test("proactive reminders reuse a short cache and drop it after a reminder write", async () => {
  clearUserCache();
  assistant.resetAssistantSchemaCache();
  const created = await call(annToken, "/api/ai/assistant/reminders", {
    method: "POST",
    body: { title: "Call the farrier", dueAt: new Date(Date.now() + 60 * 60_000).toISOString() },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));

  const reads = { reminders: 0, invoices: 0 };
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "global_assistant_reminders") reads.reminders += 1;
    if (table === "billing_invoices") reads.invoices += 1;
    return originalFrom(table);
  };
  try {
    const first = await call(annToken, "/api/ai/assistant/proactive", { stable: stableA });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.migrationPending, false);
    assert.ok(first.data.reminders.some((row) => row.title === "Call the farrier"));
    assert.match(String(first.timing || ""), /assistant-proactive;dur=\d+/);
    const afterFirst = { ...reads };
    const second = await call(annToken, "/api/ai/assistant/proactive", { stable: stableA });
    assert.equal(second.status, 200);
    assert.deepEqual(second.data.reminders, first.data.reminders);
    assert.equal(reads.reminders, afterFirst.reminders, "warm proactive re-read reminders");
    assert.equal(reads.invoices, afterFirst.invoices, "warm proactive re-read invoices");
    assert.equal(second.ms < 200, true, "warm proactive took " + second.ms + "ms");

    const done = await call(annToken, "/api/ai/assistant/reminders/" + created.data.reminder.id, {
      method: "PATCH",
      body: { status: "completed" },
    });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    const afterWrite = await call(annToken, "/api/ai/assistant/proactive", { stable: stableA });
    assert.equal(afterWrite.status, 200);
    assert.equal(afterWrite.data.reminders.some((row) => row.title === "Call the farrier"), false);
    assert.equal(reads.reminders > afterFirst.reminders, true, "reminder write did not drop the proactive cache");
  } finally {
    supabase.from = originalFrom;
  }
});

test("claim picks reuse the short answer and drop it after a watchlist write", async () => {
  clearUserCache();
  picks.forgetClaimPicks(jay);
  game.clearClaimBoardCache();
  const raceDate = game.addDays(today, 2);
  const imported = await call(adminToken, "/api/claim-game/value-reports", {
    method: "POST",
    body: {
      meta: { title: "Dashboard picks cache", generated: "2026-12-25 07:00 PM MT" },
      inventory: {
        "$50k+": [
          {
            horse: "Cache Filly",
            why_value: "own black type; stored claiming value",
            entry: { track: "Delta Downs", date: raceDate, race: 3, claiming_price: 55000, tier: "$50k+" },
            sex: { value: "filly", breeding_future_category: "breeding_future", is_gelding: false },
            pedigree: { sire: "Sire", dam: "Dam", dam_sire: "Dam Sire" },
            value_evidence: {
              record_and_earnings: { record: "4 sts: 1-1-0", earnings_usd: 40000 },
            },
          },
        ],
      },
    },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));

  const first = await call(adminToken, "/api/claim-game/picks?limit=20");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.picks.some((row) => row.horseName === "Cache Filly"), true);
  const second = await call(adminToken, "/api/claim-game/picks?limit=20");
  assert.equal(second.status, 200);
  assert.deepEqual(
    second.data.picks.map((row) => row.horseName),
    first.data.picks.map((row) => row.horseName),
  );
  assert.equal(second.ms < 200, true, "warm picks took " + second.ms + "ms");

  const horse = first.data.picks.find((row) => row.horseName === "Cache Filly");
  const watched = await call(adminToken, "/api/claim-game/watchlist", {
    method: "POST",
    body: {
      entryId: horse.valueEntryId || horse.id,
      horseName: horse.horseName,
      raceDate: horse.raceDate,
      track: horse.trackName,
      raceNumber: horse.raceNumber,
      claimingPrice: horse.claimingPrice,
    },
  });
  assert.equal(watched.status === 201 || watched.status === 200, true, JSON.stringify(watched.data));
  const afterWatch = await call(adminToken, "/api/claim-game/picks?limit=20");
  assert.equal(afterWatch.status, 200, JSON.stringify(afterWatch.data));
  const watchedPick = afterWatch.data.picks.find((row) => row.horseName === "Cache Filly");
  assert.ok(watchedPick, JSON.stringify(afterWatch.data.picks));
  assert.ok(watchedPick.watchlistItem, "watchlist write left a stale picks answer");
});

test("claim preferences reuse cached status and load beside scout rules", async () => {
  clearUserCache();
  const reads = { consents: 0, rules: 0 };
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "claim_game_consents") reads.consents += 1;
    if (table === "claim_game_scout_rules") reads.rules += 1;
    return originalFrom(table);
  };
  try {
    const status = await call(adminToken, "/api/claim-game/status");
    assert.equal(status.status, 200, JSON.stringify(status.data));
    assert.match(String(status.timing || ""), /claim-status;dur=\d+/);
    const afterStatus = reads.consents;
    assert.equal(afterStatus >= 1, true);
    const first = await call(adminToken, "/api/claim-game/preferences");
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.match(String(first.timing || ""), /claim-preferences;dur=\d+/);
    assert.equal(reads.consents, afterStatus, "preferences re-read Claim Game status");
    const afterFirst = { ...reads };
    const second = await call(adminToken, "/api/claim-game/preferences");
    assert.equal(second.status, 200);
    assert.deepEqual(second.data.rules, first.data.rules);
    assert.equal(reads.consents, afterFirst.consents, "warm preferences re-read consents");
    assert.equal(reads.rules, afterFirst.rules, "warm preferences re-read scout rules");
    assert.equal(second.ms < 200, true, "warm preferences took " + second.ms + "ms");
  } finally {
    supabase.from = originalFrom;
  }
});

test("missing assistant tables short-circuit later proactive reads", async () => {
  clearUserCache();
  assistant.resetAssistantSchemaCache();
  await db.exec(`
    drop table if exists global_assistant_feedback;
    drop table if exists global_assistant_messages;
    drop table if exists global_assistant_reminders;
    drop table if exists global_assistant_knowledge;
    drop table if exists global_assistant_threads;
  `);
  const first = await call(annToken, "/api/ai/assistant/proactive");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.migrationPending, true);
  assert.deepEqual(first.data.reminders, []);

  const reads = { reminders: 0, threads: 0 };
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "global_assistant_reminders") reads.reminders += 1;
    if (table === "global_assistant_threads") reads.threads += 1;
    return originalFrom(table);
  };
  try {
    const second = await call(annToken, "/api/ai/assistant/proactive");
    assert.equal(second.status, 200);
    assert.equal(second.data.migrationPending, true);
    assert.equal(reads.reminders, 0, "missing assistant tables were queried again");
    assert.equal(second.ms < 200, true, "missing-table proactive took " + second.ms + "ms");
  } finally {
    supabase.from = originalFrom;
  }
});
