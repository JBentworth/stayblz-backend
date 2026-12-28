"use strict";
// Redacts the exposed Postgres connection string from /messages rows.
//
// target=dec11 (default): ONLY the confirmed Dec 11 /messages row:
//   personal_messages a6027ea7-89eb-4a33-b26c-f520c35d4b2d (conversation d9fa4d06-ac20-4163-a3a2-d982e51f7141)
//   personal_conversations d9fa4d06-ac20-4163-a3a2-d982e51f7141 .last_message (the /messages list preview)
//   and any chat_alerts row for that message whose body holds a Postgres URI.
//   Each is replaced whole with "[redacted — credential rotated]" (already applied on Dec 27, 2026).
//
// target=older-three: ONLY these three older messages in conversation c30cf012-81d6-458f-8c10-8a078c8048f1:
//   14089f3e-f768-4240-abd9-5d2da4ab8d1d (sent 2026-11-29 15:51:33 UTC)
//   69232b24-49a2-478c-adde-ce9f766dd38d (sent 2026-11-30 11:51:04 UTC)
//   56d7d977-fb84-4a68-9674-c781b599c7af (sent 2026-12-04 13:34:59 UTC)
//   These bodies are long (1013-2030 chars), so only the connection string itself is replaced with
//   "[redacted — credential rotated]"; the rest of each message is kept. Also that conversation's
//   last_message preview and any chat_alerts copy of those three messages, only where they hold a URI,
//   and only the URI itself. Refuses if any other personal_messages row holds a URI.
//
// Runs in ONE transaction. mode=dry-run rolls back; mode=apply commits.
// Prints only ids, counts, lengths and booleans. Never prints a body, a password, or DATABASE_URL.

const fs = require("fs");
const { connectionConfig, formatError } = require("./apply-claim-game-sql.cjs");

const MESSAGE_ID = "a6027ea7-89eb-4a33-b26c-f520c35d4b2d";
const CONVERSATION_ID = "d9fa4d06-ac20-4163-a3a2-d982e51f7141";
const SENT_AT = "2026-12-11T22:13:03.235Z";
const PLACEHOLDER = "[redacted \u2014 credential rotated]";
const URI_SQL = "postgres(ql)?://";
// A connection string runs until whitespace or a quote/bracket/backtick that could wrap it.
const URI_TOKEN_SQL = "postgres(ql)?://[^[:space:]\"'<>\x60]+";

const OLDER_CONVERSATION_ID = "c30cf012-81d6-458f-8c10-8a078c8048f1";
const OLDER = [
  { id: "14089f3e-f768-4240-abd9-5d2da4ab8d1d", sent_at: "2026-11-29T15:51:33.192Z" },
  { id: "69232b24-49a2-478c-adde-ce9f766dd38d", sent_at: "2026-11-30T11:51:04.586Z" },
  { id: "56d7d977-fb84-4a68-9674-c781b599c7af", sent_at: "2026-12-04T13:34:59.945Z" },
];

function say(line) { fs.writeSync(1, line + "\n"); }

async function counts(client, label) {
  const m = await client.query(
    "select count(*)::int as n from public.personal_messages where body ~* $1", [URI_SQL]);
  const c = await client.query(
    "select count(*)::int as n from public.personal_conversations where last_message ~* $1", [URI_SQL]);
  const target = await client.query(
    "select (select body ~* $3 from public.personal_messages where id = $1) as msg_has_uri, " +
    "(select last_message ~* $3 from public.personal_conversations where id = $2) as preview_has_uri, " +
    "(select body = $4 from public.personal_messages where id = $1) as msg_is_placeholder, " +
    "(select last_message = $4 from public.personal_conversations where id = $2) as preview_is_placeholder",
    [MESSAGE_ID, CONVERSATION_ID, URI_SQL, PLACEHOLDER]);
  let alerts = "absent";
  const hasAlerts = (await client.query("select to_regclass('public.chat_alerts') is not null as ok")).rows[0].ok;
  if (hasAlerts) {
    alerts = (await client.query("select count(*)::int as n from public.chat_alerts where body ~* $1", [URI_SQL])).rows[0].n;
  }
  say(label + " " + JSON.stringify({
    personal_messages_with_uri: m.rows[0].n,
    personal_conversations_preview_with_uri: c.rows[0].n,
    chat_alerts_with_uri: alerts,
    dec11: target.rows[0],
  }));
}

