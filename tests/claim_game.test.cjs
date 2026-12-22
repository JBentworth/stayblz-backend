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
const valueReport = require("../dist/lib/claimGameValue");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";
const owen = "d4444444-4444-4444-8444-444444444444";
const pam = "e5555555-5555-4555-8555-555555555555";
const bex = "f6666666-6666-4666-8666-666666666666";

let database, db, server, origin, token, other, admin, owner, pro, bank;
let today, soon, recent, yesterday, ancient;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  recent = game.addDays(today, -3);
  yesterday = game.addDays(today, -1);
  ancient = game.addDays(today, -40);
  const people = [
    [ann, "ann@example.test", "Ann", "Archer"],
    [ben, "ben@example.test", "Ben", "Bishop"],
    [jay, "jay@example.test", "Jay", "Admin"],
    [owen, "owen@example.test", "Owen", "Owner"],
    [pam, "pam@example.test", "Pam", "Pro"],
    [bex, "bex@example.test", "Bex", "Bank"],
  ];
  for (const [id, email, first, last] of people) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, bank_name, test, status)
     values ($1, 'bank', 'test', 'ba_us', 'bank', '6789', 'Test Bank', true, 'active')`,
    [bex],
  );
  await db.query(
    `insert into billing_catalog (id, kind, family, name, description, amount_cents, interval, features, status, sort)
     values ('stayblz_pro', 'plan', 'pro', 'Stayblz Pro', 'Stayblz Pro.', 9900, 'month', '{pro,claim_game}', 'active', 5)`,
  );
  await db.query(
    `insert into billing_subscriptions (account_id, plan_id, family, status, amount_cents, interval)
     values ($1, 'stayblz_pro', 'pro', 'active', 9900, 'month')`,
    [pam],
  );
  const stable = (await db.query("insert into member_stables (name, owner_id) values ('Owen Barn', $1) returning id", [owen])).rows[0].id;
  await db.query(
    "insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Owen', 'owner')",
    [stable, owen],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  owner = auth.createSession({ id: owen, username: "owen@example.test", displayName: "Owen Owner", role: "member", email: "owen@example.test" });
  pro = auth.createSession({ id: pam, username: "pam@example.test", displayName: "Pam Pro", role: "member", email: "pam@example.test" });
  bank = auth.createSession({ id: bex, username: "bex@example.test", displayName: "Bex Bank", role: "member", email: "bex@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const session of [token, other, admin, owner, pro, bank]) auth.destroySession(session);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data };
}

function boardEntries(board) {
  const valued = (board.valueTiers || []).flatMap((tier) => tier.entries);
  const seen = new Set(valued.map((entry) => entry.horseName));
  const rest = board.tiers.flatMap((tier) => tier.entries).filter((entry) => !seen.has(entry.horseName));
  return [...valued, ...rest];
}

function names(board) {
  return boardEntries(board).map((entry) => entry.horseName);
}

function findEntry(board, horseName) {
  return boardEntries(board).find((entry) => entry.horseName === horseName);
}

async function card(slug, date, number, fields) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, prize_money, country, status)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, 'us', $10)`,
    [date, slug, number, fields.track, fields.name || null, fields.raceClass || null, fields.conditions || null, fields.claiming || null, fields.purse || null, fields.status || null],
  );
}

