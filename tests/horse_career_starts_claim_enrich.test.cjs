// Claim Game career-start reads must match the real horse_career_starts schema.
// Production Postgres logs `column horse_career_starts.race_name does not exist`
// when a select asks for race_name. The table stores race_date, race_number, and race_type.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const enrich = require("../dist/lib/claimPickEnrich");
const { supabase } = require("../dist/lib/supabase");

let database;
let db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
});

after(async () => {
  if (database) await database.close();
});

function baseEntry(overrides = {}) {
  return {
    horseName: "Stakes Filly",
    sire: "City of Light",
    dam: "Boldest Vow",
    sex: "filly",
    age: 4,
    claimingPrice: 20000,
    raceDate: "2026-12-26",
    formfavCode: "gallops",
    ownBlackType: null,
    ownBlackTypeText: null,
    ownStakesWinner: null,
    ownStakesPlaced: null,
    value: null,
    ...overrides,
  };
}

test("horse_career_starts schema has race_type, race_number, and race_date, and no race_name", async () => {
  const { rows } = await db.query(
    `select column_name
       from information_schema.columns
      where table_schema = 'public' and table_name = 'horse_career_starts'
      order by column_name`,
  );
  const columns = rows.map((row) => row.column_name);
  assert.ok(columns.includes("race_date"));
  assert.ok(columns.includes("race_number"));
  assert.ok(columns.includes("race_type"));
  assert.equal(columns.includes("race_name"), false);

  await assert.rejects(
    () => db.query("select race_name from horse_career_starts limit 1"),
    /race_name/,
  );
  await db.query(`select ${enrich.CLAIM_CAREER_START_COLUMNS} from horse_career_starts limit 1`);
});

test("claimPickEnrich source never selects horse_career_starts.race_name", () => {
  const source = fs.readFileSync("src/lib/claimPickEnrich.ts", "utf8");
  assert.doesNotMatch(source, /,\s*race_name/);
  assert.doesNotMatch(source, /row\.race_name/);
  assert.doesNotMatch(source, /START_COLUMNS_NAMED/);
  assert.match(source, /CLAIM_CAREER_START_COLUMNS/);
  assert.match(source, /race_type/);
});

test("enrichClaimPickCards reads horse_career_starts without race_name and grades stakes from race_type", async () => {
  await db.query("delete from horse_career_starts");
  await db.query(
    `insert into horse_career_starts
      (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, rating)
     values
      ('gallops|stakes filly', 'Stakes Filly', 'sporting_life', '2025-11-01', 'Churchill Downs', 'churchill-downs', 8, 'Cardinal S. [G3]', 2, 92),
      ('gallops|claimer', 'Claimer', 'sporting_life', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming', 3, 78)`,
  );

  const selects = [];
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "horse_career_starts") return query;
    const originalSelect = query.select.bind(query);
    query.select = (fields = "*", options = {}) => {
      selects.push(String(fields));
      return originalSelect(fields, options);
    };
    return query;
  };

  const stakes = baseEntry();
  const claimer = baseEntry({
    horseName: "Claimer",
    sex: "gelding",
    sire: "Gun Runner",
    dam: "Take Charge Brandi",
  });

  try {
    await enrich.enrichClaimPickCards([stakes, claimer]);
  } finally {
    supabase.from = originalFrom;
  }

  assert.ok(selects.length > 0, "Claim Game enrichment should read horse_career_starts");
  for (const fields of selects) {
    assert.equal(fields.includes("race_name"), false, `select asked for missing column: ${fields}`);
    for (const column of fields.split(",").map((part) => part.trim()).filter(Boolean)) {
      const { rows } = await db.query(
        `select 1
           from information_schema.columns
          where table_schema = 'public' and table_name = 'horse_career_starts' and column_name = $1`,
        [column],
      );
      assert.equal(rows.length, 1, `horse_career_starts is missing selected column ${column}`);
    }
    await db.query(`select ${fields} from horse_career_starts limit 1`);
  }

  assert.equal(stakes.ownBlackType, true);
  assert.equal(stakes.ownStakesPlaced, true);
  assert.equal(stakes.pickCard.ownStakesPlaced, true);
  assert.equal(claimer.ownBlackType, false);
  assert.equal(claimer.ownStakesWinner, false);
  assert.equal(claimer.ownStakesPlaced, false);
});
