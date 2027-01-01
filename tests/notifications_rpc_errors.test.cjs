// Notification settings, alerts, and settings updates log RPC failures before the 503.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, server, origin, token;
const warnings = [];
const originalWarn = console.warn;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id,email) values($1,$2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  console.warn = (...args) => {
    warnings.push(args);
    originalWarn(...args);
  };
});

after(async () => {
  console.warn = originalWarn;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(url, { body, method } = {}) {
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

function failRpc(name) {
  const original = supabase.rpc.bind(supabase);
  supabase.rpc = async (rpc, args) => {
    if (rpc === name) return { data: null, error: { code: "PGRST202", message: `${name} failed`, details: "secret-token", hint: ann } };
    return original(rpc, args);
  };
  return () => {
    supabase.rpc = original;
  };
}

function logged(rpc) {
  return warnings.find((args) => args[0] === "[notifications] rpc_failed" && args[1]?.rpc === rpc);
}

test("notification settings, alerts, and settings updates log RPC errors before 503", async () => {
  warnings.length = 0;
  let restore = failRpc("notification_settings_get");
  let result = await call("/api/notifications/settings");
  restore();
  assert.equal(result.status, 503);
  assert.equal(result.data.error, "Notification settings are unavailable right now. Try again shortly.");
  assert.deepEqual(logged("notification_settings_get")[1], {
    rpc: "notification_settings_get",
    code: "PGRST202",
    message: "notification_settings_get failed",
  });

  warnings.length = 0;
  restore = failRpc("chat_alerts_list");
  result = await call("/api/notifications/alerts");
  restore();
  assert.equal(result.status, 503);
  assert.deepEqual(logged("chat_alerts_list")[1], {
    rpc: "chat_alerts_list",
    code: "PGRST202",
    message: "chat_alerts_list failed",
  });

  warnings.length = 0;
  restore = failRpc("notification_settings_set");
  result = await call("/api/notifications/settings", { body: { enabled: true } });
  restore();
  assert.equal(result.status, 503);
  assert.deepEqual(logged("notification_settings_set")[1], {
    rpc: "notification_settings_set",
    code: "PGRST202",
    message: "notification_settings_set failed",
  });

  const dumped = JSON.stringify(warnings);
  assert.equal(dumped.includes(ann), false);
  assert.equal(dumped.includes("secret-token"), false);
  assert.equal(dumped.includes(token), false);

  assert.equal((await call("/api/notifications/settings")).status, 200);
  assert.equal((await call("/api/notifications/alerts")).status, 200);
});