async function entry(slug, date, number, horse) {
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched)
     values ('gallops', $1, $2, $3, $4, $5, $6, $7, $8, $9, false)`,
    [date, slug, number, horse.key, horse.name, horse.sex || null, horse.age || null, horse.sire || null, horse.dam || null],
  );
}

test("claiming prices fall into the published tiers", () => {
  assert.equal(game.tierFor(14999).label, "Under $15,000");
  assert.equal(game.tierFor(15000).label, "$15,000 to $24,999");
  assert.equal(game.tierFor(24999).label, "$15,000 to $24,999");
  assert.equal(game.tierFor(25000).label, "$25,000 to $49,999");
  assert.equal(game.tierFor(49999).label, "$25,000 to $49,999");
  assert.equal(game.tierFor(50000).label, "$50,000 to $99,999");
  assert.equal(game.tierFor(99999).label, "$50,000 to $99,999");
  assert.equal(game.tierFor(100000).label, "$100,000+");
  assert.equal(game.formatMonthly(9900), "$99/month");
  assert.equal(game.claimGamePriceCents(), 9900);
});

test("complimentary access is admin, superadmin, or an allowlisted email", () => {
  const previous = process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS;
  process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS = " Jason@Stayblz.test , not-an-email, second@stayblz.test ";
  try {
    assert.deepEqual(game.complimentaryEmailList(), ["jason@stayblz.test", "second@stayblz.test"]);
    assert.equal(game.isComplimentaryClaimGame({ role: "admin" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "superadmin" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "member", platformRole: "superadmin" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "member", platformRole: "admin" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "member", email: "jason@stayblz.test" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "member", username: "SECOND@stayblz.test" }), true);
    assert.equal(game.isComplimentaryClaimGame({ role: "member", email: "member@stayblz.test" }), false);
    assert.equal(game.isComplimentaryClaimGame({ role: "member" }), false);
    assert.equal(game.isComplimentaryClaimGame(null), false);
  } finally {
    if (previous == null) delete process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS;
    else process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS = previous;
  }
});

test("status shows the Stayblz Claim Game price before first use", async () => {
  const guest = await call("/api/claim-game/status", { who: "nope" });
  assert.equal(guest.status, 401);
  const open = await call("/api/claim-game/status");
  assert.equal(open.status, 200);
  assert.equal(open.data.available, true);
  assert.equal(open.data.hasAccess, false);
  assert.equal(open.data.hasConsent, false);
  assert.equal(open.data.hasPaymentMethod, true);
  assert.equal(open.data.planName, "Stayblz Claim Game");
  assert.equal(open.data.priceCents, 9900);
  assert.equal(open.data.priceFormatted, "$99/month");
  assert.equal(open.data.interval, "month");
  assert.equal(open.data.billingReturnPath, "/billing/methods?returnTo=/claim-game");
  assert.match(open.data.consentText, /\$99\/month/);
  assert.match(open.data.consentText, /Stayblz price/);
  assert.doesNotMatch(open.data.consentText, /pass-through|Equibase fee|FormFav fee/i);
  const blocked = await call("/api/claim-game/status", { who: other });
  assert.equal(blocked.data.hasPaymentMethod, false);
  assert.equal(blocked.data.priceCents, 9900);
  const bankOnly = await call("/api/claim-game/status", { who: bank });
  assert.equal(bankOnly.data.hasPaymentMethod, true);
});

test("a missing card or US bank answers 402 and consent is stored at $99/month", async () => {
  const refused = await call("/api/claim-game/consent", { method: "POST", who: other, body: { accepted: true } });
  assert.equal(refused.status, 402);
  assert.deepEqual(refused.data, {
    error: "Add a payment method to unlock Claim Game.",
    code: "PAYMENT_METHOD_REQUIRED",
    returnTo: "/billing/methods?returnTo=/claim-game",
  });
  const boardBlocked = await call("/api/claim-game/board", { who: other });
  assert.equal(boardBlocked.status, 402);
  assert.equal(boardBlocked.data.code, "PAYMENT_METHOD_REQUIRED");
  assert.equal(boardBlocked.data.returnTo, "/billing/methods?returnTo=/claim-game");
  const needsYes = await call("/api/claim-game/consent", { method: "POST", body: {} });
  assert.equal(needsYes.status, 400);
  assert.equal(needsYes.data.code, "consent_required");
  const priced = await call("/api/claim-game/board");
  assert.equal(priced.status, 402);
  assert.equal(priced.data.code, "CONSENT_REQUIRED");
  assert.equal(priced.data.priceCents, 9900);
  assert.equal(priced.data.priceFormatted, "$99/month");
  const accepted = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.hasConsent, true);
  assert.equal(accepted.data.hasAccess, true);
  assert.equal(accepted.data.priceCents, 9900);
  await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  const rows = await db.query(
    "select user_id, consent_version, price_cents, currency, consent_text, ip_hash, user_agent from claim_game_consents where user_id=$1 order by accepted_at",
    [ann],
  );
  assert.equal(rows.rows.length, 2);
  assert.equal(rows.rows[0].consent_version, "claim-game-2026-12-17");
  assert.equal(rows.rows[0].price_cents, 9900);
  assert.equal(rows.rows[0].currency, "usd");
  assert.match(rows.rows[0].consent_text, /\$99\/month/);
  assert.match(rows.rows[0].ip_hash, /^[a-f0-9]{64}$/);
  assert.equal(rows.rows[0].user_agent, "StayblzTest/1");
});

test("the board is empty until a real claiming price is on file", async () => {
  const empty = await call("/api/claim-game/board");
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.deepEqual(empty.data.tiers, []);
  assert.match(empty.data.emptyReason, /claiming price/i);
  assert.equal(JSON.stringify(empty.data).includes("Sample"), false);
});

test("upcoming claiming entries are grouped, and historical races stay off the board", async () => {
  await db.query(
    "insert into formfav_meetings (code, race_date, slug, track, country) values ('gallops', $1, 'los-alamitos', 'Los Alamitos', 'us'), ('gallops', $2, 'los-alamitos', 'Los Alamitos', 'us')",
    [soon, recent],
  );
  await card("los-alamitos", soon, 1, { track: "Los Alamitos", name: "Claiming", raceClass: "Claiming $10,000", claiming: "$10,000", purse: "27000" });
  await entry("los-alamitos", soon, 1, { key: "gallops|fast filly", name: "Fast Filly", sex: "filly", age: 4, sire: "Real Stallion", dam: "Real Dam" });
  await entry("los-alamitos", yesterday, 1, { key: "gallops|fast filly", name: "Fast Filly", sex: "filly", age: 4, sire: "Real Stallion", dam: "Real Dam" });
  await card("los-alamitos", soon, 2, { track: "Los Alamitos", name: "Maiden Optional Claiming", raceClass: "Maiden Optional Claiming $30,000", claiming: "$30,000", conditions: "Maiden optional claiming" });
  await entry("los-alamitos", soon, 2, { key: "gallops|optional mare", name: "Optional Mare", sex: "mare", age: 5, sire: "Other Sire", dam: "Other Dam" });
  await card("los-alamitos", soon, 3, { track: "Los Alamitos", raceClass: "Claiming $75,000", claiming: "$75,000" });
  await entry("los-alamitos", soon, 3, { key: "gallops|mid claimer", name: "Mid Claimer", sex: "gelding", age: 5, sire: "Mid Sire", dam: "Mid Dam" });
  await card("delta-downs", soon, 4, { track: "Delta Downs", raceClass: "Claiming $120,000", claiming: "$120,000" });
  await entry("delta-downs", soon, 4, { key: "gallops|high claimer", name: "High Claimer", sex: "horse", age: 6, sire: "High Sire", dam: "High Dam" });
  await card("los-alamitos", soon, 5, { track: "Los Alamitos", raceClass: "Allowance", name: "Allowance" });
  await entry("los-alamitos", soon, 5, { key: "gallops|not a claimer", name: "Not A Claimer", sex: "colt", age: 3, sire: "Allowance Sire", dam: "Allowance Dam" });
  await card("los-alamitos", recent, 1, { track: "Los Alamitos", raceClass: "Allowance" });
  await entry("los-alamitos", recent, 1, { key: "gallops|recent allowance", name: "Recent Allowance", sex: "filly", age: 3, sire: "Recent Sire", dam: "Recent Dam" });
  await card("los-alamitos", ancient, 1, { track: "Los Alamitos", raceClass: "Claiming $8,000", claiming: "$8,000" });
  await entry("los-alamitos", ancient, 1, { key: "gallops|ancient runner", name: "Ancient Runner", sex: "gelding", age: 7, sire: "Old Sire", dam: "Old Dam" });

  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('LRC', 'Los Alamitos', 'US', 'quarter_horse') returning id")).rows[0].id;
  const day = (await db.query("insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id", [track, soon])).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, name, conditions, claiming_price, purse, status) values ($1, 6, 'claiming', 'Claiming', 'CLM 20000', 20000, 18000, 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horse = (await db.query(
    "insert into racing_horses (name, sex, sire, dam, dam_sire, foaled_year) values ('Cached Claimer', 'gelding', 'Cache Sire', 'Cache Dam', 'Cache Damsire', 2022) returning id",
  )).rows[0].id;
  await db.query("insert into racing_runners (race_id, horse_id, program_number, claiming_price) values ($1, $2, '1', 20000)", [race, horse]);

  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.deepEqual(board.data.tiers.map((tier) => tier.label), [
    "Under $15,000",
    "$15,000 to $24,999",
    "$25,000 to $49,999",
    "$50,000 to $99,999",
    "$100,000+",
    "Not a claiming race",
  ]);
  const listed = names(board.data);
  assert.deepEqual(listed.sort(), ["Cached Claimer", "Fast Filly", "High Claimer", "Mid Claimer", "Not A Claimer", "Optional Mare"]);
  const allowance = findEntry(board.data, "Not A Claimer");
  assert.equal(allowance.isClaiming, false);
  assert.equal(allowance.claimingLabel, "Not a claiming race");
  assert.equal(allowance.claimingPrice == null, true);
  assert.equal(listed.includes("Ancient Runner"), false);
  assert.equal(listed.includes("Recent Allowance"), false);
  const filly = findEntry(board.data, "Fast Filly");
  assert.equal(filly.sire, "Real Stallion");
  assert.equal(filly.claimingPrice, 10000);
  assert.equal(filly.reEntered, true);
  assert.match(filly.reEnteredNote, /earlier archived/i);
  assert.deepEqual(filly.notChecked, ["sales", "vet"]);
  assert.equal(filly.watchlistItem, null);
  const optional = findEntry(board.data, "Optional Mare");
  assert.equal(optional.isOptionalClaiming, true);
  assert.match(optional.optionalClaimingNote, /optional claiming/i);
  assert.match(optional.claimingLabel, /CLAIM FOR \$30,000/);
  assert.match(optional.claimingLabel, /maiden-optional tag/);
  const cached = findEntry(board.data, "Cached Claimer");
  assert.equal(cached.claimingPrice, 20000);
  assert.equal(cached.damSire, "Cache Damsire");
  assert.equal(cached.source, "racing");

  const priced = await call("/api/claim-game/board?minPrice=50000");
  assert.deepEqual(names(priced.data).sort(), ["High Claimer", "Mid Claimer"]);
  const fillies = await call("/api/claim-game/board?sex=filly");
  assert.deepEqual(names(fillies.data), ["Fast Filly"]);
  const stallion = await call("/api/claim-game/board?targetStallion=Real Stallion");
  assert.deepEqual(names(stallion.data), ["Fast Filly"]);
  const delta = await call("/api/claim-game/board?track=Delta");
  assert.deepEqual(names(delta.data), ["High Claimer"]);
  const none = await call("/api/claim-game/board?track=Nowhere");
  assert.deepEqual(none.data.tiers, []);
  assert.match(none.data.emptyReason, /match these filters/);
});

test("the board includes entries-ahead claiming horses and keeps FormFav when both exist", async () => {
  const current = await call("/api/claim-game/board");
  assert.equal(current.status, 200, JSON.stringify(current.data));
  assert.equal(current.data.updatedAt, current.data.generatedAt);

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
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'parx-racing', 'us', 'Parx Racing', $2::jsonb),
            ($1, 'gallops', 'los-alamitos', 'us', 'Los Alamitos', $3::jsonb)`,
    [
      soon,
      JSON.stringify([
        {
          number: 1,
          name: "Claiming",
          raceClass: "Claiming $12,000",
          claimingPrice: 12000,
          purse: 28000,
          startTime: "12:30 PM",
          runners: [
            { name: "Ahead Only", sire: "Ahead Sire", trainer: "Ahead Trainer", jockey: "Ahead Jockey", scratched: false, claimingPrice: 12000 },
            { name: "Scratched Ahead", sire: "Skip Sire", scratched: true, claimingPrice: 12000 },
          ],
        },
      ]),
      JSON.stringify([
        {
          number: 1,
          name: "Claiming",
          raceClass: "Claiming $10,000",
          claimingPrice: 10000,
          runners: [
            { name: "Fast Filly", sire: "Ahead Stallion", trainer: "Ahead Trainer", scratched: false, claimingPrice: 10000 },
          ],
        },
      ]),
    ],
  );

  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.data.updatedAt, board.data.generatedAt);
  const ahead = findEntry(board.data, "Ahead Only");
  assert.equal(ahead != null, true);
  assert.equal(ahead.claimingPrice, 12000);
  assert.equal(ahead.sire, "Ahead Sire");
  assert.equal(ahead.trainer, "Ahead Trainer");
  assert.equal(ahead.source, "entries_ahead");
  assert.equal(names(board.data).includes("Scratched Ahead"), false);
  const shared = findEntry(board.data, "Fast Filly");
  assert.equal(shared.sire, "Real Stallion");
  assert.equal(shared.source, "formfav");
  assert.equal(names(board.data).filter((name) => name === "Fast Filly").length, 1);

  const pool = await game.loadBoardPool(ann);
  assert.equal(pool.entries.some((entry) => entry.horseName === "Ahead Only"), true);
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(picks.data.updatedAt, picks.data.generatedAt);
  assert.equal(Array.isArray(picks.data.nearMisses), true);
});

