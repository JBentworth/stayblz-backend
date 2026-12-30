// Jameson backfill stores earlier requests once, posts one building reply, and sets status to in progress.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { supabase } = require("../dist/lib/supabase");
const { backfillJamesonFeedback, JAMESON_BACKFILL_MESSAGE_IDS } = require("../dist/lib/jamesonBackfill");

const author = "c3333333-3333-4333-8333-333333333333";
const chatId = "31b02762-8d06-44c3-8890-283701836c7a";
const requestId = "a524bb22-ca5d-4af2-8832-f5a22d3e504f";
const thanksId = "0cda57cb-c04b-4bd0-a505-bb1d3d48ce98";
let database, db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [author, "jason@example.test"]);
  await db.query(
    "update accounts set email=$2, first_name='Jason', last_name='Owner', platform_role='admin' where id=$1",
    [author, "jason@example.test"],
  );
  await db.query(
    `insert into personal_conversations(id, title, created_by, member_ids, member_names, kind)
     values ($1, 'Stayblz Product Feedback', $2, $3::uuid[], $4::jsonb, 'group')`,
    [chatId, author, [author], JSON.stringify({ [author]: "Jason Owner" })],
  );
  await db.query(
    `insert into personal_messages(id, conversation_id, sender_id, sender, body, sent_at, client_id)
     values ($1, $2, $3, 'Jason Owner', 'I would like updates when my mare''s babies race.', now(), $4)`,
    [requestId, chatId, author, "11111111-1111-4111-8111-111111111111"],
  );
  await db.query(
    `insert into personal_messages(id, conversation_id, sender_id, sender, body, sent_at, client_id)
     values ($1, $2, $3, 'Savana', 'Okay awesome thank you', now(), $4)`,
    [thanksId, chatId, author, "22222222-2222-4222-8222-222222222222"],
  );
});

after(async () => {
  await database.close();
});

test("backfill stores the request once, posts one building reply, and marks it in progress", async () => {
  assert.equal(JAMESON_BACKFILL_MESSAGE_IDS.includes(thanksId), false);
  const first = await backfillJamesonFeedback([requestId]);
  assert.equal(first.skipped, false);
  assert.equal(first.created, 1);

  const rows = await db.query("select message_id, status, author_name from jameson_feedback order by sent_at");
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].message_id, requestId);
  assert.equal(rows.rows[0].status, "in_progress");

  const acks = await db.query(
    "select body, sender, reply_to from personal_messages where conversation_id=$1 and sender='Jameson'",
    [chatId],
  );
  assert.equal(acks.rows.length, 1);
  assert.equal(acks.rows[0].reply_to, requestId);
  assert.equal(acks.rows[0].body, "Thanks, Jason! We're building this now — I'll update you here as it moves.");

  const second = await backfillJamesonFeedback([requestId]);
  assert.equal(second.created, 0);
  const again = await db.query("select count(*)::int as n from jameson_feedback");
  assert.equal(again.rows[0].n, 1);
  const ackAgain = await db.query(
    "select count(*)::int as n from personal_messages where conversation_id=$1 and sender='Jameson'",
    [chatId],
  );
  assert.equal(ackAgain.rows[0].n, 1);
});
