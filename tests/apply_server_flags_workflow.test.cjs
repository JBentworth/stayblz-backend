const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("Apply server flags waits for deploys and is not cancelled by a later production deploy", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-server-flags.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /ops\/server-flags\.env/);
  assert.match(text, /\.github\/workflows\/apply-server-flags\.yml/);
  assert.match(text, /Wait until no production deploy is running/);
  assert.equal(text.includes("group: deploy-production"), false);
  assert.equal(text.includes("cancel-in-progress"), false);
});
