const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_STAKES_SYNC = "on";
process.env.STAKES_SYNC_TOKEN = "test-sync-token";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { parseStakesText, robotsAllows, blockedSourceUrl } = require("../dist/lib/stakesSyncParse");
const { stakesSyncOn: flagOn } = require("../dist/lib/features");

const book = fs.readFileSync("tests/fixtures/wyoming-downs-2026-stakes.txt", "utf8");
const pdfUrl = "https://wydowns.com/wp-content/uploads/2026/02/WYD-2026-Stakes-Nomination.pdf";
const adminId = "b2222222-2222-4222-8222-222222222222";
const memberId = "c3333333-3333-4333-8333-333333333333";

let server;
let origin;
let adminToken;
let memberToken;
let realFetch;
const pages = new Map();

function fakeFetch(url) {
  const body = pages.get(url) ?? "";
  const status = body === "BLOCKED" ? 403 : 200;
  const bytes = Buffer.from(body);
  return Promise.resolve({
    status,
    url,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? "text/plain" : null) },
    text: async () => body,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
}

before(async () => {
  realFetch = global.fetch;
  global.fetch = (url, init) => {
    const href = String(url);
    if (href.startsWith("http://127.0.0.1") || href.startsWith("http://localhost")) return realFetch(url, init);
    return fakeFetch(href);
  };
  await installDatabase(supabase);
  pages.set("https://wydowns.com/robots.txt", "User-agent: *\nDisallow:\n");
  pages.set(pdfUrl, book);
  pages.set("https://example.com/robots.txt", "User-agent: *\nDisallow: /secret\n");
  pages.set("https://example.com/secret/book", book);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  adminToken = auth.createSession({ id: adminId, username: "admin@example.test", displayName: "Admin", role: "admin", email: "admin@example.test" });
  memberToken = auth.createSession({ id: memberId, username: "member@example.test", displayName: "Member", role: "member", email: "member@example.test" });
});

after(() => {
  if (realFetch) global.fetch = realFetch;
  auth.destroySession(adminToken);
  auth.destroySession(memberToken);
  delete process.env.FEATURE_STAKES_SYNC;
  return new Promise((resolve) => server.close(resolve));
});

async function call(method, path, token, body) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: token ? "Bearer " + token : "",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test("the Wyoming Downs book yields the seven stakes, and a thin parse stays flagged", () => {
  const stakes = parseStakesText(book);
  assert.equal(stakes.length, 7);
  const gary = stakes.find((row) => row.stakesKey === "gary-waite-maiden-stakes");
  assert.ok(gary);
  assert.equal(gary.breed, "quarter_horse");
  assert.equal(gary.distance, "330 Yards");
  assert.equal(gary.raceDate, "2026-07-18");
  assert.equal(gary.purseCents, 1_800_000);
  assert.equal(gary.purseEstimated, false);
  assert.equal(gary.payee, "Wyoming Downs");
  assert.match(gary.mailTo, /PO Box 405/);
  assert.equal(gary.formUrl, null);
  assert.equal(gary.lowConfidence, false);
  const april = gary.payments.find((row) => row.dueOn === "2026-04-01");
  assert.equal(april.amountCents, 30_000);
  const hartack = stakes.find((row) => row.name === "Bill Hartack Thoroughbred Futurity");
  assert.equal(hartack.breed, "thoroughbred");
  assert.equal(hartack.distance, "5 Furlongs");
  assert.equal(hartack.purseCents, 2_500_000);
  const cup = stakes.find((row) => row.stakesKey === "governor-s-cup-quarter-horse-futurity");
  assert.equal(cup.purseCents, 5_000_000);
  assert.equal(cup.raceDate, "2026-08-09");
  const thin = parseStakesText("Mystery Sprint\nFor older horses\n");
  assert.equal(thin.length, 1);
  assert.equal(thin[0].lowConfidence, true);
  assert.equal(thin[0].purseCents, null);
  const paged = parseStakesText("Alpha Derby\nFor Quarter Horse foals\n400 Yards\nFinal: Saturday, August 1, 2026\nAdded Money: $1,000\n\fBeta Oaks\nFor Thoroughbred foals\nSix Furlongs\nFinal: Sunday, August 2, 2026\nAdded Money: $2,000\n");
  assert.equal(paged[0].page, 1);
  assert.equal(paged[1].page, 2);
});

