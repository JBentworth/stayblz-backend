const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseServerFlags } = require("../scripts/validate-server-flags.cjs");

const root = path.join(__dirname, "..");
const flagsFile = path.join(root, "ops/server-flags.env");
const validator = path.join(root, "scripts/validate-server-flags.cjs");

test("ops/server-flags.env holds the seeded production flags", () => {
  const text = fs.readFileSync(flagsFile, "utf8");
  const entries = parseServerFlags(text);
  assert.deepEqual(entries, [
    { key: "FEATURE_STAKES_UPCOMING_PAST", value: "on" },
    { key: "FEATURE_CLAIM_GAME_VALUATION_V2", value: "on" },
    { key: "FEATURE_PREGNANCY_DELETE", value: "on" },
    { key: "FEATURE_CATALOG_PAYWALL", value: "off" },
    { key: "FEATURE_CATALOG_BREEDING_STATUS", value: "on" },
    { key: "FEATURE_PREGNANCY_CHECKED_OPEN", value: "on" },
    { key: "FEATURE_BARN_RACING_BOOKS", value: "on" },
    { key: "FEATURE_BARN_WATCH_TV", value: "on" },
  ]);
});

test("server flag parser skips blanks and comments and rejects bad lines", () => {
  assert.deepEqual(
    parseServerFlags("# keep\n\nFEATURE_STAKES_UPCOMING_PAST=off\nENABLE_DEMO_FLAG=on\n"),
    [
      { key: "FEATURE_STAKES_UPCOMING_PAST", value: "off" },
      { key: "ENABLE_DEMO_FLAG", value: "on" },
    ],
  );

  assert.throws(() => parseServerFlags("FEATURE_STAKES_UPCOMING_PAST=true\n"), /invalid server flag/);
  assert.throws(() => parseServerFlags("FEATURE_stakes=on\n"), /invalid server flag/);
  assert.throws(() => parseServerFlags("SMS_PROVIDER=on\n"), /invalid server flag/);
  assert.throws(() => parseServerFlags("FEATURE_STAKES_UPCOMING_PAST =on\n"), /invalid server flag/);
  assert.throws(
    () => parseServerFlags("FEATURE_STAKES_UPCOMING_PAST=on\nFEATURE_STAKES_UPCOMING_PAST=off\n"),
    /duplicate server flag/,
  );
  assert.throws(() => parseServerFlags("# only comments\n\n"), /no FEATURE_ or ENABLE_ flags/);
});

test("validate-server-flags.cjs accepts the committed file", () => {
  const ok = spawnSync(process.execPath, [validator, flagsFile], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    ok.stdout,
    "FEATURE_STAKES_UPCOMING_PAST=on\nFEATURE_CLAIM_GAME_VALUATION_V2=on\nFEATURE_PREGNANCY_DELETE=on\nFEATURE_CATALOG_PAYWALL=off\nFEATURE_CATALOG_BREEDING_STATUS=on\nFEATURE_PREGNANCY_CHECKED_OPEN=on\nFEATURE_BARN_RACING_BOOKS=on\nFEATURE_BARN_WATCH_TV=on\n",
  );
});
