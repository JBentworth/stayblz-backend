// Public reproduction share preview: barn name and report kind only, no writes.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { previewReportType } = require("../dist/lib/repro");

const owner = "71111111-1111-4111-8111-111111111111";
const tokens = {};
let database, db, server, origin, stable, horseId;

const FORBIDDEN = [
  "Daisy",
  "Dana Smith",
  "Follicle looking good",
  "pat.preview",
  "555-0100",
  "recipientName",
  "recipientEmail",
  "recipientPhone",
  "customNote",
  "viewCount",
  "view_count",
];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "olive.preview@example.test"]);
  tokens[owner] = auth.createSession({
    id: owner,
    username: "olive.preview@example.test",
    displayName: "Olive Preview",
    role: "member",
    email: "olive.preview@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { as: owner, json: { name: "Supreme Q Racing" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Daisy", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, headers: extra } = {}) {
  const headers = { ...(extra ?? {}) };
  if (as) headers.Authorization = "Bearer " + tokens[as];
  if (stable && as) headers["X-Stayblz-Stable"] = stable;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buffer.toString());
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

async function createShare(reportType, extra = {}) {
  const created = await call("/api/workspace/reproduction/shares", {
    as: owner,
    json: {
      memberHorseId: horseId,
      reportType,
      title: "Daisy check",
      customNote: "Follicle looking good.",
      recipientName: "Dana Smith",
      recipientEmail: "pat.preview@example.test",
      recipientPhone: "555-0100",
      ...extra,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return {
    id: created.data.share.id,
    token: created.data.share.sharePath.split("/").pop(),
  };
}

function previewPath(token) {
  return `/api/reproduction/share/${token}/preview`;
}

async function shareRow(id) {
  const row = await db.query(
    "select view_count, revoked_at, expires_at, sent_at, recipient_name, recipient_email, recipient_phone, custom_note, title from repro_client_shares where id=$1",
    [id],
  );
  return row.rows[0];
}

async function alertCount() {
  const row = await db.query("select count(*)::int as n from chat_alerts");
  return row.rows[0].n;
}

test("stored report kinds map onto the four public preview types", () => {
  assert.equal(previewReportType("update"), "update");
  assert.equal(previewReportType("pregnancy_report"), "pregnancy_report");
  assert.equal(previewReportType("foaling_report"), "foaling_report");
  assert.equal(previewReportType("mare_check"), "mare_check");
  assert.equal(previewReportType("unknown_kind"), "update");
  assert.equal(previewReportType(null), "update");
});

test("preview returns only barnName and reportType, including a Vercel-style server call", async () => {
  for (const reportType of ["update", "pregnancy_report", "foaling_report", "mare_check"]) {
    const share = await createShare(reportType);
    const preview = await call(previewPath(share.token), {
      headers: { Accept: "application/json" },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.deepEqual(Object.keys(preview.data).sort(), ["barnName", "reportType"]);
    assert.deepEqual(preview.data, { barnName: "Supreme Q Racing", reportType });
    assert.equal(preview.data.mare, undefined);
    assert.equal(preview.data.title, undefined);
    assert.equal(preview.data.notes, undefined);
    assert.equal(preview.data.amount, undefined);
    const body = JSON.stringify(preview.data);
    for (const leak of FORBIDDEN) assert.equal(body.includes(leak), false, leak);
    assert.match(preview.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.match(preview.headers.get("cache-control") ?? "", /no-store/);
  }
});

test("preview does not increment view_count, consume the token, or write alerts", async () => {
  const share = await createShare("pregnancy_report");
  const before = await shareRow(share.id);
  const alertsBefore = await alertCount();
  assert.equal(before.view_count, 0);
  const preview = await call(previewPath(share.token), { headers: { Accept: "application/json" } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  await call(previewPath(share.token), { headers: { Accept: "application/json", "User-Agent": "facebookexternalhit/1.1" } });
  const after = await shareRow(share.id);
  assert.deepEqual(after, before);
  assert.equal(await alertCount(), alertsBefore);
  const opened = await call(`/api/reproduction/share/${share.token}`);
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  assert.equal(opened.data.report.mare.name, "Daisy");
  const viewed = await shareRow(share.id);
  assert.equal(viewed.view_count, 1);
});

test("missing, short, expired, and revoked links 404 on preview", async () => {
  const missing = randomBytes(24).toString("base64url");
  assert.equal((await call(previewPath(missing))).status, 404);
  assert.equal((await call(previewPath("short-token"))).status, 404);
  assert.equal((await call("/api/reproduction/share/preview")).status, 404);

  const expired = await createShare("foaling_report", { expiresAt: "2020-01-01T00:00:00.000Z" });
  const expiredPreview = await call(previewPath(expired.token));
  assert.equal(expiredPreview.status, 404);
  assert.equal((await call(`/api/reproduction/share/${expired.token}`)).status, 404);

  const live = await createShare("mare_check");
  assert.equal((await call(previewPath(live.token))).status, 200);
  const revoked = await call(`/api/workspace/reproduction/shares/${live.id}/revoke`, { as: owner, json: {} });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal((await call(previewPath(live.token))).status, 404);
  assert.equal((await call(`/api/reproduction/share/${live.token}`)).status, 404);
  const afterRevoke = await shareRow(live.id);
  assert.equal(afterRevoke.view_count, 0);
});
