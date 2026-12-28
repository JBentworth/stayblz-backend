const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const {
  pendingSireId,
  readProvidedSireId,
  readStallionName,
} = require("../dist/lib/challenge/sireId");

test("stallion enrollment reads camelCase or snake_case names and treats blank sire IDs as omitted", () => {
  assert.equal(readStallionName({ stallionName: "  Dash Ta Fame  " }), "Dash Ta Fame");
  assert.equal(readStallionName({ stallion_name: "First Moonflash" }), "First Moonflash");
  assert.equal(readProvidedSireId({ equibaseSireId: " QH-1 " }), "QH-1");
  assert.equal(readProvidedSireId({ equibase_sire_id: "QH-2" }), "QH-2");
  assert.equal(readProvidedSireId({ equibaseSireId: "   " }), "");
  assert.equal(readProvidedSireId({}), "");
});

test("pending sire IDs are deterministic slugs", () => {
  assert.equal(pendingSireId("Dash Ta Fame"), "pending:dash-ta-fame");
  assert.equal(pendingSireId("First Moonflash (USA)"), "pending:first-moonflash");
  assert.equal(pendingSireId("!!!"), "pending:stallion");
});
