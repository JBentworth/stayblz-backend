// SB-127 / SB-128 / SB-129: live performance. Shared Claim Game rebuilds, stallion
// directory stale-while-revalidate, shared picks scoring, and parallel billing overview.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.CLAIM_BOARD_SNAPSHOT = "on";
process.env.USER_CACHE = "on";
const snapshotDir = mkdtempSync(join(tmpdir(), "sb127-board-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const snapshot = require("../dist/lib/claimGameSnapshot");
const stallions = require("../dist/routes/stallionsPublic");
const directory = require("../dist/lib/stallionDirectoryLoad");
const { searchInput } = require("../dist/lib/stallionInput");
const { clearFreshCache } = require("../dist/lib/freshCache");
const sporting = require("../dist/lib/sportingLifeHistory");

const root = path.join(__dirname, "..");
const owner = "11111111-1111-4111-8111-111111111111";
const saver = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const jay = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, today, soon;
const tokens = new Map();

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
  for (const [id, email, role] of [
    [owner, "owner-sb127@example.test", "member"],
    [saver, "saver-sb127@example.test", "member"],
    [other, "other-sb127@example.test", "member"],
    [jay, "jay-sb127@example.test", "admin"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, email.split("@")[0], "Test"]);
    if (role === "admin") await db.query("update accounts set platform_role='admin' where id=$1", [id]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: email, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameNow(null);
  game.clearClaimBoardCache();
  picks.resetClaimPicksSharedScoredPool();
  directory.clearStallionDirectoryTables();
  clearFreshCache();
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
  rmSync(snapshotDir, { recursive: true, force: true });
  delete process.env.FRESH_CACHE;
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.CLAIM_BOARD_SNAPSHOT;
  delete process.env.CLAIM_BOARD_SNAPSHOT_PATH;
  delete process.env.USER_CACHE;
});

async function call(user, url, { body, method } = {}) {
  const started = Date.now();
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      "User-Agent": "StayblzTest/1",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})), ms: Date.now() - started };
}