async function dec11(client, mode) {
    await client.query("begin");
    await client.query("set local lock_timeout = '10s'");
    await client.query("set local statement_timeout = '30s'");

    const msg = await client.query(
      "select id, conversation_id, sent_at, length(body) as body_len, body ~* $2 as has_uri, body = $3 as is_placeholder " +
      "from public.personal_messages where id = $1 for update",
      [MESSAGE_ID, URI_SQL, PLACEHOLDER]);
    if (msg.rows.length !== 1) throw new Error("Dec 11 message " + MESSAGE_ID + " not found. Nothing changed.");
    const row = msg.rows[0];
    if (row.conversation_id !== CONVERSATION_ID) throw new Error("Dec 11 message is in an unexpected conversation. Nothing changed.");
    if (new Date(row.sent_at).toISOString() !== SENT_AT) throw new Error("Dec 11 message has an unexpected sent_at. Nothing changed.");
    say("TARGET_MSG " + JSON.stringify({ message_id: row.id, conversation_id: row.conversation_id, sent_at: row.sent_at, body_len: row.body_len, has_uri: row.has_uri, is_placeholder: row.is_placeholder }));

    const conv = await client.query(
      "select id, last_message_at, length(last_message) as preview_len, last_message ~* $2 as has_uri, last_message = $3 as is_placeholder " +
      "from public.personal_conversations where id = $1 for update",
      [CONVERSATION_ID, URI_SQL, PLACEHOLDER]);
    if (conv.rows.length !== 1) throw new Error("Dec 11 conversation " + CONVERSATION_ID + " not found. Nothing changed.");
    say("TARGET_PREVIEW " + JSON.stringify(conv.rows[0]));

    await counts(client, "BEFORE");

    const um = await client.query(
      "update public.personal_messages set body = $2 where id = $1 and conversation_id = $3 and body ~* $4",
      [MESSAGE_ID, PLACEHOLDER, CONVERSATION_ID, URI_SQL]);
    say("UPDATED personal_messages rows=" + um.rowCount + " id=" + MESSAGE_ID);

    // Only replace the preview if it still shows the connection string, so a newer preview is never overwritten.
    const uc = await client.query(
      "update public.personal_conversations set last_message = $2 where id = $1 and last_message ~* $3",
      [CONVERSATION_ID, PLACEHOLDER, URI_SQL]);
    say("UPDATED personal_conversations.last_message rows=" + uc.rowCount + " id=" + CONVERSATION_ID);

    const hasAlerts = (await client.query("select to_regclass('public.chat_alerts') is not null as ok")).rows[0].ok;
    if (hasAlerts) {
      const cols = await client.query("select column_name from information_schema.columns where table_schema='public' and table_name='chat_alerts'");
      const names = new Set(cols.rows.map((x) => x.column_name));
      if (names.has("message_id") && names.has("body")) {
        const ua = await client.query(
          "update public.chat_alerts set body = $2 where message_id = $1 and body ~* $3 returning id",
          [MESSAGE_ID, PLACEHOLDER, URI_SQL]);
        say("UPDATED chat_alerts rows=" + ua.rowCount + " ids=" + (ua.rows.map((x) => x.id).join(",") || "none"));
      } else {
        say("SKIP chat_alerts (no message_id/body column)");
      }
    } else {
      say("SKIP chat_alerts (absent)");
    }

    await counts(client, "AFTER");

    const check = await client.query(
      "select (select body ~* $2 or body is null from public.personal_messages where id = $1) as msg_bad, " +
      "(select last_message ~* $2 from public.personal_conversations where id = $3) as preview_bad",
      [MESSAGE_ID, URI_SQL, CONVERSATION_ID]);
    if (check.rows[0].msg_bad || check.rows[0].preview_bad) throw new Error("Verification failed: the Dec 11 row still holds a connection string. Rolled back.");

    if (mode === "apply") {
      await client.query("commit");
      say("COMMITTED");
    } else {
      await client.query("rollback");
      say("ROLLED_BACK (dry run, nothing changed)");
    }
}

