const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeStatementName, statementNameProblem, sanitizeDisplayName } = require("../dist/lib/billing/statementName");

test("statement names drop a slash and a trailing space", () => {
  assert.equal(sanitizeStatementName("LG Racing / Supreme Q "), "LG Racing Supreme Q");
  assert.equal(sanitizeDisplayName("LG Racing / Supreme Q Racing"), "LG Racing Supreme Q Racing");
  assert.equal(statementNameProblem("LG Racing / Supreme Q "), null);
  assert.equal(statementNameProblem("123"), "The statement name needs at least one letter.");
});
