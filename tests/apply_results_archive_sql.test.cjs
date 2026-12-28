const { test } = require("node:test");
const assert = require("node:assert/strict");
const runner = require("../scripts/apply-results-archive-sql.cjs");

test("the runner applies only the results archive migration", () => {
  assert.equal(runner.MIGRATION, "202612280012_results_archive.sql");
  runner.assertMigration("migrations/202612280012_results_archive.sql");
  assert.throws(() => runner.assertMigration("migrations/202612280011_entries_ahead.sql"), /only applies/);
});
