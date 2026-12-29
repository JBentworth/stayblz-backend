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
  assert.match(route, /runnerCountsReady\(\)/);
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
