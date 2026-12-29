const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_SMS = "on";
process.env.TELNYX_API_KEY = "test-key";
process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
process.env.AUTH_SITE_URL = "https://stayblz-app.com";
const pair = generateKeyPairSync("ed25519");
const der = pair.publicKey.export({ format: "der", type: "spki" });
process.env.TELNYX_PUBLIC_KEY = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const sms = require("../dist/lib/sms");
const alerts = require("../dist/lib/smsAlerts");

const member = "73333333-3333-4333-8333-333333333333";
const staff = "74444444-4444-4444-8444-444444444444";
const tokens = {};
let database, server, origin;
const sent = [];

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, name, role] of [
    [member, "Mia", "member"],
    [staff, "Sam", "admin"],
  ]) {
    const email = name.toLowerCase() + "@sms-alerts.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role, email });
  }
  sms.useSmsFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ data: { id: "alert_msg_" + sent.length } }) };
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  sms.useSmsFetch(null);
  delete process.env.FEATURE_SMS;
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, raw, headers } = {}) {
  const head = { ...(as ? { Authorization: "Bearer " + tokens[as] } : {}), ...(headers ?? {}) };
  if (json !== undefined) head["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined || raw !== undefined ? "POST" : "GET"),
    headers: head,
    body: json !== undefined ? JSON.stringify(json) : raw,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function signed(body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(body);
  const signature = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from("|"), Buffer.from(raw)]), pair.privateKey).toString("base64");
  return { raw, headers: { "telnyx-signature-ed25519": signature, "telnyx-timestamp": timestamp, "Content-Type": "application/json" } };
}

test("alert texts always carry a Stayblz link, including a horse about to run", () => {
  const entry = alerts.alertSmsText({
    kind: "race_entry",
    title: "Dash is entered",
    body: "Race 4 · Santa Anita · post 13:40",
    link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  assert.match(entry, /Open: https:\/\/stayblz-app.com\/racing\/races\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
  assert.match(entry, /Reply STOP to opt out/);
  const tune = alerts.tuneInSmsText({
    horse: "Dash",
    race: "Race 4",
    track: "Santa Anita",
    post: "13:40",
    link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  assert.match(tune, /Dash is about to run/);
  assert.match(tune, /Open: https:\/\/stayblz-app.com\/racing\/races\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
});

test("a member saves a phone, opts in with consent, and Stayblz texts racing alerts without a barn number", async () => {
  const signedOut = await call("/api/sms/alerts");
  assert.equal(signedOut.status, 401);
  const empty = await call("/api/sms/alerts", { as: member });
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.equal(empty.data.phone, null);
  assert.equal(empty.data.alertsOptedIn, false);
  assert.match(empty.data.consentText, /Reply STOP to opt out/);
  const noConsent = await call("/api/sms/alerts", { as: member, method: "PUT", json: { phone: "5055550199", alertsOptedIn: true } });
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.data.code, "consent_required");
  const saved = await call("/api/sms/alerts", {
    as: member,
    method: "PUT",
    json: { phone: "(505) 555-0199", alertsOptedIn: true, consentAccepted: true },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.phone, "+15055550199");
  assert.equal(saved.data.alertsOptedIn, true);
  assert.equal(saved.data.sendingReady, false);

  const beforeNumber = sent.length;
  await alerts.textSavedAlerts([
    {
      id: "75555555-5555-4555-8555-555555555555",
      userId: member,
      kind: "race_entry",
      title: "Dash is entered",
      body: "Race 4 · Santa Anita",
      link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  ]);
  assert.equal(sent.length, beforeNumber);

  const memberAssign = await call("/api/admin/sms/stayblz", { as: member, method: "PUT", json: { from: "+15055550111" } });
  assert.equal(memberAssign.status, 403);
  const assigned = await call("/api/admin/sms/stayblz", { as: staff, method: "PUT", json: { from: "+15055550111" } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.from, "+15055550111");
  const ready = await call("/api/sms/alerts", { as: member });
  assert.equal(ready.data.sendingReady, true);

  const alertId = "76666666-6666-4666-8666-666666666666";
  const count = await alerts.textSavedAlerts([
    {
      id: alertId,
      userId: member,
      kind: "race_entry",
      title: "Dash is entered",
      body: "Race 4 · Santa Anita",
      link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  ]);
  assert.equal(count, 1);
  const last = sent[sent.length - 1];
  assert.equal(last.from, "+15055550111");
  assert.equal(last.to, "+15055550199");
  assert.match(last.text, /Open: https:\/\/stayblz-app.com\/racing\/races\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
  const again = await alerts.textSavedAlerts([
    {
      id: alertId,
      userId: member,
      kind: "race_entry",
      title: "Dash is entered",
      body: "Race 4 · Santa Anita",
      link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  ]);
  assert.equal(again, 0);

  const stop = signed({
    data: {
      event_type: "message.received",
      payload: { id: "in_alert_stop", from: { phone_number: "+15055550199" }, to: [{ phone_number: "+15055550111" }], text: "STOP" },
    },
  });
  const hook = await call("/api/sms/webhook", { method: "POST", raw: stop.raw, headers: stop.headers });
  assert.equal(hook.status, 200, JSON.stringify(hook.data));
  const afterStop = await call("/api/sms/alerts", { as: member });
  assert.equal(afterStop.data.alertsOptedIn, false);
  assert.equal(afterStop.data.carrierOptedOut, true);
  const blocked = await alerts.textSavedAlerts([
    {
      id: "77777777-7777-4777-8777-777777777777",
      userId: member,
      kind: "race_result",
      title: "Dash won",
      body: "Race 4 · Santa Anita",
      link: "/racing/races/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  ]);
  assert.equal(blocked, 0);

  const start = signed({
    data: {
      event_type: "message.received",
      payload: { id: "in_alert_start", from: { phone_number: "+15055550199" }, to: [{ phone_number: "+15055550111" }], text: "START" },
    },
  });
  const started = await call("/api/sms/webhook", { method: "POST", raw: start.raw, headers: start.headers });
  assert.equal(started.status, 200);
  const afterStart = await call("/api/sms/alerts", { as: member });
  assert.equal(afterStart.data.alertsOptedIn, true);
  assert.equal(afterStart.data.carrierOptedOut, false);

  const opted = await call("/api/sms/alerts/opt-out", { as: member, method: "POST", json: {} });
  assert.equal(opted.status, 200);
  assert.equal(opted.data.alertsOptedIn, false);
  assert.equal(opted.data.phone, "+15055550199");
});

test("settings stay readable when the member SMS tables are missing, and saving stays unavailable", async () => {
  await database.db.exec("drop table if exists public.sms_alert_sends; drop table if exists public.stayblz_sms_sender; drop table if exists public.member_sms_settings;");
  const empty = await call("/api/sms/alerts", { as: member });
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.equal(empty.data.phone, null);
  assert.equal(empty.data.alertsOptedIn, false);
  assert.equal(empty.data.sendingReady, false);
  const saved = await call("/api/sms/alerts", {
    as: member,
    method: "PUT",
    json: { phone: "5055550199", alertsOptedIn: true, consentAccepted: true },
  });
  assert.equal(saved.status, 503);
  assert.equal(saved.data.code, "sms_unavailable");
});
