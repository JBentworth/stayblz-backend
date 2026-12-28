const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");

let server, origin, token;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  const body = await response.text();
  return { status: response.status, body: body ? JSON.parse(body) : null };
}

test("saved hip payment method is not read as a hip analysis job", async () => {
  const saved = await get("/api/ai/hip-analysis/payment-method");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.code, undefined);
  assert.ok("card" in saved.body);
  assert.equal(saved.body.card, null);

  const missing = await get("/api/ai/hip-analysis/not-a-real-job");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "hip_job_missing");
});