test("an enriched entries-ahead runner carries sex, dam, and black type into Claim Game picks", async () => {
  const enrich = require("../dist/lib/entriesEnrich");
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
  await db.query(
    `insert into racing_horses (name, country, sex, sire, dam, dam_sire, foaled_year)
     values ('Stored Filly', 'US', 'filly', 'Stored Sire', 'Stored Dam', 'Stored Damsire', 2022)`,
  );
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Ahead black type') returning id",
    ["c".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price, sire, dam, dam_sire, sex, own_black_type_confirmed, own_black_type_text, first_dam)
     values ($1, 'ahead-black-filly', 'Black Filly', 'Under $10k', 1, 'Gulfstream Park', $2, 2, 8000, 'Black Sire', 'Black Dam', 'Black Damsire', 'filly', true, 'Stakes placed', '{"dam_name":"Black Dam","dam_black_type_confirmed":true,"dam_black_type_text":"Dam stakes winner"}')`,
    [report, soon],
  );
  const facts = await enrich.storedRunnerFacts(
    [
      { name: "Stored Filly", sire: "Stored Sire", dam: "Stored Dam" },
      { name: "Black Filly", sire: "Black Sire", dam: "Black Dam" },
    ],
    soon,
  );
  assert.equal(facts.get("stored filly").sex, "filly");
  assert.equal(facts.get("stored filly").dam, "Stored Dam");
  assert.equal(facts.get("stored filly").damSire, "Stored Damsire");
  assert.equal(facts.get("black filly").ownBlackType, true);
  assert.equal(facts.get("black filly").damBlackType, true);
  assert.equal(facts.get("black filly").dam, "Black Dam");
  const mismatch = await enrich.storedRunnerFacts([{ name: "Stored Filly", sire: "Other Sire", dam: "Stored Dam" }], soon);
  assert.equal(mismatch.has("stored filly"), false);
  await db.query("delete from claim_game_value_reports where id = $1", [report]);
  await db.query("delete from racing_horses where name = 'Stored Filly'");

  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'gulfstream-park', 'us', 'Gulfstream Park', $2::jsonb)`,
    [
      soon,
      JSON.stringify([
        {
          number: 4,
          name: "Claiming",
          raceClass: "Claiming $8,000",
          conditions: "Fillies & Mares | 3 Year Olds And Up",
          claimingPrice: 8000,
          runners: [
            {
              name: "Inferred Filly",
              sire: "Ahead Sire",
              dam: "Catalog Dam",
              damSire: "Catalog Sire",
              sex: null,
              scratched: false,
              claimingPrice: 8000,
              damBlackType: true,
              damBlackTypeText: "Dam stakes winner",
            },
            { name: "Open Gelding", sire: "Ahead Sire", sex: "gelding", scratched: false, claimingPrice: 8000 },
            {
              name: "Plain Filly",
              sire: "Ahead Sire",
              dam: "Plain Dam",
              damSire: "Plain Sire",
              sex: "filly",
              scratched: false,
              claimingPrice: 8000,
            },
          ],
        },
      ]),
    ],
  );

  const board = await call("/api/claim-game/board?track=Gulfstream");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  const inferred = findEntry(board.data, "Inferred Filly");
  assert.equal(inferred != null, true);
  assert.equal(inferred.sex, "filly");
  assert.equal(inferred.dam, "Catalog Dam");
  assert.equal(inferred.damSire, "Catalog Sire");
  assert.equal(inferred.source, "entries_ahead");

  const picks = await call("/api/claim-game/picks?limit=20&allowedSexes=colt_horse,filly_mare&blackType=own_or_dam");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  const names = picks.data.picks.map((pick) => pick.horseName);
  assert.equal(names.includes("Inferred Filly"), true);
  assert.equal(names.includes("Open Gelding"), false);
  assert.equal(names.includes("Plain Filly"), false);
  const pick = picks.data.picks.find((row) => row.horseName === "Inferred Filly");
  assert.equal(pick.sex, "filly");
  assert.match(String(pick.pedigree || ""), /Catalog Dam/);
  assert.match(String(pick.firstDamText || ""), /Dam stakes winner/);
});

test("a missing entries_ahead_cards table does not crash the board or picks", async () => {
  await db.query("drop table if exists public.entries_ahead_cards");
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(names(board.data).includes("Fast Filly"), true);
  assert.equal(names(board.data).includes("Ahead Only"), false);
  const picks = await call("/api/claim-game/picks?limit=20");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(Array.isArray(picks.data.picks), true);
  assert.equal(picks.data.updatedAt, picks.data.generatedAt);
});

test("watchlist notes and sales or vet checks stay on the account", async () => {
  const past = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: { horseName: "Yesterday", raceDate: yesterday, trackName: "Los Alamitos", claimingPrice: 10000 },
  });
  assert.equal(past.status, 409);
  assert.equal(past.data.code, "historical_race");
  const made = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: { horseName: "Fast Filly", raceDate: soon, trackName: "Los Alamitos", claimingPrice: 10000, sire: "Real Stallion", scoutNotes: "Like the dam line." },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const id = made.data.item.id;
  const patched = await call("/api/claim-game/watchlist/" + id, {
    method: "PATCH",
    body: { scoutNotes: "Checked the catalog.", crossNote: "Real Stallion cross", salesChecked: true, alertBeforePost: true },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.item.scoutNotes, "Checked the catalog.");
  assert.equal(patched.data.item.salesChecked, true);
  assert.equal(patched.data.item.alertBeforePost, true);
  const listed = await call("/api/claim-game/watchlist");
  assert.equal(listed.data.items.length, 1);
  const board = await call("/api/claim-game/board?sex=filly");
  const filly = findEntry(board.data, "Fast Filly");
  assert.deepEqual(filly.notChecked, ["vet"]);
  assert.equal(filly.watchlistItem.scoutNotes, "Checked the catalog.");
  const hidden = await call("/api/claim-game/watchlist/" + id, { method: "PATCH", who: pro, body: { scoutNotes: "nope" } });
  assert.equal(hidden.status, 402);
  const removed = await call("/api/claim-game/watchlist/" + id, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.deleted, true);
  const afterDelete = await call("/api/claim-game/watchlist");
  assert.deepEqual(afterDelete.data.items, []);
});

test("the scouting profile stores alert hooks", async () => {
  const saved = await call("/api/claim-game/profile", {
    method: "PUT",
    body: { minClaimPrice: 10000, maxClaimPrice: 50000, sexFilter: "filly", targetStallion: "Real Stallion", tracks: ["Los Alamitos"], notifyOnMatch: true, notifyBeforePost: true },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.profile.notifyOnMatch, true);
  assert.deepEqual(saved.data.profile.tracks, ["Los Alamitos"]);
  const read = await call("/api/claim-game/profile");
  assert.equal(read.data.profile.targetStallion, "Real Stallion");
  assert.equal(read.data.profile.notifyBeforePost, true);
});

test("Danny can publish one brief and a full Claimers Report", async () => {
  const member = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: other,
    body: { horseName: "Nope", raceDate: soon, trackName: "Los Alamitos", claimingPrice: 10000 },
  });
  assert.equal(member.status, 403);
  assert.equal(member.data.code, "scout_brief_forbidden");
  const past = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: admin,
    body: { horseName: "Yesterday", raceDate: yesterday, trackName: "Los Alamitos", claimingPrice: 10000 },
  });
  assert.equal(past.status, 409);
  assert.equal(past.data.code, "historical_race");
  const one = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: admin,
    body: {
      horseName: "Fast Filly",
      raceDate: soon,
      trackName: "Los Alamitos",
      claimingPrice: 10000,
      sire: "Real Stallion",
      summaryNotes: "Pedigree note from Danny.",
      crossNotes: "Real Stallion cross checked.",
      scoutAgentName: "Danny",
    },
  });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  assert.equal(one.data.briefs[0].summaryNotes, "Pedigree note from Danny.");
  assert.equal(one.data.briefs[0].scoutAgentName, "Danny");
  assert.equal(one.data.briefs[0].reviewStatus, "new");
  assert.equal(one.data.report, null);
  const enriched = findEntry((await call("/api/claim-game/board?sex=filly")).data, "Fast Filly");
  assert.equal(enriched.summaryNotes, "Pedigree note from Danny.");
  assert.equal(enriched.crossNotes, "Real Stallion cross checked.");
  assert.equal(enriched.scoutAgentName, "Danny");

  const report = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: admin,
    body: {
      report: {
        reportDate: today,
        title: "Entries & Results Claimers Report",
        scoutAgentName: "Danny",
        totalRacesScanned: 12,
        totalHorsesScanned: 80,
        claimersFound: 2,
        status: "published",
        summaryMd: "Two upcoming claimers from the stored cards.",
      },
      briefs: [
        { horseName: "Bulk One", raceDate: soon, trackName: "Los Alamitos", claimingPrice: 18000, sire: "Bulk Sire" },
        { horseName: "Bulk Two", raceDate: soon, trackName: "Delta Downs", claimingPrice: 110000, summaryNotes: "Published by Danny." },
      ],
    },
  });
  assert.equal(report.status, 201, JSON.stringify(report.data));
  assert.equal(report.data.count, 2);
  assert.equal(report.data.report.totalRacesScanned, 12);
  assert.equal(report.data.report.totalHorsesScanned, 80);
  assert.equal(report.data.report.claimersFound, 2);
  assert.equal(report.data.report.scoutAgentName, "Danny");
  assert.equal(report.data.report.review.new, 2);
  const board = await call("/api/claim-game/board");
  assert.equal(names(board.data).includes("Bulk One"), true);
  assert.equal(findEntry(board.data, "Bulk Two").summaryNotes, "Published by Danny.");
  assert.equal(findEntry(board.data, "Bulk Two").source === "formfav" || findEntry(board.data, "Bulk Two").source === "scout_brief", true);

  const draft = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: admin,
    body: {
      report: { title: "Draft pass", status: "draft", totalRacesScanned: 1, totalHorsesScanned: 1, claimersFound: 1 },
      briefs: [{ horseName: "Hidden Draft", raceDate: soon, trackName: "Los Alamitos", claimingPrice: 22000 }],
    },
  });
  assert.equal(draft.status, 201);
  assert.equal(draft.data.briefs[0].published, false);
  assert.equal(names((await call("/api/claim-game/board")).data).includes("Hidden Draft"), false);

  const reports = await call("/api/claim-game/reports", { who: admin });
  assert.equal(reports.status, 200);
  const published = reports.data.reports.find((row) => row.title === "Entries & Results Claimers Report");
  assert.equal(published.totalHorsesScanned, 80);
  assert.equal(published.review.new, 2);
  assert.equal((await call("/api/claim-game/reports")).status, 403);

  const briefId = report.data.briefs[0].id;
  const patched = await call("/api/claim-game/scout-briefs/" + briefId, {
    method: "PATCH",
    who: admin,
    body: { reviewStatus: "shortlisted", managerNotes: "Jason wants this one.", crossNotes: "Updated cross.", published: false },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.brief.reviewStatus, "shortlisted");
  assert.equal(patched.data.brief.managerNotes, "Jason wants this one.");
  assert.equal(patched.data.brief.published, false);
  assert.equal(names((await call("/api/claim-game/board")).data).includes("Bulk One"), false);
  const afterPatch = await call("/api/claim-game/reports", { who: admin });
  const again = afterPatch.data.reports.find((row) => row.title === "Entries & Results Claimers Report");
  assert.equal(again.review.shortlisted, 1);
  assert.equal(again.review.new, 1);
  const removed = await call("/api/claim-game/scout-briefs/" + briefId, { method: "DELETE", who: admin });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.deleted, true);
  const gone = await call("/api/claim-game/reports", { who: admin });
  assert.equal(gone.data.reports.find((row) => row.title === "Entries & Results Claimers Report").review.shortlisted, 0);

  const byOwner = await call("/api/claim-game/scout-briefs", {
    method: "POST",
    who: owner,
    body: { horseName: "Owner Brief", raceDate: soon, trackName: "Delta Downs", claimingPrice: 16000 },
  });
  assert.equal(byOwner.status, 201, JSON.stringify(byOwner.data));
  assert.equal(byOwner.data.briefs[0].horseName, "Owner Brief");
});