async function ticksDuring(work) {
  let ticks = 0;
  let stop = false;
  const tick = () => {
    if (stop) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  stop = true;
  await new Promise((resolve) => setImmediate(resolve));
  return { ticks };
}

function claimer(index, raceDate) {
  return {
    horseKey: "horse-" + index,
    horseName: "Pool Filly " + index,
    sire: "Pool Sire",
    dam: "Pool Dam",
    damSire: "Pool Dam Sire",
    sex: "filly",
    age: 4,
    trackName: "Delta Downs",
    trackSlug: "delta-downs",
    raceNumber: 3,
    raceDate,
    postTime: "1:40 PM MT",
    claimingPrice: 20000,
    purse: 80000,
    raceConditions: "$20,000 Claiming",
    isOptionalClaiming: false,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: ["sales", "vet"],
    watchlistItem: null,
    claimingLabel: "CLAIM FOR $20,000",
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: null,
    source: "formfav",
    id: "horse-" + index,
    pedigree: null,
    postTimeLocal: "3:40 PM",
    optionalClaimNote: null,
    salesChecked: false,
    vetChecked: false,
    status: null,
    managerNotes: null,
    blackTypeNotes: null,
    sireBookNotes: null,
    riskNotes: null,
    trainer: "Test Trainer",
    jockey: "Test Jockey",
    stayblzProfileUrl: null,
    formfavCode: "gallops",
    valueEntryId: null,
    publishedBriefId: null,
    scoutBrief: null,
    value: null,
    ownBlackType: false,
    damBlackType: false,
  };
}

test("claim board warm-up and TTL are about 5 minutes, and snapshot writes yield", async () => {
  assert.equal(game.CLAIM_BOARD_TTL_MS, 5 * 60_000);
  assert.equal(game.CLAIM_BOARD_WARM_MS, 5 * 60_000);
  const source = fs.readFileSync(path.join(root, "src/lib/claimGame.ts"), "utf8");
  assert.match(source, /setInterval\(run, CLAIM_BOARD_WARM_MS\)/);
  assert.doesNotMatch(source, /setInterval\(run, 60_000\)/);
  const snap = fs.readFileSync(path.join(root, "src/lib/claimGameSnapshot.ts"), "utf8");
  assert.match(snap, /stringifyClaimBoardSnapshot/);
  assert.doesNotMatch(snap, /JSON\.stringify\(snapshot\)/);

  const entries = Array.from({ length: 800 }, (_, index) => ({ horseName: "Snap " + index, raceDate: today, pickCard: { stayblzScore: 50 + (index % 10) } }));
  const body = {
    version: 2,
    today,
    through: soon,
    savedAt: Date.now(),
    generation: 1,
    reportOnly: false,
    entries,
  };
  const { ticks } = await ticksDuring(() => snapshot.stringifyClaimBoardSnapshot(body));
  const parsed = JSON.parse(await snapshot.stringifyClaimBoardSnapshot(body));
  assert.equal(parsed.entries.length, 800);
  assert.equal(parsed.today, today);
  assert.equal(parsed.entries[0].horseName, "Snap 0");
  assert.equal(ticks >= 1, true, "snapshot stringify did not yield to the event loop");
});

test("Sporting Life NEXT_DATA parse still reads a profile payload", () => {
  const html = '<html><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"profile":{"name":"Test Horse"}}}}</script></html>';
  const parsed = sporting.parseNextData(html);
  assert.equal(parsed.props.pageProps.profile.name, "Test Horse");
});

test("shared scored pool keeps the same picks and scores for two limits", async () => {
  const board = Array.from({ length: 40 }, (_, index) => claimer(index, today));
  const first = picks.selectClaimPicks(board, [], today, 12);
  const second = picks.selectClaimPicks(board, [], today, 20);
  const asyncFirst = await picks.selectClaimPicksAsync(board, [], today, 12);
  const asyncSecond = await picks.selectClaimPicksAsync(board, [], today, 20);
  assert.deepEqual(
    asyncFirst.picks.map((row) => [row.horseName, row.pickScore, row.stayblzScore]),
    first.picks.map((row) => [row.horseName, row.pickScore, row.stayblzScore]),
  );
  assert.deepEqual(
    asyncSecond.picks.map((row) => [row.horseName, row.pickScore, row.stayblzScore]),
    second.picks.map((row) => [row.horseName, row.pickScore, row.stayblzScore]),
  );
});

test("picks reuse one scored pool across limits and keep per-user filters", async () => {
  picks.resetClaimPicksSharedScoredPool();
  picks.forgetClaimPicks(jay);
  game.clearClaimBoardCache();
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 4, 'Gulfstream Park', 'Claiming $12,000', '$12,000', 'us', 'open')
     on conflict do nothing`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, details)
     values ('gallops', $1, 'gulfstream', 4, 'gallops|pool-filly', 'Pool Filly', 'filly', 4, 'Speed Sire', 'Pool Dam', false, '{}'::jsonb)`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, details)
     values ('gallops', $1, 'gulfstream', 4, 'gallops|pool-gelding', 'Pool Gelding', 'gelding', 5, 'Speed Sire', 'Pool Dam', false, '{}'::jsonb)`,
    [soon],
  );
  await game.warmSharedBoard();
  const before = picks.claimPicksSharedScoredBuilds();
  const [twelve, twenty] = await Promise.all([
    picks.loadClaimPicks(jay, 12),
    picks.loadClaimPicks(jay, 20),
  ]);
  assert.equal(picks.claimPicksSharedScoredBuilds() - before, 1, "two limits rebuilt the scored pool separately");
  assert.equal(twelve.picks.some((row) => row.horseName === "Pool Filly"), true);
  assert.equal(twenty.picks.some((row) => row.horseName === "Pool Gelding"), true);

  const filtered = await call(jay, "/api/claim-game/picks?limit=20&allowedSexes=filly_mare");
  assert.equal(filtered.status, 200, JSON.stringify(filtered.data));
  assert.equal(filtered.data.picks.some((row) => row.horseName === "Pool Filly"), true);
  assert.equal(filtered.data.picks.some((row) => row.horseName === "Pool Gelding"), false);

  picks.ageClaimPicksForTest(70_000);
  const stale = await picks.loadClaimPicks(jay, 20);
  assert.equal(stale.picks.some((row) => row.horseName === "Pool Filly"), true);
});

test("a started race drops out of fresh and stale picks without a board rebuild", async () => {
  picks.resetClaimPicksSharedScoredPool();
  picks.forgetClaimPicks(jay);
  game.clearClaimBoardCache();
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status, start_time, timezone)
     values ('gallops', $1, 'gulfstream', 7, 'Gulfstream Park', 'Claiming $12,000', '$12,000', 'us', 'open', $2, 'America/New_York')
     on conflict do nothing`,
    [today, today + "T20:00:00Z"],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, details)
     values ('gallops', $1, 'gulfstream', 7, 'gallops|post-filly', 'Post Filly', 'filly', 4, 'Speed Sire', 'Post Dam', false, '{}'::jsonb)`,
    [today],
  );
  await game.warmSharedBoard();
  const first = await picks.loadClaimPicks(jay, 20);
  assert.equal(first.picks.some((row) => row.horseName === "Post Filly"), true, JSON.stringify(first.picks.map((row) => row.horseName)));

  picks.ageClaimPicksForTest(70_000);
  game.setClaimGameNow(new Date(today + "T21:00:00Z"));
  const stale = await picks.loadClaimPicks(jay, 20);
  assert.equal(stale.picks.some((row) => row.horseName === "Post Filly"), false);

  picks.forgetClaimPicks(jay);
  const fresh = await picks.loadClaimPicks(jay, 20);
  assert.equal(fresh.picks.some((row) => row.horseName === "Post Filly"), false);
  game.setClaimGameNow(new Date(today + "T19:00:00Z"));
});

test("stallion directory shares public rows and never leaks saved flags", async () => {
  clearFreshCache();
  directory.clearStallionDirectoryTables();
  const listed = await call(owner, "/api/stallions", {
    body: {
      name: "Shared Sire",
      breed: "thoroughbred",
      foaled: 2016,
      color: "Bay",
      heightIn: 65,
      farm: "Hillcrest Farm",
      location: "Versailles, Kentucky",
      region: "US-KY",
      seasonYear: new Date().getUTCFullYear(),
      fee: 5000,
      feeCurrency: "USD",
      feeTerms: "live_foal",
      availability: "open",
      methods: ["live_cover"],
      pedigree: { s: "Northern Ledger", d: "Quiet Line" },
      raceRecord: { starts: 8, wins: 2, places: 1, shows: 1, earnings: 100000, currency: "USD" },
      confirm: true,
    },
  });
  assert.equal(listed.status, 201, JSON.stringify(listed.data));
  const id = listed.data.stallion.id;
  const published = await call(owner, `/api/stallions/${id}/publish`, { body: { publish: true } });
  assert.equal(published.status < 400, true, JSON.stringify(published.data));
  const saved = await call(saver, `/api/stallions/${id}/save`, { body: { on: true } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const guest = await stallions.stallionDirectory("", searchInput({}));
  const saverPage = await stallions.stallionDirectory(saver, searchInput({}));
  const otherPage = await stallions.stallionDirectory(other, searchInput({}));
  const guestCard = guest.stallions.find((row) => row.id === id);
  const saverCard = saverPage.stallions.find((row) => row.id === id);
  const otherCard = otherPage.stallions.find((row) => row.id === id);
  assert.equal(guestCard.saved, false);
  assert.equal(guestCard.mine, false);
  assert.equal(saverCard.saved, true);
  assert.equal(otherCard.saved, false);
  assert.equal(saverCard.mine, false);
  const ownerPage = await stallions.stallionDirectory(owner, searchInput({}));
  assert.equal(ownerPage.stallions.find((row) => row.id === id).mine, true);

  const unsaved = await call(saver, `/api/stallions/${id}/save`, { body: { on: false } });
  assert.equal(unsaved.status, 200);
  const afterWrite = await stallions.stallionDirectory(saver, searchInput({}));
  assert.equal(afterWrite.stallions.find((row) => row.id === id).saved, false);
});

test("billing overview loads money figures and the stable name together", () => {
  const source = fs.readFileSync(path.join(root, "src/routes/stableBilling.ts"), "utf8");
  assert.match(source, /Promise\.all\(\[\s*rpc<Record<string, unknown>>\(supabase, "billing_stable_overview"/);
  assert.doesNotMatch(source, /stableName: await stableName/);
  assert.doesNotMatch(source, /rememberUser\([^\)]*billing-overview/);
});
