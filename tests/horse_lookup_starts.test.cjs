const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const { parseLookupJson } = require("../dist/lib/horsePublicLookupParse");
const { saveLookupFacts } = require("../dist/lib/horseCareerStore");
const { supabase } = require("../dist/lib/supabase");

const horseId = "0162226a-4f78-4e28-ba1d-8db635c7fb09";
const ownerId = "0162226a-4f78-4e28-ba1d-8db635c7fb01";
const cite = { label: "Public race record", url: "https://www.bloodhorse.com/horse/shanghai-tariff" };
let database;
let db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,'tariff@example.test')", [ownerId]);
  await db.query(
    `insert into owner_horses(id,owner_id,name,breed,sex,foaled_year,sire,dam,status)
     values($1,$2,'Shanghai Tariff','Thoroughbred','mare',2015,'Shanghai Bobby','Star White','retired')
     on conflict (id) do nothing`,
    [horseId, ownerId],
  );
  await db.query(
    `insert into horse_career_summaries(owner_horse_id,starts,wins,seconds,thirds,earnings_cents,source_kind,source_label,citations)
     values($1,23,6,6,3,42694500,'owner','Owner-provided','[]'::jsonb)
     on conflict (owner_horse_id) do update set source_kind='owner', starts=23, wins=6`,
    [horseId],
  );
  await db.query(
    `insert into horse_public_profiles(owner_horse_id,source_kind) values($1,'owner')
     on conflict (owner_horse_id) do update set source_kind='owner'`,
    [horseId],
  );
});

after(async () => {
  await database.close();
});

test("Shanghai Tariff lookup keeps cited starts and drops Equibase or uncited rows", () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White", foalYear: 2015, citations: [cite] },
    career: { starts: 23, wins: 6, seconds: 6, thirds: 3, earnings: 426945, citations: [cite] },
    starts: [
      { date: "2018-06-02", track: "Churchill Downs", raceNumber: 7, finish: 1, raceType: "Stakes", citations: [cite] },
      { date: "2018-07-04", track: "Ellis Park", raceNumber: 8, finish: 2, citations: [{ label: "Equibase", url: "https://www.equibase.com/profiles/Results.cfm?type=Horse" }] },
      { date: "2018-08-01", track: "Ellis Park", finish: 3, citations: [cite] },
      { date: "2018-09-01", track: "Keeneland", raceNumber: 4, finish: 1 },
    ],
  }));
  assert.ok(facts);
  assert.equal(facts.starts.length, 1);
  assert.equal(facts.starts[0].track, "Churchill Downs");
  assert.equal(facts.starts[0].raceNumber, 7);
  assert.equal(facts.starts[0].citations[0].url, cite.url);
});

test("a successful Shanghai Tariff lookup saves starts without replacing the owner summary", async () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White", citations: [cite] },
    career: { starts: 23, wins: 6, seconds: 6, thirds: 3, earnings: 426945, citations: [cite] },
    starts: [
      { date: "2018-06-02", track: "Churchill Downs", raceNumber: 7, finish: 1, citations: [cite] },
      { date: "2019-05-04", track: "Churchill Downs", raceNumber: 5, finish: 3, citations: [cite] },
    ],
  }));
  await saveLookupFacts(
    { id: horseId, name: "Shanghai Tariff", breed: "Thoroughbred" },
    facts,
    "public_web",
  );
  const summary = await db.query("select starts, wins, source_kind from horse_career_summaries where owner_horse_id=$1", [horseId]);
  assert.equal(summary.rows[0].source_kind, "owner");
  assert.equal(Number(summary.rows[0].starts), 23);
  assert.equal(Number(summary.rows[0].wins), 6);
  const starts = await db.query(
    "select horse_key, race_date, track_name, race_number, finish_position, source, source_url from horse_career_starts where horse_name='Shanghai Tariff' order by race_date",
  );
  assert.equal(starts.rows.length, 2);
  assert.equal(starts.rows[0].horse_key, "gallops|shanghai tariff");
  assert.equal(starts.rows[0].source, "public_web");
  assert.equal(starts.rows[0].source_url, cite.url);
  assert.equal(Number(starts.rows[0].finish_position), 1);
});

test("horse backfill workflow waits for deploy and starts a locked background run", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/run-horse-backfill.yml"), "utf8");
  const trigger = fs.readFileSync(path.join(__dirname, "..", "ops/run-horse-backfill.txt"), "utf8");
  assert.match(workflow, /ops\/run-horse-backfill\.txt/);
  assert.match(workflow, /deploy-production/);
  assert.match(workflow, /deploy\.yml/);
  assert.match(workflow, /nohup node scripts\/horse-public-backfill\.cjs/);
  assert.match(workflow, /horse-public-backfill\.lock/);
  assert.match(workflow, /horse-public-backfill\.log/);
  assert.match(trigger, /^\d{4}-\d{2}-\d{2}T/);
});