test("robots and blocked hosts are refused, and the flag is exact", () => {
  assert.equal(robotsAllows("User-agent: *\nDisallow:\n", "/anything"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /secret\n", "/secret/book"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /secret\n", "/public"), true);
  assert.ok(blockedSourceUrl("https://www.equibase.com/profiles/Results.cfm"));
  assert.ok(blockedSourceUrl("https://www.drf.com/news"));
  assert.equal(blockedSourceUrl("http://wydowns.com/a.pdf"), "The source must be an https address.");
  assert.equal(blockedSourceUrl(pdfUrl), null);
  assert.equal(flagOn(), true);
  process.env.FEATURE_STAKES_SYNC = "ON";
  assert.equal(flagOn(), false);
  process.env.FEATURE_STAKES_SYNC = "on";
});

test("the sync routes stay hidden until the flag is exactly on", async () => {
  delete process.env.FEATURE_STAKES_SYNC;
  const hidden = await call("GET", "/api/admin/stakes-sync/sources", adminToken);
  assert.equal(hidden.status, 404);
  process.env.FEATURE_STAKES_SYNC = "on";
});

test("a member cannot open stakes sync, and Equibase is not a source", async () => {
  const member = await call("GET", "/api/admin/stakes-sync/sources", memberToken);
  assert.equal(member.status, 403);
  const equibase = await call("POST", "/api/admin/stakes-sync/sources", adminToken, {
    trackSlug: "wyoming-downs",
    url: "https://www.equibase.com/profiles/Results.cfm",
    sourceType: "page",
    title: "Equibase",
  });
  assert.equal(equibase.status, 400);
  assert.equal(equibase.body.code, "bad_source");
});

test("an unchanged book is skipped, and approving a proposal publishes the stake", async () => {
  const created = await call("POST", "/api/admin/stakes-sync/sources", adminToken, {
    trackSlug: "wyoming-downs",
    url: pdfUrl,
    sourceType: "page",
    title: "2026 Stakes Nomination",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const first = await call("POST", "/api/admin/stakes-sync/run", adminToken, {});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.results[0].status, "ok");
  assert.equal(first.body.results[0].proposals, 7);
  const pending = await call("GET", "/api/admin/stakes-sync/proposals", adminToken);
  const gary = pending.body.proposals.find((row) => row.stakesKey === "gary-waite-maiden-stakes");
  assert.equal(gary.kind, "new");
  assert.equal(gary.lowConfidence, false);
  assert.equal(gary.changes.purseCents.after, 1_800_000);
  assert.equal(gary.changes.purseCents.before, null);
  assert.match(gary.excerpt, /330 Yards/);
  assert.equal(gary.sourceUrl, pdfUrl);

  const second = await call("POST", "/api/admin/stakes-sync/run", adminToken, {});
  assert.equal(second.body.results[0].status, "unchanged");
  assert.equal(second.body.results[0].proposals, 0);

  const approved = await call("POST", `/api/admin/stakes-sync/proposals/${gary.id}/approve`, adminToken, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const { data: races } = await supabase.from("nomination_races").select("name,source_label,source_url,status,distance").eq("series_key", "gary-waite-maiden-stakes");
  assert.equal(races.length, 1);
  assert.equal(races[0].status, "published");
  assert.equal(races[0].distance, "330 Yards");
  assert.equal(races[0].source_label, "Wyoming Downs stakes book");
  assert.equal(races[0].source_url, pdfUrl);
  const { data: deadlines } = await supabase.from("nomination_deadlines").select("due_on,amount_cents,verification,status").eq("source_url", pdfUrl);
  const april = deadlines.find((row) => {
    const due = row.due_on instanceof Date ? row.due_on.toISOString().slice(0, 10) : String(row.due_on).slice(0, 10);
    return due === "2026-04-01";
  });
  assert.ok(april);
  assert.equal(april.amount_cents, 30_000);
  assert.equal(april.verification, "verified");
  assert.equal(april.status, "published");

  const job = await fetch(origin + "/api/admin/stakes-sync/run", {
    method: "POST",
    headers: { Authorization: "Bearer test-sync-token", "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(job.status, 200);

  const secret = await call("POST", "/api/admin/stakes-sync/sources", adminToken, {
    trackSlug: "wyoming-downs",
    url: "https://example.com/secret/book",
    sourceType: "page",
    title: "Disallowed",
  });
  assert.equal(secret.status, 201, JSON.stringify(secret.body));
  const blockedRun = await call("POST", "/api/admin/stakes-sync/run", adminToken, { sourceId: secret.body.source.id });
  assert.equal(blockedRun.body.results.length, 1);
  assert.equal(blockedRun.body.results[0].status, "robots");
});
