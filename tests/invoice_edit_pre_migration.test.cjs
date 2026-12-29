// Invoice reads, draft save, and payments keep working before the invoice-edit migration is applied.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
delete process.env.YOUTUBE_API_KEY;
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.exec(`
    drop function if exists public.billing_pay_start_checked(uuid, uuid, text, uuid, jsonb, bigint, text, uuid, boolean, text, text, text, boolean, bigint);
    drop function if exists public.billing_invoice_edit(uuid, uuid, uuid, jsonb, text, date, timestamptz);
  `);
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Pre Edit Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Pre Edit LLC",
      businessType: "company",
      email: "office@pre.test",
      statementName: "PRE EDIT",
      invoicePrefix: "PE",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Pre Edit LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(ben),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const textBody = await response.text();
  let data = null;
  try {
    data = JSON.parse(textBody);
  } catch {
    data = textBody;
  }
  return { status: response.status, data };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);
const key = () => randomUUID().replace(/-/g, "");

test("before the migration, drafts still save, sent invoices stay readable, and edit answers schema_pending", async () => {
  const client = await sb("/clients", { body: { name: "Pat", email: "pat@example.test" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", { body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 5000 }] } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const saved = await sb(`/invoices/${draft.data.invoice.id}`, {
    method: "PUT",
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board saved", quantity: 1, unitCents: 5500 }] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const sent = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const got = await sb(`/invoices/${draft.data.invoice.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.data.invoice.canEdit, false);
  assert.match(got.data.invoice.editBlockedReason, /database update/i);
  const edit = await sb(`/invoices/${draft.data.invoice.id}`, {
    method: "PUT",
    body: {
      confirm: true,
      updatedAt: got.data.invoice.updatedAt,
      lines: [{ category: "board", description: "Nope", quantity: 1, unitCents: 5600 }],
      memo: "x",
      dueOn: "2027-01-01",
    },
  });
  assert.equal(edit.status, 503, JSON.stringify(edit.data));
  assert.equal(edit.data.code, "schema_pending");
  const pay = await sb(`/invoices/${draft.data.invoice.id}/payments`, {
    body: { channel: "offline", offlineKind: "cash", amountCents: 5500, key: key() },
  });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));

  const open = await sb("/invoices", { body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 3000 }] } });
  const sentOpen = await sb(`/invoices/${open.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sentOpen.status, 200, JSON.stringify(sentOpen.data));
  await db.exec(require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "migrations/202701060001_billing_invoice_edit.sql"), "utf8"));
  const ready = await sb(`/invoices/${open.data.invoice.id}`);
  assert.equal(ready.data.invoice.canEdit, true, JSON.stringify(ready.data));
  const edited = await sb(`/invoices/${open.data.invoice.id}`, {
    method: "PUT",
    body: {
      confirm: true,
      updatedAt: ready.data.invoice.updatedAt,
      lines: [{ category: "board", description: "Board after apply", quantity: 1, unitCents: 3100 }],
      memo: "Applied without restart",
      dueOn: "2027-01-02",
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.invoice.lines[0].description, "Board after apply");
});
