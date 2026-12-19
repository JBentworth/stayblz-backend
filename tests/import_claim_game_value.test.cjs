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

function bigSheet(count, generated = "2026-12-18 09:15 AM MT", horsePrefix = "Batch Horse") {
  const inventory = { "$50k+": [], "$25k-$49k": [], "$10k-$24k": [], "Under $10k": [] };
  for (let index = 0; index < count; index += 1) {
    inventory["$50k+"].push({
      horse: horsePrefix + " " + index,
      why_value: "own black type; career earnings $10,000 (1.0x $10,000 tag).",
      pedigree: { sire: "Batch Sire", dam: "Batch Dam", dam_sire: "Batch Dam Sire" },
      entry: {
        track: "Delta Downs",
        date: "2026-12-20",
        race: (index % 12) + 1,
        claiming_price: 55000,
        tier: "$50k+",
      },
    });
  }
  return {
    meta: {
      title: "Stayblz Claim Game: Value Claimers Report batch",
      generated,
    },
    inventory,
  };
}

test("a 1,749-horse report saves in batches and keeps the same counts", async () => {
  const first = await importValueReport(jay, bigSheet(1749));
  assert.equal(first.saved, 1749);
  assert.equal(first.inserted, 1749);
  assert.equal(first.updated, 0);
  assert.equal(first.removed, 0);
  assert.equal(first.report.entryCount, 1749);
  const stored = await db.query(
    "select count(*)::int as n, count(*) filter (where raw->>'horse' like 'Batch Horse %')::int as raw_n from claim_game_value_entries where report_id = $1",
    [first.report.id],
  );
  assert.equal(stored.rows[0].n, 1749);
  assert.equal(stored.rows[0].raw_n, 1749);
  const pedigree = await db.query("select sire, dam, why_value from claim_game_value_entries where horse_name = $1", ["Batch Horse 0"]);
  assert.equal(pedigree.rows[0].sire, "Batch Sire");
  assert.equal(pedigree.rows[0].dam, "Batch Dam");
  assert.match(pedigree.rows[0].why_value, /1\.0x/);

  const again = await importValueReport(jay, bigSheet(1749));
  assert.equal(again.inserted, 0);
  assert.equal(again.updated, 1749);
  assert.equal(again.removed, 0);

  const trimmed = await importValueReport(jay, bigSheet(1748));
  assert.equal(trimmed.saved, 1748);
  assert.equal(trimmed.updated, 1748);
  assert.equal(trimmed.removed, 1);
  assert.equal(trimmed.report.entryCount, 1748);
  const left = await db.query("select count(*)::int as n from claim_game_value_entries where report_id = $1", [first.report.id]);
  assert.equal(left.rows[0].n, 1748);
});

test("an entry batch retries a TimeoutError and then saves", async () => {
  const originalFrom = supabase.from.bind(supabase);
  let entryUpserts = 0;
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "claim_game_value_entries") return query;
    const originalUpsert = query.upsert.bind(query);
    query.upsert = (data, options) => {
      const next = originalUpsert(data, options);
      entryUpserts += 1;
      if (entryUpserts === 1) {
        next.then = (resolve, reject) =>
          Promise.resolve({
            data: null,
            error: { name: "TimeoutError", code: "", message: "TimeoutError: The operation was aborted due to timeout" },
          }).then(resolve, reject);
      }
      return next;
    };
    return query;
  };
  try {
    const saved = await importValueReport(jay, bigSheet(30, "2026-12-18 09:16 AM MT", "Retry Horse"));
    assert.equal(saved.saved, 30);
    assert.equal(saved.inserted, 30);
    assert.equal(entryUpserts >= 2, true);
    const stored = await db.query("select count(*)::int as n from claim_game_value_entries where report_id = $1", [saved.report.id]);
    assert.equal(stored.rows[0].n, 30);
  } finally {
    supabase.from = originalFrom;
  }
});

test("a batch that keeps timing out logs the batch number", async () => {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "claim_game_value_entries") return query;
    query.upsert = () => ({
      abortSignal() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve({
          data: null,
          error: { name: "TimeoutError", code: "", message: "TimeoutError: The operation was aborted due to timeout" },
        }).then(resolve, reject);
      },
    });
    return query;
  };
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await assert.rejects(
      () => importValueReport(jay, bigSheet(30, "2026-12-18 09:17 AM MT", "Timeout Horse")),
      (error) => {
        assert.equal(error.message, "The value report couldn't be saved. Try again.");
        return true;
      },
    );
  } finally {
    console.error = original;
    supabase.from = originalFrom;
  }
  const logged = lines.join("\n");
  assert.match(logged, /value report save failed at entries batch 1\/2/);
  assert.match(logged, /TimeoutError/);
  assert.doesNotMatch(logged, /test-only-secret-key/);
});

test("a save failure logs a redacted database hint and keeps the API message clean", async () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await assert.rejects(
      () => importValueReport("00000000-0000-4000-8000-000000000099", sheet()),
      (error) => {
        assert.equal(error.message, "The value report couldn't be saved. Try again.");
        return true;
      },
    );
  } finally {
    console.error = original;
  }
  const logged = lines.join("\n");
  assert.match(logged, /\[claim-game\] value report save failed/);
  assert.match(logged, /23503|foreign key|imported_by/i);
  assert.doesNotMatch(logged, /test-only-secret-key/);
  assert.doesNotMatch(logged, /postgres(?:ql)?:\/\//i);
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
