const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const enrich = require("../dist/lib/entriesEnrich");
const gather = require("../dist/lib/claimValueGather");
const pedigree = require("../dist/lib/claimPedigreeEnrich");

const jay = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, admin, today, soon, later, fillyFoaled, expectedFillySex;

// Claim Game age is the race year minus the foaled year. Fillies stay fillies through age 4.
function femaleSexForRace(foaledYear, raceDate) {
  const age = Number(String(raceDate).slice(0, 4)) - foaledYear;
  return age >= 5 ? "mare" : "filly";
}

// Pedigree enrich uses the UTC calendar year, not the race date.
function femaleSexForUtcYear(foaledYear, now = new Date()) {
  const age = now.getUTCFullYear() - foaledYear;
  return age >= 5 ? "mare" : "filly";
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  later = game.addDays(today, 10);
  // Keep these three at age 3 on the race date, including when today+2 crosses into January.
  fillyFoaled = Number(soon.slice(0, 4)) - 3;
  expectedFillySex = femaleSexForRace(fillyFoaled, soon);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-board@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-board@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-board@example.test", displayName: "Jay Admin", role: "admin", email: "jay-board@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  await db.query(`
    create table if not exists public.entries_ahead_cards (
      race_date date not null,
      code text not null check (code in ('gallops', 'harness', 'greyhounds')),
      track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
      country text not null check (country in ('us', 'ca')),
      track_name text not null,
      races jsonb not null check (jsonb_typeof(races) = 'array'),
      fetched_at timestamptz not null default now(),
      primary key (race_date, code, track_slug)
    )
  `);

  const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Test Sale', 'test-sale', 'TB') returning id")).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'TB', 'mixed-26', 'Winter Mixed', 2026, 'test') returning id",
    [house],
  )).rows[0].id;
  await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, sire, dam, damsire, name_key, dam_key, family_black_type, dam_produce)
     values ($1, 'TB', '7', 7, 'Stakes Mare', 'mare', 'Broodmare Sire', 'Second Dam', 'Third Sire', 'stakes mare', 'second dam', $2::jsonb, $3::jsonb)`,
    [sale, JSON.stringify(["Won the Test Stakes"]), JSON.stringify({ stakes: true })],
  );

  async function card(slug, date, number, fields) {
    await db.query(
      `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, country, status)
       values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, 'us', 'open')`,
      [date, slug, number, fields.track, fields.name || null, fields.raceClass || null, fields.conditions || null, fields.claiming || null],
    );
  }
  async function entry(slug, date, number, horse) {
    await db.query(
      `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, trainer_name, jockey_name)
       values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10, $11)`,
      [date, slug, number, horse.key, horse.name, horse.sex || null, horse.age || null, horse.sire || null, horse.dam || null, horse.trainer || null, horse.jockey || null],
    );
  }

  await card("gulfstream", soon, 1, { track: "Gulfstream Park", raceClass: "Claiming $10,000", claiming: "$10,000" });
  await entry("gulfstream", soon, 1, { key: "gallops|form dam filly", name: "Form Dam Filly", sire: "Form Sire", dam: "Stakes Mare", trainer: "Form Trainer", jockey: "Form Jockey" });
  await db.query(
    "insert into racing_horses (name, sex, sire, dam, dam_sire, foaled_year) values ('Form Dam Filly', 'filly', 'Form Sire', 'Stakes Mare', 'Broodmare Sire', $1)",
    [fillyFoaled],
  );

  for (let race = 1; race <= 12; race += 1) {
    await card("delta-downs", soon, race, { track: "Delta Downs", raceClass: "Claiming", claiming: "$10,000" });
  }
  for (let index = 0; index < 25; index += 1) {
    const sire = index % 2 === 0 ? "Zoom Sire" : "Other Sire";
    await entry("delta-downs", soon, (index % 12) + 1, {
      key: "gallops|page runner " + index,
      name: "Page Runner " + index,
      sex: "gelding",
      age: 4,
      sire,
      dam: "Page Dam",
    });
  }
  await card("delta-downs", soon, 13, { track: "Delta Downs", raceClass: "Allowance", name: "Allowance" });
  await entry("delta-downs", soon, 13, { key: "gallops|open horse", name: "Open Horse", sex: "horse", age: 5, sire: "Open Sire", dam: "Open Dam" });
  await card("delta-downs", later, 1, { track: "Delta Downs", raceClass: "Claiming", claiming: "$8,000" });
  await entry("delta-downs", later, 1, { key: "gallops|later runner", name: "Later Runner", sex: "gelding", age: 4, sire: "Later Sire", dam: "Later Dam" });

  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id")).rows[0].id;
  const day = (await db.query("insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id", [track, soon])).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, name, conditions, claiming_price, purse, status) values ($1, 2, 'claiming', 'Claiming', 'CLM 15000', 15000, 22000, 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horse = (await db.query(
    "insert into racing_horses (name, sex, sire, dam, dam_sire, foaled_year) values ('Race Dam Filly', 'filly', 'Race Sire', 'Stakes Mare', 'Broodmare Sire', $1) returning id",
    [fillyFoaled],
  )).rows[0].id;
  await db.query("insert into racing_runners (race_id, horse_id, program_number, post_position, claiming_price, morning_line) values ($1, $2, '3', 3, 15000, '5-2')", [race, horse]);
  await db.query("insert into racing_horses (name, sex, sire, dam, foaled_year) values ('Ahead Dam Filly', 'filly', 'Ahead Sire', 'Stakes Mare', $1)", [fillyFoaled]);

  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'parx-racing', 'us', 'Parx Racing', $2::jsonb)`,
    [soon, JSON.stringify([{
      number: 4,
      name: "Claiming",
      raceClass: "Claiming $8,000",
      claimingPrice: 8000,
      runners: [
        { name: "Ahead Dam Filly", sire: "Ahead Sire", dam: "Stakes Mare", scratched: false, claimingPrice: 8000, trainer: "Ahead Trainer", jockey: "Ahead Jockey", owner: "Ahead Owner" },
        {
          name: "Hot Gelding",
          sire: "Hot Sire",
          dam: "Hot Dam",
          sex: "gelding",
          scratched: false,
          claimingPrice: 20000,
          ownBlackType: true,
          ownBlackTypeText: "Won the Hot Stakes",
          trainer: "Hot Trainer",
          jockey: "Hot Jockey",
          owner: "Hot Owner",
          morningLine: "2-1",
          postPosition: 4,
        },
      ],
    }])],
  );
});

