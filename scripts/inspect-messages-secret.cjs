"use strict";
// Read-only inspection for the Dec 11 /messages preview that shows a Postgres connection string.
// Prints ONLY metadata: ids, timestamps, lengths, booleans, and the host/user of any connection
// string found. Never prints a message body, a password, or DATABASE_URL.
// Runs inside a READ ONLY transaction.

const { connectionConfig, formatError } = require("./apply-claim-game-sql.cjs");

// Write straight to fd 1 so each line reaches the Actions log as it happens. Node buffers
// stdout when it is piped into sed, so a slow run that hits the SSH timeout would otherwise
// lose every line it printed.
const fs = require("fs");
function say(line) { fs.writeSync(1, line + "\n"); }

const URI_RE = /postgres(?:ql)?:\/\/[^\s"'<>\x60]+/gi;

function describeUri(text) {
  const found = String(text || "").match(URI_RE) || [];
  return found.map((raw) => {
    const rest = raw.replace(/^postgres(ql)?:\/\//i, "");
    const at = rest.lastIndexOf("@");
    const cred = at >= 0 ? rest.slice(0, at) : "";
    const hostpart = (at >= 0 ? rest.slice(at + 1) : rest);
    const hostPort = hostpart.split(/[\/?#]/)[0];
    const [host, port] = hostPort.split(":");
    const db = (hostpart.split(/[?#]/)[0].split("/")[1] || "");
    const user = cred.split(":")[0] || "";
    const pw = cred.includes(":") ? cred.slice(cred.indexOf(":") + 1) : "";
    const safe = (s) => String(s).replace(/[^a-z0-9_.:-]/gi, "?").slice(0, 90);
    let provider = "unknown";
    if (/supabase\.(co|com)$/i.test(host)) provider = "Supabase";
    else if (/neon\.tech$/i.test(host)) provider = "Neon";
    else if (/rds\.amazonaws\.com$/i.test(host)) provider = "AWS RDS";
    else if (/render\.com$/i.test(host)) provider = "Render";
    return { provider, host: safe(host), port: safe(port || ""), database: safe(db), user: safe(user), password_present: pw.length > 0, length: raw.length };
  });
}

function serverDb() {
  const raw = process.env.DATABASE_URL || "";
  const d = describeUri(raw)[0] || null;
  return d;
}

async function tableExists(client, name) {
  const r = await client.query("select to_regclass($1) is not null as ok", ["public." + name]);
  return r.rows[0].ok;
}

async function columns(client, name) {
  const r = await client.query(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1",
    [name],
  );
  return new Set(r.rows.map((x) => x.column_name));
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
  const { Client } = require("pg");
  const client = new Client(connectionConfig(process.env.DATABASE_URL));
  say("CONNECTING");
  await client.connect();
  try {
    await client.query("begin transaction read only");
    await client.query("set local statement_timeout = '20s'");
    say("CONNECTED read-only transaction started");
    const srv = serverDb();
    say("SERVER_DB " + JSON.stringify(srv));
    const legacy = [];
    for (const t of ["chat_messages", "conversations"]) legacy.push(t + "=" + (await tableExists(client, t)));
    say("LEGACY_TABLES " + legacy.join(" "));

    const pairs = [
      ["personal", "personal_messages", "personal_conversations"],
      ["member", "member_messages", "member_conversations"],
    ];
    for (const [kind, msgs, convs] of pairs) {
      if (!(await tableExists(client, msgs))) { say("MISSING " + msgs); continue; }
      const mc = await columns(client, msgs);
      const cc = await columns(client, convs);
      const del = mc.has("deleted_at") ? "m.deleted_at" : "null::timestamptz";
      const att = mc.has("attachment") ? "(m.attachment is not null)" : "false";
      const rows = await client.query(
        "select m.id, m.conversation_id, m.sender_id, m.sent_at, " + del + " as deleted_at, length(m.body) as body_len, " + att + " as has_attachment, m.body " +
        "from public." + msgs + " m where m.body ~* 'postgres(ql)?://' order by m.sent_at",
      );
      say("MESSAGES " + msgs + " matches=" + rows.rows.length);
      for (const r of rows.rows) {
        const c = await client.query(
          "select c.last_message_at, c.last_message ~* 'postgres(ql)?://' as preview_has_uri, length(c.last_message) as preview_len, c.last_message, " +
          "(select count(*) from public." + msgs + " x where x.conversation_id = c.id and x.sent_at > $2) as later_messages, " +
          "(select count(*) from public." + msgs + " x where x.conversation_id = c.id) as total_messages, " +
          "cardinality(c.member_ids) as members" + (cc.has("kind") ? ", c.kind" : "") +
          " from public." + convs + " c where c.id = $1",
          [r.conversation_id, r.sent_at],
        );
        const cv = c.rows[0] || {};
        say("  MSG " + JSON.stringify({
          table: msgs, message_id: r.id, conversation_id: r.conversation_id, sender_id: r.sender_id,
          sent_at: r.sent_at, deleted_at: r.deleted_at, body_len: r.body_len, has_attachment: r.has_attachment,
          uris: describeUri(r.body),
          conversation: {
            kind: cv.kind, members: cv.members, last_message_at: cv.last_message_at,
            preview_has_uri: cv.preview_has_uri, preview_len: cv.preview_len, preview_uris: describeUri(cv.last_message),
            later_messages: Number(cv.later_messages), total_messages: Number(cv.total_messages),
          },
        }));
      }
      const prev = await client.query(
        "select c.id, c.last_message_at, length(c.last_message) as preview_len, c.last_message from public." + convs +
        " c where c.last_message ~* 'postgres(ql)?://' order by c.last_message_at",
      );
      say("PREVIEWS " + convs + ".last_message matches=" + prev.rows.length);
      for (const r of prev.rows) {
        say("  PREVIEW " + JSON.stringify({ table: convs, conversation_id: r.id, last_message_at: r.last_message_at, preview_len: r.preview_len, uris: describeUri(r.last_message) }));
      }
      if (cc.has("last_reaction")) {
        const lr = await client.query("select count(*)::int as n from public." + convs + " where last_reaction::text ~* 'postgres(ql)?://'");
        say("LAST_REACTION " + convs + " matches=" + lr.rows[0].n);
      }
    }

    const others = [
      ["chat_alerts", "body", "id, conversation_id, message_id, created_at"],
      ["chat_scheduled_notes", "body", "account_id, slot, updated_at"],
      ["chat_scheduled_log", "preview", "id, chat_id, message_id, created_at"],
      ["chat_scheduled_log", "detail", "id, chat_id, message_id, created_at"],
      ["chat_messages", "body", "*"],
      ["conversations", "last_message", "*"],
    ];
    for (const [t, col, sel] of others) {
      if (!(await tableExists(client, t))) { say("SKIP " + t + " (absent)"); continue; }
      const cols = await columns(client, t);
      if (!cols.has(col)) { say("SKIP " + t + "." + col + " (no column)"); continue; }
      const r = await client.query("select " + sel + ", " + col + " as v from public." + t + " where " + col + " ~* 'postgres(ql)?://'");
      say("OTHER " + t + "." + col + " matches=" + r.rows.length);
      for (const row of r.rows) {
        const meta = {};
        for (const [k, v] of Object.entries(row)) {
          if (k === "v" || typeof v === "string" && /postgres(ql)?:\/\//i.test(v)) continue;
          if (sel === "*" && !/^(id|conversation_id|message_id|created_at|sent_at|last_message_at|chat_id)$/.test(k)) continue;
          meta[k] = v;
        }
        meta.uris = describeUri(row.v);
        say("  ROW " + JSON.stringify(meta));
      }
    }

    // Copies anywhere else: scan every public text/varchar/jsonb column for a postgres URI (counts only).
    const all = await client.query(
      "select c.table_name, c.column_name, c.data_type from information_schema.columns c " +
      "join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' " +
      "where c.table_schema = 'public' and c.data_type in ('text','character varying','jsonb','json') order by 1, 2",
    );
    const hits = [];
    say("SCAN_START columns=" + all.rows.length);
    let scanned = 0;
    for (const c of all.rows) {
      await client.query("savepoint scan");
      try {
        const q = await client.query('select count(*)::int as n from public."' + c.table_name + '" where "' + c.column_name + '"::text ~* \'postgres(ql)?://\'');
        if (q.rows[0].n > 0) hits.push(c.table_name + "." + c.column_name + "=" + q.rows[0].n);
        await client.query("release savepoint scan");
      } catch (e) {
        await client.query("rollback to savepoint scan");
        hits.push(c.table_name + "." + c.column_name + "=scan_error" + (e && e.code ? "(" + e.code + ")" : ""));
      }
      scanned += 1;
      if (scanned % 50 === 0) say("SCAN_PROGRESS " + scanned + "/" + all.rows.length);
    }
    say("SCAN_DONE columns=" + scanned);
    say("ALL_COLUMNS_WITH_URI " + (hits.join(" ") || "none"));
    await client.query("rollback");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  fs.writeSync(2, formatError(error, process.env.DATABASE_URL) + "\n");
  process.exit(1);
});
