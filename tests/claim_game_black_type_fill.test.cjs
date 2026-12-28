const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const gather = require("../dist/lib/claimValueGather");
const fill = require("../dist/lib/claimGameBlackTypeFill");
const pedigree = require("../dist/lib/claimPedigreeEnrich");

let database, db, today, soon, later;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 1);
  later = game.addDays(today, 8);
});

after(async () => {
  gather.setClaimValueFetch(null);
  if (database) await database.close();
});

function pedigreeHtml(name, sex, year, record, ancestors, black) {
  const rows = [
    "<td>fresh look</td>",
    `<td>${name} (USA) b. ${sex}, ${year}</td>`,
    `<td>${record} ( CLOSE )</td>`,
    ...ancestors.map((item) => `<td>${item} (USA)</td>`),
    black ? `<td>${black}</td>` : "",
    "<td>Family Summary</td>",
  ].filter(Boolean);
  return `<table><tr>${rows.join("</tr><tr>")}</tr></table>`;
}

async function entry(date, race, horse, dam) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, sire, dam, scratched)
     values ('gallops', $1, 'gulfstream', $2, $3, $4, 'filly', 'Fill Sire', $5, false)`,
    [date, race, "gallops|" + horse.toLowerCase(), horse, dam],
  );
}

test("stored stakes finishes fill own black type and leave an unread dam unknown", async () => {
  const winner = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|fill winner', 'gallops', 'Fill Winner', '2026-11-21') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-21', 'gallops', 'belmont', 'Belmont Park', 'us', 8, 'Autumn Days Stakes', 'Stakes', '1200m', 9) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1)", [race.id, winner.id]);
  await entry(soon, 1, "Fill Winner", "Unread Dam");
  await entry(soon, 2, "Plain Runner", "Unread Dam");

  const result = await fill.fillClaimGameBlackType({ fetchPages: false });
  assert.equal(result.targets >= 2, true);
  const rows = (await db.query("select horse_name, own_stakes_winner, own_stakes_placed, dam_stakes_winner, dam_stakes_placed, own_black_type_text from claim_game_horse_black_type order by horse_name")).rows;
  const won = rows.find((row) => row.horse_name === "Fill Winner");
  const plain = rows.find((row) => row.horse_name === "Plain Runner");
  assert.equal(won.own_stakes_winner, true);
  assert.match(String(won.own_black_type_text), /Autumn Days Stakes/);
  assert.equal(won.dam_stakes_winner, null);
  assert.equal(won.dam_stakes_placed, null);
  assert.equal(plain, undefined);
});

test("a stored FormFav recent start counts, and a stakes entry with no finish does not", async () => {
  await entry(soon, 3, "Recent Stakes", "Quiet Mare");
  await entry(soon, 4, "Entered Only", "Quiet Mare");
  await db.query(
    `insert into formfav_snapshots (source_endpoint, entity_key, race_date, payload_hash, payload)
     values ('/form', 'soon|gulfstream|3', $1, $2, $3::jsonb)`,
    [soon, "a".repeat(64), JSON.stringify({
      runners: [
        {
          name: "Recent Stakes",
          recentStarts: [{ date: "2026-11-02", raceName: "Test Stakes", raceClass: "Stakes", position: 2 }],
        },
        {
          name: "Entered Only",
          recentStarts: [{ date: "2026-12-01", raceName: "Remsen Stakes", raceClass: "Stakes" }],
        },
      ],
    })],
  );
  await fill.fillClaimGameBlackType({ fetchPages: false });
  const recent = (await db.query("select own_stakes_placed, own_black_type_text from claim_game_horse_black_type where horse_key = 'recent stakes'")).rows[0];
  const entered = (await db.query("select horse_name from claim_game_horse_black_type where horse_key = 'entered only'")).rows[0];
  assert.equal(recent.own_stakes_placed, true);
  assert.match(String(recent.own_black_type_text), /2nd Test Stakes/);
  assert.equal(entered, undefined);
});

test("PedigreeQuery fills first-dam black type, persists it, and a 403 stays unknown", async () => {
  await entry(soon, 5, "Cache Filly", "Career Mare");
  await entry(later, 6, "Blocked Filly", "Blocked Mare");
  const urls = [];
  gather.setClaimValueFetch(async (url) => {
    urls.push(String(url));
    const slug = decodeURIComponent(String(url).split("/").pop() || "").replace(/\+/g, " ").toLowerCase();
    if (slug === "blocked filly" || slug === "blocked mare") return new Response("no", { status: 403 });
    if (slug === "cache filly") {
      return new Response(pedigreeHtml("Cache Filly", "F", 2022, "3 sts: 1-0-0, $20,000", ["FILL SIRE", "CAREER MARE", "A", "B", "C"], null), { status: 200 });
    }
    if (slug === "career mare") {
      return new Response(pedigreeHtml("Career Mare", "M", 2014, "12 sts: 3-2-1, $90,000", ["C", "D", "E", "F", "G"], "At 3: won Test S."), { status: 200 });
    }
    return new Response("missing", { status: 404 });
  });
  pedigree.clearClaimPedigreeCache();
  const result = await fill.fillClaimGameBlackType({ fetchPages: true, gapMs: 0 });
  assert.equal(result.fetched >= 1, true);
  const filly = (await db.query("select dam_stakes_winner, dam_black_type_text, own_stakes_winner from claim_game_horse_black_type where horse_key = 'cache filly'")).rows[0];
  assert.equal(filly.dam_stakes_winner, true);
  assert.match(String(filly.dam_black_type_text), /Test S/);
  assert.equal(filly.own_stakes_winner, false);
  const cached = (await db.query("select dam_black_type, dam_checked from claim_game_pedigree_cache where name_key = 'cache filly'")).rows[0];
  assert.equal(cached.dam_black_type, true);
  const blocked = (await db.query("select horse_name from claim_game_horse_black_type where horse_key = 'blocked filly'")).rows[0];
  assert.equal(blocked, undefined);
  gather.setClaimValueFetch(null);
});

test("soonest races are filled first when a limit is set", async () => {
  await entry(later, 7, "Later Horse", "Later Dam");
  await entry(soon, 8, "Soon Horse", "Soon Dam");
  const seen = [];
  gather.setClaimValueFetch(async (url) => {
    seen.push(decodeURIComponent(String(url).split("/").pop() || "").replace(/\+/g, " "));
    return new Response("missing", { status: 404 });
  });
  await fill.fillClaimGameBlackType({ fetchPages: true, gapMs: 0 });
  const soonAt = seen.findIndex((name) => name === "soon horse");
  const laterAt = seen.findIndex((name) => name === "later horse");
  assert.equal(soonAt >= 0 && laterAt >= 0 && soonAt < laterAt, true);
  gather.setClaimValueFetch(null);
});

test("the fill workflow is manual and does not call FormFav or Gemini", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/claim-game-black-type-fill.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.match(text, /202612290004_claim_game_pedigree_cache\.sql/);
  assert.match(text, /202612290005_claim_game_dam_lookup\.sql/);
  assert.match(text, /scripts\/fill-claim-game-black-type\.cjs/);
  assert.doesNotMatch(text, /FORMFAV_API_KEY/);
  assert.doesNotMatch(text, /GEMINI_API_KEY|generateContent/);
  assert.doesNotMatch(text, /\bpm2\b/);
});