after(async () => {
  gather.setClaimValueFetch(null);
  pedigree.clearClaimPedigreeCache();
  game.clearClaimBoardCache();
  delete process.env.CLAIM_BOARD_CACHE;
  auth.destroySession(admin);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin } });
  return { status: response.status, data: await response.json() };
}

function boardEntries(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries || []);
  const seen = new Set(valued.map((entry) => entry.horseName));
  const rest = (board.tiers || []).flatMap((tier) => tier.entries || []).filter((entry) => !seen.has(entry.horseName));
  return [...valued, ...rest];
}

function findEntry(board, horseName) {
  return boardEntries(board).find((entry) => entry.horseName === horseName);
}

test("stored runner facts read the dam catalog and keep horses past the old 160 cap", async () => {
  await db.query("insert into racing_horses (name, sex, sire, dam) values ('Cap Horse 160', 'gelding', 'Cap Sire', 'Cap Dam')");
  const names = Array.from({ length: 161 }, (_, index) => (index === 160 ? "Cap Horse 160" : "Missing Horse " + index));
  const facts = await enrich.storedRunnerFacts(names.map((name) => ({ name, sire: "Cap Sire" })));
  assert.equal(facts.get("cap horse 160").sex, "gelding");
  const damFacts = await enrich.storedRunnerFacts([{ name: "Uncataloged Filly", sire: "Any Sire", dam: "Stakes Mare" }]);
  const filly = damFacts.get("uncataloged filly");
  assert.equal(filly.damBlackType, true);
  assert.match(filly.damBlackTypeText, /Test Stakes/);
  assert.equal(filly.damSire, "Broodmare Sire");
});