async function olderThree(client, mode) {
  const ids = OLDER.map((x) => x.id);
  await client.query("begin");
  await client.query("set local lock_timeout = '10s'");
  await client.query("set local statement_timeout = '30s'");

  const msg = await client.query(
    "select id, conversation_id, sent_at, length(body) as body_len, body ~* $2 as has_uri, " +
    "coalesce(array_length(regexp_split_to_array(body, $3, 'i'), 1) - 1, 0) as uri_count, " +
    "position($4 in body) > 0 as has_placeholder " +
    "from public.personal_messages where id = any($1::uuid[]) order by sent_at for update",
    [ids, URI_SQL, URI_TOKEN_SQL, PLACEHOLDER]);
  if (msg.rows.length !== OLDER.length) throw new Error("Expected " + OLDER.length + " older messages, found " + msg.rows.length + ". Nothing changed.");
  for (const row of msg.rows) {
    const want = OLDER.find((x) => x.id === row.id);
    if (!want) throw new Error("Unexpected message id " + row.id + ". Nothing changed.");
    if (row.conversation_id !== OLDER_CONVERSATION_ID) throw new Error("Message " + row.id + " is in an unexpected conversation. Nothing changed.");
    if (new Date(row.sent_at).toISOString() !== want.sent_at) throw new Error("Message " + row.id + " has an unexpected sent_at. Nothing changed.");
    say("TARGET_MSG " + JSON.stringify({ message_id: row.id, conversation_id: row.conversation_id, sent_at: row.sent_at, body_len: row.body_len, has_uri: row.has_uri, uri_count: row.uri_count, has_placeholder: row.has_placeholder }));
  }

  // Every personal_messages row that holds a URI must be one of the three, or nothing changes.
  const holders = await client.query(
    "select id, conversation_id from public.personal_messages where body ~* $1 order by sent_at", [URI_SQL]);
  const others = holders.rows.filter((r) => !ids.includes(r.id));
  say("URI_HOLDERS " + JSON.stringify({ count: holders.rows.length, ids: holders.rows.map((r) => r.id), other_rows: others.length }));
  if (others.length !== 0) throw new Error("Other personal_messages rows hold a connection string (" + others.map((r) => r.id).join(",") + "). Nothing changed.");

  const conv = await client.query(
    "select id, last_message_at, length(last_message) as preview_len, last_message ~* $2 as has_uri " +
    "from public.personal_conversations where id = $1 for update",
    [OLDER_CONVERSATION_ID, URI_SQL]);
  if (conv.rows.length !== 1) throw new Error("Conversation " + OLDER_CONVERSATION_ID + " not found. Nothing changed.");
  say("TARGET_PREVIEW " + JSON.stringify(conv.rows[0]));

  await counts(client, "BEFORE");

  const um = await client.query(
    "update public.personal_messages set body = regexp_replace(body, $3, $4, 'gi') " +
    "where id = any($1::uuid[]) and conversation_id = $2 and body ~* $5 returning id, length(body) as body_len",
    [ids, OLDER_CONVERSATION_ID, URI_TOKEN_SQL, PLACEHOLDER, URI_SQL]);
  say("UPDATED personal_messages rows=" + um.rowCount + " " + JSON.stringify(um.rows));

  const uc = await client.query(
    "update public.personal_conversations set last_message = regexp_replace(last_message, $2, $3, 'gi') " +
    "where id = $1 and last_message ~* $4",
    [OLDER_CONVERSATION_ID, URI_TOKEN_SQL, PLACEHOLDER, URI_SQL]);
  say("UPDATED personal_conversations.last_message rows=" + uc.rowCount + " id=" + OLDER_CONVERSATION_ID);

  const hasAlerts = (await client.query("select to_regclass('public.chat_alerts') is not null as ok")).rows[0].ok;
  if (hasAlerts) {
    const cols = await client.query("select column_name from information_schema.columns where table_schema='public' and table_name='chat_alerts'");
    const names = new Set(cols.rows.map((x) => x.column_name));
    if (names.has("message_id") && names.has("body")) {
      const ua = await client.query(
        "update public.chat_alerts set body = regexp_replace(body, $2, $3, 'gi') where message_id = any($1::uuid[]) and body ~* $4 returning id",
        [ids, URI_TOKEN_SQL, PLACEHOLDER, URI_SQL]);
      say("UPDATED chat_alerts rows=" + ua.rowCount + " ids=" + (ua.rows.map((x) => x.id).join(",") || "none"));
    } else {
      say("SKIP chat_alerts (no message_id/body column)");
    }
  } else {
    say("SKIP chat_alerts (absent)");
  }

  await counts(client, "AFTER");

  const check = await client.query(
    "select count(*) filter (where body ~* $2 or body is null)::int as bad, " +
    "count(*) filter (where position($3 in body) > 0)::int as with_placeholder, " +
    "count(*)::int as found from public.personal_messages where id = any($1::uuid[])",
    [ids, URI_SQL, PLACEHOLDER]);
  const left = await client.query("select count(*)::int as n from public.personal_messages where body ~* $1", [URI_SQL]);
  const prevBad = await client.query("select last_message ~* $2 as bad from public.personal_conversations where id = $1", [OLDER_CONVERSATION_ID, URI_SQL]);
  say("VERIFY " + JSON.stringify({ ...check.rows[0], personal_messages_with_uri: left.rows[0].n, preview_bad: prevBad.rows[0].bad }));
  if (check.rows[0].bad !== 0 || check.rows[0].found !== OLDER.length || check.rows[0].with_placeholder !== OLDER.length || left.rows[0].n !== 0 || prevBad.rows[0].bad) {
    throw new Error("Verification failed: a target row still holds a connection string or was not redacted. Rolled back.");
  }

  if (mode === "apply") {
    await client.query("commit");
    say("COMMITTED");
  } else {
    await client.query("rollback");
    say("ROLLED_BACK (dry run, nothing changed)");
  }
}

async function main() {
  const mode = process.argv[2] || "dry-run";
  const target = process.argv[3] || "dec11";
  if (mode !== "dry-run" && mode !== "apply") throw new Error("mode must be dry-run or apply");
  if (target !== "dec11" && target !== "older-three") throw new Error("target must be dec11 or older-three");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
  say("MODE " + mode + " TARGET " + target);
  const { Client } = require("pg");
  const client = new Client(connectionConfig(process.env.DATABASE_URL));
  await client.connect();
  try {
    if (target === "older-three") await olderThree(client, mode);
    else await dec11(client, mode);
  } catch (e) {
    try { await client.query("rollback"); } catch {}
    throw e;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  fs.writeSync(2, formatError(error, process.env.DATABASE_URL) + "\n");
  process.exit(1);
});
