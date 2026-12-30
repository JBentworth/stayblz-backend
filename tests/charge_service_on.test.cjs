const { test } = require("node:test");
const assert = require("node:assert/strict");
const { serviceDay } = require("../dist/lib/billing/serviceDay");

test("charge serviceOn stays YYYY-MM-DD for a date string or a JS Date", () => {
  assert.equal(serviceDay("2026-12-29"), "2026-12-29");
  assert.equal(serviceDay("2026-12-29T00:00:00.000Z"), "2026-12-29");
  assert.equal(serviceDay(new Date("2026-12-29T00:00:00.000Z")), "2026-12-29");
  assert.equal(serviceDay(new Date("Tue Dec 29 2026 00:00:00 GMT+0000")), "2026-12-29");
  assert.equal(String(new Date("2026-12-29T00:00:00.000Z")).slice(0, 10) === "2026-12-29", false);
  assert.equal(serviceDay(null), null);
});