test("the board pages, filters by sire, sorts hottest first, and joins dam black type on every source", async () => {
  game.clearClaimBoardCache();
  const page10 = await call("/api/claim-game/board?limit=10&offset=0");
  assert.equal(page10.status, 200, JSON.stringify(page10.data).slice(0, 300));
  assert.equal(boardEntries(page10.data).length, 10);
  assert.equal(page10.data.limit, 10);
  assert.equal(page10.data.offset, 0);
  assert.equal(page10.data.total, page10.data.totalCount);
  assert.equal(page10.data.hasMore, true);
  assert.equal(page10.data.total > 20, true);
  const page15 = await call("/api/claim-game/board?limit=15&offset=10");
  assert.equal(boardEntries(page15.data).length, 15);
  assert.equal(page15.data.limit, 15);
  assert.equal(page15.data.offset, 10);
  assert.equal(page15.data.hasMore, page15.data.offset + page15.data.limit < page15.data.total);
  const page20 = await call("/api/claim-game/board?limit=20&offset=0");
  assert.equal(boardEntries(page20.data).length, 20);
  assert.equal(page20.data.limit, 20);
  assert.equal(page20.data.hasMore, true);
  const defaults = await call("/api/claim-game/board");
  assert.equal(defaults.data.limit, 20);
  assert.equal(defaults.data.offset, 0);
  assert.equal(defaults.data.sort || defaults.data.filters.sort, "hottest");

  assert.equal(Array.isArray(page10.data.availableSires), true);
  assert.deepEqual(page10.data.availableSires, [...page10.data.availableSires].sort((a, b) => a.localeCompare(b)));
  assert.equal(page10.data.availableSires.includes("Zoom Sire"), true);
  assert.equal(page10.data.availableSires.includes("Other Sire"), true);
  const bySire = await call("/api/claim-game/board?sire=zoom&limit=50");
  assert.equal(bySire.status, 200, JSON.stringify(bySire.data).slice(0, 200));
  assert.equal(bySire.data.total > 0, true);
  assert.equal(boardEntries(bySire.data).every((entry) => /zoom/i.test(entry.sire || "")), true);
  assert.equal(bySire.data.availableSires.includes("Other Sire"), true);
  const normalized = await call("/api/claim-game/board?sire=Z.oom%20Sire&limit=50");
  assert.equal(normalized.data.total, bySire.data.total);

  const hottest = await call("/api/claim-game/board?sort=hottest&limit=50");
  const order = hottest.data.entries.map((entry) => entry.horseName);
  assert.equal(order.indexOf("Hot Gelding") < order.indexOf("Page Runner 1"), true, order.join(", "));
  assert.equal(order.indexOf("Page Runner 1") < order.indexOf("Open Horse"), true);
  const hot = findEntry(hottest.data, "Hot Gelding");
  const plain = findEntry(hottest.data, "Page Runner 1");
  assert.equal(hot.matchReasons.includes("Own black type"), true);
  assert.equal(hot.hotScore > plain.hotScore, true);
  assert.equal(hot.isClaiming, true);
  const fields = ["ownBlackType", "damBlackType", "ownBlackTypeText", "firstDamText", "classDrop", "breedingUpside", "isClaiming", "hotScore", "matchReasons", "sex", "sire", "dam", "broodmareSire", "jockey", "trainer", "owner", "postPosition", "morningLine", "raceType", "claimingPrice", "purse"];
  for (const field of fields) assert.equal(Object.prototype.hasOwnProperty.call(hot, field), true, field);
  assert.equal(Array.isArray(hot.matchReasons), true);
  assert.equal(hot.jockey, "Hot Jockey");
  assert.equal(hot.trainer, "Hot Trainer");
  assert.equal(hot.owner, "Hot Owner");
  assert.equal(hot.postPosition, 4);
  assert.equal(hot.morningLine, "2-1");

  const form = findEntry((await call("/api/claim-game/board?search=Form%20Dam%20Filly&limit=5")).data, "Form Dam Filly");
  const racing = findEntry((await call("/api/claim-game/board?search=Race%20Dam%20Filly&limit=5")).data, "Race Dam Filly");
  const ahead = findEntry((await call("/api/claim-game/board?search=Ahead%20Dam%20Filly&limit=5")).data, "Ahead Dam Filly");
  for (const entry of [form, racing, ahead]) {
    assert.equal(entry != null, true);
    assert.equal(entry.sex, expectedFillySex);
    assert.equal(entry.damBlackType, true);
    assert.match(String(entry.firstDamText || entry.damBlackTypeText), /Test Stakes/);
    assert.equal(entry.matchReasons.includes("1st-dam black type"), true);
    assert.equal(entry.broodmareSire, "Broodmare Sire");
  }
  assert.equal(form.source, "formfav");
  assert.equal(racing.source, "racing");
  assert.equal(ahead.source, "entries_ahead");
});

