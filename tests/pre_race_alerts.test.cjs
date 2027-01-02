// 10-minute pre-race personal and community alerts against PGlite.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { installDatabase } = require("./support/pgrest.cjs");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-pre-race-alerts-sql.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ALERT_RULES = "off";
process.env.ALERT_SCHEDULER = "off";
process.env.ALERT_PRE_RACE = "on";
process.env.ALERT_PRE_RACE_BROADCAST = "on";

const { supabase } = require("../dist/lib/supabase");
const { notifySettled } = require("../dist/lib/notify");
const alerts = require("../dist/lib/preRaceAlerts");

const follower = "a1111111-1111-4111-8111-111111111111";
const other = "b2222222-2222-4222-8222-222222222222";
const hidden = "c3333333-3333-4333-8333-333333333333";
const virtualFan = "d4444444-4444-4444-8444-444444444444";
const extraIds = Array.from({ length: 45 }, (_, i) => `e${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`);

let db, database;
const NOW = Date.parse("2026-12-25T20:00:00.000Z");

function card(overrides = {}) {
  return {
    date: "2026-12-25",
    code: "gallops",
    slug: "parx",
    track: "Parx Racing",
    country: "us",
    raceNumber: 4,
    startTime: new Date(NOW + 10 * 60_000).toISOString(),
    status: "pending",
    abandoned: false,
    runners: [
      { name: "Stay Alert", scratched: false },
      { name: "Scratched Star", scratched: true },
    ],
    ...overrides,
  };
}

async function alertsFor(userId, kind) {
  const { rows } = await db.query("select chat_title as title, body, link, ref from chat_alerts where user_id=$1 and kind=$2 order by created_at", [userId, kind]);
  return rows;
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [follower, "Jason", "Berry"],
    [other, "Other", "Member"],
    [hidden, "Hidden", "Person"],
    [virtualFan, "Virtual", "Fan"],
  ];
  for (const [id, first, last] of people) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
  }
  await db.query("insert into chat_profiles(user_id, discoverable, show_active) values($1,false,true) on conflict (user_id) do update set discoverable=false", [hidden]);
  for (const [i, id] of extraIds.entries()) {
    const email = `extra${i}@example.test`;
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, "Extra", "User"]);
  }
  const horse = (await db.query("insert into racing_horses(name,country) values('Stay Alert','US') returning id")).rows[0].id;
  await db.query("insert into racing_follows(user_id,kind,horse_id) values($1,'horse',$2)", [follower, horse]);
  await db.query("insert into racing_follows(user_id,kind,horse_id) values($1,'horse',$2)", [hidden, horse]);
  await db.query(
    "insert into virtual_horses(user_id, added_by, source, name, formfav_name, formfav_code, formfav_key, formfav_linked_at) values($1,$1,'formfav','Barn Star','Barn Star','gallops','gallops|barn star', now())",
    [virtualFan],
  );
});

after(async () => {
  alerts.setPreRaceRaceSource(null);
  await database.close();
});

test("flags stay off unless the env value is exactly on", () => {
  const personal = process.env.ALERT_PRE_RACE;
  const broadcast = process.env.ALERT_PRE_RACE_BROADCAST;
  process.env.ALERT_PRE_RACE = "";
  process.env.ALERT_PRE_RACE_BROADCAST = "true";
  assert.equal(alerts.preRaceAlertsOn(), false);
  assert.equal(alerts.preRaceBroadcastOn(), false);
  process.env.ALERT_PRE_RACE = personal;
  process.env.ALERT_PRE_RACE_BROADCAST = broadcast;
});

test("the 8–11 minute window keeps due races and drops earlier, later, and started posts", () => {
  assert.equal(alerts.inPreRaceWindow(NOW + 10 * 60_000, NOW), true);
  assert.equal(alerts.inPreRaceWindow(NOW + 8 * 60_000, NOW), true);
  assert.equal(alerts.inPreRaceWindow(NOW + 11 * 60_000, NOW), true);
  assert.equal(alerts.inPreRaceWindow(NOW + 7 * 60_000, NOW), false);
  assert.equal(alerts.inPreRaceWindow(NOW + 12 * 60_000, NOW), false);
  assert.equal(alerts.inPreRaceWindow(NOW - 60_000, NOW), false);
  const due = alerts.dueRaces(
    [
      card({ raceNumber: 1, startTime: new Date(NOW + 10 * 60_000).toISOString() }),
      card({ raceNumber: 2, startTime: new Date(NOW + 7 * 60_000).toISOString() }),
      card({ raceNumber: 3, startTime: new Date(NOW + 12 * 60_000).toISOString() }),
      card({ raceNumber: 5, startTime: new Date(NOW - 60_000).toISOString() }),
    ],
    NOW,
  );
  assert.deepEqual(due.map((race) => race.raceNumber), [1]);
});

