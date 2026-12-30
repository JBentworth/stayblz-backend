// Reliability guards: run log, alerts, completeness, health, disk cleanup.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_RELIABILITY_GUARDS;

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { notifySettled } = require("../dist/lib/notify");
const guards = require("../dist/lib/reliabilityGuards");
const { reliabilityGuardsOn } = require("../dist/lib/features");

const jason = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const member = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [
    jason, "jason@example.test", member, "member@example.test",
  ]);
  await db.query("update accounts set email='jason@example.test', first_name='Jason', last_name='Berry', platform_role='superadmin', status='active' where id=$1", [jason]);
  await db.query("update accounts set email='member@example.test', first_name='Pat', last_name='Member', status='active' where id=$1", [member]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  delete process.env.FEATURE_RELIABILITY_GUARDS;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("FEATURE_RELIABILITY_GUARDS is on only when the value is exactly on", () => {
  delete process.env.FEATURE_RELIABILITY_GUARDS;
  assert.equal(reliabilityGuardsOn(), false);
  process.env.FEATURE_RELIABILITY_GUARDS = "ON";
  assert.equal(reliabilityGuardsOn(), false);
  process.env.FEATURE_RELIABILITY_GUARDS = "true";
  assert.equal(reliabilityGuardsOn(), false);
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  assert.equal(reliabilityGuardsOn(), true);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("flag off leaves health and status unchanged and does not write a run", async () => {
  delete process.env.FEATURE_RELIABILITY_GUARDS;
  const health = await (await fetch(origin + "/api/health")).json();
  assert.equal(health.ok, true);
  assert.equal(Object.hasOwn(health, "reliability"), false);
  const status = await (await fetch(origin + "/api/status")).json();
  assert.equal(Object.hasOwn(status, "reliability"), false);
  const result = await guards.recordPipelineRun("formfav", async () => ({ ok: true }), () => ({ status: "ok", counts: { calls: 1 } }));
  assert.deepEqual(result, { ok: true });
  const rows = await db.query("select count(*)::int n from pipeline_runs");
  assert.equal(rows.rows[0].n, 0);
});

test("a scheduled job records start, end, status, counts, and error reason", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  await guards.recordPipelineRun("keeneland_catalog", async () => ({ hipsLoaded: 12, failed: 0 }), (result) => ({
    status: "ok",
    counts: { hipsLoaded: result.hipsLoaded, failed: result.failed },
  }));
  await assert.rejects(
    () => guards.recordPipelineRun("racing_api", async () => {
      throw new Error("provider timeout");
    }),
    /provider timeout/,
  );
  const rows = (await db.query("select pipeline, status, counts, error_reason, started_at, finished_at from pipeline_runs order by started_at")).rows;
  const keeneland = rows.find((row) => row.pipeline === "keeneland_catalog");
  const racing = rows.find((row) => row.pipeline === "racing_api");
  assert.equal(keeneland.status, "ok");
  assert.equal(keeneland.counts.hipsLoaded, 12);
  assert.ok(keeneland.started_at);
  assert.ok(keeneland.finished_at);
  assert.equal(racing.status, "failed");
  assert.match(racing.error_reason, /provider timeout/);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("a failed job alerts Jason once per issue per day", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  const first = await guards.alertReliabilityIssue("job_failed:formfav", "Formfav failed", "FormFav refresh failed.");
  const second = await guards.alertReliabilityIssue("job_failed:formfav", "Formfav failed", "FormFav refresh failed.");
  await notifySettled();
  assert.equal(first.sent, true);
  assert.equal(second.sent, false);
  assert.equal(second.reason, "deduped");
  const alerts = (await db.query("select user_id, kind, body from chat_alerts where kind='reliability' and body like '%FormFav refresh failed%'")).rows;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].user_id, jason);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("stale race history and a nearby sale with no hips raise alerts", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  const horse = (await db.query("insert into racing_horses(name,country) values('Old Runner','US') returning id")).rows[0].id;
  await db.query(
    "insert into racing_horse_history (horse_id, source, race_date, track_code, track_name) values ($1, 'manual', $2, 'CD', 'Churchill Downs')",
    [horse, "2026-12-20"],
  );
  const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Keeneland', 'keeneland', 'TB') returning id")).rows[0].id;
  await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, start_date, source) values ($1, 'TB', 'k127', 'January Horses of All Ages', 2027, $2, 'calendar')",
    [house, "2027-01-11"],
  );
  await guards.checkReliability();
  await notifySettled();
  const keys = (await db.query("select issue_key from reliability_alert_sends order by issue_key")).rows.map((row) => row.issue_key);
  assert.ok(keys.includes("race_history_stale"));
  assert.ok(keys.some((key) => key.startsWith("sale_no_hips:")));
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("catalog completeness reports stored hips against listed hips and does not invent a zero", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  const house = (await db.query("select id from auction_houses where slug='keeneland'")).rows[0].id;
  const sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, start_date, listed_hips, source) values ($1, 'TB', 'ksep27', 'September Yearling Sale', 2027, '2027-09-13', 2, 'catalog') returning id",
    [house],
  )).rows[0].id;
  await db.query(
    "insert into auction_hips (sale_id, breed, hip, horse_name) values ($1, 'TB', '1', 'One'), ($1, 'TB', '2', 'Two')",
    [sale],
  );
  const report = await guards.catalogCompletenessBySale();
  assert.equal(report.ready, true);
  const row = report.sales.find((item) => item.saleCode === "ksep27");
  assert.equal(row.listedHips, 2);
  assert.equal(row.storedHips, 2);
  assert.equal(row.complete, true);
  const unknown = report.sales.find((item) => item.saleCode === "k127");
  assert.equal(unknown.listedHips, null);
  assert.equal(unknown.complete, null);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("extended health and status stay public-safe and include pipeline freshness", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  const health = await (await fetch(origin + "/api/health")).json();
  assert.equal(health.reliability.enabled, true);
  assert.equal(typeof health.reliability.disk.usedPercent === "number" || health.reliability.disk.usedPercent === null, true);
  const status = await (await fetch(origin + "/api/status")).json();
  assert.equal(status.reliability.enabled, true);
  assert.ok(Array.isArray(status.reliability.pipelines));
  assert.ok(status.reliability.pipelines.some((row) => row.pipeline === "keeneland_catalog"));
  const text = JSON.stringify({ health, status });
  assert.doesNotMatch(text, /SUPABASE_SECRET|password|service_role|BEGIN PRIVATE/i);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});

test("disk report uses real filesystem numbers and cleanup removes leftover catalog temps", async () => {
  process.env.FEATURE_RELIABILITY_GUARDS = "on";
  const disk = await guards.diskReport("/");
  assert.equal(typeof disk.freeBytes === "number" || disk.freeBytes === null, true);
  if (disk.freeBytes != null) assert.ok(disk.freeBytes > 0);
  const leftover = fs.mkdtempSync(path.join(os.tmpdir(), "keeneland-books-"));
  fs.writeFileSync(path.join(leftover, "Book1.pdf"), "pdf");
  const old = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(leftover, old, old);
  const cleaned = await guards.cleanupCatalogTemps();
  assert.ok(cleaned.removed >= 1);
  assert.equal(fs.existsSync(leftover), false);
  delete process.env.FEATURE_RELIABILITY_GUARDS;
});