test("a warmed 14-day board answers a shorter window without another build", async () => {
  process.env.CLAIM_BOARD_CACHE = "on";
  game.clearClaimBoardCache();
  let cardReads = 0;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "formfav_cards") {
      const originalSelect = query.select.bind(query);
      query.select = (...args) => {
        cardReads += 1;
        return originalSelect(...args);
      };
    }
    return query;
  };
  try {
    const wide = await call("/api/claim-game/board?days=14&limit=50&search=Later%20Runner");
    assert.equal(wide.status, 200, JSON.stringify(wide.data).slice(0, 200));
    assert.equal(boardEntries(wide.data).some((entry) => entry.horseName === "Later Runner"), true);
    const afterWarm = cardReads;
    assert.equal(afterWarm > 0, true);
    const week = await call("/api/claim-game/board?days=7&limit=50&search=Later%20Runner");
    const shorter = await call("/api/claim-game/board?days=3&limit=20");
    assert.equal(week.status, 200);
    assert.equal(shorter.status, 200);
    assert.equal(cardReads, afterWarm, "shorter windows rebuilt the shared board");
    assert.equal(boardEntries(week.data).some((entry) => entry.horseName === "Later Runner"), false);
    assert.equal(week.data.total < wide.data.total || week.data.total === 0, true);
  } finally {
    supabase.from = originalFrom;
    delete process.env.CLAIM_BOARD_CACHE;
    game.clearClaimBoardCache();
  }
});

test("the pedigree enricher caches a dam once and the board shows that filly", async () => {
  function page(body) {
    return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  }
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
  const urls = [];
  // Pedigree age uses the UTC year. A hardcoded 2022 foal is a mare on Jan 1, 2027.
  const pedigreeFoaled = new Date().getUTCFullYear() - 4;
  const expectedPedigreeSex = femaleSexForUtcYear(pedigreeFoaled);
  gather.setClaimValueFetch(async (url) => {
    urls.push(String(url));
    const slug = decodeURIComponent(String(url).split("/").pop() || "").replace(/\+/g, " ").toLowerCase();
    if (slug === "mystery filly" || slug === "mystery sister") {
      return page(pedigreeHtml(slug, "F", pedigreeFoaled, "4 sts: 1-1-0, $12,000", ["ZOOM SIRE", "CATALOG DAM", "A", "B", "BROOD SI"], "At 2: won Debutante S."));
    }
    if (slug === "catalog dam") {
      return page(pedigreeHtml("Catalog Dam", "M", 2012, "11 sts: 3-2-1, $80,000", ["BROOD SI", "SECOND DAM", "C", "D", "E"], "At 4: won Test S."));
    }
    return new Response("missing", { status: 404 });
  });
  try {
    await db.query(
      `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
       values ($1, 'gallops', 'churchill-downs', 'us', 'Churchill Downs', $2::jsonb)`,
      [soon, JSON.stringify([{
        number: 6,
        name: "Claiming",
        raceClass: "Claiming $12,000",
        claimingPrice: 12000,
        runners: [{ name: "Mystery Filly", sire: "Zoom Sire", dam: "Catalog Dam", scratched: false, claimingPrice: 12000 }],
      }])],
    );
    pedigree.clearClaimPedigreeCache();
    game.clearClaimBoardCache();
    const first = await pedigree.runClaimPedigreeEnrich({ force: true });
    assert.equal(first.fetched > 0, true);
    const fact = pedigree.pedigreeFactFor("Mystery Filly", "Catalog Dam");
    assert.equal(fact.sex, expectedPedigreeSex);
    assert.equal(fact.damBlackType, true);
    assert.match(fact.damBlackTypeText, /Test S/);
    const damFetches = urls.filter((url) => /catalog\+dam/i.test(url)).length;
    assert.equal(damFetches, 1);

    await db.query(
      `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
       values ($1, 'gallops', 'keeneland', 'us', 'Keeneland', $2::jsonb)`,
      [soon, JSON.stringify([{
        number: 7,
        name: "Claiming",
        raceClass: "Claiming $12,000",
        claimingPrice: 12000,
        runners: [{ name: "Mystery Sister", sire: "Zoom Sire", dam: "Catalog Dam", scratched: false, claimingPrice: 12000 }],
      }])],
    );
    await pedigree.runClaimPedigreeEnrich({ force: true });
    assert.equal(urls.filter((url) => /catalog\+dam/i.test(url)).length, 1);

    game.clearClaimBoardCache();
    const board = await call("/api/claim-game/board?search=Mystery%20Filly&limit=5");
    const filly = findEntry(board.data, "Mystery Filly");
    assert.equal(filly != null, true, JSON.stringify(board.data).slice(0, 300));
    assert.equal(filly.sex, expectedPedigreeSex);
    assert.equal(filly.damBlackType, true);
    assert.equal(filly.matchReasons.includes("1st-dam black type"), true);
    assert.equal(filly.source, "entries_ahead");
  } finally {
    gather.setClaimValueFetch(null);
  }
});