test("started, scratched, abandoned, and canceled races are skipped", () => {
  assert.equal(alerts.raceIsOpen({ abandoned: true, status: "pending" }), false);
  assert.equal(alerts.raceIsOpen({ abandoned: false, status: "Abandoned" }), false);
  assert.equal(alerts.raceIsOpen({ abandoned: false, status: "canceled" }), false);
  assert.equal(alerts.raceIsOpen({ abandoned: false, status: "Final" }), false);
  assert.equal(alerts.raceIsOpen({ abandoned: false, status: "pending" }), true);
  const due = alerts.dueRaces(
    [
      card({ raceNumber: 6, abandoned: true }),
      card({ raceNumber: 7, status: "canceled" }),
      card({ raceNumber: 8, runners: [{ name: "Stay Alert", scratched: true }] }),
    ],
    NOW,
  );
  assert.equal(due.length, 1);
  assert.equal(due[0].raceNumber, 8);
  assert.equal(due[0].runners.every((runner) => runner.scratched), true);
});

test("follower names use first name and last initial, with a privacy fallback", () => {
  assert.equal(alerts.formatFollowerLabel("Jason", "Berry"), "Jason B.");
  assert.equal(alerts.formatFollowerLabel("Jason", "Berry", false), "a Stayblz member");
  assert.equal(alerts.formatFollowerLabel("", "Berry"), "a Stayblz member");
  assert.equal(alerts.formatFollowerLabel(null, null), "a Stayblz member");
});

test("community recipient lists are chunked under notify_people's 500-user limit", () => {
  const ids = Array.from({ length: 95 }, (_, i) => `id-${i}`);
  const chunks = alerts.chunkIds(ids, alerts.PRE_RACE_CHUNK);
  assert.equal(alerts.PRE_RACE_CHUNK <= 500, true);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, 40);
  assert.equal(chunks[2].length, 15);
});

test("personal alerts match racing follows and Virtual Stayblz follows, skip scratches, and dedupe a post-time shift", async () => {
  await db.query("delete from chat_alerts where kind in ('pre_race_followed','pre_race_community')");
  alerts.setPreRaceRaceSource(() => [
    card(),
    card({
      raceNumber: 9,
      slug: "gulfstream",
      track: "Gulfstream Park",
      runners: [{ name: "Barn Star", scratched: false }],
    }),
  ]);
  const first = await alerts.runPreRaceAlerts(NOW);
  await notifySettled();
  assert.ok(first > 0);
  const personal = await alertsFor(follower, "pre_race_followed");
  assert.equal(personal.length, 1);
  assert.equal(personal[0].title, "Stay Alert races in 10 min");
  assert.match(personal[0].body, /Parx Racing/);
  assert.match(personal[0].ref, /^prerace:gallops\|parx\|2026-12-25\|4:stay alert$/);
  const virtual = await alertsFor(virtualFan, "pre_race_followed");
  assert.equal(virtual.length, 1);
  assert.equal(virtual[0].title, "Barn Star races in 10 min");
  const scratched = (await db.query("select 1 from chat_alerts where kind='pre_race_followed' and chat_title like 'Scratched Star%'")).rows;
  assert.equal(scratched.length, 0);

  alerts.setPreRaceRaceSource(() => [card({ startTime: new Date(NOW + 9 * 60_000).toISOString() })]);
  await alerts.runPreRaceAlerts(NOW);
  await notifySettled();
  assert.equal((await alertsFor(follower, "pre_race_followed")).length, 1);
});

test("community broadcasts exclude followers, use First L., bundle one race, and deep-link to followed", async () => {
  await db.query("delete from chat_alerts where kind='pre_race_community'");
  await db.query("delete from pre_race_broadcast_receipts");
  alerts.setPreRaceRaceSource(() => [
    card({
      runners: [
        { name: "Stay Alert", scratched: false },
        { name: "Barn Star", scratched: false },
      ],
    }),
  ]);
  await alerts.runPreRaceAlerts(NOW);
  await notifySettled();
  assert.equal((await alertsFor(follower, "pre_race_community")).length, 0);
  assert.equal((await alertsFor(hidden, "pre_race_community")).length, 0);
  assert.equal((await alertsFor(virtualFan, "pre_race_community")).length, 0);
  const community = await alertsFor(other, "pre_race_community");
  assert.equal(community.length, 1);
  assert.match(community[0].title, /^A horse .+ follows races in 10 min$/);
  assert.equal(community[0].link, "/marketplace?tab=followed");
  assert.match(community[0].body, /Stay Alert/);
  assert.match(community[0].body, /Barn Star/);
});

