// Client and invoice imports: validation, duplicates, and a write that does not email or open a pay link.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.YOUTUBE_API_KEY;
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { planClients, planInvoices } = require("../dist/lib/billing/importRows");

const ben = "b2222222-2222-4222-8222-222222222222";
const dan = "d4444444-4444-4444-8444-444444444444";
let database, server, origin, stable, token, member;

before(async () => {
  database = await installDatabase(supabase);
  for (const [id, name] of [[ben, "Ben"], [dan, "Dan"]]) {
    await database.db.query("insert into auth.users(id,email) values($1,$2)", [id, `${name.toLowerCase()}@example.test`]);
    await database.db.query("update accounts set email=$2, first_name=$3, last_name='Test' where id=$1", [id, `${name.toLowerCase()}@example.test`, name]);
  }
  token = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Test", role: "member", email: "ben@example.test" });
  member = auth.createSession({ id: dan, username: "dan@example.test", displayName: "Dan Test", role: "member", email: "dan@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const created = await call(token, "/api/workspaces", { body: { name: "Bishop Racing" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await database.db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Dan','member')", [stable, dan]);
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(member);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(session, path, { body, method, team } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: `Bearer ${session}`,
      "Content-Type": "application/json",
      ...(team ? { "X-Stayblz-Stable": team } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data };
}
const sb = (path, opts = {}) => call(token, "/api/workspace/billing" + path, { ...opts, team: stable });

test("a client import flags a missing name, a bad email, and a duplicate", () => {
  const plan = planClients(
    [
      { name: "Ada Owner", email: "ada@example.test", phone: "(801) 555-0100" },
      { name: "", email: "x@example.test" },
      { name: "Bad", email: "not-an-email" },
      { name: "Ada Owner", email: "ada@example.test", phone: "8015550100" },
      { name: "Same Person", phone: "801-555-0199" },
      { name: "Same Person", phone: "8015550199" },
    ],
    [{ id: "c1", name: "Ada Owner", email: "ada@example.test", phone: "8015550100" }],
  );
  assert.deepEqual(plan.rows.map((row) => row.status), ["duplicate", "error", "error", "duplicate", "ready", "duplicate"]);
  assert.equal(plan.rows[1].reason, "Name is missing.");
  assert.equal(plan.rows[2].reason, "Email isn't valid.");
  assert.equal(plan.counts.ready, 1);
});

test("an invoice import groups lines, rejects a bad date, and skips a number already imported", () => {
  const rows = [
    { clientName: "Ada Owner", clientEmail: "ada@example.test", externalNumber: "QB-10", issuedOn: "2026-01-02", dueOn: "2026-02-01", description: "Board", amount: "100.00", paid: "40", balance: "110.00" },
    { clientName: "Ada Owner", clientEmail: "ada@example.test", externalNumber: "QB-10", issuedOn: "2026-01-02", dueOn: "2026-02-01", description: "Vet", amount: "50", paid: "40", balance: "110.00" },
    { clientName: "Ada Owner", externalNumber: "QB-11", issuedOn: "nope", dueOn: "2026-03-01", description: "Board", amount: "10" },
    { clientName: "", externalNumber: "QB-12", issuedOn: "2026-01-01", dueOn: "2026-02-01", description: "Board", amount: "10" },
    { clientName: "New Barn", clientEmail: "new@example.test", externalNumber: "QB-9", issuedOn: "1/3/2026", dueOn: "2/1/2026", description: "Training", amount: "$20.50", paid: "0" },
  ];
  const plan = planInvoices(rows, [{ id: "c1", name: "Ada Owner", email: "ada@example.test", phone: "" }], ["QB-10"], true);
  const byNumber = Object.fromEntries(plan.invoices.map((row) => [row.invoice?.externalNumber || row.rows.join(","), row.status]));
  assert.equal(plan.invoices.find((row) => row.rows.includes(0)).status, "duplicate");
  assert.equal(plan.invoices.find((row) => row.rows.includes(2)).reason, "Issue date isn't a real date.");
  assert.equal(plan.invoices.find((row) => row.rows.includes(3)).reason, "Client name is missing.");
  const created = plan.invoices.find((row) => row.invoice?.externalNumber === "QB-9");
  assert.equal(created.status, "ready");
  assert.equal(created.invoice.newClient.name, "New Barn");
  assert.equal(created.invoice.totalCents, 2050);
  assert.equal(created.invoice.issuedOn, "2026-01-03");
  assert.equal(byNumber["QB-9"], "ready");
});

test("importing clients and invoices writes them without a pay link, then send creates one", async () => {
  const denied = await call(member, "/api/workspace/billing/clients/import", { body: { rows: [{ name: "Nope" }] }, team: stable });
  assert.equal(denied.status, 403);

  const preview = await sb("/clients/import", {
    body: {
      rows: [
        { name: "Ada Owner", email: "ada@example.test", phone: "8015550100" },
        { name: "", email: "missing@example.test" },
        { name: "Ada Owner", email: "ada@example.test" },
      ],
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.counts.ready, 1);
  assert.equal(preview.data.result, null);

  const saved = await sb("/clients/import", {
    body: {
      commit: true,
      rows: [
        { name: "Ada Owner", email: "ada@example.test", phone: "8015550100" },
        { name: "", email: "missing@example.test" },
        { name: "Ada Owner", email: "ada@example.test" },
      ],
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.result.added, 1);

  const again = await sb("/clients/import", { body: { commit: true, rows: [{ name: "Ada Owner", email: "ada@example.test" }] } });
  assert.equal(again.data.counts.duplicate, 1);
  assert.equal(again.data.result.added, 0);

  const imported = await sb("/invoices/import", {
    body: {
      commit: true,
      rows: [
        { clientName: "Ada Owner", clientEmail: "ada@example.test", externalNumber: "QB-10", issuedOn: "2026-01-02", dueOn: "2026-02-01", description: "Board", amount: "100.00", paid: "40", balance: "110.00" },
        { clientName: "Ada Owner", clientEmail: "ada@example.test", externalNumber: "QB-10", issuedOn: "2026-01-02", dueOn: "2026-02-01", description: "Vet", amount: "50", paid: "40", balance: "110.00" },
        { clientName: "Ada Owner", externalNumber: "QB-11", issuedOn: "nope", dueOn: "2026-03-01", description: "Board", amount: "10" },
      ],
    },
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.result.added, 1);
  assert.equal(imported.data.result.failed, 1);
  assert.equal(imported.data.totals.outstandingCents, 11000);

  const list = await sb("/invoices?source=imported");
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.equal(list.data.invoices.length, 1);
  const row = list.data.invoices[0];
  assert.equal(row.number, "QB-10");
  assert.equal(row.externalNumber, "QB-10");
  assert.equal(row.source, "imported");
  assert.equal(row.status, "open");
  assert.equal(row.paid, 4000);
  assert.equal(row.due, 11000);
  assert.equal(row.remindersOn, false);
  assert.equal(row.payToken, undefined);

  const detail = await sb(`/invoices/${row.id}`);
  assert.equal(detail.data.invoice.payToken, null);
  assert.equal(detail.data.invoice.payments.filter((payment) => payment.status === "succeeded").length, 1);
  assert.equal(detail.data.invoice.lines.length, 2);

  const repeat = await sb("/invoices/import", {
    body: { commit: true, rows: [{ clientName: "Ada Owner", clientEmail: "ada@example.test", externalNumber: "QB-10", issuedOn: "2026-01-02", dueOn: "2026-02-01", description: "Board", amount: "10", paid: "0" }] },
  });
  assert.equal(repeat.data.counts.duplicate, 1);
  assert.equal(repeat.data.result.added, 0);

  const sent = await sb("/invoices/import/release", { body: { mode: "send", ids: [row.id] } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.updated, 1);
  const after = await sb(`/invoices/${row.id}`);
  assert.equal(typeof after.data.invoice.payToken, "string");
  assert.equal(after.data.invoice.autoCollect, false);
});
