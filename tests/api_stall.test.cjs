// Process-wide stalls: health stays in front of heavy middleware, HTML row scans
// stay linear on truncated pages, and long conditions strings stay cheap.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const { htmlRows, htmlTable } = require("../dist/lib/htmlScan");
const { sexRestrictionOf, stampMeetingSexRestrictions } = require("../dist/lib/sexRestriction");
const { parseTurfArchiveDay } = require("../dist/lib/resultsParse");
const { parseEntriesCard } = require("../dist/lib/entriesAhead");

let server, origin;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

test("GET /api/health answers immediately and keeps the security headers", async () => {
  const started = Date.now();
  const res = await fetch(origin + "/api/health");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  assert.ok(Date.now() - started < 250, "health should not wait on later middleware");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

test("htmlRows stays linear when a page has thousands of unclosed tr tags", () => {
  const bad = "<table>" + "<tr><td>Horse</td>".repeat(8000) + "x".repeat(200000);
  const started = Date.now();
  const rows = htmlRows(bad);
  assert.equal(rows.length, 0);
  assert.ok(Date.now() - started < 200, "unclosed rows must not rescan the rest of the page");
  const table = htmlTable("<table class='rc-tote'><tr><td>A</td></tr></table>", (tag) => /rc-tote/.test(tag));
  assert.match(table, /rc-tote/);
});

test("results and entries parsers finish quickly on a truncated card", () => {
  const bad = "<section class=\"trk-card\" id=\"parx\">" + "<tr><td class=\"h-name\">Horse</td>".repeat(4000) + "</section>";
  const started = Date.now();
  assert.deepEqual(parseTurfArchiveDay(bad, "2026-12-24"), []);
  assert.deepEqual(parseEntriesCard(bad, "us", "parx"), []);
  assert.ok(Date.now() - started < 300, "parsers must not walk unclosed rows");
});

test("sexRestrictionOf caps pathological conditions text", () => {
  const long = "Fillies and Mares " + "claiming ".repeat(20000);
  const started = Date.now();
  assert.equal(sexRestrictionOf({ conditions: long }), "Fillies & Mares");
  const meetings = stampMeetingSexRestrictions([
    { races: [{ conditions: "x".repeat(100000) + " Fillies" }, { conditions: "2 yo ".repeat(20000) }] },
  ]);
  assert.equal(meetings[0].races[0].sexRestriction, "Open");
  assert.ok(Date.now() - started < 200, "long conditions strings must stay cheap");
});