test("a hidden profile is named as a Stayblz member", async () => {
  await db.query("delete from chat_alerts where kind in ('pre_race_followed','pre_race_community')");
  await db.query("delete from pre_race_broadcast_receipts");
  await db.query("delete from racing_follows where user_id=$1", [follower]);
  alerts.setPreRaceRaceSource(() => [card({ runners: [{ name: "Stay Alert", scratched: false }] })]);
  await alerts.runPreRaceAlerts(NOW);
  await notifySettled();
  const community = await alertsFor(other, "pre_race_community");
  assert.equal(community.length, 1);
  assert.equal(community[0].title, "A horse a Stayblz member follows races in 10 min");
  await db.query(
    "insert into racing_follows(user_id,kind,horse_id) select $1,'horse',id from racing_horses where name='Stay Alert'",
    [follower],
  );
});

test("community broadcasts stop at 3 per user per day and send in chunks", async () => {
  await db.query("delete from chat_alerts where kind='pre_race_community'");
  await db.query("delete from pre_race_broadcast_receipts");
  const races = [1, 2, 3, 4].map((n) =>
    card({
      raceNumber: n,
      slug: "parx",
      runners: [{ name: "Stay Alert", scratched: false }],
    }),
  );
  alerts.setPreRaceRaceSource(() => races);
  await alerts.runPreRaceAlerts(NOW);
  await notifySettled();
  const otherRows = await alertsFor(other, "pre_race_community");
  assert.equal(otherRows.length, 3);
  const extra = await alertsFor(extraIds[0], "pre_race_community");
  assert.equal(extra.length, 3);
  const receipts = (await db.query("select count(*)::int as n from pre_race_broadcast_receipts where user_id=$1", [other])).rows[0].n;
  assert.equal(receipts, 3);
  const claimed = (await db.query("select count(*)::int as n from pre_race_broadcast_receipts")).rows[0].n;
  assert.ok(claimed > 40);
});

test("the down file reverses the migration and the apply workflow stays manual", async () => {
  const up = fs.readFileSync(path.join(__dirname, "..", "migrations", "202612300008_pre_race_alerts.sql"), "utf8");
  const down = fs.readFileSync(path.join(__dirname, "..", "migrations", "202612300008_pre_race_alerts.down.sql"), "utf8");
  const upStatements = statementsOf(up);
  const downStatements = statementsOf(down);
  assert.match(upStatements[0], /\bbegin$/);
  assert.equal(upStatements[upStatements.length - 1], "commit");
  assert.match(downStatements[0], /\bbegin$/);
  assert.equal(downStatements[downStatements.length - 1], "commit");
  assert.ok(downStatements.some((statement) => statement.includes("drop table if exists public.pre_race_broadcast_receipts")));

  const scratch = new PGlite();
  await scratch.exec(
    "create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}',raw_app_meta_data jsonb not null default '{}');" +
      "create role anon;create role authenticated;create role service_role bypassrls;" +
      "create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);",
  );
  const { MIGRATIONS } = require("./support/pgrest.cjs");
  for (const file of MIGRATIONS) await scratch.exec(fs.readFileSync(path.join(__dirname, "..", "migrations", file), "utf8"));
  await scratch.exec(down);
  const tables = (await scratch.query("select table_name from information_schema.tables where table_schema='public' and table_name='pre_race_broadcast_receipts'")).rows;
  const kinds = (await scratch.query("select kind from notification_kinds where kind in ('pre_race_followed','pre_race_community')")).rows;
  assert.equal(tables.length, 0);
  assert.equal(kinds.length, 0);
  await scratch.close();

  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-pre-race-alerts-migration.yml"), "utf8");
  assert.match(workflow, /workflow_dispatch/);
  assert.equal(workflow.includes("push:"), false);
  assert.match(workflow, /202612300008_pre_race_alerts\.sql/);
  assert.match(workflow, /202612300008_pre_race_alerts\.down\.sql/);
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assertFiles("apply", filesFor("apply").map((name) => path.join(__dirname, "..", "migrations", name)));
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertChecks("rollback", []);
});
