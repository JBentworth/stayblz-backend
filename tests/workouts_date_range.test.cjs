const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");

let database, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("December 1 through December 31 is a valid workouts range", async () => {
  const response = await fetch(origin + "/api/public/racing/workouts?from=2026-12-01&to=2026-12-31");
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.from, "2026-12-01");
  assert.equal(data.to, "2026-12-31");
});

test("a workouts range over 100 days explains the limit", async () => {
  const response = await fetch(origin + "/api/public/racing/workouts?from=2026-12-01&to=2027-03-15");
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.match(data.error, /100 days/);
  assert.equal(data.maxDays, 100);
});
