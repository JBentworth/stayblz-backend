const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("pm2 stays fork mode with one instance and waits until the API is ready", () => {
  const ecosystem = require("../ecosystem.config.cjs");
  const app = ecosystem.apps[0];
  assert.equal(app.name, "stayblz-api");
  assert.equal(app.exec_mode, "fork");
  assert.equal(app.instances, 1);
  assert.equal(app.wait_ready, true);
  assert.ok(app.kill_timeout >= 8000);
  const boot = fs.readFileSync(path.join(__dirname, "../src/index.ts"), "utf8");
  assert.match(boot, /process\.send\("ready"\)/);
  const deploy = fs.readFileSync(path.join(__dirname, "../.github/workflows/deploy.yml"), "utf8");
  assert.match(deploy, /stayblz-reload-retry\.conf/);
  assert.match(deploy, /proxy_next_upstream error timeout http_502/);
});
