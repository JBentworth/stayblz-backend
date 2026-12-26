const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.CLAIM_BOARD_CACHE = "on";
process.env.CLAIM_BOARD_SNAPSHOT = "on";
const snapshotDir = mkdtempSync(join(tmpdir(), "claim-board-"));
process.env.CLAIM_BOARD_SNAPSHOT_PATH = join(snapshotDir, "board.json");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const picks = require("../dist/lib/claimPicks");
const snapshot = require("../dist/lib/claimGameSnapshot");

const jay = "c3333333-3333-4333-8333-333333333333";
let database, db, server, origin, admin, today, soon;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay-picks-speed@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [jay, "jay-picks-speed@example.test", "Jay", "Admin"]);
  admin = auth.createSession({ id: jay, username: "jay-picks-speed@example.test", displayName: "Jay Admin", role: "admin", email: "jay-picks-speed@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.clearClaimBoardCache();
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
  rmSync(snapshotDir, { recursive: true, force: true });
  delete process.env.CLAIM_BOARD_CACHE;
  delete process.env.CLAIM_BOARD_SNAPSHOT;
  delete process.env.CLAIM_BOARD_SNAPSHOT_PATH;
});

async function call(path) {
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" } });
  return {
    status: response.status,
    data: await response.json(),
    ms: Date.now() - started,
    timing: response.headers.get("server-timing"),
  };
}

async function addClaimer(name, dam, damText) {
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, track, race_class, claiming, country, status)
     values ('gallops', $1, 'gulfstream', 4, 'Gulfstream Park', 'Claiming $12,000', '$12,000', 'us', 'open')
     on conflict do nothing`,
    [soon],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sex, age, sire, dam, scratched, details)
     values ('gallops', $1, 'gulfstream', 4, $2, $3, 'filly', 4, 'Speed Sire', $4, false, $5::jsonb)`,
    [soon, "gallops|" + name.toLowerCase().replace(/\s+/g, "-"), name, dam, JSON.stringify({ damBlackTypeText: damText, damBlackType: true })],
  );
}

test("Top 20 dam lines match Race Entries and drop the Dam's record prefix", () => {
  assert.equal(picks.labelDamBlackType("Won the Test Stakes", "Sale Dam"), "Won the Test Stakes");
  assert.equal(picks.labelDamBlackType("Dam's record (Sale Dam): Won the Test Stakes", "Sale Dam"), "Won the Test Stakes");
  assert.equal(picks.labelDamBlackType("First dam: Won the Test Stakes"), "Won the Test Stakes");
});

test("boot pre-warm writes a snapshot and a cold picks request serves it with Server-Timing", async () => {
  await addClaimer("Snapshot Filly", "Snapshot Dam", "Dam's record (Snapshot Dam): Snapshot Dam won the Test Stakes");
  game.clearClaimBoardCache();
  await game.prewarmClaimBoard();
  assert.equal(existsSync(process.env.CLAIM_BOARD_SNAPSHOT_PATH), true);
  const saved = snapshot.readClaimBoardSnapshot();
  assert.equal(saved.today, today);
  assert.equal(saved.entries.some((row) => row.horseName === "Snapshot Filly"), true);

  const warm = await call("/api/claim-game/picks?limit=20");
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.match(String(warm.timing || ""), /claim-picks;dur=\d+/);
  const pick = warm.data.picks.find((row) => row.horseName === "Snapshot Filly");
  assert.ok(pick, JSON.stringify(warm.data.picks));
  if (pick.firstDamText) assert.doesNotMatch(String(pick.firstDamText), /^Dam's record/);

  game.clearClaimBoardCache();
  snapshot.clearClaimBoardSnapshotMemory();
  const restored = await game.restoreClaimBoardSnapshot();
  assert.equal(restored, true);
  const readsAfterRestore = snapshot.claimBoardSnapshotDiskReads();
  assert.equal(await game.restoreClaimBoardSnapshot(), true);
  assert.equal(snapshot.claimBoardSnapshotDiskReads(), readsAfterRestore, "warm restore re-parsed the snapshot file");
  const started = Date.now();
  const cold = await call("/api/claim-game/picks?limit=20");
  const elapsed = Date.now() - started;
  assert.equal(cold.status, 200, JSON.stringify(cold.data));
  assert.equal(cold.data.picks.some((row) => row.horseName === "Snapshot Filly"), true);
  assert.equal(elapsed < 500, true, "snapshot picks took " + elapsed + "ms");
  assert.match(String(cold.timing || ""), /claim-picks;dur=\d+/);
});

test("stale snapshot picks stay available while the board rebuilds", async () => {
  game.clearClaimBoardCache();
  assert.equal(await game.restoreClaimBoardSnapshot(), true);
  game.refreshClaimBoardCache();
  const reload = await call("/api/claim-game/picks?limit=20");
  assert.equal(reload.status, 200, JSON.stringify(reload.data));
  assert.equal(reload.data.picks.some((row) => row.horseName === "Snapshot Filly"), true);
  assert.equal(reload.ms < 2000, true, "stale picks reload took " + reload.ms + "ms");
});
