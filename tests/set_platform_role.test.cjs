const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  normalizeEmail,
  normalizeRole,
  redact,
  redactEmail,
  setPlatformRole,
  storedRole,
} = require("../scripts/set-platform-role.cjs");

const root = path.join(__dirname, "..");

function clientFor(rows, onUpdate) {
  return {
    async query(sql, params) {
      if (sql.startsWith("select id, email, platform_role, status")) {
        return { rows: rows.filter((row) => row.email === params[0]) };
      }
      if (sql.includes("set_platform_role")) {
        const row = rows.find((item) => item.email === params[0]);
        if (!row) return { rows: [] };
        row.platform_role = params[1];
        row.acting_role = null;
        if (onUpdate) onUpdate(row);
        return { rows: [{ platform_role: row.platform_role, status: row.status }] };
      }
      throw new Error("unexpected query");
    },
  };
}

test("the workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/set-platform-role.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /^\s*push:/m);
  assert.match(text, /target_email:/);
  assert.match(text, /target_role:/);
  assert.match(text, /DATABASE_URL/);
  assert.doesNotMatch(text, /SUPABASE_SECRET_KEY/);
});

test("an invalid role is rejected", () => {
  assert.throws(() => normalizeRole("owner"), /member, admin, or superadmin/);
  assert.throws(() => normalizeRole("customer"), /member, admin, or superadmin/);
  assert.equal(normalizeRole(" Admin "), "admin");
  assert.equal(storedRole("member"), "customer");
});

test("a missing account is rejected", async () => {
  const client = clientFor([]);
  await assert.rejects(
    () => setPlatformRole(client, "missing@example.test", "admin"),
    /exactly one Stayblz account/,
  );
});

test("a valid active account is updated", async () => {
  const rows = [{ id: "a1", email: "jason@example.test", platform_role: "customer", status: "active", acting_role: "customer" }];
  const result = await setPlatformRole(clientFor(rows), " Jason@Example.Test ", "admin");
  assert.equal(rows[0].platform_role, "admin");
  assert.equal(rows[0].acting_role, null);
  assert.equal(result.email, "*@example.test");
  assert.equal(result.from, "member");
  assert.equal(result.to, "admin");
  assert.equal(result.status, "active");
  assert.equal(result.changed, true);
});

test("a suspended account is not updated", async () => {
  const rows = [{ id: "a1", email: "jason@example.test", platform_role: "customer", status: "suspended" }];
  await assert.rejects(
    () => setPlatformRole(clientFor(rows), "jason@example.test", "admin"),
    /not active/,
  );
  assert.equal(rows[0].platform_role, "customer");
});

test("logs keep the email domain and drop the database password", () => {
  assert.equal(normalizeEmail(" Jason@Example.Test "), "jason@example.test");
  assert.equal(redactEmail("jason@example.test"), "*@example.test");
  const password = "super-secret-db-password";
  const text = redact("connect postgres://stayblz:" + password + "@db.example.test/stayblz failed", [password]);
  assert.doesNotMatch(text, /super-secret-db-password/);
  const result = spawnSync(process.execPath, [path.join(root, "scripts/set-platform-role.cjs")], {
    encoding: "utf8",
    env: { ...process.env, TARGET_EMAIL: "jason@example.test", TARGET_ROLE: "owner", DATABASE_URL: "" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /member, admin, or superadmin/);
});
