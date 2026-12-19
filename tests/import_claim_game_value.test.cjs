const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  MAX_BYTES,
  actorAllowed,
  downloadReport,
  importReportFile,
  normalizeEmail,
  parseReportUrl,
  readReportFile,
  redact,
} = require("../scripts/import-claim-game-value.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-secret-key";
process.env.NODE_ENV = "test";

const { installDatabase } = require("./support/pgrest.cjs");
const { supabase } = require("../dist/lib/supabase");
const { importValueReport } = require("../dist/lib/claimGameValue");
const { effectiveRole } = require("../dist/lib/accounts");
const { ClaimGameUnavailable } = require("../dist/lib/claimGame");

const root = path.join(__dirname, "..");
const jay = "c3333333-3333-4333-8333-333333333333";
const ann = "a1111111-1111-4111-8111-111111111111";

let database, db;

function sheet() {
  return {
    meta: {
      title: "Stayblz Claim Game: Value Claimers Report test",
      generated: "2026-12-18 09:15 AM MT",
    },
    inventory: {
      "$50k+": [
        {
          horse: "Value Filly",
          why_value: "own black type; career earnings $246,446 (4.9x $50,000 tag).",
          entry: {
            track: "Delta Downs",
            date: "2026-12-20",
            race: 2,
            claiming_price: 55000,
            tier: "$50k+",
          },
        },
        { horse: "No Price", entry: { track: "Delta Downs", date: "2026-12-20", race: 1, tier: "$50k+" } },
      ],
    },
  };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [
    jay,
    "jay@example.test",
    ann,
    "ann@example.test",
  ]);
  await db.query("update accounts set email=$2, platform_role='admin' where id=$1", [jay, "jay@example.test"]);
  await db.query("update accounts set email=$2, platform_role='customer' where id=$1", [ann, "ann@example.test"]);
});

after(async () => {
  await database.close();
});

test("the workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/claim-game-import.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /^\s*push:/m);
  assert.match(text, /report_url:/);
  assert.match(text, /actor_email:/);
  assert.match(text, /import-claim-game-value\.cjs/);
  assert.doesNotMatch(text, /claimers-report-2026-12-18-value\.json/);
});

test("report_url must be a public https address", async () => {
  assert.equal(parseReportUrl("https://files.example.test/report.json").hostname, "files.example.test");
  assert.throws(() => parseReportUrl("http://files.example.test/report.json"), /https/);
  assert.throws(() => parseReportUrl("https://user:secret@files.example.test/report.json"), /user name or password/);
  assert.throws(() => parseReportUrl("https://127.0.0.1/report.json"), /public https host/);
  assert.throws(() => parseReportUrl("https://localhost/report.json"), /public https host/);
  await assert.rejects(() => downloadReport("https://127.0.0.1/report.json", path.join(os.tmpdir(), "nope.json")), /public https host/);
});

test("the runner refuses a missing, empty, oversized, or non-object report", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-game-import-"));
  try {
    assert.throws(() => readReportFile(path.join(dir, "missing.json")), /missing/);
    const empty = path.join(dir, "empty.json");
    fs.writeFileSync(empty, "");
    assert.throws(() => readReportFile(empty), /empty/);
    const arrayFile = path.join(dir, "array.json");
    fs.writeFileSync(arrayFile, "[]");
    assert.throws(() => readReportFile(arrayFile), /JSON object/);
    const big = path.join(dir, "big.json");
    fs.writeFileSync(big, "x".repeat(MAX_BYTES + 1));
    assert.throws(() => readReportFile(big), /16 MB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("only an active admin or superadmin can import", () => {
  assert.equal(normalizeEmail(" Jay@Example.Test "), "jay@example.test");
  assert.equal(actorAllowed({ status: "active", platform_role: "admin", acting_role: null }, effectiveRole), true);
  assert.equal(actorAllowed({ status: "active", platform_role: "superadmin", acting_role: "admin" }, effectiveRole), true);
  assert.equal(actorAllowed({ status: "active", platform_role: "superadmin", acting_role: "customer" }, effectiveRole), false);
  assert.equal(actorAllowed({ status: "active", platform_role: "customer", acting_role: null }, effectiveRole), false);
  assert.equal(actorAllowed({ status: "suspended", platform_role: "admin", acting_role: null }, effectiveRole), false);
});

test("the runner uses the same import as the admin route and updates the same horses", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-game-import-"));
  const file = path.join(dir, "report.json");
  fs.writeFileSync(file, JSON.stringify(sheet()));
  const app = { supabase, importValueReport, effectiveRole, ClaimGameUnavailable };
  try {
    await assert.rejects(
      () => importReportFile(file, "ann@example.test", { root, app }),
      /Only a Stayblz admin can import a value report/,
    );
    const first = await importReportFile(file, "jay@example.test", { root, app });
    assert.equal(first.saved, 1);
    assert.equal(first.inserted, 1);
    assert.equal(first.updated, 0);
    assert.equal(first.skipped, 1);
    assert.equal(first.skippedSample[0].horse, "No Price");
    const stored = await db.query("select count(*)::int as n from claim_game_value_entries");
    assert.equal(stored.rows[0].n, 1);
    const again = await importReportFile(file, "jay@example.test", { root, app });
    assert.equal(again.inserted, 0);
    assert.equal(again.updated, 1);
    const actor = await db.query("select imported_by from claim_game_value_reports");
    assert.equal(actor.rows[0].imported_by, jay);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("errors are printed without secrets or the report URL", () => {
  const secret = "super-secret-supabase-key";
  const url = "https://files.example.test/report.json?token=abc123secret";
  const text = redact("failed " + secret + " at " + url, [secret, url]);
  assert.doesNotMatch(text, /super-secret-supabase-key/);
  assert.doesNotMatch(text, /abc123secret/);
  const result = spawnSync(process.execPath, [path.join(root, "scripts/import-claim-game-value.cjs"), "--download", path.join(os.tmpdir(), "out.json")], {
    encoding: "utf8",
    env: { ...process.env, REPORT_URL: "https://user:leaked-password@files.example.test/report.json", SUPABASE_SECRET_KEY: secret },
  });
  assert.notEqual(result.status, 0);
  const output = (result.stdout || "") + (result.stderr || "");
  assert.doesNotMatch(output, /leaked-password/);
  assert.doesNotMatch(output, /super-secret-supabase-key/);
});