test("the entries scan returns upcoming and recent horses in one response", async () => {
  const blocked = await call("/api/claim-game/entries-scan");
  assert.equal(blocked.status, 403);
  const scan = await call("/api/claim-game/entries-scan", { who: admin });
  assert.equal(scan.status, 200, JSON.stringify(scan.data));
  assert.equal(scan.data.truncated, false);
  assert.equal(scan.data.from < today && scan.data.through > today, true);
  const horses = scan.data.horses.map((horse) => horse.horseName);
  assert.equal(horses.includes("Fast Filly"), true);
  assert.equal(horses.includes("Not A Claimer"), true);
  assert.equal(horses.includes("Recent Allowance"), true);
  assert.equal(horses.includes("Ancient Runner"), false);
  assert.equal(scan.data.races.some((race) => race.isClaiming === true && race.claimingPrice === 10000), true);
  assert.equal(scan.data.meetings.some((meeting) => meeting.trackName === "Los Alamitos"), true);
  assert.equal(JSON.stringify(scan.data).includes("Sample Horse"), false);
});

test("the board, picks, and entries scan stay in sync with live upcoming entries", async () => {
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
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_name, race_class, conditions, claiming, prize_money, country, distance, start_time, details)
     values ('gallops', $1, 'gulfstream-park', 7, 'Gulfstream Park', 'Claiming', 'Claiming $16,000', 'Claiming', '$16,000', '40000', 'us', '6 furlongs', $2, '{"surface":"Dirt"}')`,
    [soon, soon + "T18:00:00Z"],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, program, details)
     values ('gallops', $1, 'gulfstream-park', 7, 'gallops|live sync', 'Live Sync', 'colt', 4, 'Sync Sire', 'Sync Dam', false, 4, '{"morningLine":"5/2","owner":"Sync Owner"}')`,
    [soon],
  );
  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id")).rows[0].id;
  const day = (await db.query("insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id", [track, soon])).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, race_type, name, conditions, claiming_price, purse, post_time, distance_value, distance_unit, surface, status) values ($1, 7, 'claiming', 'Claiming', 'Claiming $16,000', 16000, 40000, '13:05', 6, 'furlongs', 'dirt', 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horse = (await db.query(
    "insert into racing_horses (name, country, sex, sire, dam, foaled_year) values ('Live Sync', 'US', 'colt', 'Sync Sire', 'Sync Dam', 2022) returning id",
  )).rows[0].id;
  const ownerId = (await db.query("insert into racing_people (name, kind) values ('Sync Owner', 'owner') returning id")).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, post_position, owner_id, morning_line, claiming_price) values ($1, $2, '4', 4, $3, '5-2', 16000)",
    [race, horse, ownerId],
  );
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'gulfstream-park', 'us', 'Gulfstream Park', $2::jsonb)`,
    [
      soon,
      JSON.stringify([
        {
          number: 7,
          name: "Claiming",
          raceClass: "Claiming $16,000",
          distance: "6 furlongs",
          surface: "Dirt",
          purse: 40000,
          claimingPrice: "$16,000",
          startTime: "1:05 PM",
          runners: [
            { name: "Live Sync", number: 4, sire: "Ahead Sire", trainer: "Sync Trainer", jockey: "Sync Jockey", owner: "Other Owner", morningLine: "8/1", scratched: false, claimingPrice: 16000 },
            { name: "Scratched Sync", number: 5, scratched: true, claimingPrice: 16000 },
          ],
        },
        {
          number: 8,
          name: "Allowance",
          raceClass: "Allowance",
          conditions: "Allowance",
          distance: "1 mile",
          surface: "Turf",
          purse: 50000,
          runners: [
            { name: "Open Allowance", number: 2, sire: "Open Sire", dam: "Open Dam", trainer: "Open Trainer", jockey: "Open Jockey", owner: "Open Owner", morningLine: "3/1", scratched: false },
          ],
        },
        {
          number: 9,
          name: "Claiming",
          raceClass: "Claiming",
          distance: "5 furlongs",
          surface: "Dirt",
          claimingPrice: "$22,000",
          runners: [{ name: "Dollar Claimer", number: 6, trainer: "Dollar Trainer", morningLine: "4/1", scratched: false }],
        },
        {
          number: 10,
          name: "Maiden Claiming",
          raceClass: "$9,000 Maiden Claiming",
          runners: [{ name: "Text Claimer", number: 1, scratched: false }],
        },
      ]),
    ],
  );

  const board = await call("/api/claim-game/board?track=Gulfstream");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.data.totalEntries > 0, true);
  const liveNames = names(board.data);
  assert.equal(liveNames.filter((name) => name === "Live Sync").length, 1);
  assert.equal(liveNames.includes("Open Allowance"), true);
  assert.equal(liveNames.includes("Dollar Claimer"), true);
  assert.equal(liveNames.includes("Text Claimer"), true);
  assert.equal(liveNames.includes("Scratched Sync"), false);
  assert.equal(liveNames.includes("Fast Filly"), false);
  const live = findEntry(board.data, "Live Sync");
  assert.equal(live.source, "formfav");
  assert.equal(live.sire, "Sync Sire");
  assert.equal(live.claimingPrice, 16000);
  assert.equal(live.isClaiming, true);
  assert.match(live.claimingLabel, /\$16,000/);
  assert.equal(live.programNumber, "4");
  assert.equal(live.trainer, "Sync Trainer");
  assert.equal(live.jockey, "Sync Jockey");
  assert.equal(live.owner, "Sync Owner");
  assert.equal(live.morningLine, "5/2");
  assert.equal(live.distance, "6 furlongs");
  assert.equal(live.surface, "Dirt");
  assert.equal(live.purse, 40000);
  assert.equal(live.raceNumber, 7);
  assert.equal(live.trackName, "Gulfstream Park");
  assert.equal(live.raceDate, soon);
  const open = findEntry(board.data, "Open Allowance");
  assert.equal(open.isClaiming, false);
  assert.equal(open.claimingLabel, "Not a claiming race");
  assert.equal(open.claimingPrice == null, true);
  assert.equal(open.programNumber, "2");
  assert.equal(open.trainer, "Open Trainer");
  assert.equal(open.jockey, "Open Jockey");
  assert.equal(open.owner, "Open Owner");
  assert.equal(open.morningLine, "3/1");
  assert.equal(open.distance, "1 mile");
  assert.equal(open.surface, "Turf");
  assert.equal(open.source, "entries_ahead");
  const dollars = findEntry(board.data, "Dollar Claimer");
  assert.equal(dollars.claimingPrice, 22000);
  assert.equal(dollars.isClaiming, true);
  assert.equal(findEntry(board.data, "Text Claimer").claimingPrice, 9000);

  const priced = await call("/api/claim-game/board?track=Gulfstream&minPrice=22000&maxPrice=22000");
  assert.deepEqual(names(priced.data), ["Dollar Claimer"]);
  const byDay = await call("/api/claim-game/board?track=Gulfstream&date=" + soon);
  assert.equal(names(byDay.data).includes("Open Allowance"), true);
  assert.equal(names(byDay.data).includes("Fast Filly"), false);
  const bySearch = await call("/api/claim-game/board?q=Open Trainer");
  assert.deepEqual(names(bySearch.data), ["Open Allowance"]);
  const badDate = await call("/api/claim-game/board?date=tomorrow");
  assert.equal(badDate.status, 400);
  assert.equal(badDate.data.code, "date_invalid");

  const picks = await call("/api/claim-game/picks?limit=20&minClaimPrice=22000&maxClaimPrice=22000");
  assert.equal(picks.status, 200, JSON.stringify(picks.data));
  assert.equal(picks.data.updatedAt, picks.data.generatedAt);
  const picked = [...picks.data.picks, ...picks.data.nearMisses].map((pick) => pick.horseName);
  assert.equal(picked.includes("Dollar Claimer"), true);
  assert.equal(picked.includes("Open Allowance"), false);
  const dollarPick = [...picks.data.picks, ...picks.data.nearMisses].find((pick) => pick.horseName === "Dollar Claimer");
  assert.equal(dollarPick.claimingPrice, 22000);
  assert.equal(dollarPick.programNumber, "6");
  assert.equal(dollarPick.trainer, "Dollar Trainer");

  const past = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: { horseName: "Open Allowance", raceDate: yesterday, trackName: "Gulfstream Park", raceNumber: 8 },
  });
  assert.equal(past.status, 409);
  assert.equal(past.data.code, "historical_race");
  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: { horseKey: open.horseKey, horseName: "Open Allowance", raceDate: soon, trackName: "Gulfstream Park", raceNumber: 8 },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  assert.equal(watched.data.item.horseName, "Open Allowance");
  assert.equal(watched.data.item.claimingPrice, null);
  const afterWatch = findEntry((await call("/api/claim-game/board?track=Gulfstream&q=Open Allowance")).data, "Open Allowance");
  assert.equal(afterWatch.watchlistItem.horseName, "Open Allowance");

  const scan = await call("/api/claim-game/entries-scan", { who: admin });
  assert.equal(scan.status, 200, JSON.stringify(scan.data));
  const synced = scan.data.horses.filter((horse) => horse.horseName === "Live Sync");
  assert.equal(synced.length, 1);
  assert.equal(synced[0].trainer, "Sync Trainer");
  assert.equal(synced[0].jockey, "Sync Jockey");
  assert.equal(synced[0].claimingPrice, 16000);
  const scannedOpen = scan.data.horses.find((horse) => horse.horseName === "Open Allowance");
  assert.equal(scannedOpen.isClaiming, false);
  assert.equal(scannedOpen.claimingPrice, null);
  assert.equal(scan.data.races.some((race) => race.trackName === "Gulfstream Park" && race.raceNumber === 8 && race.isClaiming === false), true);
  assert.equal(scan.data.races.some((race) => race.trackName === "Gulfstream Park" && race.raceNumber === 9 && race.claimingPrice === 22000 && race.isClaiming === true), true);
  assert.equal(scan.data.meetings.some((meeting) => meeting.trackName === "Gulfstream Park"), true);
});


test("an active Pro subscription unlocks Claim Game and still records $99/month", async () => {
  const open = await call("/api/claim-game/status", { who: pro });
  assert.equal(open.data.hasPaymentMethod, false);
  assert.equal(open.data.includedInPro, true);
  assert.equal(open.data.priceCents, 9900);
  assert.equal(open.data.priceFormatted, "$99/month");
  const accepted = await call("/api/claim-game/consent", { method: "POST", who: pro, body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.hasAccess, true);
  const row = await db.query("select price_cents, consent_text from claim_game_consents where user_id=$1", [pam]);
  assert.equal(row.rows[0].price_cents, 9900);
  assert.match(row.rows[0].consent_text, /\$99\/month/);
  const board = await call("/api/claim-game/board", { who: pro });
  assert.equal(board.status, 200);
  assert.equal(board.data.tiers.length > 0, true);
});

test("admin and superadmin open Claim Game with no card and no $99 consent", async () => {
  const sue = "a7777777-7777-4777-8777-777777777777";
  const open = await call("/api/claim-game/status", { who: admin });
  assert.equal(open.status, 200);
  assert.equal(open.data.available, true);
  assert.equal(open.data.hasAccess, true);
  assert.equal(open.data.hasConsent, true);
  assert.equal(open.data.complimentary, true);
  assert.equal(open.data.hasPaymentMethod, false);
  assert.equal(open.data.priceCents, 9900);
  assert.equal(open.data.priceFormatted, "$99/month");
  const board = await call("/api/claim-game/board", { who: admin });
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal((await call("/api/claim-game/profile", { who: admin })).status, 200);
  assert.equal((await call("/api/claim-game/watchlist", { who: admin })).status, 200);
  assert.equal((await call("/api/claim-game/reports", { who: admin })).status, 200);
  const saved = await call("/api/claim-game/watchlist", {
    method: "POST",
    who: admin,
    body: { horseName: "Admin Filly", raceDate: soon, trackName: "Los Alamitos", claimingPrice: 12000 },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const accepted = await call("/api/claim-game/consent", { method: "POST", who: admin, body: { accepted: true } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.hasAccess, true);
  assert.equal(accepted.data.complimentary, true);
  const rows = await db.query("select count(*)::int as n from claim_game_consents where user_id=$1", [jay]);
  assert.equal(rows.rows[0].n, 0);

  const superadmin = auth.createSession({
    id: sue,
    username: "sue@example.test",
    displayName: "Sue Super",
    role: "superadmin",
    platformRole: "superadmin",
    email: "sue@example.test",
  });
  const viewing = auth.createSession({
    id: sue,
    username: "sue@example.test",
    displayName: "Sue Super",
    role: "member",
    platformRole: "superadmin",
    email: "sue@example.test",
  });
  try {
    const staff = await call("/api/claim-game/status", { who: superadmin });
    assert.equal(staff.status, 200);
    assert.equal(staff.data.hasAccess, true);
    assert.equal(staff.data.hasConsent, true);
    assert.equal(staff.data.complimentary, true);
    assert.equal(staff.data.hasPaymentMethod, false);
    assert.equal((await call("/api/claim-game/board", { who: superadmin })).status, 200);
    assert.equal((await call("/api/claim-game/profile", { who: superadmin })).status, 200);
    assert.equal((await call("/api/claim-game/watchlist", { who: superadmin })).status, 200);
    const asCustomer = await call("/api/claim-game/status", { who: viewing });
    assert.equal(asCustomer.data.hasAccess, true);
    assert.equal(asCustomer.data.complimentary, true);
    const staffRows = await db.query("select count(*)::int as n from claim_game_consents where user_id=$1", [sue]);
    assert.equal(staffRows.rows[0].n, 0);
  } finally {
    auth.destroySession(superadmin);
    auth.destroySession(viewing);
  }
});

test("an allowlisted email is complimentary and a regular member stays on the $99 gate", async () => {
  const priced = await call("/api/claim-game/status", { who: other });
  assert.equal(priced.data.hasAccess, false);
  assert.equal(priced.data.hasConsent, false);
  assert.equal(priced.data.complimentary, false);
  assert.equal(priced.data.hasPaymentMethod, false);
  assert.equal(priced.data.priceCents, 9900);
  assert.equal(priced.data.priceFormatted, "$99/month");
  const blocked = await call("/api/claim-game/board", { who: other });
  assert.equal(blocked.status, 402);
  assert.equal(blocked.data.code, "PAYMENT_METHOD_REQUIRED");
  assert.equal(blocked.data.returnTo, "/billing/methods?returnTo=/claim-game");
  assert.equal((await call("/api/claim-game/profile", { who: other })).data.code, "PAYMENT_METHOD_REQUIRED");
  assert.equal((await call("/api/claim-game/watchlist", { who: other })).status, 402);
  const ownerBoard = await call("/api/claim-game/board", { who: owner });
  assert.equal(ownerBoard.status, 402);
  assert.equal(ownerBoard.data.code, "PAYMENT_METHOD_REQUIRED");
  const needsCard = await call("/api/claim-game/consent", { method: "POST", who: other, body: { accepted: true } });
  assert.equal(needsCard.status, 402);
  assert.equal(needsCard.data.code, "PAYMENT_METHOD_REQUIRED");

  const previous = process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS;
  process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS = "Ben@Example.Test, other@stayblz.test";
  try {
    const open = await call("/api/claim-game/status", { who: other });
    assert.equal(open.status, 200);
    assert.equal(open.data.hasAccess, true);
    assert.equal(open.data.hasConsent, true);
    assert.equal(open.data.complimentary, true);
    assert.equal(open.data.hasPaymentMethod, false);
    assert.equal(open.data.priceCents, 9900);
    assert.equal((await call("/api/claim-game/board", { who: other })).status, 200);
    assert.equal((await call("/api/claim-game/profile", { who: other })).status, 200);
    assert.equal((await call("/api/claim-game/watchlist", { who: other })).status, 200);
    const rows = await db.query("select count(*)::int as n from claim_game_consents where user_id=$1", [ben]);
    assert.equal(rows.rows[0].n, 0);
  } finally {
    if (previous == null) delete process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS;
    else process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS = previous;
  }

  const closed = await call("/api/claim-game/board", { who: other });
  assert.equal(closed.status, 402);
  assert.equal(closed.data.code, "PAYMENT_METHOD_REQUIRED");
  const stillPriced = await call("/api/claim-game/status", { who: token });
  assert.equal(stillPriced.data.hasAccess, true);
  assert.equal(stillPriced.data.complimentary, false);
  assert.equal(stillPriced.data.priceCents, 9900);
});

test("a stated ratio is the multiple written in the report", () => {
  const earningsOnly = "own black type; auction sale $85,000; career earnings $641,122 (10.3x $62,500 tag).";
  assert.equal(valueReport.statedRatio(earningsOnly, "earnings"), 10.3);
  assert.equal(valueReport.statedRatio(earningsOnly, "sale"), null);
  const both = "auction sale $450,000 (11.2x $40,000 tag); career earnings $234,017 (5.9x $40,000 tag).";
  assert.equal(valueReport.statedRatio(both, "sale"), 11.2);
  assert.equal(valueReport.statedRatio(both, "earnings"), 5.9);
  assert.equal(valueReport.valueTierFor(55000), "$50k+");
  assert.equal(valueReport.valueTierFor(5000), "Under $10k");
});

function claimer(fields) {
  return {
    horse: fields.horse,
    horse_key: fields.horse.toLowerCase().replace(/ /g, "-"),
    value_score: fields.score ?? 10,
    why_value: fields.why,
    age_2026: fields.age ?? 3,
    is_mto: false,
    equibase_status: "not verified",
    hrn_url: "https://www.horseracingnation.com/horse/Value_Filly",
    entry: {
      track: fields.track,
      track_slug: fields.slug,
      date: fields.date,
      race: fields.race,
      program: "2",
      post_mt: "Sun Dec 20 1:40 PM MT",
      post_track_local: "3:40 PM track local",
      distance_surface: "6F, Dirt",
      race_conditions: fields.conditions,
      restrictions: "Open | 3 Year Olds And Up",
      claiming_price: fields.price,
      tier: fields.tier,
      purse: "$87,000",
      optional_claiming: fields.optional === true,
      also_eligible: false,
      scratched_on_entries: false,
      scratch_note: "",
      trainer: "Jeremiah C. Englehart",
      jockey: "Samuel Marin",
      other_listings_dec16_21: [],
      flags: fields.flags ?? [],
      entries_source: "https://entries.horseracingnation.com/entries-results/delta-downs/" + fields.date,
    },
    sex: {
      value: fields.sex,
      sex_line: fields.sexLine,
      breeding_future_category: fields.category,
      is_gelding: fields.category === "gelding",
    },
    pedigree: {
      sire: fields.sire,
      dam: fields.dam,
      dam_sire: "Desert Party",
      pedigree_line: fields.sire + " x " + fields.dam + ", by Desert Party",
      pedigree_status: "verified (PedigreeQuery, sire matches entries)",
      pedigree_source: "https://www.pedigreequery.com/value+filly",
    },
    stayblz: {
      profile_url: "https://stayblz-app.com/h/value-filly?promptFollow=1",
      source: "https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=" + encodeURIComponent(fields.horse),
      matched_trainer: true,
      stayblz_trainer: "Jeremiah C Englehart",
      has_stayblz_race_data: true,
      profile_has_value_logic: false,
    },
    value_evidence: {
      own_black_type: { confirmed: true, text: "At 3: 3rd Mike Lee S", source: "https://www.pedigreequery.com/value+filly" },
      first_dam: {
        dam_name: fields.dam,
        dam_black_type_confirmed: true,
        dam_black_type_text: "At 2: 1st Seeking the Ante S.",
        checked: true,
        sources: ["https://www.pedigreequery.com/value+dam"],
      },
      record_and_earnings: { record: "11 sts: 3-5-3", earnings_usd: fields.earnings ?? null, source: "https://www.pedigreequery.com/value+filly" },
      sales_history: {
        sales_pq: fields.saleText ?? null,
        catalog_sales: null,
        max_sale_price_usd: fields.sale ?? null,
        sources: fields.sale ? ["https://www.pedigreequery.com/value+filly"] : [],
      },
    },
    layoff: { checked: false, method: "not_checked", threshold_days: 90, last_start_date: null, is_long_layoff: null },
    vets_list: {
      checked: false,
      on_list: null,
      status_note: "Not checked: HISA Veterinarians' List is not publicly searchable.",
      sources: [],
    },
  };
}

function sheet(why) {
  return {
    meta: {
      title: "Stayblz Claim Game: Value Claimers Report test",
      generated: "2026-12-18 09:15 AM MT",
      scope: "Test window for the value report.",
      tiers: ["$50k+", "$25k-$49k", "$10k-$24k", "Under $10k"],
      counts: { claiming_races: 2 },
      vets_list_note: "Not checked: HISA Veterinarians' List is not publicly searchable.",
      layoff_threshold_days: 90,
    },
    counts: { total_entries: 3, unique_horses_cached: 3 },
    standouts_by_tier: {
      "$50k+": [{ horse: "Value Filly", date: soon, race: 2, track: "Delta Downs", claiming_price: 55000 }],
    },
    inventory: {
      "$50k+": [
        claimer({
          horse: "Value Filly",
          why: why || "own black type; black-type first dam; career earnings $246,446 (4.9x $50,000 tag).",
          date: soon,
          track: "Delta Downs",
          slug: "delta-downs",
          race: 2,
          price: 55000,
          tier: "$50k+",
          sex: "filly",
          sexLine: "**Sex: FILLY — breeding-future prospect.**",
          category: "breeding_future",
          sire: "Army Mule",
          dam: "Party Like Grandma",
          age: 3,
          optional: true,
          earnings: 246446,
          sale: 9000,
          saleText: "KEESEP'24 $9K",
          conditions: "$55,000 Allowance Optional Claiming",
          flags: ["OPTIONAL CLAIMING: Confirm claim eligibility (entries do not show whether this horse is entered for the tag)"],
        }),
        { horse: "No Price", entry: { track: "Delta Downs", date: soon, race: 1, tier: "$50k+" } },
      ],
      "Under $10k": [
        claimer({
          horse: "Value Gelding",
          why: "auction sale $20,000 (4.0x $5,000 tag).",
          date: soon,
          track: "Los Alamitos",
          slug: "los-alamitos",
          race: 4,
          price: 5000,
          tier: "Under $10k",
          sex: "gelding",
          sexLine: "**Sex: GELDING — NO BREEDING FUTURE.**",
          category: "gelding",
          sire: "Gun Runner",
          dam: "Oldfashioned Style",
          age: 6,
          sale: 20000,
          saleText: "KEESEP $20K",
          conditions: "$5,000 Claiming",
        }),
      ],
      "$25k-$49k": [
        claimer({
          horse: "Past Claimer",
          why: "career earnings $10,000 (1.0x $10,000 tag).",
          date: yesterday,
          track: "Delta Downs",
          slug: "delta-downs",
          race: 1,
          price: 10000,
          tier: "$25k-$49k",
          sex: "horse",
          sexLine: "Sex: ENTIRE HORSE — breeding-future prospect.",
          category: "breeding_future",
          sire: "Into Mischief",
          dam: "Past Dam",
          earnings: 10000,
          conditions: "$10,000 Claiming",
        }),
      ],
    },
  };
}

test("an admin can import a value report once, and a member can act on each horse", async () => {
  const blocked = await call("/api/claim-game/value-reports", { method: "POST", body: sheet() });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "value_report_forbidden");
  const ownerBlocked = await call("/api/claim-game/value-reports", { method: "POST", who: owner, body: sheet() });
  assert.equal(ownerBlocked.status, 403);
  const invalid = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: { meta: {} } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, "value_report_invalid");

  const imported = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: sheet() });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));
  assert.equal(imported.data.saved, 3);
  assert.equal(imported.data.inserted, 3);
  assert.equal(imported.data.updated, 0);
  assert.equal(imported.data.removed, 0);
  assert.equal(imported.data.skipped.length, 1);
  assert.equal(imported.data.skipped[0].horse, "No Price");
  assert.equal(imported.data.report.title, "Stayblz Claim Game: Value Claimers Report test");
  assert.equal(imported.data.report.generated, "2026-12-18 09:15 AM MT");
  assert.equal(imported.data.report.entryCount, 3);
  assert.equal(imported.data.report.kind, "value_report");
  const stored = await db.query("select count(*)::int as n from claim_game_value_entries");
  assert.equal(stored.rows[0].n, 3);

  const again = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: sheet("own black type; career earnings $246,446 (4.9x $50,000 tag); auction sale $9,000 (0.2x $50,000 tag)."),
  });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  assert.equal(again.data.inserted, 0);
  assert.equal(again.data.updated, 3);
  assert.equal(again.data.removed, 0);
  assert.equal((await db.query("select count(*)::int as n from claim_game_value_entries")).rows[0].n, 3);

  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(board.data.tiers.some((tier) => tier.entries.some((entry) => entry.horseName === "Fast Filly")), true);
  assert.equal(board.data.valueTiers.some((tier) => tier.entries.some((entry) => entry.horseName === "Value Filly")), true);
  assert.equal(names(board.data).includes("Value Filly"), true);
  assert.equal(names(board.data).includes("Value Gelding"), true);
  assert.equal(names(board.data).includes("Past Claimer"), false);
  assert.equal(names(board.data).includes("No Price"), false);
  assert.equal(names(board.data).includes("Fast Filly"), true);
  const filly = findEntry(board.data, "Value Filly");
  assert.equal(filly.source, "value_report");
  assert.equal(filly.sire, "Army Mule");
  assert.equal(filly.dam, "Party Like Grandma");
  assert.equal(filly.damSire, "Desert Party");
  assert.equal(filly.pedigree, "Army Mule x Party Like Grandma, by Desert Party");
  assert.equal(filly.sex, "filly");
  assert.equal(filly.age, 3);
  assert.equal(filly.claimingPrice, 55000);
  assert.equal(filly.purse, 87000);
  assert.equal(filly.postTime, "Sun Dec 20 1:40 PM MT");
  assert.equal(filly.trainer, "Jeremiah C. Englehart");
  assert.equal(filly.jockey, "Samuel Marin");
  assert.equal(filly.isOptionalClaiming, true);
  assert.match(filly.optionalClaimNote, /Confirm claim eligibility/);
  assert.equal(String(filly.summaryNotes || filly.value.whyValue).includes("0.2x"), true);
    assert.equal(String(filly.blackTypeNotes || filly.value.ownBlackType.text).includes("Mike Lee S"), true);
  assert.equal(typeof filly.scoutBriefId, "string");
  assert.equal(filly.valueEntryId, filly.id);
  assert.equal(String(filly.scoutBrief.summaryNotes).includes("0.2x"), true);
  assert.equal(String(filly.scoutBrief.blackTypeNotes || filly.blackTypeNotes).includes("Mike Lee"), true);
  assert.equal(String(filly.value.blackTypeNotes || "").includes("Mike Lee"), true);
    assert.equal(String(filly.value.firstDam.damBlackTypeText).includes("Seeking the Ante S."), true);
  assert.equal(filly.formfavCode, "gallops");
  assert.equal(filly.stayblzProfileUrl, "https://stayblz-app.com/h/value-filly?promptFollow=1");
  assert.equal(filly.salesChecked, true);
  assert.equal(filly.vetChecked, false);
  assert.equal(filly.status, "new");
  assert.equal(filly.value.tier, "$50k+");
  assert.equal(filly.value.standout, true);
  assert.equal(filly.value.standoutRank, 1);
  assert.equal(filly.value.breedingFutureCategory, "breeding_future");
  assert.match(filly.value.sexLine, /breeding-future prospect/);
  assert.equal(filly.value.earningsUsd, 246446);
  assert.equal(filly.value.earningsToTag, 4.9);
  assert.equal(filly.value.saleToTag, 0.2);
  assert.equal(filly.value.record, "11 sts: 3-5-3");
  assert.equal(filly.value.salesHistory.maxSalePriceUsd, 9000);
  assert.equal(filly.value.vetsList.checked, false);
  assert.equal(filly.value.vetsList.onList, null);
  assert.match(filly.value.vetsList.statusNote, /^Not checked:/);
  assert.equal(filly.value.layoff.method, "not_checked");
  assert.equal(filly.value.equibaseStatus, "not verified");
  assert.deepEqual(filly.value.notChecked.sort(), ["equibase", "layoff", "vet"]);
  assert.equal(filly.value.notCheckedNotes.some((note) => note.startsWith("Not checked:")), true);
  assert.equal(filly.notChecked.includes("sales"), false);
  assert.equal(findEntry(board.data, "Fast Filly").value, null);
  assert.deepEqual(findEntry(board.data, "Fast Filly").notChecked, ["sales", "vet"]);
  const gelding = findEntry(board.data, "Value Gelding");
  assert.equal(gelding.value.breedingFutureCategory, "gelding");
  assert.match(gelding.value.sexLine, /NO BREEDING FUTURE/);
  assert.equal(gelding.value.saleToTag, 4);
  assert.equal(gelding.value.earningsToTag, null);
  assert.equal(gelding.value.standout, false);
  assert.deepEqual(
    board.data.valueTiers.map((tier) => tier.label),
    ["$50k+", "Under $10k"],
  );
  const fillies = await call("/api/claim-game/board?sex=filly_mare");
  assert.equal(names(fillies.data).includes("Value Filly"), true);
  assert.equal(names(fillies.data).includes("Value Gelding"), false);
  const priced = await call("/api/claim-game/board?reportId=" + imported.data.report.id);
  assert.equal(names(priced.data).includes("Fast Filly"), false);
  assert.equal(names(priced.data).includes("Value Filly"), true);
  assert.equal(names(priced.data).includes("Past Claimer"), false);

  const status = await call("/api/claim-game/scout-briefs/" + filly.id, {
    method: "PATCH",
    body: { status: "shortlisted", managerNotes: "Claim if the price holds." },
  });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.brief.status, "shortlisted");
  assert.equal(status.data.brief.managerNotes, "Claim if the price holds.");
  const mine = findEntry((await call("/api/claim-game/board")).data, "Value Filly");
  assert.equal(mine.status, "shortlisted");
  assert.equal(mine.managerNotes, "Claim if the price holds.");
  const otherBoard = findEntry((await call("/api/claim-game/board", { who: pro })).data, "Value Filly");
  assert.equal(otherBoard.status, "new");
  assert.equal(otherBoard.managerNotes, null);
  const unpaid = await call("/api/claim-game/scout-briefs/" + filly.id, { method: "PATCH", who: other, body: { status: "claimed" } });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.data.code, "PAYMENT_METHOD_REQUIRED");
  const pastId = (await db.query("select id from claim_game_value_entries where horse_name = 'Past Claimer'")).rows[0].id;
  const past = await call("/api/claim-game/scout-briefs/" + pastId, { method: "PATCH", body: { status: "claimed" } });
  assert.equal(past.status, 409);
  assert.equal(past.data.code, "historical_race");

  const watched = await call("/api/claim-game/watchlist", {
    method: "POST",
    body: {
      entryId: filly.id,
      horseName: "Value Filly",
      raceDate: soon,
      track: "Delta Downs",
      raceNumber: 2,
      claimingPrice: 55000,
      postTimeAlert: true,
      stallionCrossNote: "Army Mule cross",
      notes: "Like the dam.",
      vetChecked: true,
    },
  });
  assert.equal(watched.status, 201, JSON.stringify(watched.data));
  assert.equal(watched.data.item.horseKey, filly.horseKey);
  assert.equal(watched.data.item.alertBeforePost, true);
  assert.equal(watched.data.item.crossNote, "Army Mule cross");
  assert.equal(watched.data.item.scoutNotes, "Like the dam.");
  const afterWatch = findEntry((await call("/api/claim-game/board")).data, "Value Filly");
  assert.equal(afterWatch.watchlistItem.scoutNotes, "Like the dam.");
  assert.equal(afterWatch.vetChecked, true);
  assert.equal(afterWatch.notChecked.includes("vet"), false);

  const trimmed = sheet();
  delete trimmed.inventory["Under $10k"];
  const removed = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: trimmed });
  assert.equal(removed.status, 201, JSON.stringify(removed.data));
  assert.equal(removed.data.removed, 1);
  assert.equal((await db.query("select count(*)::int as n from claim_game_value_entries")).rows[0].n, 2);
  assert.equal(names((await call("/api/claim-game/board")).data).includes("Value Gelding"), false);
  const reports = await call("/api/claim-game/reports", { who: admin });
  const listed = reports.data.reports.find((row) => row.kind === "value_report");
  assert.equal(listed.claimersScouted, 2);
  assert.equal(listed.racesScanned, 2);
});

test("a board with more than 1,000 imported horses still loads", async () => {
  const inventory = { "$50k+": [] };
  for (let index = 0; index < 1100; index += 1) {
    inventory["$50k+"].push({
      horse: "Page Horse " + index,
      entry: { track: "Delta Downs", date: soon, race: (index % 12) + 1, claiming_price: 55000, tier: "$50k+" },
    });
  }
  const imported = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: {
      meta: { title: "Stayblz Claim Game: page test", generated: "2026-12-19 01:00 AM MT" },
      inventory,
    },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));
  assert.equal(imported.data.saved, 1100);

  const inSizes = [];
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    const originalIn = query.in.bind(query);
    query.in = (column, values) => {
      inSizes.push(Array.isArray(values) ? values.length : 0);
      return originalIn(column, values);
    };
    return query;
  };
  try {
    const board = await call("/api/claim-game/board?search=Page%20Horse&limit=20", { who: admin });
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.equal(board.data.total, 1100);
    assert.equal(board.data.totalCount, 1100);
    assert.equal(board.data.hasMore, true);
    assert.equal(names(board.data).length, 20);
    const first = await call("/api/claim-game/board?search=Page%20Horse%200&limit=20", { who: admin });
    assert.equal(names(first.data).includes("Page Horse 0"), true);
    const last = await call("/api/claim-game/board?search=Page%20Horse%201099&limit=20", { who: admin });
    assert.equal(names(last.data).includes("Page Horse 1099"), true);
    const reports = await call("/api/claim-game/reports", { who: admin });
    assert.equal(reports.status, 200, JSON.stringify(reports.data));
    const report = reports.data.reports.find((row) => row.id === imported.data.report.id);
    assert.equal(report.entryCount, 1100);
    assert.equal(report.review.new, 1100);
  } finally {
    supabase.from = originalFrom;
  }
  assert.equal(inSizes.length > 0, true);
  assert.equal(inSizes.every((size) => size <= 100), true);
});

test("the board stays lean, skips the raw import blob, and reuses cached horses until the next import", async () => {
  const note = "At 3: 3rd Mike Lee S. ".repeat(40);
  const inventory = { "$50k+": [] };
  for (let index = 0; index < 1749; index += 1) {
    inventory["$50k+"].push({
      horse: "Lean Horse " + index,
      why_value: "own black type; career earnings $10,000 (1.0x $10,000 tag).",
      entry: { track: "Delta Downs", date: soon, race: (index % 12) + 1, claiming_price: 55000, tier: "$50k+" },
      pedigree: { sire: "Lean Sire", dam: "Lean Dam", dam_sire: "Lean Dam Sire" },
      value_evidence: {
        own_black_type: { confirmed: true, text: note },
        first_dam: { dam_name: "Lean Dam", dam_black_type_confirmed: true, dam_black_type_text: note, catalog_dam_notes: note },
      },
      raw_marker: "RAW-BLOB-" + "x".repeat(400),
    });
  }
  const imported = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: {
      meta: { title: "Stayblz Claim Game: lean board", generated: "2026-12-19 02:00 AM MT" },
      inventory,
    },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.data).slice(0, 300));
  assert.equal(imported.data.saved, 1749);

  const selects = [];
  let entryReads = 0;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "claim_game_value_entries") {
      const originalSelect = query.select.bind(query);
      query.select = (fields, options) => {
        selects.push(String(fields ?? "*"));
        entryReads += 1;
        return originalSelect(fields, options);
      };
    }
    return query;
  };
  try {
    const board = await call("/api/claim-game/board?reportId=" + imported.data.report.id, { who: admin });
    assert.equal(board.status, 200, JSON.stringify({ status: board.status, error: board.data && board.data.error }));
    assert.equal(board.data.total, 1749);
    assert.equal(board.data.totalCount, 1749);
    assert.equal(board.data.limit, 20);
    assert.equal(board.data.hasMore, true);
    assert.equal(names(board.data).length, 20);
    const firstHorse = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&search=Lean%20Horse%200&limit=20", { who: admin });
    const horse = findEntry(firstHorse.data, "Lean Horse 0");
    assert.equal(horse != null, true);
    const lastHorse = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&search=Lean%20Horse%201748&limit=20", { who: admin });
    assert.equal(names(lastHorse.data).includes("Lean Horse 1748"), true);
    assert.equal(horse.value.tier, "$50k+");
    assert.equal(horse.value.whyValue.includes("1.0x"), true);
    assert.equal(String(horse.value.ownBlackType.text).includes("Mike Lee"), true);
    assert.equal(horse.value.sources && Object.keys(horse.value.sources).length, 0);
    assert.equal(JSON.stringify(board.data).includes("RAW-BLOB-"), false);
    assert.equal(JSON.stringify(board.data).includes('"raw"'), false);
    const bytes = Buffer.byteLength(JSON.stringify(board.data));
    assert.equal(bytes < 7 * 1024 * 1024, true, "board payload was " + bytes + " bytes");
    assert.equal(selects.length > 0, true);
    assert.equal(selects.every((fields) => fields !== "*" && !fields.split(",").includes("raw")), true);
    valueReport.clearValueBoardCache();
    const readsBeforePair = entryReads;
    const pair = await Promise.all([
      call("/api/claim-game/board?reportId=" + imported.data.report.id, { who: admin }),
      call("/api/claim-game/board?reportId=" + imported.data.report.id, { who: admin }),
    ]);
    assert.equal(pair[0].status, 200);
    assert.equal(pair[1].status, 200);
    assert.equal(entryReads - readsBeforePair, 2, "concurrent cold boards read the two horse pages once, saw " + (entryReads - readsBeforePair));
    const readsAfterFirst = entryReads;
    const again = await call("/api/claim-game/board?reportId=" + imported.data.report.id, { who: admin });
    assert.equal(again.status, 200);
    assert.equal(entryReads, readsAfterFirst);
    const page = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&limit=60&offset=0", { who: admin });
    assert.equal(page.status, 200, JSON.stringify(page.data).slice(0, 200));
    const pageNames = names(page.data).filter((name) => String(name).startsWith("Lean Horse "));
    assert.equal(pageNames.length, 60);
    assert.equal(page.data.totalCount, 1749);
    assert.equal(page.data.totalEntries, 1749);
    assert.equal(page.data.limit, 60);
    assert.equal(page.data.offset, 0);
    assert.equal(page.data.hasMore, true);
    assert.equal(Array.isArray(page.data.standouts), true);
    assert.equal(Array.isArray(page.data.tracks), true);
    assert.equal(page.data.tracks.includes("Delta Downs"), true);
    assert.equal(typeof page.data.tierCounts["$50k+"], "number");
    const pageBytes = Buffer.byteLength(JSON.stringify(page.data));
    assert.equal(pageBytes < 600 * 1024, true, "board page was " + pageBytes + " bytes");
    const summary = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&summaryOnly=1", { who: admin });
    assert.equal(summary.status, 200);
    assert.equal(names(summary.data).length, 0);
    assert.equal(summary.data.totalCount, 1749);
    assert.equal(summary.data.standouts.length <= 24, true);
    const searched = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&search=Lean%20Horse%2012&limit=10", { who: admin });
    assert.equal(searched.status, 200);
    assert.equal(names(searched.data).every((name) => String(name).includes("Lean Horse 12")), true);
    const reports = await call("/api/claim-game/reports", { who: admin });
    assert.equal(reports.status, 200);
    const reportReads = entryReads;
    const reportsAgain = await call("/api/claim-game/reports", { who: admin });
    assert.equal(reportsAgain.status, 200);
    assert.equal(entryReads, reportReads);
  } finally {
    supabase.from = originalFrom;
  }

  const updated = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: {
      meta: { title: "Stayblz Claim Game: lean board", generated: "2026-12-19 02:00 AM MT" },
      inventory: {
        "$50k+": [
          ...inventory["$50k+"],
          {
            horse: "Lean Horse Extra",
            entry: { track: "Delta Downs", date: soon, race: 1, claiming_price: 55000, tier: "$50k+" },
          },
        ],
      },
    },
  });
  assert.equal(updated.status, 201, JSON.stringify(updated.data).slice(0, 300));
  const refreshed = await call("/api/claim-game/board?reportId=" + imported.data.report.id + "&search=Lean%20Horse%20Extra&limit=20", { who: admin });
  assert.equal(refreshed.status, 200);
  assert.equal(names(refreshed.data).includes("Lean Horse Extra"), true);
});

test("a missing value-report table does not empty the board", async () => {
  await db.query("drop table claim_game_value_actions, claim_game_value_entries, claim_game_value_reports");
  await db.query("drop function if exists claim_game_import_value_report(text, uuid)");
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.equal(names(board.data).includes("Fast Filly"), true);
  assert.deepEqual(board.data.valueTiers, []);
  const refused = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: sheet() });
  assert.equal(refused.status, 503);
  assert.equal(refused.data.code, "claim_game_unavailable");
});

test("a missing migration does not 500", async () => {
  await db.query("drop table claim_game_scout_briefs, claim_game_scout_reports, claim_game_watchlist, claim_game_profiles, claim_game_consents");
  const status = await call("/api/claim-game/status");
  assert.equal(status.status, 200);
  assert.equal(status.data.available, false);
  assert.equal(status.data.hasAccess, false);
  assert.equal(status.data.priceCents, 9900);
  const consent = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(consent.status, 503);
  assert.equal(consent.data.code, "claim_game_unavailable");
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 503);
  assert.equal(board.data.code, "claim_game_unavailable");
});
