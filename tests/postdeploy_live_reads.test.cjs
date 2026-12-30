// Post-deploy follow-up: cold stallion filters, picks pool warm-up, and horse-career yields.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const root = path.join(__dirname, "..");
const sporting = require("../dist/lib/sportingLifeHistory");

test("catalog warm-up fills the stallion queries that timed out after deploy", () => {
  const warm = fs.readFileSync(path.join(root, "src/lib/catalogWarm.ts"), "utf8");
  const route = fs.readFileSync(path.join(root, "src/routes/stallionsPublic.ts"), "utf8");
  const load = fs.readFileSync(path.join(root, "src/lib/stallionDirectoryLoad.ts"), "utf8");
  assert.match(warm, /warmStallionDirectory\(\)/);
  assert.match(route, /fillFresh\(`stallions::\$\{directoryQueryKey\(q\)\}`/);
  assert.match(route, /breed: "thoroughbred"/);
  assert.match(route, /breed: "quarter_horse"/);
  assert.match(route, /discipline: "racing"/);
  assert.match(route, /page: "1"/);
  assert.match(load, /if \(cacheOn && !waitForFirst\)/);
  assert.match(route, /directoryPageCacheReady\(\)/);
  assert.match(route, /who && q\.saved/);
  assert.match(route, /"no-store"/);
});

test("saved and guest directory pages are not cached before runner counts exist", async () => {
  process.env.FRESH_CACHE = "on";
  const { installDatabase } = require("./support/pgrest.cjs");
  const { app } = require("../dist/app");
  const auth = require("../dist/middleware/auth");
  const { supabase } = require("../dist/lib/supabase");
  const stallions = require("../dist/routes/stallionsPublic");
  const directory = require("../dist/lib/stallionDirectoryLoad");
  const { searchInput } = require("../dist/lib/stallionInput");
  const { clearFreshCache, freshCacheHas } = require("../dist/lib/freshCache");
  const saver = "22222222-2222-4222-8222-222222222222";
  const database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [saver, "saver-precount@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [
    saver,
    "saver-precount@example.test",
    "saver",
    "Test",
  ]);
  const token = auth.createSession({
    id: saver,
    username: "saver-precount@example.test",
    displayName: "saver",
    role: "member",
    email: "saver-precount@example.test",
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    clearFreshCache();
    directory.clearStallionDirectoryTables();
    directory.setRunnerCountsReadyForTest(false);
    const savedQuery = searchInput({ saved: "1" });
    const guestQuery = searchInput({});
    await stallions.stallionDirectory(saver, savedQuery);
    await stallions.stallionDirectory("", guestQuery);
    assert.equal(freshCacheHas(`stallions:${saver}:${JSON.stringify(savedQuery)}`), false);
    assert.equal(freshCacheHas(`stallions::${JSON.stringify(guestQuery)}`), false);

    const cold = await fetch(`${origin}/api/public/stallions?saved=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cold.status, 200);
    assert.equal(cold.headers.get("cache-control"), "no-store");

    directory.setRunnerCountsReadyForTest(true);
    await stallions.stallionDirectory(saver, savedQuery);
    await stallions.stallionDirectory("", guestQuery);
    assert.equal(freshCacheHas(`stallions:${saver}:${JSON.stringify(savedQuery)}`), true);
    assert.equal(freshCacheHas(`stallions::${JSON.stringify(guestQuery)}`), true);

    const warm = await fetch(`${origin}/api/public/stallions`);
    assert.equal(warm.status, 200);
    assert.match(String(warm.headers.get("cache-control") || ""), /max-age=60/);
  } finally {
    directory.setRunnerCountsReadyForTest(null);
    auth.destroySession(token);
    await new Promise((resolve) => server.close(resolve));
    await database.close();
  }
});

test("claim board warm-up scores the shared picks pool before the next miss", () => {
  const board = fs.readFileSync(path.join(root, "src/lib/claimGame.ts"), "utf8");
  const picks = fs.readFileSync(path.join(root, "src/lib/claimPicks.ts"), "utf8");
  assert.match(board, /warmClaimPicksPool\(\)/);
  assert.match(picks, /export async function warmClaimPicksPool/);
  assert.match(picks, /startStillUpcoming/);
  assert.match(picks, /currentPicksBody/);
});

test("horse-career parsing yields before each Sporting Life page", () => {
  const source = fs.readFileSync(path.join(root, "src/lib/sportingLifeHistory.ts"), "utf8");
  assert.match(source, /await yieldLoop\(\);\s*return parseRaceResult/);
  assert.match(source, /await yieldLoop\(\);\s*let races = racesFromDay/);
  assert.doesNotMatch(source, /batch\.slice\(index, index \+ 6\)/);
  const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { profile: { name: "Yield Horse" } } },
  })}</script></html>`;
  const parsed = sporting.parseNextData(html);
  assert.equal(parsed.props.pageProps.profile.name, "Yield Horse");
});
